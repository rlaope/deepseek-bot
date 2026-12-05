/**
 * What the past implies, not just what it said.
 *
 * Recall used to end where a search ends: the agent ran the index CLI with bash and read raw
 * passages, so a question about last week produced a dump and left the model to be clever about
 * it. This ranks passages in-process — the same word-overlap ranking `recall/deepbot-recall.ts`
 * uses, which `test/recall.test.ts` pins — and asks for the implication instead of the passages.
 *
 * The implication is written by the model, not guessed here: only a model reads intent. What this
 * decides is which few passages are worth showing.
 *
 * Range and cost. Ranking is lexical, so a question whose words do not appear in a passage will
 * not find it; the block says so rather than implying semantic search. The adapter widens it with words a model
 * relates to the question (synonyms, the other language's words), counted for half. It is injected into the
 * *dynamic* part of the prompt and never into the standing block, whose digest gates it for prompt
 * cache safety — a per-turn block there would invalidate the cache on every turn.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Sibling tombstone ledger where forgotten queries/phrases are recorded so recall skips matching rows. */
export function recallTombstonePath(indexPath: string): string {
  return join(dirname(indexPath), 'recall-forgotten.jsonl')
}

interface Tombstone { query: string; channel?: string | null }
interface PreparedRow {
  row: RecallRow
  lower: string
  flatText: string
  tokens: Set<string>
  entities: Set<string>
  charLen: number
  tsMs: number
}

/**
 * Extract high-signal technical/project entities (`#123`, `PR-42`, `snake_case`, `kebab-case`,
 * `@handle`, backticked symbols) so lexical recall gets exact entity boosts without a vector DB.
 */
export function extractEntities(text: string): string[] {
  const out = new Set<string>()
  const re = /(?<![A-Za-z0-9_.-])(?:#\d{1,7}\b|@[a-zA-Z0-9_-]{2,32}\b)|\b[A-Z]{2,10}-\d{1,6}\b|`([^`\n]{2,48})`|\b[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+\b|\b[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+){2,}\b|\b(?=[a-zA-Z0-9-]*\d)[a-zA-Z][a-zA-Z0-9]*-[a-zA-Z0-9]+\b/g
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[0]).trim().toLowerCase()
    if (raw.length >= 2 && raw.length <= 48 && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) out.add(raw)
  }
  return [...out]
}
const rowCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; ino: number; rows: PreparedRow[] }>()
const tombstoneCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; ino: number; items: Tombstone[] }>()

/** Clear the in-memory recall caches (useful for tests or forced reloads). */
export function clearRecallCache(): void {
  rowCache.clear()
  tombstoneCache.clear()
}

function normalizeTsMs(ts: unknown): number {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? n * 1000 : n
}

const EMPTY_ROWS: PreparedRow[] = []
const EMPTY_TOMBSTONES: Tombstone[] = []

function loadRowsCached(indexPath: string): PreparedRow[] {
  if (!existsSync(indexPath)) { rowCache.delete(indexPath); return EMPTY_ROWS }
  let st
  try { st = statSync(indexPath) } catch { rowCache.delete(indexPath); return EMPTY_ROWS }
  const hit = rowCache.get(indexPath)
  if (hit !== undefined && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs && hit.size === st.size && hit.ino === st.ino) return hit.rows
  const rows: PreparedRow[] = []
  let text: string
  try { text = readFileSync(indexPath, 'utf8') } catch { rowCache.delete(indexPath); return EMPTY_ROWS }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const row = JSON.parse(line) as RecallRow
      if (typeof row.text === 'string' && row.text.trim() !== '') {
        const lower = row.text.toLowerCase()
        rows.push({
          row,
          lower,
          flatText: flat(row.text),
          tokens: new Set(words(row.text)),
          entities: new Set(extractEntities(row.text)),
          charLen: row.text.length,
          tsMs: normalizeTsMs(row.ts),
        })
      }
    } catch { /* one unreadable line is not a reason to lose the rest */ }
  }
  if (rowCache.size > 32) rowCache.clear()
  rowCache.set(indexPath, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, rows })
  return rows
}

/** Lightweight counts of indexed rows and active tombstones for `/memory` diagnostics. */
export function recallStats(indexPath: string): { rows: number; tombstones: number } {
  return {
    rows: loadRowsCached(indexPath).length,
    tombstones: loadTombstonesCached(indexPath).length,
  }
}

/** Near-duplicate check: fuzzy Jaccard >= 0.85 for 4+ token passages; exact normalized text for shorter ones
 * so short distinctions like "stage 1" vs "stage 2" or "승인 O" vs "승인 X" are never collapsed. */
function isNearDuplicate(a: { tokens: Set<string>; flatText: string }, b: { tokens: Set<string>; flatText: string }): boolean {
  if (a.flatText === b.flatText) return true
  if (Math.min(a.tokens.size, b.tokens.size) < 4) return false
  const [small, big] = a.tokens.size <= b.tokens.size ? [a.tokens, b.tokens] : [b.tokens, a.tokens]
  let inter = 0
  for (const w of small) if (big.has(w)) inter++
  return inter / (a.tokens.size + b.tokens.size - inter) >= 0.85
}

function loadTombstonesCached(indexPath: string): Tombstone[] {
  const path = recallTombstonePath(indexPath)
  if (!existsSync(path)) { tombstoneCache.delete(path); return EMPTY_TOMBSTONES }
  let st
  try { st = statSync(path) } catch { tombstoneCache.delete(path); return EMPTY_TOMBSTONES }
  const hit = tombstoneCache.get(path)
  if (hit !== undefined && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs && hit.size === st.size && hit.ino === st.ino) return hit.items
  const items: Tombstone[] = []
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { tombstoneCache.delete(path); return EMPTY_TOMBSTONES }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const entry = JSON.parse(line)
      if (typeof entry?.query === 'string' && entry.query.trim().length >= 2) {
        items.push({ query: entry.query.trim().toLowerCase(), channel: entry.channel ?? null })
      }
    } catch { /* skip broken tombstone line */ }
  }
  if (tombstoneCache.size > 32) tombstoneCache.clear()
  tombstoneCache.set(path, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, items })
  return items
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const asciiTriggerCache = new Map<string, RegExp>()
const KO_BEFORE_RE = /(?:^|[,.!?]\s*)전에(?=$|[\s,.!?가-힣])|(?:^|[\s,.!?])(?:그|이|저|좀|방금|며칠|몇\s*일|얼마|조금|아까|한참|오래|일주일|\d+\s*(?:분|시간|일|주|달|개월|년))\s*전에(?=$|[\s,.!?가-힣])|예전에/u

/**
 * Language-aware trigger matching:
 *   - Pure ASCII triggers match on ASCII identifier boundaries so "against", "last_error", or
 *     "before-hook" do not false-trigger "again", "last", or "before".
 *   - Korean "전에" matches only at clause start or with a past-deictic prefix ("그 전에", "예전에",
 *     "며칠 전에", "얼마 전에", "조금 전에", "3일 전에") so "<noun> 전에" (e.g. "배포 전에") does not
 *     false-trigger while mixed sentences ("배포 전에 ... 얼마 전에 ...") still match.
 */
function matchesTrigger(lower: string, trigger: string): boolean {
  const t = trigger.toLowerCase()
  if (/^[a-z0-9_-]+$/.test(t)) {
    let re = asciiTriggerCache.get(t)
    if (re === undefined) {
      re = new RegExp(`(?<![a-z0-9_-])${escapeRe(t)}(?![a-z0-9_-])`, 'i')
      if (asciiTriggerCache.size > 256) asciiTriggerCache.clear()
      asciiTriggerCache.set(t, re)
    }
    return re.test(lower)
  }
  if (t === '전에') {
    return KO_BEFORE_RE.test(lower)
  }
  return lower.includes(t)
}

/**
 * Where a home's recall index lives: under the harness's home, outside the agent's. In the agent's
 * home the agent could read every channel's history with its own tools — the channel filter below
 * only governs what is injected — and an unconfined indexer wrote where the agent could plant links.
 * The sandbox runner and the tools' read scope both deny this directory.
 */
export function recallIndexPath(home: string, dshHome: string = process.env.DSH_HOME ?? join(homedir(), '.dsh')): string {
  const full = resolve(home)
  // The flattened path is for a person reading the directory; the hash keeps apart homes that flatten
  // alike (/a/b-c and /a/b/c, "dsh agent" and "dsh-agent"), which shared one index.
  const id = `${full.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')}-${createHash('sha256').update(full).digest('hex').slice(0, 8)}`
  return join(dshHome, 'recall', id, 'recall-index.jsonl')
}

export interface RecallRow {
  ts?: number
  role?: string
  sessionId?: string
  /** The channel the session belonged to, as the indexer read it from the adapter's block. */
  channel?: string
  text?: string
}

export interface RecallOptions {
  /** The JSONL index, `recallIndexPath(home)`. */
  indexPath: string
  /** How many passages to show. */
  topN?: number
  /** Character budget for the whole block. */
  maxChars?: number
  /** Only look when the message points at the past; empty means always. */
  triggerWords?: readonly string[]
  /**
   * Only passages from this channel. Ranking used every row in the home, so a word in common was
   * enough to put a DM into a public channel's answer. A row with no channel is left out too. Null
   * or absent means no restriction: a turn with no conversation, such as a scenario.
   */
  channel?: string | null
  /** The channel of a session the adapter still maps, for a row the indexer could not place. */
  sessionChannel?: (sessionId: string) => string | null
  /** The session being answered: its own turns are already in its context. */
  sessionId?: string | null
  now?: () => number
}

export const DEFAULT_TRIGGER_WORDS = [
  '지난', '저번', '전에', '아까', '그때', '이전', '예전', '어제', '지난번', '기억',
  '上次', '之前', '以前', '刚才', '那时', '昨天', '记得', '回忆',
  'last', 'earlier', 'before', 'previous', 'remember', 'recall', 'again',
]

/** Words worth matching on: one-character particles match everything. */
export function words(text: string): string[] {
  const out: string[] = []
  for (const word of text.toLowerCase().split(/[^0-9a-z가-힣\u3400-\u9fff]+/u)) {
    // Chinese is written without spaces, so a run of Han characters stands for its overlapping
    // pairs: "回滚窗口" matches a passage that says "回滚" as well as one that says "窗口".
    for (const part of word.split(/([\u3400-\u9fff]+)/u)) {
      if (/^[\u3400-\u9fff]+$/u.test(part)) {
        for (let i = 0; i + 2 <= part.length; i++) out.push(part.slice(i, i + 2))
      } else if (part.length > 1) out.push(part)
    }
  }
  return out
}

/** Each run of Han characters in `text`, as its overlapping pairs in order. */
export function hanRuns(text: string): string[][] {
  return (text.toLowerCase().match(/[\u3400-\u9fff]{2,}/gu) ?? []).map((run) => Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)))
}
const isHanPair = (w: string) => /^[\u3400-\u9fff]{2}$/u.test(w)
/** Text as a phrase is matched: lower case, anything but letters and digits one space. */
const flat = (text: string) => text.toLowerCase().replace(/[^0-9a-z가-힣\u3400-\u9fff]+/gu, ' ').trim()

// Korean particles, longest first. A query word carries its particle ("롤백을") and a passage may not
// ("롤백"), so the query side is stripped; matching is by substring, so the passage side need not be.
const PARTICLES = ['으로부터', '에서부터', '이라고', '에게서', '한테서', '라고', '으로', '에서', '에게', '한테', '까지',
  '부터', '처럼', '보다', '이나', '이랑', '하고', '은', '는', '이', '가', '을', '를', '에', '의', '로', '와', '과', '도', '만', '랑']

/** A query word without its trailing particle, when what is left is still a word. */
export function stem(word: string): string {
  if (!/[가-힣]$/u.test(word)) return word
  for (const particle of PARTICLES) {
    if (word.endsWith(particle) && word.length - particle.length >= 2) return word.slice(0, -particle.length)
  }
  return word
}

export function createRecallContext(options: RecallOptions) {
  const topN = options.topN ?? 4
  const maxChars = options.maxChars ?? 1200
  const triggers = options.triggerWords ?? DEFAULT_TRIGGER_WORDS

  function load(): PreparedRow[] {
    return loadRowsCached(options.indexPath)
  }

  /** The rows this conversation may recall: its channel's, not its own session's, and not forgotten (memoized while backing files are unchanged). */
  let cachedRowsRef: PreparedRow[] | null = null
  let cachedTombstonesRef: Tombstone[] | null = null
  let cachedCandidates: PreparedRow[] | null = null
  function candidates(): PreparedRow[] {
    const allRows = load()
    const rawTombstones = loadTombstonesCached(options.indexPath)
    if (cachedCandidates !== null && allRows === cachedRowsRef && rawTombstones === cachedTombstonesRef) {
      return cachedCandidates
    }
    const channel = options.channel ?? null
    const own = options.sessionId ?? null
    const tombstones = rawTombstones
      .filter((t) => t.channel === null || channel === null || t.channel === channel)
    cachedRowsRef = allRows
    cachedTombstonesRef = rawTombstones
    cachedCandidates = allRows
      .filter(({ row }) => channel === null
        // The adapter's mapping first: a row's own channel was read from text, the mapping was not.
        || ((row.sessionId !== undefined ? options.sessionChannel?.(row.sessionId) : null) ?? row.channel ?? null) === channel)
      .filter(({ row }) => own === null || row.sessionId !== own)
      .filter(({ lower }) => tombstones.length === 0 || !tombstones.some((t) => lower.includes(t.query)))
    return cachedCandidates
  }

  /** Gentle BM25-lite length factor + recency boost (kept mild so stronger lexical matches always lead). */
  function weightOf(entry: PreparedRow, avgLen: number, nowMs: number): number {
    const lenFactor = 1 / (0.85 + 0.15 * Math.min(4, entry.charLen / Math.max(40, avgLen)))
    if (entry.tsMs <= 0 || nowMs <= 0) return lenFactor
    const ageDays = Math.max(0, (nowMs - entry.tsMs) / 86400_000)
    const recency = 1 + 0.08 * Math.exp(-ageDays / 30)
    return lenFactor * recency
  }

  function format(ts: unknown): string {
    const n = Number(ts)
    if (!Number.isFinite(n) || n <= 0) return ''
    const date = new Date(n < 1e12 ? n * 1000 : n)
    return Number.isNaN(date.getTime()) ? '' : `${date.toISOString().slice(0, 10)} `
  }

  return {
    /** True when the message points at the past, or when no trigger words are configured. */
    triggered(prompt: string): boolean {
      if (triggers.length === 0) return true
      const lower = prompt.toLowerCase()
      return triggers.some((word) => matchesTrigger(lower, word))
    },

    /** Direct ranked search over this conversation's recall candidates (used by TUI `/recall`). */
    search(query: string, limit = 8): Array<{ ts: string; role: string; text: string; score: number }> {
      try {
        const terms = [...new Set(words(query).map(stem))]
        const queryEntities = extractEntities(query)
        if (terms.length === 0 && queryEntities.length === 0) return []
        const rows = candidates()
        if (rows.length === 0) return []
        const avgLen = rows.reduce((sum, r) => sum + r.charLen, 0) / rows.length
        const nowMs = (options.now ?? Date.now)()
        const df = new Map(terms.map((w) => [w, rows.reduce((n, r) => n + (r.lower.includes(w) ? 1 : 0), 0)]))
        const idf = (w: string) => Math.log(1 + rows.length / Math.max(1, df.get(w) ?? 0))
        const rawWords = words(query)
        const flatPhrase = rawWords.length >= 2 ? flat(query) : ''
        const stemmedPhrase = rawWords.length >= 2 ? rawWords.map(stem).join(' ') : ''
        const ranked = rows
          .map((entry) => {
            const matched = terms.filter((w) => entry.lower.includes(w))
            const entityHits = queryEntities.filter((e) => entry.entities.has(e)).length
            if (matched.length === 0 && entityHits === 0) return { entry, score: 0 }
            let base = matched.reduce((n, w) => n + idf(w), 0) + entityHits * 1.2
            if (flatPhrase !== '' && (entry.flatText.includes(flatPhrase) || (stemmedPhrase !== '' && entry.flatText.includes(stemmedPhrase)))) {
              base += 1.5
            }
            return { entry, score: base * weightOf(entry, avgLen, nowMs) }
          })
          .filter((hit) => hit.score > 0)
          .sort((a, b) => b.score - a.score || b.entry.tsMs - a.entry.tsMs)
        const picked: typeof ranked = []
        const cap = Math.max(1, limit)
        for (const hit of ranked) {
          if (picked.length >= cap) break
          if (picked.some((p) => isNearDuplicate(p.entry, hit.entry))) continue
          picked.push(hit)
        }
        return picked.map(({ entry, score }) => ({
          ts: format(entry.row.ts).trim(),
          role: String(entry.row.role ?? 'unknown'),
          text: String(entry.row.text).replace(/\s+/g, ' ').trim().slice(0, 240),
          score: Math.round(score * 100) / 100,
        }))
      } catch { return [] }
    },

    /** Whether there is anything this conversation could recall: asking the model for related words is not free. */
    hasRows(): boolean {
      try { return candidates().length > 0 } catch { return false }
    },

    /** This conversation's latest passages, newest first: what the model is asked to choose from. */
    recent(limit: number): RecallRow[] {
      try { return [...candidates()].sort((a, b) => b.tsMs - a.tsMs).slice(0, Math.max(0, limit)).map((e) => e.row) } catch { return [] }
    },

    /**
     * The block to inject, or '' when there is nothing to say. Never throws: a recall that fails
     * must not cost a turn.
     */
    block(prompt: string, related: readonly string[] = [], chosen: readonly RecallRow[] = []): string {
      try {
        const query = [...new Set(words(prompt).map(stem))]
        const queryEntities = extractEntities(prompt)
        // The model's related words: each line matched whole (a phrase split into its words brought in "the" and
        // "back"), a single word by its stem; never a number, one character (it is inside every word that has it), a
        // Latin word of two letters, or a line of more than three words, which is a sentence, not a term.
        const extra = [...new Set(related.filter((line) => flat(line).split(' ').length <= 3).map((line) => {
          const ws = words(line)
          return ws.length === 1 ? stem(ws[0]) : flat(line)
        }))].filter((w) => w.length >= 2 && !query.includes(w) && !/^\d+$/.test(w) && !/^[0-9a-z]{1,2}$/.test(w))
        if (query.length === 0 && extra.length === 0 && queryEntities.length === 0 && chosen.length === 0) return ''
        const runs = hanRuns(prompt)
        const rows = candidates()
        if (rows.length === 0) return ''
        const avgLen = rows.reduce((sum, r) => sum + r.charLen, 0) / rows.length
        const nowMs = (options.now ?? Date.now)()
        // Inverse document frequency: check precomputed token Set first in O(1) before substring fallback.
        const hasWord = (r: PreparedRow, w: string) => r.tokens.has(w) || r.lower.includes(w)
        const df = new Map(query.map((w) => [w, rows.reduce((n, r) => n + (hasWord(r, w) ? 1 : 0), 0)]))
        const entityDf = new Map(queryEntities.map((e) => [e, rows.reduce((n, r) => n + (r.entities.has(e) ? 1 : 0), 0)]))
        for (const w of extra) df.set(w, rows.reduce((n, r) => n + (r.flatText.includes(w) ? 1 : 0), 0))
        const idf = (w: string) => Math.log(1 + rows.length / Math.max(1, df.get(w) ?? 0))
        // A word few passages share; two of them in one passage is very likely the same subject.
        const rare = Math.max(2, Math.ceil(rows.length * 0.02))
        // A related word many passages share widens the search to all of them: only a rare one is kept.
        const widening = extra.filter((w) => (df.get(w) ?? 0) <= rare)
        const ranked = rows
          .map((entry) => {
            const matched = query.filter((w) => hasWord(entry, w))
            const here = new Set(matched)
            const isRare = (w: string) => (df.get(w) ?? 0) <= rare
            // A Chinese word is one word. Its pairs all match a passage that has it, and one rare word counted as
            // several and was recalled unprompted. So a span of pairs the passage has side by side counts once,
            // if it holds a rare pair not counted already (a word said twice is one); a common pair inside does
            // not split it; and a span with four rare pairs or more is taken for two words (its common pairs do not
            // make it long). One word of five characters or more is taken for two as well: without word
            // segmentation it cannot be told from a phrase.
            let spans = 0
            const counted = new Set<string>()
            for (const run of runs) {
              let span: string[] = []
              const close = () => {
                if (span.some((p) => isRare(p) && !counted.has(p))) { spans += span.filter(isRare).length >= 4 ? 2 : 1; for (const p of span) counted.add(p) }
                span = []
              }
              for (const pair of run) { if (here.has(pair)) span.push(pair); else close() }
              close()
            }
            const matchedRare = new Set(matched.filter((w) => !isHanPair(w) && isRare(w)))
            const others = matchedRare.size
            const matchedEntities = queryEntities.filter((e) => entry.entities.has(e))
            const extraEntityDistinctive = matchedEntities.filter((e) => (entityDf.get(e) ?? 0) <= rare && !words(e).map(stem).some((w) => matchedRare.has(w))).length
            // Only the best related word counts, and for half: three of them must not outweigh one of the person's own.
            const widened = widening.filter((w) => entry.flatText.includes(w)).reduce((best, w) => Math.max(best, idf(w) / 2), 0)
            const rawScore = matched.reduce((n, w) => n + idf(w), 0) + widened + matchedEntities.length * 1.2
            return {
              row: entry.row,
              tokens: entry.tokens,
              flatText: entry.flatText,
              score: rawScore > 0 ? rawScore * weightOf(entry, avgLen, nowMs) : 0,
              distinctive: others + spans + extraEntityDistinctive,
              widened: widened > 0,
              tsMs: entry.tsMs,
            }
          })
          .filter((hit) => hit.score > 0)
          .sort((a, b) => b.score - a.score || b.tsMs - a.tsMs)
        // What the model chose comes first: it read the passages, where the ranking only counted shared words. A
        // passage both chosen and matched is shown once; near-duplicate ranked rows are deduplicated so topN stays diverse.
        const same = (a: RecallRow, b: RecallRow) => a.sessionId === b.sessionId && a.ts === b.ts && a.text === b.text
        // Never every place: the passage that shares the most words keeps one (a model that chose the four newest
        // pushed out the one the words had found).
        const picked = chosen.filter((row, i) => chosen.findIndex((other) => same(other, row)) === i).slice(0, ranked.length > 0 ? Math.max(0, topN - 1) : topN)
        const shown: Array<{ row: RecallRow; tokens: Set<string>; flatText: string }> = picked.map((row) => ({
          row,
          tokens: new Set(words(String(row.text ?? ''))),
          flatText: flat(String(row.text ?? '')),
        }))
        for (const hit of ranked) {
          if (shown.length >= topN) break
          if (shown.some((s) => same(s.row, hit.row) || isNearDuplicate(s, hit))) continue
          shown.push({ row: hit.row, tokens: hit.tokens, flatText: hit.flatText })
        }
        if (shown.length === 0) return ''
        // Unprompted — no word pointing at the past — only a strong match is worth the interruption.
        // It used to need a trigger word, so "did anyone say X?" found nothing. (The model chooses only for a message
        // that points at the past.)
        if (!this.triggered(prompt) && (ranked[0]?.distinctive ?? 0) < 2) return ''

        const lines = shown.map(({ row }) => {
          const text = String(row.text).replace(/\s+/g, ' ').trim().slice(0, 240)
          return `- ${format(row.ts)}${row.role ?? 'unknown'}: ${text}`
        })
        const body = [
          '[earlier conversations, and what they imply]',
          ...(picked.length > 0 ? [
            'Passages from past sessions: first those the model chose from the latest as about this message, then those',
            'that share words with it. Older passages are matched by words only, so one put in other words can be missed.',
          ] : [
            ranked.some((hit) => hit.widened)
              ? 'Passages from past sessions that share words with this message or words related to it — matched by words, so'
              : 'Passages from past sessions that share words with this message — matched lexically, so',
            'this is not a semantic search and may miss a differently-worded question.',
          ]),
          ...lines,
          'Use them to decide the next step, and say the step. Do not summarise the passages back.',
        ].join('\n')
        return body.length > maxChars ? `${body.slice(0, maxChars)}\n…` : body
      } catch {
        return ''
      }
    },
  }
}
