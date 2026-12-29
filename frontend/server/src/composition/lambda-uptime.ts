import { buildContainer } from './container.js'
import { HealthCheckUseCase } from '../application/use-cases/health-check.js'

/**
 * MECL-014/059: Sonda programada (cada 1 min por EventBridge).
 * Hace probe HTTP si HEALTH_URL está definida; si no, ejecuta health check in-process.
 * Lanza error en estado no saludable para que CloudWatch marque la invocación como falla y dispare la alarma.
 */
export async function handler(): Promise<{ ok: boolean; status: number; body?: unknown }> {
  const url = process.env.HEALTH_URL?.trim()
  if (url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    const text = await res.text()
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* keep text */ }
    if (!res.ok) throw new Error(`UNHEALTHY: HTTP ${res.status} url=${url}`)
    return { ok: true, status: res.status, body }
  }

  const c = buildContainer()
  const report = await new HealthCheckUseCase(c.clock, c.analysisRepository, c.config.version).execute()
  if (report.status !== 'ok') throw new Error(`UNHEALTHY: ${report.status}`)
  return { ok: true, status: 200, body: report }
}
