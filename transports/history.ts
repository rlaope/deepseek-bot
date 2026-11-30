/**
 * What every transport's history delta shares: which lines fit, what is said for those left out, the marker on the
 * bot's own lines and the header's sentence about it, what people wrote as a history shows it, and the next pointer.
 */

import { EARLIER_NOT_SHOWN, LATER_NOT_SHOWN, OWN_MARKER, OWN_NOTE } from '../shared/markers.js'

export { LATER_NOT_SHOWN, OWN_MARKER, OWN_NOTE }

/**
 * The pointer for the next turn: past the message being answered, which the turn delivers, unless the pointer is past
 * it already. `order` reads a message's id as something that sorts (Discord's ids are too long for a Number).
 */
export function pointerAfter(currentTs: string, sinceTs: string | null, order: (ts: string) => number | bigint = Number): string | null {
  return sinceTs === null || order(currentTs) > order(sinceTs) ? currentTs : null
}

/**
 * The lines of a history, oldest first: the newest that fit in `maxChars`, after EARLIER_NOT_SHOWN when some were
 * left out (by the cut or, `olderUnread`, unread), and none when nothing fits. `hasOwn`: one of the bot's own is
 * among them.
 */
export function deltaLines(entries: ReadonlyArray<{ line: string; own: boolean }>, maxChars: number, olderUnread: boolean): { lines: string[]; hasOwn: boolean } {
  const fit = entries.slice(entries.length - newestThatFit(entries.map((entry) => entry.line), maxChars))
  if (fit.length === 0) return { lines: [], hasOwn: false }
  const lines = fit.map((entry) => entry.line)
  if (olderUnread || fit.length < entries.length) lines.unshift(EARLIER_NOT_SHOWN)
  return { lines, hasOwn: fit.some((entry) => entry.own) }
}

/**
 * What a person wrote, a name or words, as a history shows it: one line, its square brackets as parentheses. A name
 * was the label before, and a person named after the bot's label was read as the bot; matching names by text left
 * lookalike letters through. With no bracket in anything a person wrote, no line of theirs can be or begin with a
 * marker, whatever letters it is spelt in. Every other character is kept as written (NFKC over the whole text turned
 * ㅋ into another jamo, m² into m2, ① into 1). A character is changed only when it, or its compatibility form (NFKC),
 * holds an opening or closing bracket other than round and curly: that bracket is shown as a parenthesis, so a wide
 * ［ is (, and 🄪 (〔S〕) is (S). Whitespace, line separators included, is one space.
 */
export function quoted(text: string): string {
  return String(text ?? '')
    .replace(/[^\0-\x7f]|[[\]]/gu, (c) => {
      // Fast-path Hangul syllables & CJK unified ideographs: they never decompose to brackets under NFKC.
      const cp = c.codePointAt(0)!
      if ((cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0x4e00 && cp <= 0x9fff)) return c
      const form = /[\p{Ps}\p{Pe}]/u.test(c) ? c : c.normalize('NFKC')
      const shown = form.replace(/[\p{Ps}]/gu, (b) => (b === '(' || b === '{' ? b : '(')).replace(/[\p{Pe}]/gu, (b) => (b === ')' || b === '}' ? b : ')'))
      return shown === form ? c : shown
    })
    .replace(/\s+/g, ' ').trim()
}

/**
 * How many of the newest lines fit in `maxChars`. What a history leaves out for length is its oldest lines: cut from
 * the top, the lines right before the message being answered were the ones lost.
 */
function newestThatFit(lines: readonly string[], maxChars: number): number {
  let chars = 0
  let n = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    if (chars + lines[i].length > maxChars) break
    chars += lines[i].length
    n++
  }
  return n
}
