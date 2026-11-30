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
import { recallTombstonePath } from '../recallContext.js'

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
  return { home, core, notes, totalChars }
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
    try { if (!lstatSync(full).isFile()) continue } catch { continue }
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
    try { if (!lstatSync(full).isFile()) continue } catch { continue }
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
