import { useRef, useState, useCallback, useEffect } from 'react'
import { Mic, MicOff, Loader2, X, AlertCircle } from 'lucide-react'
import { authHeaders } from '../infrastructure/http/auth-headers'

// Web Speech API types (not in TS lib by default)
interface SpeechRecognitionAlternative {
  readonly transcript: string
  readonly confidence: number
}
interface SpeechRecognitionResult {
  readonly isFinal: boolean
  readonly length: number
  item(index: number): SpeechRecognitionAlternative
  [index: number]: SpeechRecognitionAlternative
}
interface SpeechRecognitionResultList {
  readonly length: number
  item(index: number): SpeechRecognitionResult
  [index: number]: SpeechRecognitionResult
}
interface SpeechRecognitionEvent extends Event {
  readonly resultIndex: number
  readonly results: SpeechRecognitionResultList
}
interface SpeechRecognitionErrorEvent extends Event {
  readonly error: string
  readonly message: string
}
interface SpeechRecognition extends EventTarget {
  continuous: boolean
  interimResults: boolean
  lang: string
  maxAlternatives: number
  start(): void
  stop(): void
  abort(): void
  onresult: (event: SpeechRecognitionEvent) => void
  onerror: (event: SpeechRecognitionErrorEvent) => void
  onend: () => void
}

type Props = {
  onTranscript: (text: string) => void
  onCancel: () => void
}

type RecognitionMode = 'speech' | 'media-fallback'

export default function VoiceRecorder({ onTranscript, onCancel }: Props) {
  // Web Speech API
  const recognitionRef = useRef<SpeechRecognition | null>(null)
  const listeningRef = useRef(false)
  const transcriptRef = useRef('')
  const [speechTranscript, setSpeechTranscript] = useState('')
  const [speechListening, setSpeechListening] = useState(false)
  const [speechError, setSpeechError] = useState<string | null>(null)
  const [mode, setMode] = useState<RecognitionMode>('speech')

  // MediaRecorder fallback
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)
  const [recording, setRecording] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [duration, setDuration] = useState(0)
  const timerRef = useRef<number>()

  // Detectar soporte
  const hasSpeechRecognition = typeof window !== 'undefined' &&
    ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window)

  // Inicializar SpeechRecognition
  useEffect(() => {
    if (!hasSpeechRecognition) return
    type SpeechRecognitionCtor = new () => SpeechRecognition
    const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor }
    const SpeechRecognitionCtorInstance = w.SpeechRecognition ?? w.webkitSpeechRecognition
    if (!SpeechRecognitionCtorInstance) return
    const rec = new SpeechRecognitionCtorInstance()
    rec.lang = 'es-ES'
    rec.continuous = true
    rec.interimResults = true
    rec.maxAlternatives = 1

    rec.onresult = (event: SpeechRecognitionEvent) => {
      let finalTranscript = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        if (result.isFinal) finalTranscript += result[0].transcript + ' '
      }
      if (finalTranscript.trim()) {
        transcriptRef.current += finalTranscript
        setSpeechTranscript(transcriptRef.current)
      }
    }

    rec.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (event.error === 'no-speech') return // normal, no alertar
      if (event.error === 'audio-capture') {
        setSpeechError('No se detecta micrófono')
      } else if (event.error === 'not-allowed') {
        setSpeechError('Permiso de micrófono denegado')
      } else {
        setSpeechError(`Error: ${event.error}`)
      }
      listeningRef.current = false
      setSpeechListening(false)
    }

    rec.onend = () => {
      if (listeningRef.current) {
        // Reiniciar si se detuvo inesperadamente
        try { rec.start() } catch {
          listeningRef.current = false
          setSpeechListening(false)
        }
      }
    }

    recognitionRef.current = rec
    return () => { rec.abort() }
  }, [hasSpeechRecognition])

  const startTimer = useCallback(() => {
    setDuration(0)
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = window.setInterval(() => setDuration(d => d + 1), 1000)
  }, [])

  const stopTimer = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = undefined
  }, [])

  // Speech API: iniciar
  const startSpeech = useCallback(() => {
    if (!recognitionRef.current) return
    transcriptRef.current = ''
    setSpeechTranscript('')
    setSpeechError(null)
    try {
      recognitionRef.current.start()
      listeningRef.current = true
      setSpeechListening(true)
      startTimer()
    } catch {
      setSpeechError('No se pudo iniciar el reconocimiento')
    }
  }, [startTimer])

  // Speech API: detener
  const stopSpeech = useCallback(() => {
    listeningRef.current = false
    stopTimer()
    if (recognitionRef.current) {
      recognitionRef.current.stop()
    }
    setSpeechListening(false)
    const text = transcriptRef.current.trim()
    if (text) onTranscript(text)
  }, [onTranscript, stopTimer])

  // Transcribir blob vía API (Whisper)
  const transcribeBlob = useCallback(async (blob: Blob) => {
    setProcessing(true)
    try {
      const base64 = await blobToBase64(blob)
      const res = await fetch(import.meta.env.VITE_API_URL + '/api/v1/transcription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ audioBase64: base64, mediaType: 'audio/webm', language: 'es' })
      })
      if (!res.ok) throw new Error('Error transcribiendo')
      const data = await res.json()
      const text = data?.transcription?.text ?? data?.text ?? ''
      if (!text) throw new Error('Transcripción vacía')
      onTranscript(text)
    } catch (e) {
      console.error(e)
      alert('No se pudo transcribir el audio')
    } finally {
      setProcessing(false)
    }
  }, [onTranscript])

  // MediaRecorder fallback: iniciar
  const startMediaFallback = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' })
      mediaRecorderRef.current = recorder
      chunksRef.current = []

      recorder.ondataavailable = e => { if (e.data.size) chunksRef.current.push(e.data) }
      recorder.onstop = async () => {
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' })
        await transcribeBlob(blob)
      }
      recorder.start(250)
      setRecording(true)
      startTimer()
    } catch {
      setSpeechError('No se pudo acceder al micrófono')
    }
  }, [transcribeBlob, startTimer])

  // MediaRecorder fallback: detener
  const stopMediaFallback = useCallback(() => {
    mediaRecorderRef.current?.stop()
    streamRef.current?.getTracks().forEach(t => t.stop())
    setRecording(false)
    if (timerRef.current) clearInterval(timerRef.current)
  }, [])

  // MediaRecorder fallback: cancelar
  const cancelMediaFallback = useCallback(() => {
    if (recording) {
      mediaRecorderRef.current?.stop()
      streamRef.current?.getTracks().forEach(t => t.stop())
      if (timerRef.current) clearInterval(timerRef.current)
    }
    setRecording(false)
    setDuration(0)
    onCancel()
  }, [recording, onCancel])

  const formatTime = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`

  // Cambiar a fallback manual
  const switchToFallback = () => {
    listeningRef.current = false
    stopTimer()
    if (mode === 'speech' && recognitionRef.current) {
      recognitionRef.current.abort()
      setSpeechListening(false)
    }
    setMode('media-fallback')
    startMediaFallback()
  }

  if (!hasSpeechRecognition) {
    // Navegador sin SpeechRecognition: directo al fallback
    return <MediaFallbackRecorder
      recording={recording}
      processing={processing}
      duration={duration}
      onStart={startMediaFallback}
      onStop={stopMediaFallback}
      onCancel={cancelMediaFallback}
      formatTime={formatTime}
    />
  }

  if (mode === 'speech') {
    return (
      <div className="vyon-card p-6 space-y-4 max-w-md mx-auto">
        {speechError && (
          <div className="flex items-start gap-3 bg-red-500/10 border border-red-500/30 text-red-300 rounded-xl p-3 text-sm">
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            <span>{speechError}</span>
          </div>
        )}

        {!speechListening && !processing ? (
          <button onClick={startSpeech} className="vyon-btn-primary w-full py-4 flex items-center justify-center gap-3 text-lg">
            <Mic className="w-6 h-6" /> Toca para hablar
          </button>
        ) : speechListening ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-white/70">
              <span className="text-2xl font-mono tabular-nums text-vyon-yellow">{formatTime(duration)}</span>
              <span className="flex items-center gap-2 text-sm">
                <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
                ESCUCHANDO
              </span>
            </div>
            {speechTranscript && (
              <p className="text-white/60 italic text-sm max-h-24 overflow-auto p-3 bg-vyon-slate/50 rounded-lg">
                «{speechTranscript}»
              </p>
            )}
            <div className="flex gap-3">
              <button onClick={cancelRecording} className="flex-1 vyon-btn-secondary py-3 flex items-center justify-center gap-2">
                <X className="w-5 h-5" /> Cancelar
              </button>
              <button onClick={stopSpeech} className="flex-1 vyon-btn-destructive py-3 flex items-center justify-center gap-2">
                <MicOff className="w-5 h-5" /> Parar
              </button>
            </div>
            <button onClick={switchToFallback} className="w-full vyon-btn-ghost text-xs text-white/50 hover:text-white">
              Usar grabación de audio (fallback)
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 text-white/70">
            <Loader2 className="w-10 h-10 animate-spin text-vyon-yellow" />
            <p>Procesando…</p>
          </div>
        )}
      </div>
    )
  }

  return <MediaFallbackRecorder
    recording={recording}
    processing={processing}
    duration={duration}
    onStart={startMediaFallback}
    onStop={stopMediaFallback}
    onCancel={cancelMediaFallback}
    formatTime={formatTime}
  />

  function cancelRecording() {
    listeningRef.current = false
    stopTimer()
    if (recognitionRef.current) {
      recognitionRef.current.abort()
    }
    setSpeechListening(false)
    transcriptRef.current = ''
    setSpeechTranscript('')
    onCancel()
  }
}

function MediaFallbackRecorder({
  recording,
  processing,
  duration,
  onStart,
  onStop,
  onCancel,
  formatTime,
}: {
  recording: boolean
  processing: boolean
  duration: number
  onStart: () => void
  onStop: () => void
  onCancel: () => void
  formatTime: (s: number) => string
}) {
  return (
    <div className="vyon-card p-6 space-y-4 max-w-md mx-auto">
      {!recording && !processing ? (
        <button onClick={onStart} className="vyon-btn-primary w-full py-4 flex items-center justify-center gap-3 text-lg">
          <Mic className="w-6 h-6" /> Mantén para grabar
        </button>
      ) : recording ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between text-white/70">
            <span className="text-2xl font-mono tabular-nums text-vyon-yellow">{formatTime(duration)}</span>
            <span className="flex items-center gap-2 text-sm">
              <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
              GRABANDO
            </span>
          </div>
          <div className="flex gap-3">
            <button onClick={onCancel} className="flex-1 vyon-btn-secondary py-3 flex items-center justify-center gap-2">
              <X className="w-5 h-5" /> Cancelar
            </button>
            <button onClick={onStop} className="flex-1 vyon-btn-destructive py-3 flex items-center justify-center gap-2">
              <MicOff className="w-5 h-5" /> Parar
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-white/70">
          <Loader2 className="w-10 h-10 animate-spin text-vyon-yellow" />
          <p>Transcribiendo…</p>
        </div>
      )}
    </div>
  )
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve((reader.result as string).split(',')[1])
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}
