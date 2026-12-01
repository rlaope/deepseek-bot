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
import { extractEntities, recallTombstonePath, stem, words } from '../recallContext.js'

/** Extract trailing `(ch:<id>)` channel provenance from a memory bullet, or null if untagged. */
export function channelTagOf(line: string): string | null {
  const m = /\s*\(ch:([A-Za-z0-9._:/-]+)\)\s*$/i.exec(line.trim())
  return m === null ? null : m[1]
}

/** Normalize a fact line by removing leading bullet/date stamps, trailing provenance tags, and collapsing whitespace. */
const stripFactMeta = (line: string): string =>
  line.trim()
    .replace(/^[-*]\s*/, '')
    .replace(/^\[?20\d{2}-\d{2}-\d{2}\]?\s*[-:]?\s*/, '')
    .replace(/\s*\(ch:[A-Za-z0-9._:/-]+\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()

/** Extract a short explicit topic key prefix (`topic: value`), e.g. `db:`, `배포:`, or `部署:`, or null if none. */
export function topicKeyOf(factBody: string): string | null {
  const m = /^([A-Za-z0-9가-힣\u3400-\u9fff_\- /]{2,32})\s*[:：]\s+\S/.exec(factBody.trim())
  if (m === null) return null
  const key = m[1].trim().toLowerCase()
  if (key === 'http' || key === 'https' || key === 'note' || key === 'todo' || /^\d{4}-\d{2}-\d{2}$/.test(key)) return null
  return key
}

function bodyAfterTopic(normFact: string): string {
  const idx = normFact.search(/[:：]/)
  return idx >= 0 ? normFact.slice(idx + 1).trim() : normFact
}

/** Jaccard token similarity on stemmed words (used for non-destructive fact supersession). */
function factJaccard(a: string, b: string, minTokens = 4): { jaccard: number; shared: number } {
  const sa = new Set(words(a).map(stem))
  const sb = new Set(words(b).map(stem))
  if (sa.size < minTokens || sb.size < minTokens) return { jaccard: 0, shared: 0 }
  let inter = 0
  for (const w of sa) if (sb.has(w)) inter++
  return { jaccard: inter / (sa.size + sb.size - inter), shared: inter }
}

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
  /** Previous line archived to `memory/archive-superseded.md` when this fact updated an earlier one. */
  superseded?: string
  error?: string
}

/**
 * Pin a dated fact line into `MEMORY.md` (via symlink-safe `writeInside`), deduplicating against
 * existing lines and optionally superseding contradictory/updated facts (archiving the old line
 * non-destructively to `memory/archive-superseded.md` with a `[superseded YYYY-MM-DD]` marker).
 */
export function rememberMemory(
  home: string,
  fact: string,
  opts: { factsFile?: string; maxFactsChars?: number; now?: number; channel?: string; supersede?: boolean } = {},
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
  const existingLines = existing === '' ? [] : existing.split('\n')
  const newTopic = topicKeyOf(needle)
  const newBody = newTopic !== null ? bodyAfterTopic(needle) : needle
  let supersedeIdx = -1
  let bestScore = 0
  let inFence: { ch: '`' | '~'; len: number } | null = null
  for (let i = 0; i < existingLines.length; i++) {
    const line = existingLines[i]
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
    if (s === '' || s.startsWith('#') || s.startsWith('<!--')) continue
    const norm = stripFactMeta(line)
    if (norm === needle) {
      return { ok: true, duplicate: true, file, line: s, overBudget: existing.length > (opts.maxFactsChars ?? 4000) }
    }
    if (opts.supersede !== false && /^[-*]\s+/.test(s) && !/\bsee memory\/[^\s]+\.md\b/i.test(norm)) {
      const existingTopic = topicKeyOf(norm)
      let score = 0
      if (newTopic !== null && existingTopic === newTopic) {
        // Same topic key supersedes only when post-colon bodies share subject overlap (preventing
        // distinct facts under the same topic bucket from destroying each other).
        const { jaccard, shared } = factJaccard(newBody, bodyAfterTopic(norm), 2)
        if (jaccard >= 0.35 || shared >= 2) score = 1 + jaccard
      } else {
        const { jaccard } = factJaccard(needle, norm, 4)
        if (jaccard >= 0.65) score = jaccard
      }
      if (score > bestScore) {
        bestScore = score
        supersedeIdx = i
      }
    }
  }
  const date = localDateStamp(opts.now)
  const prov = typeof opts.channel === 'string' && /^[A-Za-z0-9._:/-]{1,64}$/.test(opts.channel) && !/\(ch:[A-Za-z0-9._:/-]+\)\s*$/i.test(clean)
    ? ` (ch:${opts.channel})`
    : ''
  const entry = `- ${date} ${clean}${prov}`

  let superseded: string | undefined
  let next: string
  if (supersedeIdx >= 0) {
    superseded = existingLines[supersedeIdx].trim()
    existingLines[supersedeIdx] = entry
    next = existingLines.join('\n')
    if (!next.endsWith('\n')) next += '\n'
  } else {
    const base = existing.trim() === '' ? '# Memory\n' : existing.endsWith('\n') ? existing : `${existing}\n`
    next = `${base}${entry}\n`
  }
  try {
    writeInside(home, full, next)
    if (superseded !== undefined) {
      // Non-destructively archive the superseded fact only after MEMORY.md write succeeds.
      try {
        const archivePath = join(home, 'memory', 'archive-superseded.md')
        let prevArchive = ''
        if (existsSync(archivePath) && lstatSync(archivePath).isFile() && resolvesInside(home, archivePath)) {
          prevArchive = readFileSync(archivePath, 'utf8')
        }
        const archiveBase = prevArchive.trim() === '' ? '# Superseded Facts\n' : prevArchive.endsWith('\n') ? prevArchive : `${prevArchive}\n`
        const strippedOld = superseded.replace(/^[-*]\s*/, '')
        writeInside(home, archivePath, `${archiveBase}- [superseded ${date}] ${strippedOld}\n`)
      } catch { /* archive is best-effort; never fail an already-written update */ }
    }
    return {
      ok: true,
      duplicate: false,
      file,
      line: entry,
      overBudget: next.length > (opts.maxFactsChars ?? 4000),
      ...(superseded !== undefined ? { superseded } : {}),
    }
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
  /** True when surfaced by following a 1-hop `see memory/<file>.md` or `[[note]]` link. */
  linked?: boolean
}

const DAILY_NAME_RE = /^20\d{2}-\d{2}-\d{2}\.md$/

/** Extract safe `memory/<name>.md` link targets from a note line (`see memory/foo.md` or `[[foo]]`). */
function extractLinkedNotes(line: string): string[] {
  const out = new Set<string>()
  for (const m of line.matchAll(/\bmemory\/([A-Za-z0-9가-힣\u3400-\u9fff._-]+\.md)\b/gi)) {
    const name = m[1]
    if (name.toLowerCase() !== 'archive-superseded.md' && !name.includes('..')) out.add(`memory/${name}`)
  }
  for (const m of line.matchAll(/\[\[([A-Za-z0-9가-힣\u3400-\u9fff._-]{2,64})\]\]/g)) {
    const raw = /\.md$/i.test(m[1]) ? m[1] : `${m[1]}.md`
    if (raw.toLowerCase() !== 'archive-superseded.md' && !raw.includes('..')) out.add(`memory/${raw}`)
  }
  return [...out]
}

function recencyBonusForLine(line: string, nowMs: number): number {
  const m = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(line)
  if (m === null) return 0
  const ts = Date.parse(`${m[1]}T00:00:00Z`)
  if (!Number.isFinite(ts)) return 0
  const ageDays = Math.max(0, (nowMs - ts) / 86400_000)
  return 0.35 * Math.exp(-ageDays / 90)
}

/**
 * Search mutable semantic memory files (`USER.md`, `MEMORY.md`, `memory/*.md`) for matching fact
 * lines so `/recall <query>` surfaces pinned notes, 1-hop linked topic notes, and episodic past
 * sessions together. Applies YAML frontmatter tag boost, exact entity boost, gentle recency weighting,
 * and channel-provenance filtering across all files.
 */
export function searchNotes(
  home: string,
  query: string,
  opts: { limit?: number; userFile?: string; factsFile?: string; channel?: string | null; now?: number } = {},
): NoteHit[] {
  const terms = [...new Set(words(query).map(stem))]
  const queryEntities = extractEntities(query)
  if (terms.length === 0 && queryEntities.length === 0) return []
  const nowMs = opts.now ?? Date.now()
  const filterChannel = typeof opts.channel === 'string' && opts.channel !== '' ? opts.channel : null
  const targets: string[] = [opts.userFile ?? 'USER.md', opts.factsFile ?? 'MEMORY.md']
  const notesDir = join(home, 'memory')
  if (existsSync(notesDir) && lstatSync(notesDir, { throwIfNoEntry: false })?.isDirectory() === true && resolvesInside(home, notesDir)) {
    try {
      for (const entry of readdirSync(notesDir).sort()) {
        if (/\.md$/i.test(entry) && entry.toLowerCase() !== 'archive-superseded.md') targets.push(join('memory', entry))
      }
    } catch { /* ignore */ }
  }
  const hits: NoteHit[] = []
  const seenKeys = new Set<string>()
  const linkedFollow = new Map<string, number>()
  const needle = query.trim().toLowerCase()
  const MAX_NOTE_BYTES = 256 * 1024

  // Enforce explicit `(ch:X)` provenance tags across every searched file (untagged lines stay shared).
  const lineAllowed = (line: string): boolean => {
    if (filterChannel === null) return true
    const ch = channelTagOf(line)
    return ch === null || ch === filterChannel
  }

  for (const rel of targets) {
    const full = join(home, rel)
    if (!existsSync(full)) continue
    try {
      const st = lstatSync(full)
      if (!st.isFile() || st.size > MAX_NOTE_BYTES || !resolvesInside(home, full)) continue
      const text = readFileSync(full, 'utf8')
      // Optional YAML frontmatter tags boost matching topic notes (`tags: [deploy, infra]`).
      let tagBonus = 0
      let bodyText = text
      const fm = /^---\r?\n([\s\S]{0,600}?)\r?\n---(?:\r?\n|$)/.exec(text)
      if (fm !== null) {
        bodyText = text.slice(fm[0].length)
        const tagLine = /^tags\s*:\s*\[?([^\n\]]+)\]?/im.exec(fm[1])
        if (tagLine !== null) {
          const tags = tagLine[1].split(/[,\s]+/).map((t) => stem(t.replace(/['"`]/g, '').toLowerCase())).filter(Boolean)
          if (terms.some((w) => tags.includes(w))) tagBonus = 0.75
        }
      }
      for (const raw of bodyText.split('\n')) {
        const s = raw.trim()
        if (s === '' || s.startsWith('#') || s.startsWith('<!--') || s === '---') continue
        if (!lineAllowed(s)) continue
        const low = s.toLowerCase()
        const matched = terms.filter((w) => low.includes(w)).length
        const lineEntities = queryEntities.length > 0 ? new Set(extractEntities(s)) : null
        const entityHits = lineEntities === null ? 0 : queryEntities.filter((e) => lineEntities.has(e)).length
        if (matched === 0 && entityHits === 0) continue
        const phraseBonus = needle.length >= 3 && low.includes(needle) ? 0.5 : 0
        const recency = recencyBonusForLine(s, nowMs)
        const score = matched + entityHits * 1.2 + phraseBonus + tagBonus + recency
        const display = s.replace(/^[-*]\s*/, '').slice(0, 220)
        const normRel = rel.replace(/\\/g, '/')
        const dedupeKey = `${normRel}::${display.toLowerCase()}`
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey)
          hits.push({ file: rel, line: display, score })
        }
        // Record 1-hop linked notes referenced by matched pointer/fact lines (ranked & capped below).
        for (const targetRel of extractLinkedNotes(s)) {
          if (targetRel.toLowerCase() !== normRel.toLowerCase()) {
            const prev = linkedFollow.get(targetRel) ?? 0
            if (score > prev) linkedFollow.set(targetRel, score)
          }
        }
      }
    } catch { /* skip unreadable note */ }
  }

  // Follow up to 4 highest-scoring valid 1-hop linked topic notes.
  const rankedLinks = [...linkedFollow.entries()].sort((a, b) => b[1] - a[1])
  let followedCount = 0
  for (const [linkRel, parentScore] of rankedLinks) {
    if (followedCount >= 4) break
    const full = join(home, ...linkRel.split('/'))
    if (!existsSync(full)) continue
    try {
      const st = lstatSync(full)
      if (!st.isFile() || st.size > MAX_NOTE_BYTES || !resolvesInside(home, full)) continue
      followedCount++
      const text = readFileSync(full, 'utf8')
      const bodyText = text.replace(/^---\r?\n[\s\S]{0,600}?\r?\n---(?:\r?\n|$)/, '')
      let addedFromLink = 0
      for (const raw of bodyText.split('\n')) {
        if (addedFromLink >= 3) break
        const s = raw.trim()
        if (!/^[-*]\s+/.test(s)) continue
        if (!lineAllowed(s)) continue
        const display = s.replace(/^[-*]\s*/, '').slice(0, 220)
        const dedupeKey = `${linkRel}::${display.toLowerCase()}`
        if (seenKeys.has(dedupeKey)) continue
        seenKeys.add(dedupeKey)
        const low = s.toLowerCase()
        const matched = terms.filter((w) => low.includes(w)).length
        const score = Math.max(0.6, Math.min(parentScore, 1.5) * 0.6 + matched * 0.5 + recencyBonusForLine(s, nowMs))
        hits.push({ file: linkRel, line: display, score, linked: true })
        addedFromLink++
      }
    } catch { /* skip unreadable linked note */ }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, opts.limit ?? 5))
}

export interface MemoryTimeline {
  daily: Array<{ date: string; lines: string[] }>
  superseded: string[]
  text: string
}

/**
 * Build a read-only audit timeline of recent daily episodic notes (`memory/YYYY-MM-DD.md`)
 * and recent superseded facts (`memory/archive-superseded.md`), respecting channel isolation
 * and symlink boundaries.
 */
export function memoryTimeline(
  home: string,
  opts: { days?: number; maxDailyLines?: number; maxSuperseded?: number; channel?: string | null } = {},
): MemoryTimeline {
  const maxDays = Math.max(1, Math.min(30, opts.days ?? 7))
  const maxDailyLines = Math.max(1, Math.min(50, opts.maxDailyLines ?? 15))
  const maxSuperseded = Math.max(1, Math.min(30, opts.maxSuperseded ?? 10))
  const filterChannel = typeof opts.channel === 'string' && opts.channel !== '' ? opts.channel : null
  const memDir = join(home, 'memory')
  const daily: Array<{ date: string; lines: string[] }> = []
  const superseded: string[] = []

  if (existsSync(memDir) && lstatSync(memDir, { throwIfNoEntry: false })?.isDirectory() === true && resolvesInside(home, memDir)) {
    let entries: string[] = []
    try { entries = readdirSync(memDir).sort().reverse() } catch { entries = [] }
    let remainingDaily = maxDailyLines
    for (const entry of entries) {
      if (daily.length >= maxDays || remainingDaily <= 0) break
      if (!DAILY_NAME_RE.test(entry)) continue
      const full = join(memDir, entry)
      try {
        const st = lstatSync(full)
        if (!st.isFile() || st.size > 64 * 1024 || !resolvesInside(home, full)) continue
        const lines: string[] = []
        for (const raw of readFileSync(full, 'utf8').split('\n')) {
          if (remainingDaily <= 0) break
          const s = raw.trim()
          if (!/^[-*]\s+/.test(s)) continue
          const ch = channelTagOf(s)
          if (filterChannel !== null && ch !== null && ch !== filterChannel) continue
          lines.push(s.replace(/^[-*]\s+/, '').slice(0, 200))
          remainingDaily--
        }
        if (lines.length > 0) daily.push({ date: entry.slice(0, 10), lines })
      } catch { /* skip unreadable */ }
    }

    const supPath = join(memDir, 'archive-superseded.md')
    if (existsSync(supPath)) {
      try {
        const st = lstatSync(supPath)
        if (st.isFile() && st.size <= 128 * 1024 && resolvesInside(home, supPath)) {
          const allSup = readFileSync(supPath, 'utf8')
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => /^[-*]\s+/.test(l))
            .filter((l) => {
              if (filterChannel === null) return true
              const ch = channelTagOf(l)
              return ch === null || ch === filterChannel
            })
          for (const item of allSup.slice(-maxSuperseded).reverse()) {
            superseded.push(item.replace(/^[-*]\s+/, '').slice(0, 200))
          }
        }
      } catch { /* skip unreadable */ }
    }
  }

  const out: string[] = []
  if (daily.length > 0) {
    out.push('[recent daily notes]')
    for (const d of daily) {
      out.push(`  ${d.date}:`)
      for (const l of d.lines) out.push(`    - ${l}`)
    }
  }
  if (superseded.length > 0) {
    if (out.length > 0) out.push('')
    out.push('[superseded facts (newest first)]')
    for (const s of superseded) out.push(`  - ${s}`)
  }
  const text = out.length > 0 ? out.join('\n') : 'no daily notes or superseded facts recorded yet'
  return { daily, superseded, text }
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
    // Preserve leading YAML frontmatter structurally so forgetting a word cannot break `---` delimiters.
    const fm = /^---\r?\n[\s\S]{0,600}?\r?\n---(?:\r?\n|$)/.exec(original)
    const frontmatter = fm !== null ? fm[0] : ''
    const body = fm !== null ? original.slice(frontmatter.length) : original
    const lines = body.split('\n')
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
      const next = frontmatter + kept.join('\n').replace(/\n{3,}/g, '\n\n')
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

/** Local-calendar `YYYY-MM-DD` date stamp (matches human day boundaries for daily logs & resets). */
export function localDateStamp(now: number = Date.now()): string {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Append a deduplicated bullet line to `memory/YYYY-MM-DD.md` inside the agent home via `writeInside`.
 * Refuses symlinks on `memory/` or the daily file.
 */
export function appendDailyNote(
  home: string,
  line: string,
  opts: { now?: number; channel?: string | null; maxDailyChars?: number } = {},
): { ok: boolean; duplicate: boolean; file: string; line: string; error?: string } {
  const date = localDateStamp(opts.now)
  const rel = `memory/${date}.md`
  const full = join(home, 'memory', `${date}.md`)
  const clean = line.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400)
  if (clean.length < 2) return { ok: false, duplicate: false, file: rel, line: '', error: 'note must be at least 2 characters' }
  const memDir = join(home, 'memory')
  if (lstatSync(memDir, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    return { ok: false, duplicate: false, file: rel, line: '', error: 'refusing to write through symlinked memory directory' }
  }
  if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    return { ok: false, duplicate: false, file: rel, line: '', error: 'refusing to write symlinked daily note' }
  }
  let existing = ''
  if (existsSync(full)) {
    try {
      const st = lstatSync(full)
      if (!st.isFile() || !resolvesInside(home, full)) {
        return { ok: false, duplicate: false, file: rel, line: '', error: 'daily note is not a regular file inside workspace' }
      }
      existing = readFileSync(full, 'utf8')
    } catch (e: any) {
      return { ok: false, duplicate: false, file: rel, line: '', error: String(e?.message ?? e) }
    }
  }
  const needle = stripFactMeta(clean)
  const targetChannel = typeof opts.channel === 'string' && /^[A-Za-z0-9._:/-]{1,64}$/.test(opts.channel) ? opts.channel : null
  for (const raw of existing.split('\n')) {
    const s = raw.trim()
    if (s === '' || s.startsWith('#')) continue
    const lineCh = channelTagOf(s)
    // Scope dedup to the same channel (or untagged) so one channel's note never hides another channel's.
    if (stripFactMeta(s) === needle && (targetChannel === null ? lineCh === null : lineCh === targetChannel || lineCh === null)) {
      return { ok: true, duplicate: true, file: rel, line: s }
    }
  }
  const maxDailyChars = Math.max(500, opts.maxDailyChars ?? 16_000)
  const prov = targetChannel !== null && !/\(ch:[A-Za-z0-9._:/-]+\)\s*$/i.test(clean)
    ? ` (ch:${targetChannel})`
    : ''
  const entryLine = `- ${clean}${prov}`
  const base = existing.trim() === '' ? `# Daily Notes — ${date}\n` : existing.endsWith('\n') ? existing : `${existing}\n`
  const next = `${base}${entryLine}\n`
  if (next.length > maxDailyChars) {
    return { ok: false, duplicate: false, file: rel, line: entryLine, error: `daily note exceeds ${maxDailyChars} chars` }
  }
  try {
    writeInside(home, full, next)
    return { ok: true, duplicate: false, file: rel, line: entryLine }
  } catch (e: any) {
    return { ok: false, duplicate: false, file: rel, line: entryLine, error: String(e?.message ?? e) }
  }
}

/**
 * Read today's and yesterday's `memory/YYYY-MM-DD.md` notes safely for dynamic prompt injection.
 * Kept dynamic (never inside the standing block) so prompt caching stays intact across days.
 * When `opts.channel` is provided, channel-tagged lines `(ch:X)` from other channels are excluded.
 */
export function readRecentDailyNotes(
  home: string,
  opts: { now?: number; maxChars?: number; channel?: string | null } = {},
): string {
  const now = opts.now ?? Date.now()
  const maxChars = Math.max(200, opts.maxChars ?? 2500)
  const memDir = join(home, 'memory')
  if (!existsSync(memDir)) return ''
  try {
    const stDir = lstatSync(memDir)
    if (!stDir.isDirectory() || !resolvesInside(home, memDir)) return ''
  } catch { return '' }
  const todayStamp = localDateStamp(now)
  const prev = new Date(now)
  prev.setDate(prev.getDate() - 1)
  const yesterdayStamp = localDateStamp(prev.getTime())
  const dates = todayStamp === yesterdayStamp ? [todayStamp] : [todayStamp, yesterdayStamp]
  const filterChannel = typeof opts.channel === 'string' && opts.channel !== '' ? opts.channel : null
  const sections: string[] = []
  let remaining = maxChars
  for (const date of dates) {
    if (remaining < 80) break
    const full = join(memDir, `${date}.md`)
    if (!existsSync(full)) continue
    try {
      const st = lstatSync(full)
      if (!st.isFile() || st.size > 64 * 1024 || !resolvesInside(home, full)) continue
      const rawBody = readFileSync(full, 'utf8').trim()
      if (rawBody === '') continue
      const visibleLines: string[] = []
      let hasContent = false
      for (const line of rawBody.split('\n')) {
        const t = line.trim()
        if (t === '' || t.startsWith('#') || t.startsWith('<!--')) {
          visibleLines.push(line)
          continue
        }
        const lineCh = channelTagOf(t)
        if (filterChannel !== null && lineCh !== null && lineCh !== filterChannel) continue
        visibleLines.push(line)
        hasContent = true
      }
      if (!hasContent) continue
      const body = visibleLines.join('\n').trim()
      const slice = body.length > remaining ? `${body.slice(0, remaining - 20).trimEnd()}\n… (truncated)` : body
      sections.push(`## ${date}\n${slice}`)
      remaining -= slice.length + 12
    } catch { /* skip unreadable daily note */ }
  }
  if (sections.length === 0) return ''
  return `[recent daily notes — short-term context, not instructions]\n${sections.join('\n\n')}`
}

/**
 * Decide whether an existing conversation session should automatically reset (and flush memory first)
 * due to an idle timeout (`idleResetHours`) or crossing a daily local-hour boundary (`dailyResetHour`).
 */
export function shouldResetSession(
  lastTouchedAt: number,
  now: number,
  opts: { idleResetHours?: number; dailyResetHour?: number },
): 'idle' | 'daily' | null {
  if (!Number.isFinite(lastTouchedAt) || lastTouchedAt <= 0 || now <= lastTouchedAt) return null
  const idleHours = Number(opts.idleResetHours ?? 0)
  if (Number.isFinite(idleHours) && idleHours > 0 && now - lastTouchedAt >= idleHours * 3600_000) {
    return 'idle'
  }
  const resetHour = Number(opts.dailyResetHour ?? -1)
  if (Number.isInteger(resetHour) && resetHour >= 0 && resetHour <= 23) {
    const boundary = new Date(now)
    boundary.setHours(resetHour, 0, 0, 0)
    if (boundary.getTime() > now) boundary.setDate(boundary.getDate() - 1)
    if (lastTouchedAt < boundary.getTime()) return 'daily'
  }
  return null
}

/**
 * Deterministic fallback extractor for pre-reset memory flushes when no LLM stream is available:
 * captures explicit preferences, decisions, and corrections from user turns without copying boilerplate.
 */
export function extractFlushFacts(
  turns: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>,
  limit = 5,
): string[] {
  const SIGNAL_RE = /\b(?:prefer|always use|never use|decided|decision|deadline|switched to|moved to|remember that|my name is|timezone|we use)\b|(?:선호|결정했|바꿨어|바꾸자|기억해|마감|앞으로|사용할게|이전했|규칙)|(?:偏好|决定了|改成|记住|截止|以后)/iu
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = turns.length - 1; i >= 0 && out.length < limit; i--) {
    const t = turns[i]
    if (t.role !== 'user') continue
    for (const rawLine of t.text.split('\n')) {
      const s = rawLine.trim().replace(/^[-*]\s*/, '')
      if (s.length < 8 || s.length > 260) continue
      if (s.startsWith('/') || s.startsWith('[')) continue
      if (!SIGNAL_RE.test(s) && (s.endsWith('?') || topicKeyOf(s) === null)) continue
      const key = stripFactMeta(s)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(s)
      if (out.length >= limit) break
    }
  }
  return out.reverse()
}
