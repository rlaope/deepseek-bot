/**
 * Neutral markers and answer classification shared by the core adapter and every transport.
 *
 * Kept outside both `index.ts` and `transports/` so the core never imports transport modules
 * for shared constants and transports never depend on the core.
 */

export type MarksMode = 'progress' | 'simple' | 'off'
export const MARKS_MODES: readonly MarksMode[] = ['progress', 'simple', 'off']

/** What the model may put on a message, on every platform that has the emoji: each platform maps the ones it has. */
export const REACTIONS = ['👍', '👎', '✅', '❌', '👀', '🙏', '🔥', '🎉', '😂', '❤️', '🤔', '🫡'] as const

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

/**
 * The model's reaction, `[react:👍]`: the whole answer, or its first line with the answer after it (`rest`).
 */
export function reactionIn(text: string): { emoji: string; rest: string } | null {
  const answer = text.trim()
  const cut = answer.indexOf('\n')
  const first = unwrapped((cut === -1 ? answer : answer.slice(0, cut)).trim())
  const token = /^\[react:([^\]\s]+)\]$/.exec(first)
  if (token === null) return null
  return {
    emoji: REACTIONS.find((e) => bareEmoji(e) === bareEmoji(token[1])) ?? token[1],
    rest: cut === -1 ? '' : answer.slice(cut + 1).trim(),
  }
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
  { quietTurn, reactions, canMute = true }: { quietTurn: boolean; reactions: readonly string[] | null; canMute?: boolean },
): { kind: 'quiet' | 'react' | 'silent' | 'text'; text: string; reaction: string | null; named?: string } {
  const token = reactionIn(raw)
  const named = token === null ? {} : { named: token.emoji }
  const rest = token === null ? raw : token.rest
  if (canMute && isQuietAnswer(rest)) return { kind: 'quiet', text: '', reaction: null, ...named }
  const reaction = token !== null && reactions !== null && reactions.includes(token.emoji) ? token.emoji : null
  const nothing = rest.trim() === '' || (quietTurn && saysNothing(rest.trim()))
  if (nothing && reaction !== null) return { kind: 'react', text: '', reaction, ...named }
  if (nothing && quietTurn) return { kind: 'silent', text: '', reaction: null, ...named }
  return { kind: 'text', text: rest === '' && token !== null ? token.emoji : rest, reaction, ...named }
}
