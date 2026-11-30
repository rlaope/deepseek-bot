/**
 * Pure turn-answer delivery planning and anchored rate-limiting helpers extracted from `index.ts`.
 *
 * Kept free of I/O and harness dependencies so answer classification, lost-session prefixing,
 * quiet/react/cancel branching, and rate-window boundaries can be verified deterministically.
 */

import { classifyAnswer } from '../shared/markers.js'

export type RateDecision = 'allow' | 'suppress-notice' | 'suppress'

/**
 * Anchored time-window rate limiter: allows up to `limit` events per `windowMs`
 * starting from the first event in a burst, emits `'suppress-notice'` on `limit + 1`,
 * and `'suppress'` thereafter until `windowMs` elapses. Avoids calendar-minute boundary
 * double-bursts (`:59.9 -> :00.0`).
 */
export function createAnchoredRateLimiter(
  limit: number,
  windowMs: number,
  now: () => number = () => Date.now(),
): { take(): RateDecision } {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0
  const span = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 1
  let windowStart = -Infinity
  let count = 0
  return {
    take(): RateDecision {
      const ts = now()
      if (ts < windowStart || ts - windowStart >= span) {
        windowStart = ts
        count = 0
      }
      count++
      if (count <= max) return 'allow'
      if (count === max + 1) return 'suppress-notice'
      return 'suppress'
    },
  }
}

export interface DeliveryMessages {
  sessionLost: string
  timedOut: string
  stopped: string
  unknownReason: string
  unfinished: (reason: string) => string
}

export type DeliveryPlan =
  | { kind: 'quiet'; reactionNote?: string }
  | { kind: 'react'; reaction: string; reactionNote?: string }
  | { kind: 'silent'; reasonLabel: string; reactionNote?: string }
  | { kind: 'text'; text: string; reaction: string | null; reactionNote?: string }
  | { kind: 'cancelled'; cause: string; mark: 'stopped' | 'failed'; message: string; terminalSelfMarked: boolean }
  | { kind: 'failed'; message: string }

/**
 * Decide how a finished turn should be delivered to its conversation:
 * mute (`quiet`), react-only (`react`), drop silently (`silent`), post text (`text`),
 * report cancellation (`cancelled`), or report abnormal end (`failed`).
 */
export function planTurnDelivery(opts: {
  reason: { kind?: string; cause?: string } | undefined
  rawText: unknown
  sessionLost: boolean
  quiet: boolean
  isLocal: boolean
  reactions: readonly string[] | null
  anyUnicodeReactions?: boolean
  say: DeliveryMessages
}): DeliveryPlan {
  const ok = opts.reason?.kind === 'completed'
  let answer: ReturnType<typeof classifyAnswer> | null = null
  let reaction: string | null = null
  let reactionNote: string | undefined
  let text = typeof opts.rawText === 'string' ? opts.rawText : ''

  if (ok && typeof opts.rawText === 'string') {
    answer = classifyAnswer(opts.rawText, {
      quietTurn: opts.quiet,
      reactions: opts.reactions,
      canMute: !opts.isLocal,
      anyUnicode: opts.anyUnicodeReactions === true,
    })
    reaction = answer.reaction
    if (answer.named !== undefined && reaction === null) {
      reactionNote = `reaction ${answer.named}: ${answer.kind === 'quiet'
        ? 'dropped — the answer is [quiet]'
        : answer.kind === 'silent'
          ? 'not one it can put here, and a turn it was not named in says nothing'
          : 'not one it can put here — said as text'}`
    }
    text = answer.text
  }

  if (opts.sessionLost && !opts.quiet && answer?.kind === 'text' && text !== '') {
    text = `${opts.say.sessionLost}\n\n${text}`
  }

  if (answer?.kind === 'quiet') {
    return { kind: 'quiet', ...(reactionNote !== undefined ? { reactionNote } : {}) }
  }
  if (answer?.kind === 'react' && reaction !== null) {
    return { kind: 'react', reaction, ...(reactionNote !== undefined ? { reactionNote } : {}) }
  }
  if (opts.quiet && (ok ? answer?.kind !== 'text' : !(opts.reason?.kind === 'cancelled' && opts.reason.cause === 'user'))) {
    return {
      kind: 'silent',
      reasonLabel: ok ? 'no reply' : String(opts.reason?.kind ?? 'unknown'),
      ...(reactionNote !== undefined ? { reactionNote } : {}),
    }
  }
  if (ok && text !== '') {
    return { kind: 'text', text, reaction, ...(reactionNote !== undefined ? { reactionNote } : {}) }
  }
  if (opts.reason?.kind === 'cancelled') {
    const cause = String(opts.reason.cause ?? '-')
    return {
      kind: 'cancelled',
      cause,
      mark: opts.reason.cause === 'user' ? 'stopped' : 'failed',
      message: opts.reason.cause === 'timed out' ? opts.say.timedOut : opts.say.stopped,
      terminalSelfMarked: opts.isLocal && opts.reason.cause === 'user',
    }
  }
  return {
    kind: 'failed',
    message: opts.say.unfinished(opts.reason?.kind ?? opts.say.unknownReason),
  }
}
