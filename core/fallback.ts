/**
 * Model fallback chain and route cooldown tracker.
 *
 * When a primary model route fails with a transient provider outage, rate limit (429),
 * quota exhaustion, or network timeout before any partial text has been delivered, the
 * adapter can transparently retry the turn on the next configured fallback route.
 */
import { isValidThinkLevel } from './commands.js'

export interface FallbackModel {
  provider: string
  model: string
  effort?: string
}

export function routeKeyOf(route: { provider: string; model: string }): string {
  return `${route.provider}/${route.model}`
}

/** Validate `fallbackModels` config array at gateway startup. */
export function parseFallbackModels(raw: unknown): { ok: true; models: FallbackModel[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, models: [] }
  if (!Array.isArray(raw)) return { ok: false, error: 'fallbackModels: must be an array of { provider, model, effort? } objects' }
  if (raw.length > 8) return { ok: false, error: `fallbackModels: at most 8 fallback models allowed (got: ${raw.length})` }
  const out: FallbackModel[] = []
  const seen = new Set<string>()
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `fallbackModels[${i}]: must be an object with provider and model` }
    }
    const rec = item as Record<string, unknown>
    const provider = typeof rec.provider === 'string' ? rec.provider.trim() : ''
    const model = typeof rec.model === 'string' ? rec.model.trim() : ''
    if (provider === '' || model === '') {
      return { ok: false, error: `fallbackModels[${i}]: provider and model must be non-empty strings` }
    }
    let effort: string | undefined
    if (rec.effort !== undefined && rec.effort !== null && String(rec.effort).trim() !== '') {
      const e = String(rec.effort).trim().toLowerCase()
      if (!isValidThinkLevel(e) || e === 'default' || e === 'reset') {
        return { ok: false, error: `fallbackModels[${i}].effort: must be off|minimal|low|medium|high|xhigh (got: ${String(rec.effort)})` }
      }
      effort = e
    }
    const key = routeKeyOf({ provider, model })
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider, model, ...(effort !== undefined ? { effort } : {}) })
  }
  return { ok: true, models: out }
}

const NON_FALLBACKABLE_RE = /\b(?:invalid_request|bad_request|context_length|context_window|too_many_tokens|content_filter|safety_block|policy_denied|(?:http[_ ]?|status[: ]+)(?:400|404|422))\b/i
const FALLBACKABLE_RE = /\b(?:rate_limit|ratelimit|too_many_requests|quota|insufficient_quota|billing|overloaded|capacity|service_unavailable|temporarily_unavailable|provider_error|internal_error|server_error|upstream|bad_gateway|gateway_timeout|timeout|timed[_ ]out|econnreset|etimedout|econnrefused|ehostunreach|fetch failed|network_error|(?:http[_ ]?|status[: ]+)(?:408|429|500|502|503|504|529))\b/i

const FALLBACKABLE_STATUSES = new Set([402, 408, 429, 500, 502, 503, 504, 529])

/**
 * Decide whether a failed turn reason represents a transient provider/quota/network error
 * that warrants trying the next fallback model. Never falls back on cancellations,
 * completed turns, or bad-request / context-length / 4xx client errors (other than 402/408/429).
 */
export function isFallbackableFailure(reason: unknown): boolean {
  if (typeof reason === 'string') {
    if (NON_FALLBACKABLE_RE.test(reason)) return false
    return FALLBACKABLE_RE.test(reason)
  }
  if (!reason || typeof reason !== 'object') return false
  const rec = reason as Record<string, any>
  if (rec.kind !== 'error') return false
  const rawStatus = rec.failure?.status ?? rec.status
  if (rawStatus !== undefined && rawStatus !== null && rawStatus !== '') {
    const status = Number(rawStatus)
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      if (FALLBACKABLE_STATUSES.has(status)) return true
      if (status >= 400 && status < 500) return false
    }
  }
  const parts = [
    rec.failure?.code,
    rec.failure?.message,
    rec.failure?.type,
    rec.code,
    rec.message,
    rec.error,
  ]
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .join(' ')
  if (parts === '') return false
  if (NON_FALLBACKABLE_RE.test(parts)) return false
  return FALLBACKABLE_RE.test(parts)
}

export interface FallbackTracker {
  markFailed(route: { provider: string; model: string }, now?: number): void
  markSucceeded(route: { provider: string; model: string }): void
  isCoolingDown(route: { provider: string; model: string }, now?: number): boolean
  activeCooldowns(now?: number): Array<{ route: string; remainingMs: number }>
  orderCandidates<T extends { provider: string; model: string }>(
    primary: T,
    fallbacks: readonly T[],
    now?: number,
  ): T[]
}

export function createFallbackTracker(opts: { cooldownMs?: number; maxEntries?: number } = {}): FallbackTracker {
  const cooldownMs = Math.max(0, Math.floor(opts.cooldownMs ?? 60_000))
  const maxEntries = Math.max(8, Math.floor(opts.maxEntries ?? 64))
  const cooldownUntil = new Map<string, number>()

  const prune = (now: number) => {
    for (const [k, until] of cooldownUntil) {
      if (until <= now) cooldownUntil.delete(k)
    }
    while (cooldownUntil.size > maxEntries) {
      const oldest = cooldownUntil.keys().next().value
      if (oldest === undefined) break
      cooldownUntil.delete(oldest)
    }
  }

  return {
    markFailed(route, now = Date.now()) {
      if (cooldownMs <= 0) return
      prune(now)
      const k = routeKeyOf(route)
      cooldownUntil.delete(k)
      cooldownUntil.set(k, now + cooldownMs)
    },
    markSucceeded(route) {
      cooldownUntil.delete(routeKeyOf(route))
    },
    isCoolingDown(route, now = Date.now()) {
      const k = routeKeyOf(route)
      const until = cooldownUntil.get(k)
      if (until === undefined) return false
      if (until <= now) {
        cooldownUntil.delete(k)
        return false
      }
      return true
    },
    activeCooldowns(now = Date.now()) {
      prune(now)
      const out: Array<{ route: string; remainingMs: number }> = []
      for (const [route, until] of cooldownUntil) {
        if (until > now) out.push({ route, remainingMs: until - now })
      }
      return out
    },
    orderCandidates<T extends { provider: string; model: string }>(
      primary: T,
      fallbacks: readonly T[],
      now = Date.now(),
    ): T[] {
      prune(now)
      const deduped: T[] = []
      const seen = new Set<string>()
      for (const candidate of [primary, ...fallbacks]) {
        const k = routeKeyOf(candidate)
        if (seen.has(k)) continue
        seen.add(k)
        deduped.push(candidate)
      }
      const ready: T[] = []
      const cooling: T[] = []
      for (const candidate of deduped) {
        const until = cooldownUntil.get(routeKeyOf(candidate))
        if (until !== undefined && until > now) cooling.push(candidate)
        else ready.push(candidate)
      }
      return [...ready, ...cooling]
    },
  }
}
