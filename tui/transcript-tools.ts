/**
 * Local file helpers for TUI commands: `/export` transcript Markdown writer and `/attach` image loader.
 *
 * Kept outside `tui/app.ts` and `tui/cli.ts` so file I/O and validation stay small and directly unit-testable.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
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

export function loadLocalImageAttachment(rawPath: string, baseDir: string): { ok: true; attachment: InlineAttachment } | { ok: false; error: string } {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '')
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

export function exportTranscriptMarkdown(text: string, workspace: string, conversation: string, targetArg: string): { ok: true; path: string; lines: number } | { ok: false; error: string } {
  const safeName = (conversation || 'session').replace(/[^A-Za-z0-9._-]+/g, '-')
  const rel = targetArg.trim() !== '' ? targetArg.trim() : `transcript-${safeName}.md`
  const full = isAbsolute(rel) ? rel : join(workspace || process.cwd(), rel)
  try {
    mkdirSync(dirname(full), { recursive: true })
    const header = `# deepseek-bot transcript (${conversation || 'local'})\n\n`
    const body = `${header}${text}`
    writeFileSync(full, body, 'utf8')
    return { ok: true, path: full, lines: body.split('\n').length }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}
