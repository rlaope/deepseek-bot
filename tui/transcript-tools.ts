/**
 * Local file helpers for TUI commands: `/export` transcript Markdown writer and `/attach` image loader.
 *
 * Kept outside `tui/app.ts` and `tui/cli.ts` so file I/O and validation stay small and directly unit-testable.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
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

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatEmphasisHtml(escapedText: string): string {
  return escapedText
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
}

function renderInlineHtml(raw: string): string {
  // Split out inline code spans first so markers inside code are never formatted.
  const parts = raw.split(/(`[^`\n]+`)/g)
  return parts.map((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`
    }
    // Extract safe http/https links before emphasis so `*`/`**` inside URLs never corrupt href attributes.
    const links: string[] = []
    const withPlaceholders = part.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)"'<>]+)\)/g, (_m, label: string, url: string) => {
      const idx = links.length
      links.push(`<a href="${escapeHtml(url)}" rel="noopener noreferrer" target="_blank">${formatEmphasisHtml(escapeHtml(label))}</a>`)
      return `\u0000L${idx}\u0000`
    })
    const formatted = formatEmphasisHtml(escapeHtml(withPlaceholders))
    return formatted.replace(/\u0000L(\d+)\u0000/g, (_m, i: string) => links[Number(i)] ?? '')
  }).join('')
}

/**
 * Render a Markdown transcript into a standalone, zero-dependency, XSS-safe HTML document
 * with adaptive dark/light styling and print support.
 */
export function renderTranscriptHtml(markdown: string, title: string): string {
  const safeTitle = escapeHtml(title.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim() || 'deepseek-bot transcript')
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let openFence: { ch: '`' | '~'; len: number; lang: string; body: string[] } | null = null
  let inList: 'ul' | 'ol' | null = null
  const closeList = () => { if (inList !== null) { out.push(`</${inList}>`); inList = null } }

  for (const line of lines) {
    if (openFence !== null) {
      const close = new RegExp(`^ {0,3}${openFence.ch}{${openFence.len},}[ \\t]*$`).test(line)
      if (close) {
        const cls = openFence.lang !== '' ? ` class="language-${openFence.lang}"` : ''
        out.push(`<pre><code${cls}>${escapeHtml(openFence.body.join('\n'))}</code></pre>`)
        openFence = null
      } else {
        openFence.body.push(line)
      }
      continue
    }
    const fence = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line)
    if (fence !== null) {
      const ch = fence[1][0] as '`' | '~'
      const info = fence[2].trim()
      if (!(ch === '`' && info.includes('`'))) {
        closeList()
        const lang = (info.split(/\s+/)[0] ?? '').replace(/[^A-Za-z0-9_-]+/g, '')
        openFence = { ch, len: fence[1].length, lang, body: [] }
        continue
      }
    }
    if (line.trim() === '') {
      closeList()
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      closeList()
      const lvl = heading[1].length
      out.push(`<h${lvl}>${renderInlineHtml(heading[2])}</h${lvl}>`)
      continue
    }
    if (/^ {0,3}(?:---+|___+|\*\*\*+)[ \t]*$/.test(line)) {
      closeList()
      out.push('<hr>')
      continue
    }
    const quote = /^>\s?(.*)$/.exec(line)
    if (quote !== null) {
      closeList()
      out.push(`<blockquote>${renderInlineHtml(quote[1])}</blockquote>`)
      continue
    }
    const ul = /^ {0,3}[-*+]\s+(.*)$/.exec(line)
    if (ul !== null) {
      if (inList !== 'ul') { closeList(); out.push('<ul>'); inList = 'ul' }
      out.push(`<li>${renderInlineHtml(ul[1])}</li>`)
      continue
    }
    const ol = /^ {0,3}\d+\.\s+(.*)$/.exec(line)
    if (ol !== null) {
      if (inList !== 'ol') { closeList(); out.push('<ol>'); inList = 'ol' }
      out.push(`<li>${renderInlineHtml(ol[1])}</li>`)
      continue
    }
    closeList()
    out.push(`<p>${renderInlineHtml(line)}</p>`)
  }
  closeList()
  if (openFence !== null) {
    const cls = openFence.lang !== '' ? ` class="language-${openFence.lang}"` : ''
    out.push(`<pre><code${cls}>${escapeHtml(openFence.body.join('\n'))}</code></pre>`)
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>
:root{--bg:#ffffff;--fg:#18181b;--muted:#71717a;--card:#f4f4f5;--border:#e4e4e7;--accent:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--card:#161b22;--border:#30363d;--accent:#58a6ff}}
*{box-sizing:border-box}
body{margin:0;padding:2rem 1.25rem;background:var(--bg);color:var(--fg);font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:860px;margin:0 auto}
header{border-bottom:1px solid var(--border);padding-bottom:1rem;margin-bottom:1.5rem}
header h1{margin:0;font-size:1.35rem}
header p{margin:.25rem 0 0;color:var(--muted);font-size:.875rem}
h1,h2,h3,h4{line-height:1.3;margin:1.4rem 0 .6rem}
p,ul,ol,blockquote,pre{margin:.75rem 0}
pre{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:.9rem 1rem;overflow-x:auto}
code{font:13.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--card);padding:.12em .35em;border-radius:4px}
pre code{background:none;padding:0}
blockquote{border-left:3px solid var(--accent);margin-left:0;padding:.25rem 0 .25rem 1rem;color:var(--muted)}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
hr{border:0;border-top:1px solid var(--border);margin:1.5rem 0}
@media print{body{padding:0;background:#fff;color:#000}pre{white-space:pre-wrap}}
</style>
</head>
<body>
<main>
<header><h1>${safeTitle}</h1><p>Exported from deepseek-bot</p></header>
${out.join('\n')}
</main>
</body>
</html>
`
}

function pathInRoot(target: string, root: string): boolean {
  const norm = (p: string) => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p)
  const t = norm(target)
  const r = norm(root)
  return t === r || t.startsWith(r + sep)
}

function writeExportFile(workspace: string, rel: string, body: string): { ok: true; path: string; lines: number } | { ok: false; error: string } {
  const base = workspace || process.cwd()
  const full = isAbsolute(rel) ? resolve(rel) : resolve(base, rel)
  try {
    const resolvedBase = resolve(base)
    const realBase = (() => { try { return realpathSync(resolvedBase) } catch { return resolvedBase } })()
    const insideWorkspace = workspace !== '' && (!isAbsolute(rel) || pathInRoot(full, resolvedBase) || pathInRoot(full, realBase))
    const st = lstatSync(full, { throwIfNoEntry: false })
    if (st?.isSymbolicLink() === true) {
      return { ok: false, error: `refusing to overwrite symlink${insideWorkspace ? ' in workspace' : ''}: ${rel}` }
    }
    if (st !== undefined && !st.isFile()) {
      return { ok: false, error: `refusing to overwrite non-regular file: ${rel}` }
    }
    if (insideWorkspace) {
      const targetForWrite = pathInRoot(full, realBase) ? full : full
      const rootForWrite = pathInRoot(full, realBase) && !pathInRoot(full, resolvedBase) ? realBase : workspace
      writeInside(rootForWrite, targetForWrite, body)
    } else {
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, body, 'utf8')
    }
    return { ok: true, path: full, lines: body.split('\n').length }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

export function exportTranscriptMarkdown(text: string, workspace: string, conversation: string, targetArg: string): { ok: true; path: string; lines: number } | { ok: false; error: string } {
  const safeName = (conversation || 'session').replace(/[^A-Za-z0-9._-]+/g, '-')
  const cleaned = stripMatchingQuotes(targetArg)
  const rel = cleaned !== '' ? cleaned : `transcript-${safeName}.md`
  const header = `# deepseek-bot transcript (${conversation || 'local'})\n\n`
  return writeExportFile(workspace, rel, `${header}${text}`)
}

export function exportTranscriptHtml(text: string, workspace: string, conversation: string, targetArg: string): { ok: true; path: string; lines: number } | { ok: false; error: string } {
  const safeName = (conversation || 'session').replace(/[^A-Za-z0-9._-]+/g, '-')
  const cleaned = stripMatchingQuotes(targetArg)
  const rel = cleaned !== '' ? cleaned : `transcript-${safeName}.html`
  const html = renderTranscriptHtml(text, `deepseek-bot transcript (${conversation || 'local'})`)
  return writeExportFile(workspace, rel, html)
}
