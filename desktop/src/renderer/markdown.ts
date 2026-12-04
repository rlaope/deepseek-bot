/**
 * The small part of Markdown an answer uses, read into a tree of plain values. The window builds its
 * elements from the tree with text nodes only, so nothing a model wrote is ever parsed as HTML, and a
 * link is kept only when it goes to the web. Every repeat in the pattern is bounded, so a long answer made
 * of unclosed marks cannot stall the window.
 */
export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }

export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: number; c: Inline[] }
  | { t: 'pre'; lang: string; v: string }
  | { t: 'list'; ordered: boolean; items: Inline[][] }
  | { t: 'quote'; c: Inline[] }
  | { t: 'hr' }

/** The address a link may open, or null: only http and https, which is what the main process opens. */
export function safeHref(raw: string): string | null {
  let url: URL
  try { url = new URL(raw) } catch { return null }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
}

const INLINE = /(`+)([\s\S]{0,2000}?[^`])\1(?!`)|\*\*([^\s*](?:[\s\S]{0,600}?[^\s*])?)\*\*|\*([^\s*](?:[^*\n]{0,600}?[^\s*])?)\*|\[([^\]\[\n]{1,600})\]\(([^)\s\[]{1,2048})\)|(https?:\/\/[^\s<>()]{0,2048}[^\s<>().,;:!?'"])/g

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  const push = (v: string) => {
    if (v === '') return
    const last = out[out.length - 1]
    if (last !== undefined && last.t === 'text') last.v += v
    else out.push({ t: 'text', v })
  }
  let at = 0
  for (const m of text.matchAll(INLINE)) {
    push(text.slice(at, m.index))
    at = m.index + m[0].length
    if (m[1] !== undefined) out.push({ t: 'code', v: m[2].trim() === '' ? m[2] : m[2].replace(/^ (.*) $/s, '$1') })
    else if (m[3] !== undefined) out.push({ t: 'strong', c: parseInline(m[3]) })
    else if (m[4] !== undefined) out.push({ t: 'em', c: parseInline(m[4]) })
    else if (m[5] !== undefined) {
      const href = safeHref(m[6])
      // A link that goes nowhere allowed stays as the text it was written as.
      if (href === null) push(m[0])
      else out.push({ t: 'link', href, c: parseInline(m[5]) })
    } else {
      const href = safeHref(m[7])
      if (href === null) push(m[0])
      else out.push({ t: 'link', href, c: [{ t: 'text', v: m[7] }] })
    }
  }
  push(text.slice(at))
  return out
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const ITEM = /^\s*(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const TABLE = /^\s*\|.*\|\s*$/

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let paragraph: string[] = []
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ t: 'p', c: parseInline(paragraph.join('\n')) })
    paragraph = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence !== null) {
      flush()
      const body: string[] = []
      // A fence still open at the end is an answer still being written: what there is of it is shown as code.
      for (i++; i < lines.length && !(lines[i].trim().startsWith(fence[1][0].repeat(3)) && lines[i].trim().replace(/[`~]/g, '') === ''); i++) body.push(lines[i])
      blocks.push({ t: 'pre', lang: fence[2], v: body.join('\n') })
      continue
    }
    if (line.trim() === '') { flush(); continue }
    const heading = HEADING.exec(line)
    if (heading !== null) { flush(); blocks.push({ t: 'h', level: heading[1].length, c: parseInline(heading[2]) }); continue }
    if (RULE.test(line)) { flush(); blocks.push({ t: 'hr' }); continue }
    if (TABLE.test(line)) {
      flush()
      const rows = [line]
      while (i + 1 < lines.length && TABLE.test(lines[i + 1])) rows.push(lines[++i])
      blocks.push({ t: 'pre', lang: '', v: rows.join('\n') })
      continue
    }
    const item = ITEM.exec(line)
    if (item !== null) {
      flush()
      const ordered = item[2] !== undefined
      const items: string[] = [item[3]]
      while (i + 1 < lines.length) {
        const next = ITEM.exec(lines[i + 1])
        if (next !== null) { items.push(next[3]); i++; continue }
        // An indented line under an item goes on with it.
        if (/^\s{2,}\S/.test(lines[i + 1])) { items[items.length - 1] += `\n${lines[++i].trim()}`; continue }
        break
      }
      blocks.push({ t: 'list', ordered, items: items.map(parseInline) })
      continue
    }
    const quote = QUOTE.exec(line)
    if (quote !== null) {
      flush()
      const said = [quote[1]]
      while (i + 1 < lines.length) {
        const next = QUOTE.exec(lines[i + 1])
        if (next === null) break
        said.push(next[1])
        i++
      }
      blocks.push({ t: 'quote', c: parseInline(said.join('\n')) })
      continue
    }
    paragraph.push(line)
  }
  flush()
  return blocks
}
