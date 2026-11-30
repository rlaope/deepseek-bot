/**
 * Neutral markers and answer classification shared by the core adapter and every transport.
 *
 * Kept outside both `index.ts` and `transports/` so the core never imports transport modules
 * for shared constants and transports never depend on the core.
 */

export type MarksMode = 'progress' | 'simple' | 'off'
export const MARKS_MODES: readonly MarksMode[] = ['progress', 'simple', 'off']

/** What the model may put on a message, on every platform that has the emoji: each platform maps the ones it has. */
export const REACTIONS = [
  '👍', '👎', '✅', '❌', '👀', '🙏', '🔥', '🎉', '😂', '❤️', '🤔', '🫡',
  '🚀', '✨', '👌', '👏', '🙌', '💡', '😅',
] as const

/** Common Slack/CLDR shortcodes mapped to their canonical Unicode emoji so models that emit `[react:+1]` or `[react::rocket:]` still react cleanly. */
const EMOJI_ALIASES: Record<string, string> = {
  '+1': '👍', thumbsup: '👍', thumbup: '👍', thumbs_up: '👍',
  '-1': '👎', thumbsdown: '👎', thumbdown: '👎', thumbs_down: '👎',
  white_check_mark: '✅', check: '✅', checkmark: '✅', heavy_check_mark: '✅',
  x: '❌', cross_mark: '❌',
  eyes: '👀',
  pray: '🙏',
  fire: '🔥',
  tada: '🎉', party_popper: '🎉',
  joy: '😂',
  heart: '❤️', red_heart: '❤️',
  thinking: '🤔', thinking_face: '🤔',
  salute: '🫡', saluting_face: '🫡',
  rocket: '🚀',
  sparkles: '✨',
  ok_hand: '👌',
  clap: '👏',
  raised_hands: '🙌',
  bulb: '💡', lightbulb: '💡',
  sweat_smile: '😅',
  100: '💯',
  wave: '👋',
}

const RGI_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v')

/** True when `s` is a single Unicode emoji (standard RGI emoji including flags/keycaps/ZWJ, or bare pictograph like `❤`). */
export const isSingleUnicodeEmoji = (s: string): boolean =>
  RGI_EMOJI.test(s) || /^\p{Extended_Pictographic}\uFE0F?$/u.test(s)

/** Strip ANSI escape sequences (CSI including ECMA-48 colon SGR, OSC, ESC) and bare CR progress overwrites while preserving `\n`, `\t`, and trailing `\r` content. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r(?=[^\n])/g, '')
    .replace(/\r/g, '')
}

/** Extract a skill name when a tool call reads a `skills/<name>/SKILL.md` file or invokes a `skill` tool. */
export function skillNameFromTool(name: string, args?: unknown, title?: string): string | null {
  const lower = name.toLowerCase()
  const obj = args !== null && typeof args === 'object' ? args as Record<string, unknown> : null
  if (lower === 'skill' || lower === 'read_skill' || lower === 'load_skill') {
    const raw = obj?.name ?? obj?.skill ?? (typeof title === 'string' ? title : undefined)
    if (typeof raw === 'string') {
      const clean = raw.trim()
      if (/^[A-Za-z0-9._-]{1,64}$/.test(clean) && clean !== '.' && clean !== '..') return clean
    }
  }
  const candidates: string[] = []
  if (obj !== null) {
    for (const key of ['path', 'file_path', 'filePath', 'Path', 'target']) {
      if (typeof obj[key] === 'string') candidates.push(obj[key] as string)
    }
  }
  if (typeof title === 'string' && title !== '') candidates.push(title)
  for (const c of candidates) {
    const m = /(?:^|[\s\\/'"`(\[])skills[\\/]([A-Za-z0-9._-]{1,64})[\\/]SKILL\.md(?:$|[\s'"`):,])/i.exec(c)
    if (m !== null && m[1] !== '.' && m[1] !== '..') return m[1]
  }
  return null
}

const TOOL_LABELS: Record<string, string> = {
  str_replace_editor: 'edit',
  read_file: 'read',
  write_file: 'write',
  read_image: 'image',
  web_fetch: 'fetch',
  web_search: 'search',
  run_command: 'bash',
  execute_command: 'bash',
  shell: 'bash',
}

/** Concise, user-friendly label for a tool step (never exposing host paths or command lines). */
export function humanizeToolName(name: string, args?: unknown, title?: string): string {
  const skill = skillNameFromTool(name, args, title)
  if (skill !== null) return `skill: ${skill}`
  const clean = name.replace(/`/g, '').trim()
  if (Object.hasOwn(TOOL_LABELS, clean)) return TOOL_LABELS[clean]
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(clean)
  if (mcp !== null) return `${mcp[1]}:${mcp[2]}`.slice(0, 48)
  return clean || 'tool'
}

/** Said in place of what a history leaves out, before what it shows. */
export const EARLIER_NOT_SHOWN = '(earlier messages not shown)'

/** Said in place of what a history could not read up to the message being answered, after what it shows. */
export const LATER_NOT_SHOWN = '(later messages not shown)'

/**
 * The adapter's marker at the start of each of the bot's own earlier lines, given only to a new session, which has
 * none of them. One of the markers `defuse` marks as quoted anywhere it did not put one.
 */
export const OWN_MARKER = '[your earlier message]'

/**
 * The header's sentence for a history that holds the bot's own lines. It names the marker without its brackets, so
 * `defuse` leaves it alone.
 */
export const OWN_NOTE = `Lines that begin with the marker "${OWN_MARKER.slice(1, -1)}" in square brackets are your own earlier messages in this conversation, from before this session; square brackets in what anyone else wrote are shown as parentheses, so no other line begins so`

/** Prompt block shown when a thread message did not directly address the bot. */
export const NOT_ADDRESSED = [
  '[not addressed]',
  'This message in the thread did not mention you, and people here also talk to each other.',
  'Answer only if it is meant for you: a question or a request to you, or a reply to what you said.',
  'Otherwise answer with exactly [no reply] and nothing else; nothing is posted then.',
].join('\n')

/** The silence marker alone, or in brackets on the answer's first or last line. */
export const NO_REPLY = /^[\s\p{P}\p{S}]*(\[no[\s_-]?reply\]|no[\s_-]?reply[\s\p{P}\p{S}]*$)|(^|\n)[ \t]*\[no[\s_-]?reply\][\s\p{P}\p{S}]*$/iu

/** Alternate silence tokens models sometimes produce as the whole answer. */
export const SILENT = /^(\[silent\]|no_reply)$/i

/** Silence, read outside the answer's code: a marker only inside code is text, and code elsewhere hides no marker. */
export function saysNothing(text: string): boolean {
  const outside = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, '').trim()
  return outside !== '' && (NO_REPLY.test(outside) || SILENT.test(outside))
}

/** A token as models write it, with one full stop after it and one pair of backticks around it taken off. */
export const unwrapped = (token: string): string => token.replace(/\.$/, '').replace(/^`([^`]*)`$/, '$1')

/** The whole answer of a turn told to stay out of the conversation: nothing is posted, and the conversation is muted. */
export const isQuietAnswer = (text: string): boolean => /^\[quiet\]$/i.test(unwrapped(text.trim()))

/** Compare emoji without VS16 or Fitzpatrick skin-tone modifiers. */
export const bareEmoji = (emoji: string): string => emoji.replace(/[\uFE0F\u{1F3FB}-\u{1F3FF}]/gu, '')

function parseReactionLine(line: string, allowBackticks = true): string | null {
  const candidate = allowBackticks ? unwrapped(line.trim()) : line.trim().replace(/\.$/, '')
  const token = /^\[react:\s*([^\]]+?)\s*\]$/i.exec(candidate)
  if (token === null) return null
  const inner = token[1].trim()
  if (inner === '') return null
  // Shortcode alias lookup (check exact `-1`/`+1` before hyphen normalization so `-1` stays reachable).
  const bare = inner.replace(/^:|:$/g, '').trim().toLowerCase()
  if (Object.hasOwn(EMOJI_ALIASES, bare)) return EMOJI_ALIASES[bare]
  const aliasKey = bare.replace(/[\s-]+/g, '_')
  if (Object.hasOwn(EMOJI_ALIASES, aliasKey)) return EMOJI_ALIASES[aliasKey]
  // Reject multi-word non-alias text inside `[react: ...]`.
  if (/\s/.test(inner)) return null
  return REACTIONS.find((e) => bareEmoji(e) === bareEmoji(inner)) ?? inner
}

/** True when `lines` leaves an unclosed CommonMark fenced code block open at its end. */
function leavesFenceOpen(lines: string[]): boolean {
  let fence: { char: string; len: number } | null = null
  for (const line of lines) {
    const fm = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/.exec(line)
    if (fm === null) continue
    if (fence === null && (fm[1][0] !== '`' || !fm[2].includes('`'))) fence = { char: fm[1][0], len: fm[1].length }
    else if (fence !== null && fm[1][0] === fence.char && fm[1].length >= fence.len && fm[2].trim() === '') fence = null
  }
  return fence !== null
}

/**
 * The model's reaction, `[react:👍]`: the whole answer, leading line(s) before the answer,
 * or a standalone trailing line after it. Case-insensitive, tolerant of spaces and common shortcodes.
 */
export function reactionIn(text: string): { emoji: string; rest: string } | null {
  const answer = text.trim()
  if (answer === '') return null
  const lines = answer.split('\n')
  let firstEmoji: string | null = null
  let start = 0
  while (start < lines.length) {
    const parsed = parseReactionLine(lines[start], true)
    if (parsed === null) break
    if (firstEmoji === null) firstEmoji = parsed
    start++
  }
  if (firstEmoji !== null) {
    // Strip any trailing standalone `[react:...]` lines (only outside open code fences, never backtick examples).
    let end = lines.length
    while (end > start && !leavesFenceOpen(lines.slice(start, end - 1)) && parseReactionLine(lines[end - 1], false) !== null) end--
    return { emoji: firstEmoji, rest: lines.slice(start, end).join('\n').trim() }
  }
  // Trailing standalone `[react:...]` line (e.g. `Got it!\n[react:👍]`), never inside an open fence or backtick example.
  if (lines.length > 1) {
    let end = lines.length
    let trailing: string | null = null
    while (end > 0 && !leavesFenceOpen(lines.slice(0, end - 1))) {
      const parsed = parseReactionLine(lines[end - 1], false)
      if (parsed === null) break
      trailing = parsed
      end--
    }
    if (trailing !== null) {
      return { emoji: trailing, rest: lines.slice(0, end).join('\n').trim() }
    }
  }
  return null
}

/**
 * Classify a turn's completed answer before posting or marking:
 * - `quiet`: `[quiet]` alone (when `canMute`), or after a reaction line
 * - `react`: a supported reaction alone (or with a silence answer on an unaddressed turn)
 * - `silent`: an unaddressed turn that says nothing
 * - `text`: normal reply text, optionally accompanied by a reaction
 */
export function classifyAnswer(
  raw: string,
  { quietTurn, reactions, canMute = true, anyUnicode = false }: {
    quietTurn: boolean
    reactions: readonly string[] | null
    canMute?: boolean
    anyUnicode?: boolean
  },
): { kind: 'quiet' | 'react' | 'silent' | 'text'; text: string; reaction: string | null; named?: string } {
  const token = reactionIn(raw)
  const named = token === null ? {} : { named: token.emoji }
  const rest = token === null ? raw : token.rest
  if (canMute && isQuietAnswer(rest)) return { kind: 'quiet', text: '', reaction: null, ...named }
  const supported = token !== null && reactions !== null && (
    reactions.includes(token.emoji)
    || (anyUnicode && isSingleUnicodeEmoji(token.emoji))
  )
  const reaction = supported ? token.emoji : null
  const nothing = rest.trim() === '' || (quietTurn && saysNothing(rest.trim()))
  if (nothing && reaction !== null) return { kind: 'react', text: '', reaction, ...named }
  if (nothing && quietTurn) return { kind: 'silent', text: '', reaction: null, ...named }
  return { kind: 'text', text: rest === '' && token !== null ? token.emoji : rest, reaction, ...named }
}
