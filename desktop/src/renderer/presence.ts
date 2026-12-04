/**
 * What the companion is told about the conversation: one phase, worked out only from what the gateway says
 * on the socket and what this window did itself. Nothing here guesses at the model's reasoning or progress.
 *
 * The socket has no "this turn failed" frame. The gateway stops typing first and posts second: a turn's
 * own reply is the post marked `answer`, and what it says when a turn failed is a post without that mark.
 * So a turn's end is read from the post that follows it: the answer is a completion, anything else is
 * trouble, and no post at all (a turn that was stopped, or told to stay quiet) is neither. The text of
 * what went wrong is the gateway's own message in the transcript, never only the face.
 */
import type { ServerFrame } from '../../../tui/protocol.ts'

export type Phase =
  /** No gateway yet, on the first attempt. */
  | 'connecting'
  /** The connection was lost, or never made. */
  | 'offline'
  | 'idle'
  /** The person is writing a message. */
  | 'composing'
  /** A turn runs and no answer text is arriving. */
  | 'thinking'
  /** Answer text is arriving. */
  | 'responding'
  /** A turn ended with its answer. Says nothing about whether the answer is right. */
  | 'done'
  /** A turn ended without an answer, or the gateway refused something. */
  | 'trouble'

export type LinkState = 'connecting' | 'connected' | 'disconnected'

export type PresenceEvent =
  | { type: 'link'; state: LinkState }
  | { type: 'frame'; frame: ServerFrame }
  | { type: 'compose'; active: boolean }
  /** This window asked the gateway to stop. */
  | { type: 'cancel' }
  | { type: 'tick' }

interface Turn {
  answered: boolean
  cancelled: boolean
  streaming: boolean
}

export interface PresenceState {
  link: LinkState
  everConnected: boolean
  /** Turns running or waiting; each still sends its typing-off. */
  busy: number
  /** Typing-offs still to come that end a withdrawn message, not the running turn. */
  withdrawing: number
  turn: Turn | null
  composing: boolean
  /** A turn has ended and its post has not come yet: what it was doing, shown on until it does. */
  pending: { streaming: boolean; until: number } | null
  outcome: { kind: 'done' | 'trouble'; until: number } | null
  /** Counts turns that ended with their answer: a change is the cue for the completion gesture. */
  completed: number
  /** Counts running turns whose typing stopped, however they ended: the window closes its streamed text on a change. */
  finished: number
}

export const DONE_MS = 2600
export const TROUBLE_MS = 5000
/** How long a turn's post is waited for after its typing stops. It follows within a moment, or not at all. */
export const POST_WAIT_MS = 3000

export function initialPresence(): PresenceState {
  return { link: 'connecting', everConnected: false, busy: 0, withdrawing: 0, turn: null, composing: false, pending: null, outcome: null, completed: 0, finished: 0 }
}

const freshTurn = (): Turn => ({ answered: false, cancelled: false, streaming: false })

/** The running turn's typing stopped. A stopped turn is shown as nothing at all; any other waits for its post. */
function ended(s: PresenceState, turn: Turn | null, now: number): void {
  s.finished++
  s.outcome = null
  s.pending = null
  if (turn === null || turn.cancelled) return
  // Its answer came before its typing stopped: nothing is left to wait for.
  if (turn.answered) { complete(s, now); return }
  s.pending = { streaming: turn.streaming, until: now + POST_WAIT_MS }
}

function complete(s: PresenceState, now: number): void {
  s.completed++
  // Shown once nothing runs: while a later turn does, the phase is that turn's.
  s.outcome = { kind: 'done', until: now + DONE_MS }
}

function onFrame(s: PresenceState, frame: ServerFrame, now: number): void {
  switch (frame.type) {
    case 'ready': {
      const n = Number.isFinite(frame.busy) ? Math.max(0, Math.floor(frame.busy)) : 0
      s.withdrawing = 0
      s.busy = n
      // A turn found running on (re)connect: its earlier frames were not seen here, so its end is judged from now.
      s.turn = n > 0 ? (s.turn ?? freshTurn()) : null
      return
    }
    case 'typing': {
      if (frame.on) {
        if (s.busy++ === 0) { s.turn = freshTurn(); s.outcome = null; s.pending = null; s.withdrawing = 0 }
        return
      }
      if (s.busy === 0) return
      s.busy--
      if (s.busy === 0) {
        s.withdrawing = 0
        const turn = s.turn
        s.turn = null
        ended(s, turn, now)
      } else if (s.withdrawing > 0) {
        // A waiting message that was taken back ended: the running turn is still the same one.
        s.withdrawing--
      } else {
        // The running turn ended and the next one starts at once.
        const turn = s.turn
        s.turn = freshTurn()
        ended(s, turn, now)
      }
      return
    }
    case 'stream': {
      if (s.turn === null) return
      if (frame.kind === 'text') s.turn.streaming = true
      else if (frame.kind !== 'tool.result') s.turn.streaming = false
      return
    }
    case 'post':
      if (s.pending !== null) {
        // The post of the turn that just ended. A message being edited, or one that asks for a button, is not it.
        if (frame.answer) { s.pending = null; complete(s, now) }
        else if (frame.replace === null && frame.buttons.length === 0) {
          s.pending = null
          s.outcome = { kind: 'trouble', until: now + TROUBLE_MS }
        }
      } else if (frame.answer && s.turn !== null) s.turn.answered = true
      return
    case 'withdrawn':
      // A stop is told before the typing of what it withdrew stops. Told after a typing-off, it is a waiting
      // message that ran out of time as its turn came: the turn that just "ended" was that message, not a turn.
      if (frame.stop === true && s.pending !== null) {
        s.pending = null
        s.withdrawing = Math.max(0, frame.ids.length - 1)
        return
      }
      if (s.busy === 0) return
      s.withdrawing = frame.stop === true ? frame.ids.length : s.withdrawing + frame.ids.length
      if (frame.stop === true && s.turn !== null) s.turn.cancelled = true
      return
    case 'error':
      // The gateway has no stop word configured: the stop this window asked for did not happen.
      if (frame.code === 'cancel-unsupported' && s.turn !== null) s.turn.cancelled = false
      if (s.busy === 0) s.outcome = { kind: 'trouble', until: now + TROUBLE_MS }
      return
    case 'info':
      if (frame.kind === 'error' && s.busy === 0) s.outcome = { kind: 'trouble', until: now + TROUBLE_MS }
      return
    default:
      return
  }
}

/** Apply one event. Returns a new state; `now` is in milliseconds. */
export function reduce(prev: PresenceState, event: PresenceEvent, now: number): PresenceState {
  const s: PresenceState = { ...prev, turn: prev.turn === null ? null : { ...prev.turn }, pending: prev.pending === null ? null : { ...prev.pending }, outcome: prev.outcome === null ? null : { ...prev.outcome } }
  switch (event.type) {
    case 'link':
      s.link = event.state
      if (event.state === 'connected') s.everConnected = true
      // What ran is not known while the link is down; the gateway's `ready` says how many turns still run.
      else { s.busy = 0; s.withdrawing = 0; s.turn = null; s.pending = null; s.outcome = null }
      break
    case 'frame':
      onFrame(s, event.frame, now)
      break
    case 'compose':
      s.composing = event.active
      break
    case 'cancel':
      if (s.turn !== null) s.turn.cancelled = true
      break
    case 'tick':
      break
  }
  if (s.outcome !== null && now >= s.outcome.until) s.outcome = null
  // No post came: the turn said nothing, and nothing is made of that.
  if (s.pending !== null && now >= s.pending.until) s.pending = null
  return s
}

export function phaseOf(s: PresenceState): Phase {
  if (s.link !== 'connected') return s.link === 'connecting' && !s.everConnected ? 'connecting' : 'offline'
  if (s.busy > 0) return s.turn?.streaming === true ? 'responding' : 'thinking'
  if (s.pending !== null) return s.pending.streaming ? 'responding' : 'thinking'
  if (s.outcome !== null) return s.outcome.kind
  if (s.composing) return 'composing'
  return 'idle'
}

/** What the panel says under the companion, so a state is never carried by the face alone. */
export const PHASE_LABEL: Record<Phase, string> = {
  connecting: 'Connecting to the gateway…',
  offline: 'Not connected',
  idle: 'Here',
  composing: 'Listening',
  thinking: 'Working on it',
  responding: 'Answering',
  done: 'Done',
  trouble: 'That did not go through',
}
