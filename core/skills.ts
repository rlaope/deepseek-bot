/**
 * Skill discovery, safe invocation, and scaffolding for `deepseek-bot`.
 *
 * Matches DeepSeek Harness's native `skill-filesystem` lookup order:
 *   1. `<home>/.dsh/skills`      (workspace)
 *   2. `<home>/.agents/skills`   (workspace)
 *   3. `$DSH_HOME/skills`        (global — disabled for isolated tenants)
 *   4. `~/.agents/skills`        (global — disabled for isolated tenants)
 *
 * Both `<root>/<slug>/SKILL.md` and flat `<root>/<slug>.md` layouts are supported.
 * Zero new runtime dependencies; every read/write enforces symlink and size bounds.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { resolvesInside, writeInside } from '../safeWrite.js'
import { defuse } from './prompt.js'

export interface SkillEntry {
  /** Normalized invocation slug (e.g. `daily-brief`). */
  slug: string
  /** Display name from YAML frontmatter `name:` or slug. */
  name: string
  /** Concise one-line description for `/skills`, completion, and Command Palette. */
  description: string
  /** Optional natural-language trigger phrases from YAML frontmatter `triggers:` for automatic matching. */
  triggers?: string[]
  /** Optional input prompt hint from YAML frontmatter `input:` (prefills `/s:<slug> ` in TUI picker instead of firing empty). */
  inputHint?: string
  /** Whether the skill came from the agent's own workspace or the host's global skill roots. */
  source: 'workspace' | 'global'
  /** Absolute path to the skill Markdown file. */
  path: string
  /** Containing root directory used to re-verify containment on read. */
  root: string
}

export interface DiscoverSkillsOptions {
  /** Include host global skill roots (`$DSH_HOME/skills`, `~/.agents/skills`). Default `true`; pass `false` for isolated tenants. */
  includeGlobal?: boolean
  dshHome?: string
  userHome?: string
  /** Cap total discovered skills (default 200). */
  limit?: number
  /** Bypass the short 3s discovery cache (use for explicit `/skills` or after mutations). */
  fresh?: boolean
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const MAX_SKILL_BYTES = 64 * 1024
const FRONTMATTER_RE = /^---\r?\n(?:([\s\S]{0,8000}?)\r?\n)?---(?:\r?\n|$)/
const BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g
const CACHE_TTL_MS = 3000
const MAX_CACHE_ENTRIES = 16

const discoveryCache = new Map<string, { at: number; items: SkillEntry[] }>()

export function isValidSkillSlug(raw: string): boolean {
  return SLUG_RE.test(raw.trim().toLowerCase())
}

function cleanSingleLine(text: string, maxLen: number): string {
  return text.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function expandHomePrefix(raw: string, userHome: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return userHome
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(userHome, trimmed.slice(2))
  return trimmed
}

/**
 * Open a regular file without following a final symlink (`O_NOFOLLOW`), verify `fstat` regular file &
 * size cap plus `resolvesInside`, and perform a bounded `readSync` so racing writers/FIFOs cannot
 * exhaust memory or escape `containmentRoot`.
 */
function readBoundedRegularFile(
  containmentRoot: string,
  filePath: string,
  maxBytes: number,
): { ok: true; text: string } | { ok: false; code: string } {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  let fd = -1
  try {
    if (!resolvesInside(containmentRoot, filePath)) return { ok: false, code: 'OUTSIDE_ROOT' }
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow)
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE' }
    if (st.size > maxBytes) return { ok: false, code: 'TOO_LARGE' }
    // Re-check containment while the descriptor is open.
    if (!resolvesInside(containmentRoot, filePath)) return { ok: false, code: 'OUTSIDE_ROOT' }
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n <= 0) break
      total += n
    }
    if (total > maxBytes) return { ok: false, code: 'TOO_LARGE' }
    return { ok: true, text: buf.subarray(0, total).toString('utf8') }
  } catch (e: any) {
    return { ok: false, code: typeof e?.code === 'string' ? e.code : 'READ_ERROR' }
  } finally {
    if (fd >= 0) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function stripYamlInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote !== null) {
      if (ch === '\\' && quote === '"') { i++; continue }
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

function splitYamlFlowItems(inner: string): string[] {
  const items: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += inner[++i]
        continue
      }
      if (ch === quote) { quote = null; continue }
      cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ',') {
      items.push(cur)
      cur = ''
    } else if (ch === '#' && (i === 0 || /\s/.test(inner[i - 1]))) {
      // Skip comment to end of line inside multiline flow lists
      const nl = inner.indexOf('\n', i)
      if (nl === -1) break
      i = nl
    } else {
      cur += ch
    }
  }
  if (cur.trim() !== '') items.push(cur)
  return items
}

function parseTriggersFromFrontmatter(fmBody: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const uncommented = stripYamlInlineComment(raw).trim()
    const unquoted = uncommented.replace(/^(['"])(.*)\1$/, '$2')
    const cleaned = cleanSingleLine(unquoted, 60)
    const key = cleaned.toLowerCase()
    if (cleaned === '' || key === 'null' || key === '~' || seen.has(key) || out.length >= 16) return
    seen.add(key)
    out.push(cleaned)
  }
  const lines = fmBody.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^triggers\s*:\s*(.*)$/i.exec(lines[i])
    if (m === null) continue
    const rest = stripYamlInlineComment(m[1]).trim()
    if (rest.startsWith('[')) {
      // Collect single-line or multiline flow sequence `[a, "b, c", ...]` quote-aware
      let buf = rest.slice(1)
      let j = i
      let quote: '"' | "'" | null = null
      let closed = false
      let inner = ''
      while (!closed) {
        for (let k = 0; k < buf.length; k++) {
          const ch = buf[k]
          if (quote !== null) {
            if (ch === '\\' && quote === '"' && k + 1 < buf.length) { inner += ch + buf[++k]; continue }
            if (ch === quote) quote = null
            inner += ch
          } else if (ch === '"' || ch === "'") {
            quote = ch
            inner += ch
          } else if (ch === ']') {
            closed = true
            break
          } else {
            inner += ch
          }
        }
        if (closed) break
        j++
        if (j >= lines.length) break
        inner += '\n'
        buf = lines[j]
      }
      if (closed) {
        for (const part of splitYamlFlowItems(inner)) add(part)
      }
      return out
    }
    if (rest !== '' && !BLOCK_SCALAR_RE.test(rest)) {
      for (const part of splitYamlFlowItems(rest)) add(part)
    } else {
      for (let j = i + 1; j < lines.length; j++) {
        const trimmedLine = lines[j].trim()
        if (trimmedLine === '' || trimmedLine.startsWith('#')) continue
        const item = /^\s*-\s+(.+)$/.exec(lines[j])
        if (item === null) break
        add(item[1])
      }
    }
    break
  }
  return out
}

function parseSkillMeta(rawText: string, fallbackSlug: string): {
  name: string
  description: string
  triggers?: string[]
  inputHint?: string
} {
  let name = fallbackSlug
  let description = ''
  let triggers: string[] | undefined
  let inputHint: string | undefined
  let body = rawText.replace(/^\uFEFF/, '')
  const fm = FRONTMATTER_RE.exec(body)
  if (fm !== null) {
    body = body.slice(fm[0].length)
    const fmBody = fm[1] ?? ''
    const nameMatch = /^name\s*:\s*([^\r\n]+)/im.exec(fmBody)
    if (nameMatch !== null) {
      const cleaned = cleanSingleLine(nameMatch[1].trim().replace(/^['"]|['"]$/g, ''), 60)
      if (cleaned !== '' && !BLOCK_SCALAR_RE.test(cleaned)) name = cleaned
    }
    const descMatch = /^description\s*:\s*([^\r\n]+)/im.exec(fmBody)
    if (descMatch !== null) {
      const cleaned = cleanSingleLine(descMatch[1].trim().replace(/^['"]|['"]$/g, ''), 140)
      if (cleaned !== '' && !BLOCK_SCALAR_RE.test(cleaned)) description = cleaned
    }
    const inputMatch = /^input\s*:\s*([^\r\n]+)/im.exec(fmBody)
    if (inputMatch !== null) {
      const cleaned = cleanSingleLine(inputMatch[1].trim().replace(/^['"]|['"]$/g, ''), 80)
      if (cleaned !== '' && !BLOCK_SCALAR_RE.test(cleaned)) inputHint = cleaned
    }
    const parsedTriggers = parseTriggersFromFrontmatter(fmBody)
    if (parsedTriggers.length > 0) triggers = parsedTriggers
  }
  if (description === '') {
    for (const raw of body.split('\n')) {
      const s = raw.trim()
      if (s === '' || s.startsWith('<!--')) continue
      description = cleanSingleLine(s.replace(/^#+\s*/, ''), 140)
      if (description !== '') break
    }
  }
  if (description === '') description = `Run ${name} skill`
  return {
    name,
    description,
    ...(triggers !== undefined ? { triggers } : {}),
    ...(inputHint !== undefined ? { inputHint } : {}),
  }
}

function skillRootsFor(home: string, opts: DiscoverSkillsOptions): Array<{ dir: string; source: 'workspace' | 'global'; containmentRoot: string }> {
  const roots: Array<{ dir: string; source: 'workspace' | 'global'; containmentRoot: string }> = [
    { dir: join(home, '.dsh', 'skills'), source: 'workspace', containmentRoot: home },
    { dir: join(home, '.agents', 'skills'), source: 'workspace', containmentRoot: home },
  ]
  if (opts.includeGlobal !== false) {
    let userHome = opts.userHome?.trim() ?? ''
    if (userHome === '') {
      try { userHome = homedir() } catch { userHome = '' }
    }
    const rawDshHome = opts.dshHome ?? process.env.DSH_HOME ?? ''
    const trimmedDshHome = rawDshHome.trim()
    const dshHome = trimmedDshHome !== ''
      ? (userHome !== '' ? expandHomePrefix(trimmedDshHome, userHome) : trimmedDshHome)
      : (userHome !== '' ? join(userHome, '.dsh') : '')
    if (dshHome !== '') {
      roots.push({ dir: join(dshHome, 'skills'), source: 'global', containmentRoot: join(dshHome, 'skills') })
    }
    if (userHome !== '') {
      roots.push({ dir: join(userHome, '.agents', 'skills'), source: 'global', containmentRoot: join(userHome, '.agents', 'skills') })
    }
  }
  return roots
}

function readSkillCandidate(
  filePath: string,
  slug: string,
  source: 'workspace' | 'global',
  containmentRoot: string,
): SkillEntry | null {
  const read = readBoundedRegularFile(containmentRoot, filePath, MAX_SKILL_BYTES)
  if ('code' in read) return null
  const { name, description, triggers, inputHint } = parseSkillMeta(read.text, slug)
  return {
    slug,
    name,
    description,
    ...(triggers !== undefined ? { triggers } : {}),
    ...(inputHint !== undefined ? { inputHint } : {}),
    source,
    path: filePath,
    root: containmentRoot,
  }
}

/** Discover valid skills across workspace and (optionally) global roots, deduplicated by precedence. */
export function discoverSkills(home: string, opts: DiscoverSkillsOptions = {}): SkillEntry[] {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 200))
  const roots = skillRootsFor(home, opts)
  const cacheKey = `${limit}\0${roots.map((r) => `${r.source}:${r.dir}`).join('\0')}`
  const now = Date.now()
  if (opts.fresh !== true) {
    const cached = discoveryCache.get(cacheKey)
    if (cached !== undefined && now - cached.at < CACHE_TTL_MS) {
      return cached.items.slice()
    }
  }

  const found: SkillEntry[] = []
  const seen = new Set<string>()

  for (const { dir, source, containmentRoot } of roots) {
    if (found.length >= limit) break
    if (!existsSync(dir)) continue
    try {
      const stRoot = lstatSync(dir)
      if (!stRoot.isDirectory() || !resolvesInside(containmentRoot, dir)) continue
    } catch { continue }

    let entries: string[] = []
    try { entries = readdirSync(dir).sort() } catch { continue }
    for (const entry of entries) {
      if (found.length >= limit) break
      const full = join(dir, entry)
      let st
      try { st = lstatSync(full) } catch { continue }
      let slug = ''
      let filePath = ''
      if (st.isDirectory()) {
        slug = entry.toLowerCase()
        if (!SLUG_RE.test(slug) || seen.has(slug)) continue
        const candidate = join(full, 'SKILL.md')
        if (!existsSync(candidate)) continue
        filePath = candidate
      } else if (st.isFile() && /\.md$/i.test(entry)) {
        slug = entry.replace(/\.md$/i, '').toLowerCase()
        if (!SLUG_RE.test(slug) || seen.has(slug)) continue
        filePath = full
      } else {
        continue
      }
      const parsed = readSkillCandidate(filePath, slug, source, containmentRoot)
      if (parsed !== null) {
        seen.add(slug)
        found.push(parsed)
      }
    }
  }

  if (discoveryCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = discoveryCache.keys().next().value
    if (firstKey !== undefined) discoveryCache.delete(firstKey)
  }
  discoveryCache.set(cacheKey, { at: now, items: found })
  return found.slice()
}

/** Find a skill by exact slug (case-insensitive) directly across roots in precedence order (no list-cap truncation). */
export function findSkill(home: string, slug: string, opts: DiscoverSkillsOptions = {}): SkillEntry | null {
  const clean = slug.trim().toLowerCase()
  if (!SLUG_RE.test(clean)) return null
  for (const { dir, source, containmentRoot } of skillRootsFor(home, opts)) {
    if (!existsSync(dir)) continue
    try {
      const stRoot = lstatSync(dir)
      if (!stRoot.isDirectory() || !resolvesInside(containmentRoot, dir)) continue
    } catch { continue }
    // Fast direct lookup for lowercase slug (with non-symlink dir check matching discoverSkills).
    const dirCandidate = join(dir, clean)
    const dirSt = lstatSync(dirCandidate, { throwIfNoEntry: false })
    if (dirSt?.isDirectory() === true) {
      const fileCandidate = join(dirCandidate, 'SKILL.md')
      if (existsSync(fileCandidate)) {
        const parsed = readSkillCandidate(fileCandidate, clean, source, containmentRoot)
        if (parsed !== null) return parsed
      }
    }
    const flatCandidate = join(dir, `${clean}.md`)
    const flatSt = lstatSync(flatCandidate, { throwIfNoEntry: false })
    if (flatSt?.isFile() === true) {
      const parsed = readSkillCandidate(flatCandidate, clean, source, containmentRoot)
      if (parsed !== null) return parsed
    }
    // Case-insensitive directory scan fallback (for mixed-case directories/filenames on case-sensitive FS).
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { continue }
    for (const entry of entries) {
      const lower = entry.toLowerCase()
      if (lower !== clean && lower !== `${clean}.md`) continue
      const full = join(dir, entry)
      let st
      try { st = lstatSync(full) } catch { continue }
      const candidate = st.isDirectory() ? join(full, 'SKILL.md') : (st.isFile() && lower === `${clean}.md` ? full : '')
      if (candidate === '' || !existsSync(candidate)) continue
      const parsed = readSkillCandidate(candidate, clean, source, containmentRoot)
      if (parsed !== null) return parsed
    }
  }
  return null
}

/** Read a skill's body (frontmatter stripped) and format a turn prompt for direct execution. */
export function buildSkillPrompt(
  skill: SkillEntry,
  userArgs = '',
  maxBodyChars = 8000,
): { ok: true; prompt: string } | { ok: false; error: string } {
  const safeMax = Number.isFinite(maxBodyChars) ? Math.max(1, Math.floor(maxBodyChars)) : 8000
  const read = readBoundedRegularFile(skill.root, skill.path, MAX_SKILL_BYTES)
  if ('code' in read) {
    return {
      ok: false,
      error: read.code === 'OUTSIDE_ROOT' || read.code === 'ELOOP' || read.code === 'TOO_LARGE'
        ? `skill "${skill.slug}" is unreadable or outside its allowed root`
        : `failed to read skill "${skill.slug}" (${read.code})`,
    }
  }
  const withoutBom = read.text.replace(/^\uFEFF/, '')
  const stripped = withoutBom.replace(FRONTMATTER_RE, '').trim()
  if (stripped === '') return { ok: false, error: `skill "${skill.slug}" has an empty body` }
  const body = stripped.length > safeMax
    ? `${stripped.slice(0, safeMax).trimEnd()}\n…(truncated)`
    : stripped
  const req = userArgs.trim()
  const prompt = [
    `[active skill: ${skill.slug}]`,
    'Follow the skill workflow below for this request:',
    '',
    defuse(body),
    '',
    '[request]',
    req !== '' ? req : `Run the ${skill.slug} skill now for the current workspace.`,
  ].join('\n')
  return { ok: true, prompt }
}

/** Scaffold a new workspace skill at `<home>/.dsh/skills/<slug>/SKILL.md` safely via `writeInside`. */
export function createSkillScaffold(
  home: string,
  rawSlug: string,
  description = '',
): { ok: true; slug: string; relPath: string } | { ok: false; error: string } {
  const slug = rawSlug.trim().toLowerCase()
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: 'skill name must be lowercase letters, digits, - or _ (1..48 chars)' }
  }
  const relPath = `.dsh/skills/${slug}/SKILL.md`
  const dshDir = join(home, '.dsh')
  const skillsDir = join(dshDir, 'skills')
  const skillDir = join(skillsDir, slug)
  const full = join(skillDir, 'SKILL.md')
  const flat = join(skillsDir, `${slug}.md`)
  for (const checkPath of [dshDir, skillsDir, skillDir, full, flat]) {
    if (lstatSync(checkPath, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      return { ok: false, error: `refusing to write through symlink at ${relPath}` }
    }
  }
  if (existsSync(full) || existsSync(flat)) {
    return { ok: false, error: `skill "${slug}" already exists in .dsh/skills/` }
  }
  const cleanDesc = cleanSingleLine(description, 140) || `Custom workflow for ${slug}`
  const content = [
    '---',
    `name: ${slug}`,
    `description: ${JSON.stringify(cleanDesc)}`,
    '---',
    '',
    `# ${slug}`,
    '',
    '## When to use',
    `- ${cleanDesc}`,
    '',
    '## Steps',
    '1. Gather the relevant context from this workspace (`MEMORY.md`, recent `memory/YYYY-MM-DD.md`, or user input).',
    '2. Perform the task concisely and verify concrete outputs before replying.',
    '3. Keep the response structured, actionable, and honest about anything unverified.',
    '',
  ].join('\n')
  try {
    writeInside(home, full, content)
    discoveryCache.clear()
    return { ok: true, slug, relPath }
  } catch (e: any) {
    const code = typeof e?.code === 'string' ? e.code : 'WRITE_ERROR'
    return { ok: false, error: `failed to create skill "${slug}" (${code})` }
  }
}

/** Filter discovered skills by optional query string (slug, name, description, or triggers). */
export function filterSkills(skills: readonly SkillEntry[], query = ''): SkillEntry[] {
  const q = query.trim().toLowerCase()
  if (q === '') return skills.slice()
  return skills.filter((s) =>
    s.slug.includes(q)
    || s.name.toLowerCase().includes(q)
    || s.description.toLowerCase().includes(q)
    || (s.triggers?.some((tr) => tr.toLowerCase().includes(q)) ?? false))
}

const ASCII_WORD_CHAR_RE = /[a-z0-9_-]/

function phraseMatches(normText: string, phrase: string): boolean {
  const clean = phrase.trim().toLowerCase().replace(/\s+/g, ' ')
  if (clean === '') return false
  const hasNonAscii = /[^\x00-\x7f]/.test(clean)
  if (hasNonAscii ? clean.length < 2 : clean.length < 3) return false
  const needStartBoundary = ASCII_WORD_CHAR_RE.test(clean[0])
  const needEndBoundary = ASCII_WORD_CHAR_RE.test(clean[clean.length - 1])
  let pos = 0
  while (pos <= normText.length - clean.length) {
    const idx = normText.indexOf(clean, pos)
    if (idx === -1) return false
    const startOk = !needStartBoundary || idx === 0 || !ASCII_WORD_CHAR_RE.test(normText[idx - 1])
    const endIdx = idx + clean.length
    const endOk = !needEndBoundary || endIdx === normText.length || !ASCII_WORD_CHAR_RE.test(normText[endIdx])
    if (startOk && endOk) return true
    pos = idx + 1
  }
  return false
}

/**
 * Deterministically match a natural-language user message to an installed skill so users do not
 * need to memorize `/s:<name>` commands. Workspace skills match on explicit `triggers:` or exact
 * slug/phrase; global skills match only on explicit `triggers:` to prevent noisy false positives.
 * Returns `null` when no skill matches clearly or when top candidates tie ambiguously.
 */
export function matchSkillForMessage(text: string, skills: readonly SkillEntry[]): SkillEntry | null {
  const trimmed = text.trim()
  if (
    trimmed === ''
    || trimmed.startsWith('/')
    || trimmed.startsWith('[active skill:')
    || trimmed.startsWith('[proactive heartbeat')
    || trimmed.startsWith('[webhook event')
    || trimmed.startsWith('(sent ')
  ) return null
  // For very long messages (e.g. pasted articles/logs), scan only the leading instruction and trailing ask
  // so triggers buried inside quoted documents do not hijack unrelated requests.
  const clipped = trimmed.length > 2500
    ? `${trimmed.slice(0, 1500)} ${trimmed.slice(-500)}`
    : trimmed
  const normText = clipped.toLowerCase().replace(/\s+/g, ' ')

  let best: SkillEntry | null = null
  let bestScore = 0
  let tied = false

  for (const s of skills) {
    let score = 0
    if (Array.isArray(s.triggers)) {
      for (const tr of s.triggers) {
        if (phraseMatches(normText, tr)) {
          score = Math.max(score, 25 + Math.min(20, tr.trim().length))
        }
      }
    }
    if (s.source === 'workspace' && s.slug.length >= 4) {
      const spaced = s.slug.replace(/[-_]+/g, ' ')
      if (phraseMatches(normText, s.slug) || (spaced !== s.slug && phraseMatches(normText, spaced))) {
        score = Math.max(score, 10 + Math.min(8, s.slug.length))
      }
    }
    if (score === 0) continue
    const weighted = score * 2 + (s.source === 'workspace' ? 1 : 0)
    if (weighted > bestScore) {
      best = s
      bestScore = weighted
      tied = false
    } else if (weighted === bestScore) {
      tied = true
    }
  }
  return tied ? null : best
}

/**
 * Compact standing-context index of workspace skills (prompt-cache safe) so the agent naturally
 * applies installed workflows and can offer to save recurring user workflows into `.dsh/skills/`.
 */
export function skillsIndex(home: string, opts: DiscoverSkillsOptions & { maxItems?: number } = {}): string {
  const maxItems = Math.max(1, Math.min(32, opts.maxItems ?? 16))
  // Only workspace skills belong in the standing block so hosts with 100+ global skills do not bloat every turn.
  const ws = discoverSkills(home, { ...opts, includeGlobal: false }).slice(0, maxItems)
  if (ws.length === 0) return ''
  const lines = ws.map((s) => {
    const rel = relative(home, s.path).replace(/\\/g, '/')
    return `- ${s.slug} (${rel}) — ${s.description}`
  })
  return [
    '[available skills] Reusable workflows in this workspace. Apply one naturally when the user\'s request matches without making them type slash commands; if the user repeats a procedure often, offer to save it as `.dsh/skills/<name>/SKILL.md`:',
    ...lines,
  ].join('\n')
}

/**
 * Build a soft dynamic guidance block for an auto-matched skill (injected per-turn like dailyNotes/recall
 * so the standing prompt-cache digest is never invalidated).
 */
export function buildSuggestedSkillBlock(skill: SkillEntry, maxBodyChars = 3500): string | null {
  const safeMax = Number.isFinite(maxBodyChars) ? Math.max(128, Math.floor(maxBodyChars)) : 3500
  const read = readBoundedRegularFile(skill.root, skill.path, MAX_SKILL_BYTES)
  if ('code' in read) return null
  const withoutBom = read.text.replace(/^\uFEFF/, '')
  const stripped = withoutBom.replace(FRONTMATTER_RE, '').trim()
  if (stripped === '') return null
  const body = stripped.length > safeMax
    ? `${stripped.slice(0, safeMax).trimEnd()}\n…(truncated)`
    : stripped
  const label = skill.source === 'global' ? 'This installed skill' : 'This workspace skill'
  return [
    `[suggested skill: ${skill.slug}]`,
    `${label} matches the user's message. Follow its workflow naturally if it fits what they asked (ignore it if they meant something else):`,
    '',
    defuse(body),
  ].join('\n')
}

/** Build up to 5 one-click chat action buttons (`skill:<slug>`, <= 54 bytes for Telegram/Slack/Discord safety). */
export function skillActionButtons(
  skills: readonly SkillEntry[],
  maxButtons = 5,
): Array<{ id: string; label: string; style: 'primary' | 'secondary' }> {
  const cap = Number.isFinite(maxButtons) ? Math.max(1, Math.min(5, Math.floor(maxButtons))) : 5
  const valid = skills.filter((s) => SLUG_RE.test(s.slug))
  // Prioritize workspace zero-arg skills first, then workspace input-taking, then global skills.
  const ordered = [
    ...valid.filter((s) => s.source === 'workspace' && s.inputHint === undefined),
    ...valid.filter((s) => s.source === 'workspace' && s.inputHint !== undefined),
    ...valid.filter((s) => s.source === 'global' && s.inputHint === undefined),
    ...valid.filter((s) => s.source === 'global' && s.inputHint !== undefined),
  ].slice(0, cap)
  return ordered.map((s, idx) => ({
    id: `skill:${s.slug}`,
    label: `▶ ${s.slug}`,
    style: idx === 0 ? 'primary' : 'secondary',
  }))
}

/** Format discovered skills cleanly for chat or terminal display. */
export function formatSkillsList(
  skills: readonly SkillEntry[],
  opts: { markdown?: boolean; query?: string; maxGlobal?: number } = {},
): string {
  const md = opts.markdown === true
  const query = (opts.query ?? '').trim().toLowerCase()
  const filtered = filterSkills(skills, query)
  if (filtered.length === 0) {
    if (query !== '') {
      const safeQ = query.replace(/`/g, '').slice(0, 48)
      return md
        ? `No skills matching \`${safeQ}\`. Run \`/skills\` to list installed skills or \`/skills new <name> [description]\` to create one.`
        : `no skills matching "${safeQ}"`
    }
    return md
      ? 'No skills installed yet. Create one with `/skills new <name> [description]` (saved in `.dsh/skills/<name>/SKILL.md`).'
      : 'no skills installed yet — run /skills new <name> [description] to create one in .dsh/skills/'
  }
  const ws = filtered.filter((s) => s.source === 'workspace')
  const gl = filtered.filter((s) => s.source === 'global')
  const maxGlobal = opts.maxGlobal ?? (md && query === '' ? 12 : gl.length)
  const shownGl = gl.slice(0, maxGlobal)
  const hiddenGl = gl.length - shownGl.length
  const lines: string[] = []
  if (md) lines.push(query !== '' ? `**Skills matching \`${query.replace(/`/g, '').slice(0, 48)}\` (${filtered.length})**` : `**Skills (${filtered.length})**`)
  const render = (items: readonly SkillEntry[], label: string) => {
    if (items.length === 0) return
    if (lines.length > 0 && !md) lines.push('')
    lines.push(md ? `_${label}_` : `[${label}]`)
    for (const s of items) {
      lines.push(md ? `- \`/s:${s.slug}\` — ${s.description}` : `  /s:${s.slug.padEnd(18)} ${s.description}`)
    }
  }
  render(ws, 'workspace (.dsh/skills)')
  render(shownGl, 'global')
  if (hiddenGl > 0) {
    lines.push(md
      ? `_…and ${hiddenGl} more global skill${hiddenGl === 1 ? '' : 's'} — filter with \`/skills <query>\`_`
      : `  ...and ${hiddenGl} more global skills`)
  }
  lines.push(md
    ? '\nRun with `/s:<name> [request]` (or `/skill <name> [request]`), or create one with `/skills new <name> [description]`.'
    : '\nrun: /s:<name> [request] · create: /skills new <name> [description]')
  return lines.join('\n')
}
