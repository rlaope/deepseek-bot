/**
 * Token accounting per conversation, and what it is honest to report.
 *
 * The harness exposes tokens through the `tokenUsage` session projection — the complete
 * durable log's `uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens` and
 * `outputTokens`. Those totals grow for the life of a session, so this stores the last
 * snapshot per session and adds only the difference to the conversation's running total.
 * That makes the numbers survive a restart and keeps them per conversation rather than per
 * process.
 *
 * What it deliberately does not report is money. The pi-ai adapter says so itself: "The
 * harness never reads pi-ai's cost metadata — replay.ts zeroes it and no consumer reports
 * spend". A price table invented here would be a number nobody could check, so the summary
 * says tokens and says why.
 */
import { messages, type Messages } from './messages.js'

export interface TokenSnapshot {
  uncachedInputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
}

export interface ConversationTotals {
  /** The newest session this conversation ran in, so older snapshots can be dropped. */
  lastSessionId?: string
  turns: number
  uncached: number
  cached: number
  written: number
  output: number
  lastAt: number
}

/** The persisted shape: conversation totals plus the last snapshot seen per session. */
export interface UsageStore {
  conversations: Record<string, ConversationTotals>
  sessions: Record<string, TokenSnapshot>
}

export function emptyUsageStore(): UsageStore {
  return { conversations: {}, sessions: {} }
}

export interface UsageOptions {
  store: UsageStore
  now?: () => number
}

const fields = ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const

export function createUsageTracker(options: UsageOptions) {
  const store = options.store
  const now = options.now ?? (() => Date.now())

  function number(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  }

  return {
    /**
     * Record one turn's snapshot. The projection's numbers are cumulative for the session,
     * so only the growth is added. A session whose totals went *down* — compaction, or a
     * different log — is treated as a fresh baseline rather than a negative delta.
     */
    record(key: string, sessionId: string, snapshot: TokenSnapshot | null | undefined, turns = 1): void {
      if (snapshot === null || snapshot === undefined) return
      const previous = store.sessions[sessionId]
      const current: TokenSnapshot = {}
      for (const field of fields) current[field] = number(snapshot[field])
      const totals = store.conversations[key] ?? { turns: 0, uncached: 0, cached: 0, written: 0, output: 0, lastAt: 0 }
      const delta = (field: typeof fields[number]): number => {
        const next = number(current[field])
        const before = number(previous?.[field])
        return next >= before ? next - before : next
      }
      totals.turns += turns
      totals.uncached += delta('uncachedInputTokens')
      totals.cached += delta('cacheReadTokens')
      totals.written += delta('cacheWriteTokens')
      totals.output += delta('outputTokens')
      totals.lastAt = now()
      totals.lastSessionId = sessionId
      store.conversations[key] = totals
      store.sessions[sessionId] = current
    },

    totalsFor(key: string): ConversationTotals | null {
      return store.conversations[key] ?? null
    },

    /** Every conversation, summed. */
    overall(): { turns: number; uncached: number; cached: number; written: number; output: number; conversations: number } {
      const sum = { turns: 0, uncached: 0, cached: 0, written: 0, output: 0, conversations: 0 }
      for (const totals of Object.values(store.conversations)) {
        sum.turns += number(totals?.turns)
        sum.uncached += number(totals?.uncached)
        sum.cached += number(totals?.cached)
        sum.written += number(totals?.written)
        sum.output += number(totals?.output)
        sum.conversations++
      }
      return sum
    },

    /**
     * The reply. Cache-read is a share of input, because that is the number worth seeing:
     * it is what a stable prompt prefix buys.
     */
    summary(key: string, say: Messages = messages('en')): string {
      const mine = this.totalsFor(key)
      const all = this.overall()
      const line = (label: string, t: { turns: number; uncached: number; cached: number; output: number }): string => {
        const input = number(t.uncached) + number(t.cached)
        const share = input > 0 ? Math.min(100, Math.max(0, Math.round((number(t.cached) / input) * 100))) : 0
        return say.usageLine(label, number(t.turns), input.toLocaleString('en-US'), share, number(t.output).toLocaleString('en-US'))
      }
      const lines = [line(say.usageThis, mine ?? { turns: 0, uncached: 0, cached: 0, output: 0 })]
      if (all.conversations > 1) lines.push(line(say.usageAll(all.conversations), all))
      lines.push(say.usageNoPrice)
      return lines.join('\n')
    },

    /** Structured visual token & cache-efficiency dashboard for TUI `/stats`. */
    dashboard(currentKey: string, titles: Record<string, string> = {}): string {
      const clampPct = (pct: number) => (Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0)
      const bar = (pct: number) => {
        const filled = Math.round(clampPct(pct) / 20)
        return `${'▰'.repeat(filled)}${'▱'.repeat(5 - filled)}`
      }
      const sanitizeTitle = (raw: string): string => {
        const clean = raw
          .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
          .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
          .replace(/\[/g, '(')
          .replace(/\]/g, ')')
          .trim()
        return Array.from(clean).slice(0, 28).join('')
      }
      const all = this.overall()
      const allInput = all.uncached + all.cached
      const allShare = allInput > 0 ? clampPct(Math.round((all.cached / allInput) * 100)) : 0
      const mine = this.totalsFor(currentKey)
      const myTurns = number(mine?.turns)
      const myUncached = number(mine?.uncached)
      const myCached = number(mine?.cached)
      const myOutput = number(mine?.output)
      const myInput = myUncached + myCached
      const myShare = myInput > 0 ? clampPct(Math.round((myCached / myInput) * 100)) : 0
      const lines: string[] = [
        '[overall]',
        `turns: ${all.turns} across ${all.conversations} conversation(s)`,
        `input: ${allInput.toLocaleString('en-US')} tokens · cache hit ${allShare}% ${bar(allShare)}`,
        `output: ${all.output.toLocaleString('en-US')} tokens${all.written > 0 ? ` · cache write ${all.written.toLocaleString('en-US')}` : ''}`,
        '[this conversation]',
        `turns: ${myTurns} · input ${myInput.toLocaleString('en-US')} (cache ${myShare}%) · output ${myOutput.toLocaleString('en-US')}`,
      ]
      const ranked = Object.entries(store.conversations)
        .map(([k, t]) => {
          const turns = number(t?.turns)
          const total = number(t?.uncached) + number(t?.cached) + number(t?.output)
          return { key: k, turns, total }
        })
        .filter((r) => r.total > 0 || r.turns > 0)
        .sort((a, b) => b.total - a.total || b.turns - a.turns)
        .slice(0, 5)
      if (ranked.length > 0) {
        const peak = Math.max(1, ranked[0].total)
        lines.push('[top conversations]')
        ranked.forEach((r, i) => {
          const pct = clampPct(Math.round((r.total / peak) * 100))
          const rawLabel = Object.hasOwn(titles, r.key) && typeof titles[r.key] === 'string' && titles[r.key].trim() !== ''
            ? titles[r.key]
            : r.key
          const label = sanitizeTitle(rawLabel) || 'conversation'
          lines.push(`${i + 1}. [${label}] ${bar(pct)} ${r.turns} turn(s) · ${r.total.toLocaleString('en-US')} tok`)
        })
      }
      return lines.join('\n')
    },
  }
}
