/**
 * Sleep-time memory consolidation ("Dreaming").
 *
 * Inspired by Letta sleep-time compute, Claude Code Dreaming, and Zep Graphiti:
 * runs deterministically (or with an optional LLM fact synthesizer) during idle
 * periods or on demand (`/dream`, `/memory dream`) to:
 *   1. Harvest durable facts/decisions/preferences from old daily notes (`memory/YYYY-MM-DD.md`)
 *      and recent channel-scoped episodic recall rows (filtering injection patterns).
 *   2. Promote & supersede facts into `MEMORY.md` (archiving superseded versions non-destructively).
 *   3. Compact `MEMORY.md` and spill over-budget topic clusters into `memory/topic-<slug>.md` with
 *      YAML `tags:` frontmatter, keeping `MEMORY.md` a sharp, thin index.
 *   4. Archive consolidated daily notes older than `dailyArchiveDays` into `memory/archive/YYYY-MM-DD.md`.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolvesInside, writeInside } from '../safeWrite.js'
import { createRecallContext } from '../recallContext.js'
import { scanForInjection } from '../injection.js'
import { channelTagOf, compactMemory, extractFlushFacts, localDateStamp, rememberMemory, topicKeyOf } from './memory.js'

export interface DreamOptions {
  factsFile?: string
  maxFactsChars?: number
  retentionDays?: number
  /** Archive daily notes strictly older than this many local calendar days (default 7; never today or yesterday). */
  dailyArchiveDays?: number
  /** Inspect episodic recall rows from the last N days (default 14). */
  lookbackDays?: number
  /** Max new/updated facts promoted in a single consolidation pass (default 20; duplicates do not count). */
  maxPromotions?: number
  /** Optional channel scope when reading recall index and daily notes (default null = workspace-wide). */
  channel?: string | null
  /** When true (e.g. background dreaming on a shared workspace), skip channel-tagged `(ch:...)` daily lines. */
  skipTaggedDaily?: boolean
  /** Optional LLM extractor that receives a bounded excerpt of recent daily/episodic text and returns durable facts. */
  extractWithLlm?: (excerpt: string) => Promise<string[]>
  now?: number
}

export interface DreamReport {
  ok: boolean
  factsPromoted: number
  factsSuperseded: number
  duplicatesRemoved: number
  expiredRemoved: number
  topicsSpilled: string[]
  dailyArchived: string[]
  beforeChars: number
  afterChars: number
  error?: string
}

const DAILY_FILE_RE = /^(20\d{2})-(\d{2})-(\d{2})\.md$/

function slugifyTopic(topic: string): string {
  const cleaned = topic.toLowerCase().replace(/[^a-z0-9가-힣\u3400-\u9fff_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return cleaned === '' ? 'misc' : cleaned
}

function isSafeFileInside(home: string, full: string, maxBytes = 256 * 1024): boolean {
  try {
    const st = lstatSync(full)
    return st.isFile() && st.size <= maxBytes && resolvesInside(home, full)
  } catch {
    return false
  }
}

function localMidnightMs(y: number, mo: number, d: number): number {
  return new Date(y, mo - 1, d, 0, 0, 0, 0).getTime()
}

function resolveTopicFile(home: string, topic: string): { slug: string; relPosix: string; full: string; prev: string } | null {
  const baseSlug = slugifyTopic(topic)
  const expectedHeading = `# Topic: ${topic}`
  const trySlug = (slug: string): { slug: string; relPosix: string; full: string; prev: string } | 'collision' | null => {
    const relPosix = `memory/topic-${slug}.md`
    const full = join(home, 'memory', `topic-${slug}.md`)
    if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true) return null
    if (!existsSync(full)) return { slug, relPosix, full, prev: '' }
    if (!isSafeFileInside(home, full)) return null
    const prev = readFileSync(full, 'utf8')
    const headingLine = prev.split('\n').find((l) => l.startsWith('# Topic: '))?.trim()
    if (headingLine !== undefined && headingLine.toLowerCase() !== expectedHeading.toLowerCase()) return 'collision'
    return { slug, relPosix, full, prev }
  }
  const first = trySlug(baseSlug)
  if (first !== 'collision') return first
  const disambiguated = `${baseSlug.slice(0, 27)}-${createHash('sha1').update(topic).digest('hex').slice(0, 4)}`
  const second = trySlug(disambiguated)
  return second === 'collision' ? null : second
}

export async function consolidateMemory(
  home: string,
  indexPath: string,
  opts: DreamOptions = {},
): Promise<DreamReport> {
  const now = opts.now ?? Date.now()
  const factsFile = opts.factsFile ?? 'MEMORY.md'
  const maxFactsChars = Math.max(400, opts.maxFactsChars ?? 4000)
  const dailyArchiveDays = Math.max(1, opts.dailyArchiveDays ?? 7)
  const lookbackDays = Math.max(1, opts.lookbackDays ?? 14)
  const maxPromotions = Math.max(1, Math.min(50, opts.maxPromotions ?? 20))
  const factsPath = join(home, factsFile)

  const factsStat = lstatSync(factsPath, { throwIfNoEntry: false })
  const factsDir = dirname(factsPath)
  const factsPathOk = factsStat !== undefined
    ? (!factsStat.isSymbolicLink() && resolvesInside(home, factsPath))
    : (lstatSync(factsDir, { throwIfNoEntry: false })?.isSymbolicLink() !== true && resolvesInside(home, factsDir))
  if (!factsPathOk) {
    return {
      ok: false, factsPromoted: 0, factsSuperseded: 0, duplicatesRemoved: 0, expiredRemoved: 0,
      topicsSpilled: [], dailyArchived: [], beforeChars: 0, afterChars: 0,
      error: `refusing to consolidate ${factsFile}: outside workspace or symlinked`,
    }
  }

  const beforeChars = existsSync(factsPath) && isSafeFileInside(home, factsPath)
    ? readFileSync(factsPath, 'utf8').length
    : 0

  const todayDate = new Date(now)
  const todayStamp = localDateStamp(now)
  const yesterdayDate = new Date(now)
  yesterdayDate.setDate(yesterdayDate.getDate() - 1)
  const yesterdayStamp = localDateStamp(yesterdayDate.getTime())
  const archiveCutoffDate = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate() - dailyArchiveDays)
  const archiveCutoffMs = archiveCutoffDate.getTime()
  const lookbackCutoffMs = now - lookbackDays * 86400_000
  const targetChannel = typeof opts.channel === 'string' && opts.channel !== '' ? opts.channel : null
  const skipTaggedDaily = opts.skipTaggedDaily === true

  interface Candidate { text: string; channel?: string; dailyFile?: string }
  const candidates: Candidate[] = []
  const toArchive: Array<{ name: string; full: string; content: string; hasSkippedOtherChannel: boolean }> = []
  const llmExcerptChunks: string[] = []

  // 1. Harvest facts from old daily notes (`memory/YYYY-MM-DD.md` strictly older than `dailyArchiveDays` local days,
  //    never touching today or yesterday so `readRecentDailyNotes` stays intact).
  const memDir = join(home, 'memory')
  if (existsSync(memDir) && lstatSync(memDir, { throwIfNoEntry: false })?.isDirectory() === true && resolvesInside(home, memDir)) {
    let entries: string[] = []
    try { entries = readdirSync(memDir).sort() } catch { entries = [] }
    for (const name of entries) {
      const m = DAILY_FILE_RE.exec(name)
      if (m === null) continue
      const stamp = `${m[1]}-${m[2]}-${m[3]}`
      if (stamp === todayStamp || stamp === yesterdayStamp) continue
      const fileDateMs = localMidnightMs(Number(m[1]), Number(m[2]), Number(m[3]))
      if (!Number.isFinite(fileDateMs) || fileDateMs >= archiveCutoffMs) continue
      const full = join(memDir, name)
      if (!isSafeFileInside(home, full, 128 * 1024)) continue
      const content = readFileSync(full, 'utf8')
      let hasSkippedOtherChannel = false
      const harvestedLines: string[] = []
      for (const raw of content.split('\n')) {
        const s = raw.trim()
        if (!/^[-*]\s+/.test(s)) continue
        const body = s.replace(/^[-*]\s+/, '').trim()
        if (body.length < 6) continue
        const lineCh = channelTagOf(body)
        if (skipTaggedDaily && lineCh !== null) { hasSkippedOtherChannel = true; continue }
        if (targetChannel !== null && lineCh !== null && lineCh !== targetChannel) { hasSkippedOtherChannel = true; continue }
        const text = lineCh !== null ? body.replace(/\s*\(ch:[A-Za-z0-9._:/-]+\)\s*$/i, '').trim() : body
        if (text.length < 6 || scanForInjection(text).length > 0) continue
        harvestedLines.push(text)
        candidates.push({ text, ...(lineCh !== null ? { channel: lineCh } : {}), dailyFile: name })
      }
      toArchive.push({ name, full, content, hasSkippedOtherChannel })
      if (harvestedLines.length > 0 && llmExcerptChunks.length < 12) {
        llmExcerptChunks.push(`[daily ${stamp}]\n${harvestedLines.join('\n').slice(0, 1200)}`)
      }
    }
  }

  // 2. Harvest high-signal user statements from recent episodic recall index (respecting channel & tombstones).
  if (indexPath !== '' && existsSync(indexPath)) {
    try {
      const rc = createRecallContext({ indexPath, channel: targetChannel })
      const recent = rc.recent(60)
      const userTurns: Array<{ role: 'user' | 'assistant'; text: string; channel?: string }> = []
      for (const row of recent) {
        const rawTs = Number(row.ts ?? 0)
        const tsMs = rawTs > 0 && rawTs < 1e12 ? rawTs * 1000 : rawTs
        if (tsMs > 0 && tsMs < lookbackCutoffMs) continue
        if (row.role === 'user' && typeof row.text === 'string' && row.text.trim() !== '') {
          userTurns.push({ role: 'user', text: row.text, ...(typeof row.channel === 'string' ? { channel: row.channel } : {}) })
        }
      }
      if (userTurns.length > 0 && llmExcerptChunks.length < 16) {
        llmExcerptChunks.push('[recent user turns]\n' + userTurns.slice(0, 20).map((t) => `- ${t.text.slice(0, 200)}`).join('\n'))
      }
      for (const fact of extractFlushFacts(userTurns, 10)) {
        if (scanForInjection(fact).length > 0) continue
        candidates.push({ text: fact, ...(targetChannel !== null ? { channel: targetChannel } : {}) })
      }
    } catch { /* recall index optional */ }
  }

  // Optional LLM synthesis over harvested excerpts (strictly bounded, best-effort).
  if (typeof opts.extractWithLlm === 'function' && llmExcerptChunks.length > 0) {
    try {
      const excerpt = llmExcerptChunks.join('\n\n').slice(0, 8000)
      const synthesized = await opts.extractWithLlm(excerpt)
      for (const fact of synthesized.slice(0, 10)) {
        const trimmed = typeof fact === 'string' ? fact.trim() : ''
        if (trimmed.length >= 6 && scanForInjection(trimmed).length === 0) {
          candidates.push({ text: trimmed, ...(targetChannel !== null ? { channel: targetChannel } : {}) })
        }
      }
    } catch { /* fall back to deterministic candidates */ }
  }

  // 3. Promote & supersede into `MEMORY.md` until `maxPromotions` new/updated facts are saved.
  //    Duplicates do not consume the promotion budget, and any daily file with unprocessed or failed
  //    candidates is withheld from archival to prevent data loss.
  let factsPromoted = 0
  let factsSuperseded = 0
  let writeError: string | undefined
  const blockedDailyFiles = new Set<string>()
  for (const cand of candidates) {
    if (factsPromoted >= maxPromotions) {
      if (cand.dailyFile !== undefined) blockedDailyFiles.add(cand.dailyFile)
      continue
    }
    const res = rememberMemory(home, cand.text, {
      factsFile,
      maxFactsChars,
      now,
      channel: cand.channel,
      supersede: true,
    })
    if (!res.ok) {
      writeError = res.error ?? `failed to write ${factsFile}`
      if (cand.dailyFile !== undefined) blockedDailyFiles.add(cand.dailyFile)
      continue
    }
    if (!res.duplicate) {
      factsPromoted++
      if (res.superseded !== undefined) factsSuperseded++
    }
  }

  if (writeError !== undefined && factsPromoted === 0) {
    return {
      ok: false,
      factsPromoted,
      factsSuperseded,
      duplicatesRemoved: 0,
      expiredRemoved: 0,
      topicsSpilled: [],
      dailyArchived: [],
      beforeChars,
      afterChars: beforeChars,
      error: writeError,
    }
  }

  // 4. Compact `MEMORY.md` (dedupe + optional retention expiry).
  const comp = compactMemory(home, { factsFile, retentionDays: opts.retentionDays, now })
  const duplicatesRemoved = comp.ok ? comp.removedDuplicates : 0
  const expiredRemoved = comp.ok ? comp.removedExpired : 0

  // 5. Topic spill: if `MEMORY.md` still exceeds budget, move clustered `<topic>:` facts (2+ items)
  //    into `memory/topic-<slug>.md` with YAML frontmatter `tags:` and maintain a concise index pointer.
  const topicsSpilled: string[] = []
  if (existsSync(factsPath) && isSafeFileInside(home, factsPath)) {
    const currentText = readFileSync(factsPath, 'utf8')
    const currentLines = currentText.split('\n')
    if (currentText.length > maxFactsChars || currentLines.length > 150) {
      const byTopic = new Map<string, number[]>()
      let inFence: { ch: '`' | '~'; len: number } | null = null
      for (let i = 0; i < currentLines.length; i++) {
        const line = currentLines[i]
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
        const body = s.replace(/^[-*]\s+/, '').replace(/^\[?20\d{2}-\d{2}-\d{2}\]?\s*[-:]?\s*/, '')
        const topic = topicKeyOf(body)
        if (topic === null) continue
        if (/\bsee memory\/[^\s]+\.md\b/i.test(body)) continue
        const list = byTopic.get(topic) ?? []
        list.push(i)
        byTopic.set(topic, list)
      }
      const spilledIndices = new Set<number>()
      const pendingSpilled: Array<{ relPosix: string; pointer: string }> = []
      const dateStamp = localDateStamp(now)
      const clusters = [...byTopic.entries()].filter(([, idxs]) => idxs.length >= 2).sort((a, b) => b[1].length - a[1].length)
      let projectedChars = currentText.length
      for (const [topic, idxs] of clusters) {
        if (projectedChars <= maxFactsChars && currentLines.length - spilledIndices.size <= 150) break
        const target = resolveTopicFile(home, topic)
        if (target === null) continue
        const existingSet = new Set(
          target.prev
            .split('\n')
            .map((l) => l.trim().replace(/^[-*]\s+/, '').replace(/^\[?20\d{2}-\d{2}-\d{2}\]?\s*[-:]?\s*/, '').toLowerCase())
            .filter(Boolean),
        )
        const movedLines: string[] = []
        for (const i of idxs) {
          const trimmed = currentLines[i].trim()
          const norm = trimmed.replace(/^[-*]\s+/, '').replace(/^\[?20\d{2}-\d{2}-\d{2}\]?\s*[-:]?\s*/, '').toLowerCase()
          if (!existingSet.has(norm)) {
            existingSet.add(norm)
            movedLines.push(trimmed)
          }
        }
        const header = target.prev.trim() === ''
          ? `---\ntags: [${target.slug}]\n---\n# Topic: ${topic}\n`
          : target.prev.endsWith('\n') ? target.prev : `${target.prev}\n`
        const nextTopicContent = movedLines.length > 0 ? `${header}${movedLines.join('\n')}\n` : header
        const totalItems = nextTopicContent
          .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
          .split('\n')
          .filter((l) => /^[-*]\s+/.test(l.trim()))
          .length
        try {
          if (movedLines.length > 0 || target.prev.trim() === '') {
            writeInside(home, target.full, nextTopicContent)
          }
          for (const i of idxs) {
            spilledIndices.add(i)
            projectedChars -= currentLines[i].length + 1
          }
          pendingSpilled.push({
            relPosix: target.relPosix,
            pointer: `- ${dateStamp} ${topic}: see ${target.relPosix} (${totalItems} items)`,
          })
        } catch { /* skip topic if safeWrite refuses */ }
      }
      if (spilledIndices.size > 0) {
        const remaining = currentLines.filter((_, i) => !spilledIndices.has(i))
        // Update existing pointers in place; collect brand-new pointers to insert under `## Topics`.
        const newPointers: string[] = []
        for (const item of pendingSpilled) {
          const existingIdx = remaining.findIndex((l) => l.includes(`see ${item.relPosix}`))
          if (existingIdx >= 0) remaining[existingIdx] = item.pointer
          else newPointers.push(item.pointer)
        }
        if (newPointers.length > 0) {
          const headingIdx = remaining.findIndex((l) => /^##\s+Topics\b/.test(l.trim()))
          if (headingIdx >= 0) {
            // Insert at the end of the `## Topics` section (before the next heading or EOF).
            let insertAt = headingIdx + 1
            while (insertAt < remaining.length && !/^#{1,6}\s+/.test(remaining[insertAt].trim())) insertAt++
            while (insertAt > headingIdx + 1 && remaining[insertAt - 1].trim() === '') insertAt--
            remaining.splice(insertAt, 0, ...newPointers)
          } else {
            while (remaining.length > 0 && remaining[remaining.length - 1].trim() === '') remaining.pop()
            remaining.push('', '## Topics', ...newPointers)
          }
        }
        const nextFacts = `${remaining.join('\n').trimEnd()}\n`
        try {
          writeInside(home, factsPath, nextFacts)
          for (const item of pendingSpilled) topicsSpilled.push(item.relPosix)
        } catch { /* keep existing */ }
      }
    }
  }

  // 6. Archive consolidated daily notes older than `dailyArchiveDays` into `memory/archive/`.
  //    Skip any file with blocked/unprocessed candidates or skipped other-channel lines.
  const dailyArchived: string[] = []
  for (const item of toArchive) {
    if (blockedDailyFiles.has(item.name) || item.hasSkippedOtherChannel) continue
    const dest = join(home, 'memory', 'archive', item.name)
    if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() === true) continue
    try {
      let archiveContent = item.content
      if (existsSync(dest) && isSafeFileInside(home, dest, 256 * 1024)) {
        const prevArchive = readFileSync(dest, 'utf8')
        const prevLines = new Set(prevArchive.split('\n').map((l) => l.trim()).filter(Boolean))
        const extra = item.content.split('\n').filter((l) => {
          const t = l.trim()
          return t !== '' && !t.startsWith('#') && !prevLines.has(t)
        })
        archiveContent = extra.length > 0
          ? `${prevArchive.endsWith('\n') ? prevArchive : `${prevArchive}\n`}${extra.join('\n')}\n`
          : prevArchive
      }
      writeInside(home, dest, archiveContent)
      if (isSafeFileInside(home, item.full, 128 * 1024)) {
        unlinkSync(item.full)
        dailyArchived.push(item.name)
      }
    } catch { /* leave original untouched if archive write fails */ }
  }

  const afterChars = existsSync(factsPath) && isSafeFileInside(home, factsPath)
    ? readFileSync(factsPath, 'utf8').length
    : 0

  return {
    ok: true,
    factsPromoted,
    factsSuperseded,
    duplicatesRemoved,
    expiredRemoved,
    topicsSpilled,
    dailyArchived,
    beforeChars,
    afterChars,
  }
}
