/**
 * Memory inspection, targeted forgetting (`forget`), and optional dated-fact retention.
 *
 * Works across both semantic files inside the agent home (`USER.md`, `MEMORY.md`, `memory/*.md`)
 * via symlink-safe `writeInside` and episodic recall tombstones stored beside the recall index
 * under `$DSH_HOME/recall/`.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolvesInside, writeInside } from '../safeWrite.js'
import { recallTombstonePath, stem, words } from '../recallContext.js'

/** Normalize a fact line by removing leading bullet/date stamps and collapsing whitespace. */
const stripFactMeta = (line: string): string =>
  line.trim().replace(/^-\s*/, '').replace(/^\[?20\d{2}-\d{2}-\d{2}\]?\s*[-:]?\s*/, '').replace(/\s+/g, ' ').toLowerCase()

export interface MemoryFileReport {
  name: string
  exists: boolean
  chars: number
  budget: number | null
  overflow: number
  lines: number
}

export interface MemoryInspection {
  home: string
  core: MemoryFileReport[]
  notes: MemoryFileReport[]
  totalChars: number
  /** Duplicate bullet facts detected in the main facts file (`MEMORY.md`) after date-stamp normalization. */
  duplicateFacts: number
  /** Undated bullet lines in `MEMORY.md` (helpful when `memoryRetentionDays` or hygiene matters). */
  undatedFacts: number
}

export function inspectMemory(
  home: string,
  budgets: { personaFile?: string; userFile?: string; factsFile?: string; maxPersonaChars?: number; maxUserChars?: number; maxFactsChars?: number; maxAgentsChars?: number } = {},
): MemoryInspection {
  const specs: Array<[string, number]> = [
    [budgets.personaFile ?? 'SOUL.md', budgets.maxPersonaChars ?? 6000],
    ['AGENTS.md', budgets.maxAgentsChars ?? 12000],
    [budgets.userFile ?? 'USER.md', budgets.maxUserChars ?? 4000],
    [budgets.factsFile ?? 'MEMORY.md', budgets.maxFactsChars ?? 4000],
  ]
  const readReport = (rel: string, budget: number | null): MemoryFileReport => {
    const full = join(home, rel)
    if (!existsSync(full)) return { name: rel, exists: false, chars: 0, budget, overflow: 0, lines: 0 }
    try {
      if (!lstatSync(full).isFile() || !resolvesInside(home, full)) {
        return { name: rel, exists: false, chars: 0, budget, overflow: 0, lines: 0 }
      }
      const text = readFileSync(full, 'utf8')
      const chars = text.length
      const lines = text === '' ? 0 : text.split('\n').length
      return { name: rel, exists: true, chars, budget, overflow: budget !== null && chars > budget ? chars - budget : 0, lines }
    } catch {
      return { name: rel, exists: false, chars: 0, budget, overflow: 0, lines: 0 }
    }
  }
  const core = specs.map(([file, budget]) => readReport(file, budget))
  const notes: MemoryFileReport[] = []
  const notesDir = join(home, 'memory')
  if (existsSync(notesDir)) {
    try {
      for (const entry of readdirSync(notesDir).sort()) {
        if (!entry.endsWith('.md')) continue
        notes.push(readReport(join('memory', entry), null))
      }
    } catch { /* unreadable notes dir */ }
  }
  const totalChars = [...core, ...notes].reduce((sum, item) => sum + item.chars, 0)
  let duplicateFacts = 0
  let undatedFacts = 0
  const factsPath = join(home, budgets.factsFile ?? 'MEMORY.md')
  if (existsSync(factsPath)) {
    try {
      if (lstatSync(factsPath).isFile() && resolvesInside(home, factsPath)) {
        const factsText = readFileSync(factsPath, 'utf8')
        const seenFacts = new Set<string>()
        let inFence: { ch: '`' | '~'; len: number } | null = null
        for (const line of factsText.split('\n')) {
          const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
          if (fence !== null) {
            const ch = fence[1][0] as '`' | '~'
            const len = fence[1].length
            if (inFence === null) inFence = { ch, len }
            else if (inFence.ch === ch && len >= inFence.len && /^ {0,3}[`~]+[ \t]*$/.test(line)) inFence = null
            continue
          }
          if (inFence !== null) continue
          const s = line.trim()
          if (!/^[-*]\s+/.test(s)) continue
          if (!/\b20\d{2}-\d{2}-\d{2}\b/.test(s)) undatedFacts++
          const norm = stripFactMeta(s)
          if (norm.length >= 2) {
            if (seenFacts.has(norm)) duplicateFacts++
            else seenFacts.add(norm)
          }
        }
      }
    } catch { /* ignore */ }
  }
  return { home, core, notes, totalChars, duplicateFacts, undatedFacts }
}

export interface RememberResult {
  ok: boolean
  duplicate: boolean
  file: string
  line: string
  overBudget: boolean
  error?: string
}

/**
 * Pin a dated fact line into `MEMORY.md` (via symlink-safe `writeInside`), deduplicating against
 * existing lines (ignoring leading date stamps and whitespace) so repeated pins never bloat memory.
 */
export function rememberMemory(
  home: string,
  fact: string,
  opts: { factsFile?: string; maxFactsChars?: number; now?: number } = {},
): RememberResult {
  const file = opts.factsFile ?? 'MEMORY.md'
  const clean = fact.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400)
  if (clean.length < 2) {
    return { ok: false, duplicate: false, file, line: '', overBudget: false, error: 'fact must be at least 2 characters' }
  }
  const full = join(home, file)
  if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    return { ok: false, duplicate: false, file, line: '', overBudget: false, error: 'refusing to write symlink' }
  }
  let existing = ''
  if (existsSync(full)) {
    try {
      if (!lstatSync(full).isFile() || !resolvesInside(home, full)) {
        return { ok: false, duplicate: false, file, line: '', overBudget: false, error: 'facts file is not a regular file inside workspace' }
      }
      existing = readFileSync(full, 'utf8')
    } catch (e: any) {
      return { ok: false, duplicate: false, file, line: '', overBudget: false, error: String(e?.message ?? e) }
    }
  }
  const needle = stripFactMeta(clean)
  if (needle.length < 2) {
    return { ok: false, duplicate: false, file, line: '', overBudget: false, error: 'fact must contain at least 2 characters beyond a date stamp' }
  }
  for (const line of existing.split('\n')) {
    const s = line.trim()
    if (s === '' || s.startsWith('#') || s.startsWith('<!--')) continue
    if (stripFactMeta(line) === needle) {
      return { ok: true, duplicate: true, file, line: s, overBudget: existing.length > (opts.maxFactsChars ?? 4000) }
    }
  }
  const date = new Date(opts.now ?? Date.now()).toISOString().slice(0, 10)
  const entry = `- ${date} ${clean}`
  const base = existing.trim() === '' ? '# Memory\n' : existing.endsWith('\n') ? existing : `${existing}\n`
  const next = `${base}${entry}\n`
  try {
    writeInside(home, full, next)
    return { ok: true, duplicate: false, file, line: entry, overBudget: next.length > (opts.maxFactsChars ?? 4000) }
  } catch (e: any) {
    return { ok: false, duplicate: false, file, line: entry, overBudget: false, error: String(e?.message ?? e) }
  }
}

export interface CompactMemoryResult {
  ok: boolean
  file: string
  removedDuplicates: number
  removedExpired: number
  beforeChars: number
  afterChars: number
  error?: string
}

/**
 * Deduplicate repeated fact bullets in `MEMORY.md` (keeping the newest dated entry for each
 * normalized fact and preserving headings/comments/order) and optionally prune expired dated lines.
 */
export function compactMemory(
  home: string,
  opts: { factsFile?: string; retentionDays?: number; now?: number } = {},
): CompactMemoryResult {
  const file = opts.factsFile ?? 'MEMORY.md'
  const full = join(home, file)
  if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    return { ok: false, file, removedDuplicates: 0, removedExpired: 0, beforeChars: 0, afterChars: 0, error: 'refusing to write symlink' }
  }
  if (!existsSync(full)) {
    return { ok: true, file, removedDuplicates: 0, removedExpired: 0, beforeChars: 0, afterChars: 0 }
  }
  let before = ''
  try {
    if (!lstatSync(full).isFile() || !resolvesInside(home, full)) {
      return { ok: false, file, removedDuplicates: 0, removedExpired: 0, beforeChars: 0, afterChars: 0, error: 'facts file is not a regular file inside workspace' }
    }
    before = readFileSync(full, 'utf8')
  } catch (e: any) {
    return { ok: false, file, removedDuplicates: 0, removedExpired: 0, beforeChars: 0, afterChars: 0, error: String(e?.message ?? e) }
  }
  const beforeChars = before.length
  const leadingDateOf = (line: string): number => {
    const lead = /^[-*]\s+\[?(20\d{2}-\d{2}-\d{2})\]?\b/.exec(line.trim())
    if (lead !== null) {
      const parsed = Date.parse(`${lead[1]}T00:00:00Z`)
      if (Number.isFinite(parsed)) return parsed
    }
    const matches = line.match(/\b(20\d{2}-\d{2}-\d{2})\b/g)
    if (matches === null || matches.length === 0) return -1
    let max = -1
    for (const m of matches) {
      const parsed = Date.parse(`${m}T00:00:00Z`)
      if (Number.isFinite(parsed) && parsed > max) max = parsed
    }
    return max
  }

  const rawLines = before.split('\n')
  const trailingNewline = before.endsWith('\n')
  if (trailingNewline) rawLines.pop()

  // Classify each line while respecting fenced code blocks so code/dividers/tables are never touched.
  const isBullet: boolean[] = new Array(rawLines.length).fill(false)
  {
    let inFence: { ch: '`' | '~'; len: number } | null = null
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
      if (fence !== null) {
        const ch = fence[1][0] as '`' | '~'
        const len = fence[1].length
        if (inFence === null) inFence = { ch, len }
        else if (inFence.ch === ch && len >= inFence.len && /^ {0,3}[`~]+[ \t]*$/.test(line)) inFence = null
        continue
      }
      if (inFence !== null) continue
      if (/^[-*]\s+/.test(line.trim())) isBullet[i] = true
    }
  }

  // Optional retention pass scoped strictly to `file` BEFORE deduplication so an expired dated copy
  // never wins over an undated evergreen bullet with the same text.
  const expiredIdx = new Set<number>()
  let removedExpired = 0
  if (typeof opts.retentionDays === 'number' && Number.isFinite(opts.retentionDays) && opts.retentionDays > 0) {
    const cutoff = (opts.now ?? Date.now()) - opts.retentionDays * 86400_000
    const dateRe = /\b(20\d{2}-\d{2}-\d{2})\b/g
    for (let i = 0; i < rawLines.length; i++) {
      if (!isBullet[i]) continue
      const dates = [...rawLines[i].matchAll(dateRe)]
        .map((m) => Date.parse(`${m[1]}T00:00:00Z`))
        .filter((ms) => Number.isFinite(ms))
      if (dates.length > 0 && Math.max(...dates) < cutoff) {
        expiredIdx.add(i)
        removedExpired++
      }
    }
  }

  // Decide which surviving bullet index wins for each normalized fact key (newest stamp date wins, ties keep later line).
  const winner = new Map<string, { index: number; date: number }>()
  for (let i = 0; i < rawLines.length; i++) {
    if (!isBullet[i] || expiredIdx.has(i)) continue
    const s = rawLines[i].trim()
    const key = stripFactMeta(s)
    if (key.length < 2) continue
    const date = leadingDateOf(s)
    const prev = winner.get(key)
    if (prev === undefined || date >= prev.date) {
      winner.set(key, { index: i, date })
    }
  }

  let removedDuplicates = 0
  const kept: string[] = []
  for (let i = 0; i < rawLines.length; i++) {
    if (expiredIdx.has(i)) continue
    if (!isBullet[i]) {
      kept.push(rawLines[i])
      continue
    }
    const key = stripFactMeta(rawLines[i].trim())
    if (key.length < 2) {
      kept.push(rawLines[i])
      continue
    }
    const win = winner.get(key)
    if (win !== undefined && win.index !== i) {
      removedDuplicates++
      continue
    }
    kept.push(rawLines[i])
  }

  const next = kept.join('\n') + (trailingNewline ? '\n' : '')
  if (removedDuplicates > 0 || removedExpired > 0) {
    try {
      writeInside(home, full, next)
    } catch (e: any) {
      return { ok: false, file, removedDuplicates: 0, removedExpired: 0, beforeChars, afterChars: beforeChars, error: String(e?.message ?? e) }
    }
  }

  return { ok: true, file, removedDuplicates, removedExpired, beforeChars, afterChars: next.length }
}

export interface NoteHit {
  file: string
  line: string
  score: number
}

/**
 * Search mutable semantic memory files (`USER.md`, `MEMORY.md`, `memory/*.md`) for matching fact
 * lines so `/recall <query>` surfaces both pinned notes and episodic past sessions together.
 */
export function searchNotes(
  home: string,
  query: string,
  opts: { limit?: number; userFile?: string; factsFile?: string } = {},
): NoteHit[] {
  const terms = [...new Set(words(query).map(stem))]
  if (terms.length === 0) return []
  const targets: string[] = [opts.userFile ?? 'USER.md', opts.factsFile ?? 'MEMORY.md']
  const notesDir = join(home, 'memory')
  if (existsSync(notesDir)) {
    try {
      for (const entry of readdirSync(notesDir).sort()) {
        if (entry.endsWith('.md')) targets.push(join('memory', entry))
      }
    } catch { /* ignore */ }
  }
  const hits: NoteHit[] = []
  const needle = query.trim().toLowerCase()
  for (const rel of targets) {
    const full = join(home, rel)
    if (!existsSync(full)) continue
    try {
      if (!lstatSync(full).isFile() || !resolvesInside(home, full)) continue
      const text = readFileSync(full, 'utf8')
      for (const raw of text.split('\n')) {
        const s = raw.trim()
        if (s === '' || s.startsWith('#') || s.startsWith('<!--')) continue
        const low = s.toLowerCase()
        const matched = terms.filter((w) => low.includes(w)).length
        if (matched === 0) continue
        const phraseBonus = needle.length >= 3 && low.includes(needle) ? 0.5 : 0
        hits.push({ file: rel, line: s.replace(/^-\s*/, '').slice(0, 220), score: matched + phraseBonus })
      }
    } catch { /* skip unreadable note */ }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, opts.limit ?? 5))
}

export interface ForgetResult {
  query: string
  filesTouched: string[]
  linesRemoved: number
  recallMasked: boolean
}

/**
 * Remove matching fact lines from `USER.md`, `MEMORY.md`, and `memory/*.md` (preserving headings
 * and comments) and write a recall tombstone so past session passages matching `query` are excluded
 * from future recall injections.
 */
export function forgetMemory(
  home: string,
  indexPath: string,
  query: string,
  opts: { channel?: string | null; userFile?: string; factsFile?: string } = {},
): ForgetResult {
  const trimmed = query.trim()
  if (trimmed.length < 2) return { query: trimmed, filesTouched: [], linesRemoved: 0, recallMasked: false }
  const needle = trimmed.toLowerCase()
  const targets: string[] = [opts.userFile ?? 'USER.md', opts.factsFile ?? 'MEMORY.md']
  const notesDir = join(home, 'memory')
  if (existsSync(notesDir)) {
    try {
      for (const entry of readdirSync(notesDir).sort()) {
        if (entry.endsWith('.md')) targets.push(join('memory', entry))
      }
    } catch { /* ignore */ }
  }

  const filesTouched: string[] = []
  let linesRemoved = 0
  for (const rel of targets) {
    const full = join(home, rel)
    if (!existsSync(full)) continue
    try { if (!lstatSync(full).isFile() || !resolvesInside(home, full)) continue } catch { continue }
    let original: string
    try { original = readFileSync(full, 'utf8') } catch { continue }
    const lines = original.split('\n')
    const kept: string[] = []
    let removedHere = 0
    for (const line of lines) {
      const s = line.trim()
      const isStructural = s === '' || s.startsWith('#') || s.startsWith('<!--')
      if (!isStructural && line.toLowerCase().includes(needle)) {
        removedHere++
        continue
      }
      kept.push(line)
    }
    if (removedHere > 0) {
      const next = kept.join('\n').replace(/\n{3,}/g, '\n\n')
      try {
        writeInside(home, full, next)
        filesTouched.push(rel)
        linesRemoved += removedHere
      } catch { /* refused by safeWrite */ }
    }
  }

  let recallMasked = false
  try {
    const tombstoneFile = recallTombstonePath(indexPath)
    mkdirSync(dirname(tombstoneFile), { recursive: true })
    appendFileSync(tombstoneFile, `${JSON.stringify({ ts: Date.now(), query: trimmed, channel: opts.channel ?? null })}\n`)
    recallMasked = true
  } catch { /* best effort */ }

  return { query: trimmed, filesTouched, linesRemoved, recallMasked }
}

/**
 * Remove dated fact lines (`YYYY-MM-DD`) older than `retentionDays` from mutable memory files.
 * Undated lines, headings, and comments are never removed.
 */
export function pruneExpiredNotes(
  home: string,
  retentionDays: number,
  opts: { now?: number; userFile?: string; factsFile?: string } = {},
): { filesTouched: string[]; linesRemoved: number } {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return { filesTouched: [], linesRemoved: 0 }
  const cutoff = (opts.now ?? Date.now()) - retentionDays * 86400_000
  const targets: string[] = [opts.userFile ?? 'USER.md', opts.factsFile ?? 'MEMORY.md']
  const notesDir = join(home, 'memory')
  if (existsSync(notesDir)) {
    try {
      for (const entry of readdirSync(notesDir).sort()) {
        if (entry.endsWith('.md')) targets.push(join('memory', entry))
      }
    } catch { /* ignore */ }
  }
  const filesTouched: string[] = []
  let linesRemoved = 0
  const dateRe = /\b(20\d{2}-\d{2}-\d{2})\b/g
  for (const rel of targets) {
    const full = join(home, rel)
    if (!existsSync(full)) continue
    try { if (!lstatSync(full).isFile() || !resolvesInside(home, full)) continue } catch { continue }
    let original: string
    try { original = readFileSync(full, 'utf8') } catch { continue }
    const lines = original.split('\n')
    const kept: string[] = []
    let removedHere = 0
    for (const line of lines) {
      const s = line.trim()
      if (s === '' || s.startsWith('#') || s.startsWith('<!--')) { kept.push(line); continue }
      const dates = [...line.matchAll(dateRe)]
        .map((m) => Date.parse(`${m[1]}T00:00:00Z`))
        .filter((ms) => Number.isFinite(ms))
      if (dates.length > 0 && Math.max(...dates) < cutoff) {
        removedHere++
        continue
      }
      kept.push(line)
    }
    if (removedHere > 0) {
      const next = kept.join('\n').replace(/\n{3,}/g, '\n\n')
      try {
        writeInside(home, full, next)
        filesTouched.push(rel)
        linesRemoved += removedHere
      } catch { /* refused by safeWrite */ }
    }
  }
  return { filesTouched, linesRemoved }
}
