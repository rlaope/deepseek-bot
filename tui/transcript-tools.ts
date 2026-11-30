/**
 * Local file helpers for TUI commands: `/export` transcript Markdown writer and `/attach` image loader.
 *
 * Kept outside `tui/app.ts` and `tui/cli.ts` so file I/O and validation stay small and directly unit-testable.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, resolve, sep } from 'node:path'
import { writeInside } from '../safeWrite.js'
import type { InlineAttachment } from './protocol.js'

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Max raw image bytes sent over the local socket (keeps base64 comfortably inside MAX_FRAME_BYTES). */
export const MAX_ATTACH_BYTES = 512 * 1024

const stripMatchingQuotes = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2').trim()

export function loadLocalImageAttachment(rawPath: string, baseDir: string): { ok: true; attachment: InlineAttachment } | { ok: false; error: string } {
  const trimmed = stripMatchingQuotes(rawPath)
  if (trimmed === '') return { ok: false, error: 'missing image path' }
  const full = isAbsolute(trimmed) ? trimmed : resolve(baseDir || process.cwd(), trimmed)
  if (!existsSync(full)) return { ok: false, error: `file not found: ${trimmed}` }
  let st
  try { st = statSync(full) } catch { return { ok: false, error: `cannot read file: ${trimmed}` } }
  if (!st.isFile()) return { ok: false, error: `not a regular file: ${trimmed}` }
  const ext = extname(full).toLowerCase()
  const mediaType = IMAGE_TYPES[ext]
  if (mediaType === undefined) return { ok: false, error: `unsupported image format (${ext || 'none'}); use png, jpg, webp, or gif` }
  if (st.size === 0) return { ok: false, error: `image is empty: ${trimmed}` }
  if (st.size > MAX_ATTACH_BYTES) return { ok: false, error: `image is ${Math.round(st.size / 1024)} KB, over the ${MAX_ATTACH_BYTES / 1024} KB TUI limit` }
  try {
    const bytes = readFileSync(full)
    return { ok: true, attachment: { name: basename(full), mediaType, base64: bytes.toString('base64') } }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

/** Extract all non-empty fenced code blocks (` ``` ` or `~~~`, including an unclosed trailing fence). */
export function extractCodeBlocks(markdown: string): Array<{ lang: string; code: string }> {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let openFence: { ch: '`' | '~'; len: number; lang: string; body: string[] } | null = null
  const blocks: Array<{ lang: string; code: string }> = []
  for (const line of lines) {
    if (openFence === null) {
      const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line)
      if (m !== null) {
        const ch = m[1][0] as '`' | '~'
        const info = m[2].trim()
        // CommonMark: backtick fence info string cannot contain backticks.
        if (ch === '`' && info.includes('`')) continue
        openFence = { ch, len: m[1].length, lang: info.split(/\s+/)[0] ?? '', body: [] }
      }
      continue
    }
    const close = new RegExp(`^ {0,3}${openFence.ch}{${openFence.len},}[ \\t]*$`).test(line)
    if (close) {
      const code = openFence.body.join('\n')
      if (code.trim() !== '') blocks.push({ lang: openFence.lang, code })
      openFence = null
    } else {
      openFence.body.push(line)
    }
  }
  // Support an unclosed trailing fence (e.g. truncated or mid-stream answer).
  if (openFence !== null) {
    const code = openFence.body.join('\n')
    if (code.trim() !== '') blocks.push({ lang: openFence.lang, code })
  }
  return blocks
}

export function extractLastCodeBlock(markdown: string): { lang: string; code: string } | null {
  const blocks = extractCodeBlocks(markdown)
  return blocks.length > 0 ? blocks[blocks.length - 1] : null
}

/**
 * Split a `$VISUAL` / `$EDITOR` command string into executable + arguments while preserving
 * single- and double-quoted segments (e.g. `"'/Applications/Visual Studio Code.app/.../code' --wait"`).
 */
export function parseEditorCommand(raw: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  let inToken = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      else if (quote === '"' && ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) cur += raw[++i]
      else cur += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue }
    if (/\s/.test(ch)) {
      if (inToken) { out.push(cur); cur = ''; inToken = false }
      continue
    }
    cur += ch
    inToken = true
  }
  if (inToken) out.push(cur)
  return out
}

export function exportTranscriptMarkdown(text: string, workspace: string, conversation: string, targetArg: string): { ok: true; path: string; lines: number } | { ok: false; error: string } {
  const safeName = (conversation || 'session').replace(/[^A-Za-z0-9._-]+/g, '-')
  const cleaned = stripMatchingQuotes(targetArg)
  const rel = cleaned !== '' ? cleaned : `transcript-${safeName}.md`
  const base = workspace || process.cwd()
  const full = isAbsolute(rel) ? resolve(rel) : resolve(base, rel)
  try {
    const header = `# deepseek-bot transcript (${conversation || 'local'})\n\n`
    const body = `${header}${text}`
    const resolvedBase = resolve(base)
    const insideWorkspace = workspace !== '' && (!isAbsolute(rel) || full === resolvedBase || full.startsWith(resolvedBase + sep))
    const isSymlink = lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true
    if (insideWorkspace) {
      if (isSymlink) {
        return { ok: false, error: `refusing to overwrite symlink in workspace: ${rel}` }
      }
      writeInside(workspace, full, body)
    } else {
      if (isSymlink) {
        return { ok: false, error: `refusing to overwrite symlink: ${rel}` }
      }
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, body, 'utf8')
    }
    return { ok: true, path: full, lines: body.split('\n').length }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}
