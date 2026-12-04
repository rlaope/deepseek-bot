/**
 * The phase the companion is shown, from the gateway's frames alone. Each case is a sequence the
 * gateway really sends (see transports/local.ts), and what must and must not be shown for it.
 */
import assert from 'node:assert/strict'
import type { ServerFrame } from '../../tui/protocol.ts'
import { DONE_MS, initialPresence, phaseOf, POST_WAIT_MS, reduce, TROUBLE_MS, type PresenceEvent, type PresenceState } from '../src/renderer/presence.ts'

let now = 0
function run(state: PresenceState, ...events: Array<PresenceEvent | ServerFrame | number>): PresenceState {
  for (const e of events) {
    if (typeof e === 'number') { now += e; state = reduce(state, { type: 'tick' }, now); continue }
    const event: PresenceEvent = e.type === 'link' || e.type === 'compose' || e.type === 'cancel' || e.type === 'tick' || e.type === 'frame' ? e as PresenceEvent : { type: 'frame', frame: e as ServerFrame }
    state = reduce(state, event, now)
  }
  return state
}
const connected = () => run(initialPresence(), { type: 'link', state: 'connected' }, { type: 'ready', version: 1, conversation: 'c', workspace: '', tenant: null, model: 'm', busy: 0 })
const on: ServerFrame = { type: 'typing', on: true }
const off: ServerFrame = { type: 'typing', on: false }
const text: ServerFrame = { type: 'stream', kind: 'text', text: 'hi' }
const answer: ServerFrame = { type: 'post', ts: '1', text: 'hi', replace: null, buttons: [], answer: true }
const failure: ServerFrame = { type: 'post', ts: '2', text: 'The run failed: x', replace: null, buttons: [], answer: false }

// before any gateway: connecting, not trouble; once lost: offline
assert.equal(phaseOf(initialPresence()), 'connecting')
assert.equal(phaseOf(run(connected(), { type: 'link', state: 'disconnected' })), 'offline')
assert.equal(phaseOf(run(connected(), { type: 'link', state: 'connecting' })), 'offline', 'a retry after a loss is still offline')

// an answered turn, in the order the gateway sends it: typing stops, then the answer is posted
let s = connected()
assert.equal(phaseOf(s), 'idle')
s = run(s, { type: 'compose', active: true })
assert.equal(phaseOf(s), 'composing')
s = run(s, { type: 'compose', active: false }, on)
assert.equal(phaseOf(s), 'thinking')
s = run(s, text)
assert.equal(phaseOf(s), 'responding')
s = run(s, { type: 'stream', kind: 'tool', name: 'read' })
assert.equal(phaseOf(s), 'thinking', 'a tool call is work again, not answering')
s = run(s, { type: 'stream', kind: 'tool.result', callId: 'c', ok: true, text: '' }, text, off)
assert.equal(phaseOf(s), 'responding', 'between the typing stopping and the post, nothing is concluded')
assert.equal(s.completed, 0)
s = run(s, answer)
assert.equal(phaseOf(s), 'done')
assert.equal(s.completed, 1)
s = run(s, DONE_MS + 1)
assert.equal(phaseOf(s), 'idle', 'the completion is shown for a while, then she is simply there')

// reasoning is not answering
s = run(connected(), on, { type: 'stream', kind: 'thinking', text: 'hm' })
assert.equal(phaseOf(s), 'thinking')

// a turn whose post is not the answer is trouble, and never a completion
s = run(connected(), on, off, failure)
assert.equal(phaseOf(s), 'trouble')
assert.equal(s.completed, 0)
assert.equal(phaseOf(run(s, TROUBLE_MS + 1)), 'idle')

// a control for the case above: the same frames with the answer mark are a completion
assert.equal(phaseOf(run(connected(), on, off, { ...failure, answer: true } as ServerFrame)), 'done')

// a turn that ends and posts nothing (told to stay quiet): neither, once the wait is over
s = run(connected(), on, text, off)
assert.equal(phaseOf(s), 'responding')
s = run(s, POST_WAIT_MS + 1)
assert.equal(phaseOf(s), 'idle')
assert.equal(s.completed, 0)

// a message being edited, or one asking for a button, is not the ended turn's post
s = run(connected(), on, off, { ...failure, replace: '9' } as ServerFrame, { ...failure, buttons: [{ id: 'x', label: 'x' }] } as ServerFrame)
assert.equal(phaseOf(s), 'thinking', 'still waiting for the turn\'s own post')
assert.equal(phaseOf(run(s, answer)), 'done')

// the answer posted before the typing stops is a completion too
assert.equal(phaseOf(run(connected(), on, text, answer, off)), 'done')

// a stop from this window: straight back, no completion and no trouble, whatever is posted after
s = run(connected(), on, text, { type: 'cancel' }, off)
assert.equal(phaseOf(s), 'idle')
s = run(s, failure)
assert.equal(phaseOf(s), 'idle', 'a stopped turn\'s report is not trouble')
assert.equal(s.completed, 0)

// a stop told by the gateway (another screen on the same conversation asked for it)
s = run(connected(), on, { type: 'withdrawn', ids: [], asked: [], stop: true }, off)
assert.equal(phaseOf(s), 'idle')

// a stop with one message waiting: its typing-off is not the running turn's end
s = run(connected(), on, on, { type: 'withdrawn', ids: ['#1'], asked: [], stop: true }, off)
assert.equal(phaseOf(s), 'thinking', 'the running turn has not ended yet')
s = run(s, off)
assert.equal(phaseOf(s), 'idle')
assert.equal(s.completed, 0)

// two turns in a row: the first's answer counts for the first, and the second is judged on its own
s = run(connected(), on, on, text, off, answer)
assert.equal(phaseOf(s), 'thinking', 'the second turn is running')
assert.equal(s.completed, 1)
s = run(s, off, failure)
assert.equal(phaseOf(s), 'trouble', 'the first turn\'s answer does not cover the second')
assert.equal(s.completed, 1)

// a waiting message runs out of time as its turn comes: typing-off first, then withdrawn. It is not a turn,
// and the turns after it are still judged each on its own
s = run(connected(), on, on, text, off, answer, off, { type: 'withdrawn', ids: ['b'], asked: [], stop: true })
assert.equal(phaseOf(s), 'idle', 'an expired message is neither a completion nor trouble')
assert.equal(s.completed, 1)
s = run(s, DONE_MS + 1, on, on, text, off, answer)
assert.equal(s.completed, 2)
s = run(s, off, failure)
assert.equal(phaseOf(s), 'trouble', 'a failure after an expired message is still trouble')
assert.equal(s.completed, 2)

// the gateway has no stop word: the stop did not happen, and the answer is a completion
s = run(connected(), on, { type: 'cancel' }, { type: 'error', code: 'cancel-unsupported', message: 'x' }, off, answer)
assert.equal(phaseOf(s), 'done')

// reconnecting into a running turn
s = run(initialPresence(), { type: 'link', state: 'connected' }, { type: 'ready', version: 1, conversation: 'c', workspace: '', tenant: null, model: 'm', busy: 1 })
assert.equal(phaseOf(s), 'thinking')
assert.equal(phaseOf(run(s, off, answer)), 'done')

// the gateway refusing something, with nothing running
assert.equal(phaseOf(run(connected(), { type: 'error', code: 'too-large', message: 'x' })), 'trouble')
// a stray typing-off does not go below zero
assert.equal(run(connected(), off).busy, 0)

process.stdout.write('presence: ok\n')
