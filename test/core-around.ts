/**
 * The plugin booted around a real platform transport, with an agent that records what it is handed.
 *
 * A transport suite proves what its parser lets through; the fake transport proves what the core does with a message.
 * Neither alone shows that a platform's event becomes a turn whose prompt carries what the person sent. This joins
 * them: the suite's own transport (its API stubbed) is the core's, and every user message the core gives the agent
 * is recorded.
 */
import './scratch-dsh-home.ts'   // the recall index must not land in the real ~/.dsh
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'

/**
 * `answer`: each turn completes and answers with it, as a model would; without it a turn ends with no answer.
 * `state`: what the state file starts with. `gone`: sessions whose log is gone; resuming one fails as the harness does.
 */
export function bootAround(transport: unknown, home: string, config: Record<string, unknown> = {}, fake: { answer?: string; state?: Record<string, unknown>; gone?: string[] } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'deepbot-around-'))
  writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify({ sessions: {}, seen: {}, standing: {}, history: {}, ...(fake.state ?? {}) }))
  const logs: string[] = []
  const followups: unknown[] = []
  const agent = (options) => {
    const events: unknown[] = []
    return {
      agent: {
        session: { header: { id: options?.sessionId ?? 's1' }, get seq() { return events.length }, eventAt: (i) => events[i] },
        followup: (message) => {
          followups.push(message)
          if (typeof fake.answer === 'string') {
            events.push({ type: 'turn/start' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: fake.answer }] } } },
              { type: 'turn/end', data: { reason: { kind: 'completed' } } })
          }
        },
        whenIdle: async () => {}, cancel: () => {},
      },
      dispose: async () => {},
    }
  }
  const stubs: Record<string, unknown> = {
    agents: {
      create: async (options) => agent(options),
      resume: async (options) => {
        if ((fake.gone ?? []).includes(options?.resumeSessionId)) throw new Error(`session "${options.resumeSessionId}" not found`)
        return agent(options)
      },
    },
    sessions: { flush: async () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    agentPresets: { resolve: async (id) => ({ id }), acquireScope: () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }), mount: async () => {} },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set: () => {}, defaultPreset: 'standard' },
    // Images reach the model through the harness's attachments service: here, a reference per picture.
    attachments: { saveImages: async (images) => images.map((image, i) => ({ id: `image-${i}`, mediaType: image.mediaType })) },
    fs: { resolve: async () => home, processPath: (path) => path },
  }
  const disposers: Array<() => unknown> = []
  const ctx = {
    get: (name) => stubs[name],
    effect: (fn) => {
      const res = fn()
      if (typeof res === 'function') disposers.push(res)
      return res
    },
    on: (name, fn) => {
      if (name === 'dispose' && typeof fn === 'function') disposers.push(fn)
      return () => {}
    },
    logger: { info: (line) => logs.push(String(line)) },
  }
  apply(ctx, { targetChannels: ['*'], stateDir, transportFactory: () => transport, progressAfterMs: 50, ...config })
  /** The text of each user message the agent was handed. */
  const texts = () => followups.map((message: any) => (message?.content ?? []).map((block) => block?.text ?? '').join(''))
  /** The image blocks of each user message. */
  const images = () => followups.map((message: any) => (message?.content ?? []).filter((block) => block?.type === 'image'))
  /** What the turn whose own message holds `marker` was handed as the conversation so far: everything before that message. */
  const historyOf = (marker: string) => {
    const turn = texts().find((text) => (text.split('[user message]').at(-1) ?? '').includes(marker)) ?? ''
    return turn.split('[user message]').slice(0, -1).join('[user message]')
  }
  const done = () => {
    for (const fn of disposers.splice(0)) {
      try { fn() } catch { /* ignore */ }
    }
    rmSync(stateDir, { recursive: true, force: true })
  }
  return { logs, followups, texts, images, historyOf, stateDir, done }
}

/** A history's lines, its header left out. */
export const body = (text: string) => text.split('\n').slice(1)
/** The lines a history gives as the bot's own. */
export const marked = (text: string) => body(text).filter((line) => line.startsWith('[your earlier message]'))
/** The lines with a square bracket in them, wide ones included. */
export const bracketed = (text: string) => body(text).filter((line) => /[\[\]]/.test(line.normalize('NFKC')))
