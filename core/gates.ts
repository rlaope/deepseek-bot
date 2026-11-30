/**
 * Pure ingress gate predicates and command parsers extracted from the adapter's
 * event loop (`index.ts`). Kept free of I/O and harness dependencies so each
 * gate decision — channel/user allowlists, thread quiet-listening, mute,
 * approval resolution, and direct memory commands — can be tested in isolation.
 */

import { wordIn } from './prompt.js'

/** Whether an inbound channel (or its parent, for threads) is permitted by config. */
export function isChannelAllowed(
  channel: string,
  parent: string | undefined,
  allChannels: boolean,
  targetChannels: readonly string[],
): boolean {
  if (allChannels) return true
  if (targetChannels.includes(channel)) return true
  if (parent !== undefined && targetChannels.includes(parent)) return true
  return false
}

/** Whether a user may interact on a channel given the configured allowlist. */
export function isUserAllowed(
  user: string,
  channel: string,
  localChannel: string,
  allowedUsers: ReadonlySet<string>,
): boolean {
  return allowedUsers.size === 0 || (user === 'local' && channel === localChannel) || allowedUsers.has(user)
}

/** Whether an unaddressed message in a thread is within the active listen window. */
export function shouldHearQuiet(opts: {
  replyMode: string
  threadTs: string | null
  takesPart: boolean
  lastTouchedAt: number
  now: number
  listenMs: number
}): boolean {
  return opts.replyMode === 'thread'
    && opts.threadTs !== null
    && opts.takesPart
    && opts.now - opts.lastTouchedAt < opts.listenMs
}

/** Whether a muted conversation should suppress this message (unaddressed or mode-only). */
export function isMutedForMessage(quiet: boolean, byMode: boolean | undefined, mutedAt: number | undefined): boolean {
  return (quiet || byMode === true) && mutedAt !== undefined
}

/** True when a message contains only whitespace and zero-width formatting characters. */
export function isWordlessText(text: string): boolean {
  return text.replace(/[\s\u200b-\u200f\u2060\ufeff]+/gu, '') === ''
}

export type ApprovalDecision = 'none' | 'wrong-user' | 'allow' | 'deny'

/** Classify whether an inbound prompt resolves a pending tool approval. */
export function classifyApprovalReply(opts: {
  prompt: string
  quiet: boolean
  senderUser: string
  requesterUser: string | undefined
  requireSameUser: boolean
  approveWords: readonly string[]
  denyWords: readonly string[]
  buttonAllowWords: readonly string[]
  buttonDenyWords: readonly string[]
}): ApprovalDecision {
  const yes = opts.quiet ? opts.buttonAllowWords : opts.approveWords
  const no = opts.quiet ? opts.buttonDenyWords : opts.denyWords
  if (opts.quiet && (opts.requesterUser === undefined || opts.requesterUser !== opts.senderUser)) {
    return 'none'
  }
  const isYes = wordIn(opts.prompt, yes)
  const isNo = wordIn(opts.prompt, no)
  if (!isYes && !isNo) return 'none'
  if (opts.requesterUser !== undefined && opts.requireSameUser && opts.senderUser !== opts.requesterUser) {
    return 'wrong-user'
  }
  return isYes ? 'allow' : 'deny'
}

export type RememberMatch = { matched: false } | { matched: true; fact: string }

/**
 * Parse an explicit colon-form `remember:` command (en / ko / zh) so ordinary
 * conversation sentences are never hijacked.
 */
export function matchRememberCommand(prompt: string): RememberMatch {
  const trimmed = prompt.trim()
  const rem = /^(?:remember|기억해줘|기억해|메모해줘|记住)\s*[:：]\s*(.*)$/is.exec(trimmed)
  if (rem === null) return { matched: false }
  return { matched: true, fact: rem[1].trim() }
}

export type ForgetMatch = { matched: false } | { matched: true; query: string }

/**
 * Parse a `forget` command against the configured trigger words.
 * Explicit colon syntax always matches; bare-space syntax only matches short
 * single-line commands without sentence punctuation or conversational continuations.
 */
export function matchForgetCommand(prompt: string, forgetWords: readonly string[]): ForgetMatch {
  if (forgetWords.length === 0) return { matched: false }
  const trimmed = prompt.trim()
  const lower = trimmed.toLowerCase()
  const matched = forgetWords
    .slice()
    .sort((a, b) => b.length - a.length)
    .find((w) => {
      const wl = w.toLowerCase()
      if (lower === wl) return true
      if (lower.startsWith(`${wl}:`) || lower.startsWith(`${wl}：`)) return true
      if (!lower.startsWith(`${wl} `)) return false
      const rest = trimmed.slice(wl.length).trim()
      if (rest.includes('\n') || rest.length > 80 || /[,.;!?]/.test(rest)) return false
      if (/^(?:what|about|that|it|me|to|if|whether|how|why|when)\b/i.test(rest)) return false
      if (/^(?:버렸|버림|버리|먹었|먹음|먹고|고\s|는데|지만)/.test(rest)) return false
      return true
    })
  if (matched === undefined) return { matched: false }
  const query = trimmed.slice(matched.length).replace(/^[\s:：]+/, '').trim()
  return { matched: true, query }
}
