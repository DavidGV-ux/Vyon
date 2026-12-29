import type { MessagingProviderPort } from '../../domain/messaging/ports.js'
import type { WhatsAppSendRequest, WhatsAppSendResult } from '../../domain/messaging/entities.js'

export type TwilioWhatsAppOptions = {
  readonly accountSid: string
  readonly authToken: string
  readonly from: string
  readonly messagingServiceSid?: string
  readonly apiBase?: string
  readonly timeoutMs?: number
}

/** Normaliza a E.164 (+...) y devuelve el número sin prefijo de canal. */
export function normalizeE164(phone: string): string {
  const trimmed = phone.trim()
  const plus = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed
  const digits = plus.replace(/\D/g, '')
  return `+${digits}`
}

/**
 * Adaptador Meta WhatsApp Cloud API vía Twilio.
 * POST /2010-04-01/Accounts/{sid}/Messages.json con From/To en formato
 * `whatsapp:+E164`. Usa MessagingServiceSid si está configurado (recomendado
 * para plantillas aprobadas), o `From` directo.
 */
export class TwilioWhatsAppProvider implements MessagingProviderPort {
  readonly name = 'twilio-whatsapp'
  private readonly options: Required<Pick<TwilioWhatsAppOptions, 'apiBase' | 'timeoutMs'>> & TwilioWhatsAppOptions

  constructor(options: TwilioWhatsAppOptions) {
    this.options = {
      ...options,
      apiBase: options.apiBase ?? 'https://api.twilio.com',
      timeoutMs: options.timeoutMs ?? 8000,
    }
  }

  get configured(): boolean {
    return Boolean(this.options.accountSid && this.options.authToken && (this.options.messagingServiceSid || this.options.from))
  }

  async send(request: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
    if (!this.configured) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: 'Twilio WhatsApp is not configured (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM)' }
    }

    const url = `${this.options.apiBase.replace(/\/$/, '')}/2010-04-01/Accounts/${this.options.accountSid}/Messages.json`
    const auth = Buffer.from(`${this.options.accountSid}:${this.options.authToken}`).toString('base64')

    const form = new URLSearchParams()
    form.set('To', `whatsapp:${normalizeE164(request.to)}`)
    form.set('Body', request.body)
    if (this.options.messagingServiceSid) {
      form.set('MessagingServiceSid', this.options.messagingServiceSid)
    } else {
      form.set('From', `whatsapp:${normalizeE164(this.options.from)}`)
    }
    // Free-form body works inside a user-initiated 24h session; approved templates can be sent via ContentSid when configured.

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      })
    } catch (error) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: error instanceof Error ? error.message : String(error) }
    }

    const text = await response.text()
    if (!response.ok) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: `HTTP ${response.status}: ${text.slice(0, 300)}` }
    }

    const result = { ok: true as const, body: text }
    if (!result.ok) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: 'unreachable' }
    }

    let payload: { sid?: string; status?: string; code?: number; message?: string }
    try {
      payload = JSON.parse(text) as typeof payload
    } catch {
      return { ok: false, providerMessageSid: null, status: 'failed', error: `Invalid Twilio response: ${text.slice(0, 200)}` }
    }

    if (!payload.sid) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: payload.message ?? 'Twilio returned no message sid' }
    }

    return { ok: true, providerMessageSid: payload.sid, status: 'sent' }
  }
}

export type MetaWhatsAppOptions = {
  readonly accessToken: string
  readonly phoneNumberId: string
  readonly apiBase?: string
  readonly timeoutMs?: number
}

/**
 * Meta WhatsApp Cloud API (free tier: 1,000 service conversations/month).
 * POST /{phone-number-id}/messages with Bearer token.
 */
export class MetaWhatsAppProvider implements MessagingProviderPort {
  readonly name = 'meta-whatsapp'
  private readonly apiBase: string
  private readonly timeoutMs: number

  constructor(private readonly options: MetaWhatsAppOptions) {
    this.apiBase = options.apiBase ?? 'https://graph.facebook.com/v20.0'
    this.timeoutMs = options.timeoutMs ?? 8000
  }

  get configured(): boolean {
    return Boolean(this.options.accessToken && this.options.phoneNumberId)
  }

  async send(request: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
    if (!this.configured) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: 'Meta WhatsApp is not configured (WHATSAPP_META_ACCESS_TOKEN / WHATSAPP_META_PHONE_NUMBER_ID)' }
    }
    const url = `${this.apiBase.replace(/\/$/, '')}/${this.options.phoneNumberId}/messages`
    const body = {
      messaging_product: 'whatsapp',
      to: normalizeE164(request.to).slice(1),
      type: 'text',
      text: { body: request.body, preview_url: false },
    }
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.options.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      const text = await response.text()
      if (!response.ok) return { ok: false, providerMessageSid: null, status: 'failed', error: `HTTP ${response.status}: ${text.slice(0, 300)}` }
      const payload = JSON.parse(text) as { messages?: Array<{ id?: string }>; error?: { message?: string } }
      const sid = payload.messages?.[0]?.id
      if (!sid) return { ok: false, providerMessageSid: null, status: 'failed', error: payload.error?.message ?? 'Meta returned no message id' }
      return { ok: true, providerMessageSid: sid, status: 'sent' }
    } catch (error) {
      return { ok: false, providerMessageSid: null, status: 'failed', error: error instanceof Error ? error.message : String(error) }
    }
  }
}

/** Adaptador usado cuando no hay credenciales: nunca envía, solo reporta. */
export class UnconfiguredMessagingProvider implements MessagingProviderPort {
  readonly name = 'unconfigured'

  async send(): Promise<WhatsAppSendResult> {
    return { ok: false, providerMessageSid: null, status: 'failed', error: 'Messaging provider not configured' }
  }
}
