/**
 * Profile YAML, `.env`, and `.credentials.yaml` helpers for `dsh gateway`.
 *
 * Extracted from `service/gateway.ts` so configuration parsing/rewriting is cleanly separated from
 * interactive setup wizards and OS service supervision. Zero external dependencies.
 */

const ID = /^[A-Za-z0-9_.-]+$/
export const TOKEN_SHAPED = /^(xox[a-z]|xapp)-/i

/** Ids from what was typed: separated by spaces or commas, or `*` alone where that is allowed. */
export function parseIds(input: string, star: boolean): string[] | null {
  const text = input.trim()
  if (star && text === '*') return ['*']
  const ids = text.split(/[\s,]+/).filter(Boolean)
  return ids.length > 0 && ids.every((id) => ID.test(id) && !TOKEN_SHAPED.test(id)) ? [...new Set(ids)] : null
}

/** Ids added to a list. A list that already holds `*` stays as it is; adding `*` makes it `*`. */
export function mergeIds(current: string[], given: string[]): string[] {
  if (current.includes('*')) return current
  if (given.includes('*')) return ['*']
  return [...current, ...given.filter((id) => !current.includes(id))]
}

const envLine = (key: string) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=(.*?)\\r?$`)

/** A key's value in a .env text, the last line winning; undefined when absent or empty. */
export function envValue(text: string, key: string): string | undefined {
  let value: string | undefined
  for (const line of text.split('\n')) {
    const m = envLine(key).exec(line)
    if (m) value = m[1].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return value === '' ? undefined : value
}

/** The text with the key set: its first line replaced, any other line removed, or a line appended. */
export function envSet(text: string, key: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
  const out: string[] = []
  let placed = false
  for (const line of lines) {
    if (!envLine(key).test(line)) { out.push(line); continue }
    if (!placed) { out.push(`${key}=${value}`); placed = true }
  }
  if (!placed) out.push(`${key}=${value}`)
  return `${out.join(eol)}${eol}`
}

/** Entries held in DeepSeek Harness app's store (`~/.dsh/.credentials.yaml`), directly under `refs:`. */
export function storeEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>()
  const entry = /^\s*(?:"([A-Za-z_][A-Za-z0-9_]*)"|'([A-Za-z_][A-Za-z0-9_]*)'|([A-Za-z_][A-Za-z0-9_]*))\s*:(.*)$/
  const add = (part: string) => {
    const m = entry.exec(part)
    if (m === null) return
    const raw = m[4].replace(/\s+#.*$/, '').trim()
    entries.set(m[1] ?? m[2] ?? m[3], /^(['"])(.*)\1$/.exec(raw)?.[2] ?? raw)
  }
  let inRefs = false
  let indent: string | null = null
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^\S/.test(line)) {
      const flow = /^refs:\s*\{(.*)\}\s*(#.*)?$/.exec(line)
      if (flow !== null) for (const part of flow[1].split(',')) add(part)
      inRefs = flow === null && /^refs:\s*(#.*)?$/.test(line)
      indent = null
      continue
    }
    if (!inRefs) continue
    const own = /^\s*/.exec(line)![0]
    indent ??= own
    if (own === indent) add(line)
  }
  return entries
}

/** The credential names the DeepSeek Harness app holds (see `storeEntries`). */
export function storeRefs(text: string): string[] {
  return [...storeEntries(text).keys()]
}

export type Where = 'store' | 'dotenv' | null
export const whereIs = (key: string, held: string[], envText: string): Where =>
  held.includes(key) ? 'store' : envValue(envText, key) !== undefined ? 'dotenv' : null

/** Credentials read by `llm-pi-ai` model routes in a profile. */
export function routeKeys(profileText: string): string[] {
  const lines = profileText.split('\n')
  const names: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)- id: ['"]?llm-pi-ai['"]?\s*(#.*)?$/.exec(lines[i])
    if (head === null) continue
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (line.trim() === '' || /^\s*#/.test(line)) continue
      if (/^\s*/.exec(line)![0].length <= head[1].length) break
      const key = /^\s+apiKeyEnv:\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*(#.*)?$/.exec(line)
      if (key !== null) names.push(key[1])
    }
  }
  return [...new Set(names)]
}

export const failed = (x: unknown): x is { error: string } => typeof x === 'object' && x !== null && 'error' in x

export type ListKey = 'platform' | 'targetChannels' | 'allowedUsers' | 'askTools' | 'replyMode'
export interface ListField { values: string[]; style: 'scalar' | 'flow' | 'block'; line: number; end: number; indent: string; itemIndent: string; comment: string }
export interface DeepbotLists { platform: string[]; targetChannels: string[]; allowedUsers: string[] }

const SCALAR = /^(?:'((?:[^']|'')*)'|"([^"\\]*)"|([^\s'"[\],#{}]+))$/

export function scalar(text: string): string | { error: string } {
  const m = SCALAR.exec(text.trim())
  if (m === null) return { error: `\`${text.trim()}\` is not a plain value` }
  if (m[1] !== undefined) return m[1].replace(/''/g, "'")
  if (m[2] !== undefined) return m[2]
  const plain = m[3]
  if (/^[-+]?(\d[\d_]*(\.\d*)?|\.\d+|0x[\da-f]+|0o[0-7]+)(e[-+]?\d+)?$/i.test(plain)) {
    return { error: `\`${plain}\` is a number to YAML: quote it, '${plain}' — a long id loses digits otherwise` }
  }
  if (/^[*&!|>%@`]/.test(plain) || /^(~|null|true|false)$/i.test(plain)) return { error: `\`${plain}\` is not a plain value` }
  return plain
}

/** The `- id: deepbot` row as [start, end) lines. */
export function deepbotRow(lines: string[]): { start: number; end: number } | { error: string } {
  const starts = lines.flatMap((line, i) => (/^- id: ['"]?deepbot['"]?\s*(#.*)?$/.test(line) ? [i] : []))
  if (starts.length === 0) return { error: 'it has no `- id: deepbot` row' }
  if (starts.length > 1) return { error: `it has ${starts.length} \`- id: deepbot\` rows` }
  let end = starts[0] + 1
  while (end < lines.length && !/^[^\s#]/.test(lines[end])) end++
  return { start: starts[0], end }
}

export const indentOf = (line: string) => /^\s*/.exec(line)![0]
export const blankOrComment = (line: string) => line.trim() === '' || /^\s*#/.test(line)

function configIndent(lines: string[], row: { start: number; end: number }): string | { error: string } {
  const at = lines.findIndex((line, i) => i > row.start && i < row.end && /^\s+config:\s*(#.*)?$/.test(line))
  if (at === -1) return { error: 'the deepbot row has no `config:` block' }
  for (let i = at + 1; i < row.end; i++) {
    if (blankOrComment(lines[i])) continue
    const indent = indentOf(lines[i])
    return indent.length > indentOf(lines[at]).length ? indent : { error: 'the deepbot row\'s `config:` block is empty' }
  }
  return { error: 'the deepbot row\'s `config:` block is empty' }
}

/** A list key in the row's config, in any of the three ways YAML writes one; null when absent. */
export function readList(lines: string[], row: { start: number; end: number }, key: ListKey): ListField | null | { error: string } {
  const keys = configIndent(lines, row)
  if (failed(keys)) return keys
  const head = new RegExp(`^(${keys})${key}:(.*)$`)
  let at = -1
  for (let i = row.start + 1; i < row.end; i++) {
    if (!head.test(lines[i])) continue
    if (at !== -1) return { error: `${key} appears twice in the deepbot row` }
    at = i
  }
  if (at === -1) return null
  const [, indent, rest] = head.exec(lines[at])!
  const [, body, comment = ''] = /^(.*?)(\s+#.*)?$/.exec(rest)!
  const value = body.trim()
  const where = `line ${at + 1} (${key})`

  if (value === '') {
    let end = at + 1
    const values: string[] = []
    let itemIndent: string | null = null
    while (end < row.end) {
      const line = lines[end]
      if (line.trim() === '') break
      const deeper = indentOf(line).length > indent.length
      const item = /^(\s*)-\s+(.*?)\s*$/.exec(line)
      if (item !== null && item[1].length >= indent.length) {
        if (itemIndent !== null && item[1] !== itemIndent) return { error: `${where}: items at different indents` }
        const v = scalar(item[2])
        if (failed(v)) return { error: `${where}: ${v.error}` }
        itemIndent = item[1]
        values.push(v)
        end++
        continue
      }
      if (deeper) return { error: `${where}: a line inside the list that is not an item` }
      break
    }
    for (let i = end; i < row.end && blankOrComment(lines[i]); i++) {
      const next = lines[i + 1]
      if (next !== undefined && /^\s*-\s/.test(next) && indentOf(next).length >= indent.length && i + 1 < row.end) {
        return { error: `${where}: the list continues after a comment or a blank line` }
      }
    }
    if (values.length === 0) return { error: `${where}: no value` }
    return { values, style: 'block', line: at, end, indent, itemIndent: itemIndent ?? `${indent}  `, comment }
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) return { error: `${where}: a list that does not close on its line` }
    const inner = value.slice(1, -1).trim()
    const values = inner === '' ? [] : inner.split(',').map(scalar)
    const bad = values.find(failed)
    if (bad !== undefined) return { error: `${where}: ${bad.error}` }
    return { values: values as string[], style: 'flow', line: at, end: at + 1, indent, itemIndent: `${indent}  `, comment }
  }
  const single = scalar(value)
  if (failed(single)) return { error: `${where}: ${single.error}` }
  return { values: [single], style: 'scalar', line: at, end: at + 1, indent, itemIndent: `${indent}  `, comment }
}

export const quoted = (v: string) => `'${v.replace(/'/g, "''")}'`

function rewrite(field: ListField, key: ListKey, values: string[]): string[] {
  if (field.style === 'block' && values.length > 0) {
    return [`${field.indent}${key}:${field.comment}`, ...values.map((v) => `${field.itemIndent}- ${quoted(v)}`)]
  }
  if (field.style === 'scalar' && values.length === 1) return [`${field.indent}${key}: ${quoted(values[0])}${field.comment}`]
  return [`${field.indent}${key}: [${values.map(quoted).join(', ')}]${field.comment}`]
}

/** The three lists of the deepbot row, or why they cannot be read. An absent allowedUsers is empty. */
export function readProfile(text: string): DeepbotLists | { error: string } {
  if (text.includes('\r')) return { error: 'it has Windows line endings (CRLF); save it with LF' }
  if (text.startsWith('\ufeff')) return { error: 'it starts with a byte-order mark; save it without one' }
  const lines = text.split('\n')
  const row = deepbotRow(lines)
  if ('error' in row) return row
  const lists: Partial<DeepbotLists> = {}
  for (const key of ['platform', 'targetChannels', 'allowedUsers'] as const) {
    const field = readList(lines, row, key)
    if (failed(field)) return field
    if (field === null && key !== 'allowedUsers') return { error: `the deepbot row has no ${key} line` }
    lists[key] = field === null ? [] : field.values
  }
  return lists as DeepbotLists
}

/** The profile text with the lists changed, every other line preserved as written. */
export function writeProfile(text: string, next: Partial<DeepbotLists> & { askTools?: string[] }): string | { error: string } {
  const readable = readProfile(text)
  if (failed(readable)) return readable
  let lines = text.split('\n')
  for (const key of ['platform', 'targetChannels', 'allowedUsers', 'askTools'] as const) {
    const values = next[key]
    if (values === undefined) continue
    const row = deepbotRow(lines)
    if ('error' in row) return row
    const field = readList(lines, row, key)
    if (failed(field)) return field
    if (field !== null) {
      if (field.values.join('\n') === values.join('\n')) continue
      lines = [...lines.slice(0, field.line), ...rewrite(field, key, values), ...lines.slice(field.end)]
      continue
    }
    if (values.length === 0) continue
    const anchor = readList(lines, row, 'targetChannels')
    if (anchor === null || failed(anchor)) return { error: `the deepbot row has no targetChannels line to put ${key} after` }
    lines = [...lines.slice(0, anchor.end), `${anchor.indent}${key}: [${values.map(quoted).join(', ')}]`, ...lines.slice(anchor.end)]
  }
  return lines.join('\n')
}
