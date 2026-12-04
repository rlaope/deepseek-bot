/**
 * A stand-in gateway for the window: the terminal's socket protocol, with turns scripted by a word in
 * the message. No model, no harness. It exists so every state the window shows can be reached on demand.
 *
 *   node test/fake-gateway.ts <socket path>
 *
 *   fail     the turn ends with the gateway's failure message and no answer
 *   slow     eight seconds of work before the answer
 *   tool     a tool call, its result, then the answer
 *   approve  an approval request with buttons; the turn goes on when one is pressed
 *   ask      a question; the turn goes on when it is answered
 *   code     the answer is a fenced code block
 *   (else)   a short pause, the answer streamed, the answer posted
 */
import { existsSync, unlinkSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { encode, FrameReader, PROTOCOL_VERSION, type ServerFrame } from '../../tui/protocol.ts'

const path = process.argv[2]
if (path === undefined) { process.stderr.write('usage: node test/fake-gateway.ts <socket path>\n'); process.exit(2) }
if (existsSync(path)) unlinkSync(path)

const ANSWER = 'Here is a **short answer**.\n\n- one point\n- another, with `code`\n\nAnd a closing line that is long enough to wrap in a narrow window so the layout can be looked at.'
const CODE = 'Like this:\n\n```sh\npnpm run build\n```'
let stamp = 0

function serve(socket: Socket): void {
  const reader = new FrameReader()
  const say = (frame: ServerFrame) => { if (!socket.destroyed) socket.write(encode(frame)) }
  let conversation: string | null = null
  let busy = 0
  /** The running turn's timers and waits, so a stop ends it where it is. */
  let running: { timers: Array<ReturnType<typeof setTimeout>>; waiting: (() => void) | null } | null = null
  /** One turn at a time, as in the gateway: later messages wait, each already "typing". */
  const waiting: string[] = []

  const later = (ms: number) => new Promise<void>((resolve) => { running?.timers.push(setTimeout(resolve, ms)) })
  const waitFor = () => new Promise<void>((resolve) => { if (running !== null) running.waiting = resolve })

  function take(text: string): void {
    busy++
    say({ type: 'typing', on: true })
    if (running === null) void turn(text)
    else waiting.push(text)
  }

  async function turn(text: string): Promise<void> {
    const mine = { timers: [] as Array<ReturnType<typeof setTimeout>>, waiting: null as (() => void) | null }
    running = mine
    const alive = () => running === mine
    // As the adapter does: typing stops first, and the turn's post comes after it.
    const end = (post: ServerFrame) => {
      if (!alive()) return
      running = null
      busy--
      say({ type: 'typing', on: false })
      say(post)
      const next = waiting.shift()
      if (next !== undefined) void turn(next)
    }

    if (/\bfail\b/i.test(text)) {
      await later(900)
      if (!alive()) return
      return end({ type: 'post', ts: `m${++stamp}`, text: 'The run failed: the model did not answer', replace: null, buttons: [], answer: false })
    }
    await later(/\bslow\b/i.test(text) ? 8000 : 700)
    if (!alive()) return
    if (/\btool\b/i.test(text)) {
      say({ type: 'stream', kind: 'tool', name: 'read', callId: 'c1', title: 'read notes/today.md' })
      await later(600)
      if (!alive()) return
      say({ type: 'stream', kind: 'tool.result', callId: 'c1', ok: true, text: 'ok', lines: 3 })
      await later(300)
    }
    if (/\bapprove\b/i.test(text)) {
      const ts = `m${++stamp}`
      const key = `approval:allow:local:${conversation}`
      say({ type: 'post', ts, text: 'This wants to run `rm -rf build`. Allow it?', replace: null, answer: false, buttons: [{ id: key, label: 'Allow', style: 'primary' }, { id: key.replace(':allow:', ':deny:'), label: 'Deny', style: 'danger' }] })
      await waitFor()
      if (!alive()) return
      say({ type: 'post', ts, text: 'Decided.', replace: ts, answer: false, buttons: [] })
    }
    if (/\bask\b/i.test(text)) {
      say({ type: 'question', id: 'q1', questions: [{ id: 'a', question: 'Which one?', options: [{ label: 'This' }, { label: 'That', description: 'the other one' }], multiSelect: false }] })
      await waitFor()
      if (!alive()) return
      say({ type: 'question.close', id: 'q1' })
    }
    if (!alive()) return
    const answer = /\bcode\b/i.test(text) ? CODE : ANSWER
    for (const piece of answer.match(/.{1,14}/gs) ?? []) {
      say({ type: 'stream', kind: 'text', text: piece })
      await later(90)
      if (!alive()) return
    }
    end({ type: 'post', ts: `m${++stamp}`, text: answer, replace: null, buttons: [], answer: true })
  }

  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    for (const r of reader.push(chunk)) {
      const frame = r.frame as { type: string; [key: string]: unknown } | undefined
      if (frame === undefined) continue
      if (frame.type === 'hello') {
        if (frame.resume === true && frame.conversation === 'gone') { say({ type: 'error', code: 'no-conversation', message: 'no such conversation', hello: true }); continue }
        conversation = typeof frame.conversation === 'string' ? frame.conversation : `fake-${Date.now().toString(36)}`
        say({ type: 'ready', version: PROTOCOL_VERSION, conversation, workspace: '{HOME}/dsh-agent', tenant: null, model: 'fake-model', effort: null, busy })
      } else if (frame.type === 'message') {
        take(String(frame.text))
      } else if (frame.type === 'cancel') {
        // A stop: what waited is taken back, and the running turn ends without an answer.
        const taken = waiting.splice(0)
        say({ type: 'withdrawn', ids: taken.map((_, i) => `#${i + 1}`), asked: [], stop: true })
        for (const _ of taken) { busy--; say({ type: 'typing', on: false }) }
        if (running !== null) {
          for (const timer of running.timers) clearTimeout(timer)
          running = null
          busy--
          say({ type: 'typing', on: false })
        } else say({ type: 'post', ts: `m${++stamp}`, text: 'Nothing is running right now.', replace: null, buttons: [], answer: false })
      } else if (frame.type === 'action' || frame.type === 'answer') {
        const go = running?.waiting
        if (running !== null) running.waiting = null
        go?.()
      } else if (frame.type === 'history') {
        say({ type: 'history', items: [{ role: 'user', text: 'an earlier question' }, { role: 'assistant', text: 'an earlier answer' }] })
      }
    }
  })
  socket.on('error', () => {})
}

const server = createServer(serve)
server.listen(path, () => process.stdout.write(`fake gateway on ${path}\n`))
const stop = () => { server.close(); try { unlinkSync(path) } catch { /* gone */ } process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
