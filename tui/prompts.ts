/**
 * Workspace custom slash prompts (`<workspace>/prompts/*.md` and `<workspace>/.dsh/prompts/*.md`).
 *
 * Lets teams and power users store reusable Markdown prompt templates right in their repo or agent
 * home and run them from `dsh` as `/p:<name> [args]` or via `/prompts` and `Ctrl+P` Command Palette.
 * Symlinks pointing outside the workspace and oversized files (>64 KiB) are ignored safely, and
 * listings are cached briefly (3s) so typing never triggers per-keystroke filesystem walks.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { resolvesInside } from '../safeWrite.js'

export interface CustomPrompt {
  /** Slug name (filename without .md, lowercased), invoked as `/p:<name>`. */
  name: string
  /** Human-readable description from frontmatter `description:`, first `# Heading`, or relative path. */
  hint: string
  /** Optional usage string from frontmatter `usage:`, or `[args]` when the template uses `$ARGUMENTS`. */
  usage?: string
  /** Prompt body with frontmatter stripped. */
  body: string
  /** Relative path inside workspace. */
  file: string
}

const SLUG = /^[a-z0-9][a-z0-9_-]{0,47}$/
const MAX_PROMPTS = 64
const MAX_PROMPT_BYTES = 64 * 1024
const CACHE_TTL_MS = 3_000

let promptCache: { workspace: string; at: number; items: CustomPrompt[] } | null = null

export function clearCustomPromptCache(): void {
  promptCache = null
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized.trim() }
  if (normalized.startsWith('---\n---\n') || normalized === '---\n---') {
    return { meta: {}, body: normalized.slice(7).trim() }
  }
  const end = normalized.indexOf('\n---\n', 4)
  if (end === -1) return { meta: {}, body: normalized.trim() }
  const meta: Record<string, string> = {}
  for (const line of normalized.slice(4, end).split('\n')) {
    const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (m !== null) meta[m[1].toLowerCase()] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2').trim()
  }
  return { meta, body: normalized.slice(end + 5).trim() }
}

/** Discover valid custom prompt templates inside `<workspace>/prompts` and `<workspace>/.dsh/prompts`. */
export function loadCustomPrompts(workspace: string, opts: { fresh?: boolean } = {}): CustomPrompt[] {
  if (!workspace || !existsSync(workspace)) return []
  const now = Date.now()
  if (!opts.fresh && promptCache !== null && promptCache.workspace === workspace && now - promptCache.at < CACHE_TTL_MS) {
    return promptCache.items
  }
  const dirs = ['prompts', join('.dsh', 'prompts')]
  const seen = new Set<string>()
  const out: CustomPrompt[] = []
  for (const relDir of dirs) {
    const dir = join(workspace, relDir)
    if (!existsSync(dir)) continue
    // Verify the prompts directory itself resolves inside the workspace before enumerating it.
    if (!resolvesInside(workspace, dir)) continue
    let entries: string[]
    try { entries = readdirSync(dir).sort() } catch { continue }
    for (const entry of entries) {
      if (out.length >= MAX_PROMPTS) break
      if (!entry.toLowerCase().endsWith('.md')) continue
      const slug = basename(entry, entry.slice(-3)).toLowerCase()
      if (!SLUG.test(slug) || seen.has(slug)) continue
      const full = join(dir, entry)
      try {
        const st = lstatSync(full)
        if (!st.isFile() || st.size === 0 || st.size > MAX_PROMPT_BYTES) continue
        if (!resolvesInside(workspace, full)) continue
        const raw = readFileSync(full, 'utf8')
        const { meta, body } = parseFrontmatter(raw)
        if (body === '') continue
        const heading = body.split('\n').find((l) => /^#+\s+/.test(l))?.replace(/^#+\s+/, '').trim()
        const hint = meta.description || heading || `custom prompt (${join(relDir, entry)})`
        const hasArgs = /\$ARGUMENTS\b|\$[1-9]\b/.test(body)
        const usage = meta.usage || (hasArgs ? '[args]' : undefined)
        seen.add(slug)
        out.push({ name: slug, hint: hint.slice(0, 100), ...(usage !== undefined ? { usage } : {}), body, file: join(relDir, entry) })
      } catch { /* skip unreadable prompt */ }
    }
  }
  promptCache = { workspace, at: now, items: out }
  return out
}

/**
 * Expand `$ARGUMENTS` and positional `$1`..`$9` placeholders inside a custom prompt template in a
 * single pass so `$1` inside user-provided `$ARGUMENTS` is never double-expanded.
 * If the template has no placeholders and `args` is non-empty, appends `args` as an extra paragraph.
 */
export function expandPromptTemplate(body: string, rawArgs: string): string {
  const args = rawArgs.trim()
  const parts = args === '' ? [] : args.split(/\s+/)
  let usedPlaceholder = false
  const expanded = body.replace(/\$(ARGUMENTS|[1-9])\b/g, (_m, tok: string) => {
    usedPlaceholder = true
    return tok === 'ARGUMENTS' ? args : (parts[Number(tok) - 1] ?? '')
  })
  if (!usedPlaceholder && args !== '') {
    return `${expanded.trimEnd()}\n\n${args}`
  }
  return expanded.trim()
}
