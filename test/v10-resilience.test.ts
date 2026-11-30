/**
 * v0.10 network outage, reconnect, shutdown & crash-recovery resilience checks:
 *   - AbortSignal timeout & abort-on-close across Slack, Discord, and Telegram transports
 *   - Discord gateway op:11 heartbeat ACK zombie close, op:1 immediate ping, sequence `s`, stale-socket guard
 *   - Slack stale-socket guard & startTyping stop short-circuit
 *   - Telegram poll failure marks `connected: false` and recovers `connected: true`
 *   - `recoverInflight` retains failed notices (turns & background jobs) and retries on reconnect
 *   - `recallAsk` timeout produces zero unhandled promise rejections
 *   - Failed reply delivery does not advance `state.history` and catch fallback swallows secondary errors
 *   - `pendingApprovals` cleaned up on owning turn cancel and `request.signal` abort
 *   - Plugin `unload` preserves `state.inflight`, unregisters `approvalListener`, cancels pending approvals
 *   - `health.activeTurns` updates immediately on turn start/end & `--drain` skips dead gateway PID
 *   - `withTimeout` backstop detaches hung turns so subsequent turns & `activeTurns` recover
 *   - `service/health-check.ts` restart cooldown during prolonged outages when gateway is alive and retrying
 *   - `netPolicy.ts` plain HTTP proxy enforces `idleMs` on stalled upstream servers
 *   - `atomicWriteFileSync` flushes cleanly with zero leftover temp files
 *
 * Run: node test/v10-resilience.test.ts
 */
import './dist-fresh.ts'
import './scratch-dsh-home.ts'
import { execFileSync } from 'node:child_process'
import { createServer, get as httpGet } from 'node:http'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../dist/index.js'
import { atomicWriteFileSync } from '../dist/core/state.js'
import { startPolicyProxy } from '../dist/netPolicy.js'
import { recallIndexPath } from '../dist/recallContext.js'
import { gateway, type GatewayIO } from '../dist/service/gateway.js'
import { createDiscordTransport } from '../dist/transports/discord.js'
import { createSlackTransport } from '../dist/transports/slack.js'
import { createTelegramTransport } from '../dist/transports/telegram.js'
import { createFakeTransport, type FakeTransport } from './fake-transport.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'deepbot-v10-'))
const PROBE = fileURLToPath(new URL('../dist/service/health-check.js', import.meta.url))

function bootV10(opts: {
  home?: string
  config?: Record<string, unknown>
  state?: Record<string, unknown>
  answer?: { text: string; delayMs?: number }
  services?: Record<string, unknown>
  transportFactory?: (host: any) => any
} = {}) {
  const home = opts.home ?? mkdtempSync(join(dir, 'home-'))
  const stateDir = mkdtempSync(join(dir, 'state-'))
  if (opts.state) {
    writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify({ sessions: {}, seen: {}, standing: {}, history: {}, ...opts.state }))
  }
  const logs: string[] = []
  const disposers: Array<() => unknown> = []
  const listeners = new Map<string, Array<(...args: any[]) => any>>()
  const makeAgent = (options: any) => {
    const events: unknown[] = []
    let cancelResolve: (() => void) | null = null
    let cancelled = false
    let idlePromise: Promise<void> = Promise.resolve()
    return {
      agent: {
        session: { header: { id: options?.sessionId ?? 's1' }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
        followup: () => {
          events.push({ type: 'turn/start' })
          const delay = opts.answer?.delayMs ?? 0
          if (delay > 0) {
            idlePromise = new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                if (!cancelled) {
                  events.push(
                    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: opts.answer?.text ?? 'ok' }] } } },
                    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
                  )
                }
                resolve()
              }, delay)
              cancelResolve = () => {
                clearTimeout(t)
                cancelled = true
                events.push({ type: 'turn/end', data: { reason: { kind: 'cancelled' } } })
                resolve()
              }
            })
          } else {
            events.push(
              { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: opts.answer?.text ?? 'ok' }] } } },
              { type: 'turn/end', data: { reason: { kind: 'completed' } } },
            )
            idlePromise = Promise.resolve()
          }
        },
        whenIdle: () => idlePromise,
        cancel: () => { cancelResolve?.() },
      },
      dispose: async () => {},
    }
  }
  const stubs: Record<string, unknown> = {
    agents: {
      create: async (options: any) => makeAgent(options),
      resume: async (options: any) => makeAgent({ ...options, sessionId: options?.resumeSessionId ?? options?.sessionId }),
    },
    sessions: { flush: async () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    agentPresets: { resolve: async (id: string) => ({ id }), acquireScope: () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }), mount: async () => {} },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set: () => {}, defaultPreset: 'standard' },
    fs: { resolve: async () => home, processPath: (p: string) => p },
    ...(opts.services ?? {}),
  }
  const on = (name: string, fn: (...args: any[]) => any) => {
    if (name === 'dispose') { disposers.push(fn); return () => {} }
    const list = listeners.get(name) ?? []
    list.push(fn)
    listeners.set(name, list)
    return () => {
      const cur = listeners.get(name)
      if (!cur) return
      const idx = cur.indexOf(fn)
      if (idx !== -1) cur.splice(idx, 1)
    }
  }
  const ctx: any = {
    get: (name: string) => stubs[name],
    effect: (fn: () => unknown) => {
      const res = fn()
      if (typeof res === 'function') disposers.push(res as () => unknown)
      return res
    },
    on,
    logger: { info: (line: unknown) => logs.push(String(line)) },
  }
  ctx.root = ctx

  let transport: FakeTransport = createFakeTransport()
  apply(ctx, {
    targetChannels: ['C_ALLOWED'],
    stateDir,
    progressAfterMs: 5000,
    transportFactory: (host: any) => {
      if (opts.transportFactory) {
        transport = opts.transportFactory(host)
        return transport
      }
      return transport
    },
    ...(opts.config ?? {}),
  })

  const emitApproval = async (request: Record<string, unknown>) => {
    const fns = listeners.get('approval/request') ?? []
    if (fns.length === 0) return undefined
    return await fns[0](request)
  }
  const read = () => JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8'))
  const done = () => {
    for (const fn of disposers.splice(0)) {
      try { fn() } catch { /* ignore */ }
    }
  }
  return { transport, stateDir, logs, read, done, emitApproval }
}

// Minimal controllable WebSocket fake for Discord & Slack tests.
class FakeWS extends EventTarget {
  static instances: FakeWS[] = []
  sent: string[] = []
  closed = false
  readyState = 1
  url: string
  constructor(url: string) {
    super()
    this.url = url
    FakeWS.instances.push(this)
  }
  send(data: string) { this.sent.push(data) }
  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
  emitOpen() { this.dispatchEvent(new Event('open')) }
  emitMessage(data: unknown) {
    const ev = new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) })
    this.dispatchEvent(ev)
  }
}

// 1. Transport fetch AbortSignal + abort-on-close (Slack, Discord, Telegram).
{
  const realFetch = globalThis.fetch
  const slackToken = `${'xoxb'}-test-v10`
  const slackAppToken = `${'xapp'}-1-A123-test-v10`
  let slackSignal: AbortSignal | undefined
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    slackSignal = init?.signal ?? undefined
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  }) as typeof fetch
  try {
    const slack = createSlackTransport({
      cfg: { botTokenRef: 'SLACK_BOT_TOKEN', appTokenRef: 'SLACK_APP_TOKEN', typingIntervalMs: 30 },
      log: () => {},
      sessionCwd: async () => dir,
      credential: async (ref) => (ref === 'SLACK_APP_TOKEN' ? slackAppToken : slackToken),
      onHealth: () => {},
    })
    await slack.authenticate()
    const slackCall = slack.post({ channel: 'C1', threadTs: null }, 'hi').catch(() => 'rejected')
    await sleep(15)
    await slack.close()
    await slackCall
    check('Slack transport passes AbortSignal and aborts in-flight fetch on close()', slackSignal !== undefined && slackSignal.aborted === true)
  } finally {
    globalThis.fetch = realFetch
  }

  let discordSignal: AbortSignal | undefined
  let discordTypingCalls = 0
  const discord = createDiscordTransport({
    cfg: { discordTokenRef: 'DISCORD_BOT_TOKEN', typingIntervalMs: 30 },
    log: () => {},
    sessionCwd: async () => dir,
    credential: async () => 'fake.discord.v10',
    onHealth: () => {},
    fetchImpl: (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/typing')) {
        discordTypingCalls++
        return { ok: true, status: 204, headers: new Headers(), text: async () => '', json: async () => ({}) } as any
      }
      discordSignal = init?.signal ?? undefined
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }) as typeof fetch,
  })
  await discord.authenticate()
  discord.startTyping({ channel: '100', threadTs: null })
  const discordCall = discord.post({ channel: '100', threadTs: null }, 'hi').catch(() => 'rejected')
  await sleep(45)
  await discord.close()
  await discordCall
  const countAtClose = discordTypingCalls
  await sleep(80)
  check('Discord transport aborts in-flight fetch and stops typing intervals on close()',
    discordSignal !== undefined && discordSignal.aborted === true && discordTypingCalls === countAtClose,
    `aborted=${discordSignal?.aborted} typing=${countAtClose}->${discordTypingCalls}`)

  let tgSignal: AbortSignal | undefined
  let tgTypingCalls = 0
  const tg = createTelegramTransport({
    cfg: { telegramTokenRef: 'TELEGRAM_BOT_TOKEN', typingIntervalMs: 30 },
    log: () => {},
    sessionCwd: async () => dir,
    credential: async () => '123456:fake-tg-v10',
    onHealth: () => {},
    fetchImpl: (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sendChatAction')) {
        tgTypingCalls++
        return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) } as any
      }
      tgSignal = init?.signal ?? undefined
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }) as typeof fetch,
  })
  await tg.authenticate()
  tg.startTyping({ channel: '7', threadTs: null })
  const tgCall = tg.post({ channel: '7', threadTs: null }, 'hi').catch(() => 'rejected')
  await sleep(45)
  await tg.close()
  await tgCall
  const tgAtClose = tgTypingCalls
  await sleep(80)
  check('Telegram transport aborts in-flight fetch and stops typing intervals on close()',
    tgSignal !== undefined && tgSignal.aborted === true && tgTypingCalls === tgAtClose,
    `aborted=${tgSignal?.aborted} typing=${tgAtClose}->${tgTypingCalls}`)
}

// 2. Discord gateway op:11 ACK zombie close, op:1 immediate ping, sequence `s`, and stale-socket guard.
{
  FakeWS.instances = []
  const logs: string[] = []
  const d = createDiscordTransport({
    cfg: { discordTokenRef: 'DISCORD_BOT_TOKEN' },
    log: (...p) => logs.push(p.join(' ')),
    sessionCwd: async () => dir,
    credential: async () => 'fake.discord.v10',
    onHealth: () => {},
    WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    fetchImpl: (async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 'BOT1', username: 'bot' }), text: async () => '{}' })) as any,
  })
  await d.connect({ onMessage: () => {} })
  const ws = FakeWS.instances[0]
  ws.emitMessage({ op: 10, d: { heartbeat_interval: 45 } })
  ws.emitMessage({ op: 0, t: 'READY', s: 42, d: {} })
  ws.emitMessage({ op: 1, d: null })
  const op1Replies = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.op === 1)
  check('Discord responds immediately to server op:1 with latest sequence `s`',
    op1Replies.some((f) => f.d === 42), JSON.stringify(op1Replies))
  await sleep(55)
  ws.emitMessage({ op: 11 })
  check('Discord stays open when op:11 ACK arrives', ws.closed === false)
  await sleep(125)
  check('Discord closes zombie socket when op:11 ACK is missed',
    ws.closed === true && logs.some((l) => /heartbeat ACK missed/.test(l)),
    `closed=${ws.closed}`)
  await d.close()

  // Blackholed zombie socket whose ws.close() does NOT emit 'close' synchronously.
  class ZombieWS extends FakeWS {
    override close() { this.closed = true }
  }
  FakeWS.instances = []
  const zHealth: Array<Record<string, unknown>> = []
  const dz = createDiscordTransport({
    cfg: { discordTokenRef: 'DISCORD_BOT_TOKEN' },
    log: () => {},
    sessionCwd: async () => dir,
    credential: async () => 'fake.discord.v10',
    onHealth: (p) => zHealth.push(p),
    WebSocketImpl: ZombieWS as unknown as typeof WebSocket,
    fetchImpl: (async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 'BOT1', username: 'bot' }), text: async () => '{}' })) as any,
  })
  await dz.connect({ onMessage: () => {} })
  const zws = FakeWS.instances[0]
  zws.emitMessage({ op: 10, d: { heartbeat_interval: 35 } })
  zws.emitMessage({ op: 0, t: 'READY', s: 1, d: {} })
  await sleep(95)
  check('Discord detaches non-closing zombie socket and reports health down on missed op:11',
    zws.closed === true && dz.hasSocket() === false && zHealth.some((p) => p.connected === false && /heartbeat ACK missed/.test(String(p.lastError ?? ''))),
    JSON.stringify(zHealth))
  await dz.close()
}

// 3. Slack startTyping stop short-circuit (N-L3), handshake timeout, stream close, & stale-socket guard (N-C3).
{
  const realFetch = globalThis.fetch
  FakeWS.instances = []
  const slackToken = `${'xoxb'}-test-typing`
  const slackAppToken = `${'xapp'}-1-A999-test-typing`
  const calls: string[] = []
  let releaseFirst!: () => void
  let firstCall = new Promise<void>((r) => { releaseFirst = r })
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    const m = String(url).split('/').pop() ?? ''
    calls.push(m)
    if (m === 'agents.sessions.setStatus') {
      await firstCall
      return { ok: true, status: 200, json: async () => ({ ok: false, error: 'unknown_method' }) } as any
    }
    if (m === 'chat.startStream') return { ok: true, status: 200, json: async () => ({ ok: true, ts: '1.1' }) } as any
    if (m === 'chat.appendStream' || m === 'chat.stopStream') return { ok: true, status: 200, json: async () => ({ ok: true }) } as any
    if (m === 'auth.test') return { ok: true, status: 200, json: async () => ({ ok: true, user_id: 'U_BOT', user: 'bot', team: 'T', team_id: 'T1' }) } as any
    if (m === 'apps.connections.open') return { ok: true, status: 200, json: async () => ({ ok: true, url: 'wss://slack.example/test' }) } as any
    return { ok: true, status: 200, json: async () => ({ ok: true }) } as any
  }) as typeof fetch
  try {
    const s = createSlackTransport({
      cfg: { botTokenRef: 'SLACK_BOT_TOKEN', appTokenRef: 'SLACK_APP_TOKEN', handshakeTimeoutMs: 40, streamFlushMs: 10 },
      log: () => {},
      sessionCwd: async () => dir,
      credential: async (ref) => (ref === 'SLACK_APP_TOKEN' ? slackAppToken : slackToken),
      onHealth: () => {},
      WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    })
    await s.authenticate()
    const stop = s.startTyping({ channel: 'C1', threadTs: '100.1' })
    await sleep(15)
    stop()
    releaseFirst()
    await sleep(30)
    check('Slack startTyping skips fallback call after stop() is called',
      calls.includes('agents.sessions.setStatus') && !calls.includes('assistant.threads.setStatus'),
      JSON.stringify(calls))

    // Control: when NOT stopped, fallback assistant.threads.setStatus IS invoked.
    firstCall = Promise.resolve()
    const stopCtrl = s.startTyping({ channel: 'C1', threadTs: '100.2' })
    await sleep(30)
    stopCtrl()
    check('Slack startTyping (control) falls back to assistant.threads.setStatus when not stopped',
      calls.includes('assistant.threads.setStatus'), JSON.stringify(calls))

    // Handshake timeout reports lastError even when ws.close() fires synchronously.
    const hsHealth: Array<Record<string, unknown>> = []
    const shs = createSlackTransport({
      cfg: { botTokenRef: 'SLACK_BOT_TOKEN', appTokenRef: 'SLACK_APP_TOKEN', handshakeTimeoutMs: 40 },
      log: () => {},
      sessionCwd: async () => dir,
      credential: async (ref) => (ref === 'SLACK_APP_TOKEN' ? slackAppToken : slackToken),
      onHealth: (p) => hsHealth.push(p),
      WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    })
    await shs.connect({ onMessage: () => {} })
    await sleep(70)
    check('Slack handshake timeout reports lastError even on synchronous socket close',
      hsHealth.some((p) => p.connected === false && /handshake timed out/.test(String(p.lastError ?? ''))),
      JSON.stringify(hsHealth))
    await shs.close()

    // Active stream closes cleanly on transport.close() even when fetch honors AbortSignal.
    await s.connect({ onMessage: () => {} })
    const wsActive = FakeWS.instances.at(-1)!
    wsActive.emitOpen()
    s.stream?.({ channel: 'C1', threadTs: '200.1', user: 'U1' } as any, { kind: 'text', text: 'partial answer' })
    for (const deadline = Date.now() + 1000; Date.now() < deadline && !calls.includes('chat.startStream');) await sleep(10)
    const startedStream = calls.includes('chat.startStream')
    calls.length = 0
    await s.close()
    check('Slack close() still sends chat.stopStream cleanly with signal-respecting fetch',
      startedStream && calls.includes('chat.stopStream'), `started=${startedStream} closeCalls=${JSON.stringify(calls)}`)
  } finally {
    globalThis.fetch = realFetch
  }
}

// 4. Telegram poll failure reports connected: false and recovers connected: true (N-C4).
{
  const healthPatches: Array<Record<string, unknown>> = []
  let pollCount = 0
  const tg = createTelegramTransport({
    cfg: { telegramTokenRef: 'TELEGRAM_BOT_TOKEN' },
    log: () => {},
    sessionCwd: async () => dir,
    credential: async () => '123456:fake-tg-health',
    onHealth: (p) => healthPatches.push(p),
    fetchImpl: (async (url: string) => {
      if (String(url).endsWith('/getMe')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { id: 1, username: 'tgbot' } }) } as any
      }
      pollCount++
      if (pollCount === 1) throw new Error('ECONNRESET')
      await sleep(20)
      return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) } as any
    }) as any,
  })
  await tg.connect({ onMessage: () => {} })
  for (const deadline = Date.now() + 6000; Date.now() < deadline && !healthPatches.some((p) => p.connected === false);) await sleep(25)
  const sawDown = healthPatches.some((p) => p.connected === false && p.lastError === 'ECONNRESET' && Number(p.consecutiveFailures) >= 1)
  const downSocket = tg.hasSocket() === false
  for (const deadline = Date.now() + 6000; Date.now() < deadline && !healthPatches.some((p) => p.connected === true && p.ifLastError === 'ECONNRESET');) await sleep(50)
  const sawUp = healthPatches.some((p) => p.connected === true && p.lastError === null && p.ifLastError === 'ECONNRESET')
  const upSocket = tg.hasSocket() === true
  await tg.close()
  check('Telegram poll error marks connected=false and hasSocket()=false', sawDown && downSocket, JSON.stringify(healthPatches))
  check('Telegram poll recovery restores connected=true, clears error, and restores hasSocket()=true', sawUp && upSocket, JSON.stringify(healthPatches))
}

// 5. recoverInflight retains failed notices and retries them on reconnect (N-C1).
{
  let allowPost = false
  let triggerHealth: ((patch: Record<string, unknown>) => void) | null = null
  const posted: Array<{ channel: string; text: string }> = []
  const t = bootV10({
    state: {
      inflight: {
        'C_ALLOWED:t1': { channel: 'C_ALLOWED', threadTs: 't1', since: Date.now() - 5000 },
      },
      backgroundJobs: {
        'sess-bg-1': { key: 'C_ALLOWED:t2', target: { channel: 'C_ALLOWED', threadTs: 't2' }, labels: ['npm test'], since: Date.now() - 5000 },
      },
    },
    transportFactory: (host) => {
      triggerHealth = (patch) => host.onHealth(patch)
      const base = createFakeTransport()
      return {
        ...base,
        async post(target, text, opts) {
          if (!allowPost) throw new Error('network unreachable')
          posted.push({ channel: target.channel, text })
          return base.post(target, text, opts)
        },
      }
    },
  })
  await sleep(120)
  const afterFail = t.read()
  check('recoverInflight keeps restartLost when notice delivery fails',
    posted.length === 0 && (afterFail.restartLost?.['C_ALLOWED:t1'] ?? afterFail.inflight?.['C_ALLOWED:t1']) !== undefined,
    JSON.stringify({ lost: afterFail.restartLost, inflight: afterFail.inflight }))
  check('recoverInflight keeps restartLostJobs when notice delivery fails',
    posted.length === 0 && (afterFail.restartLostJobs?.['sess-bg-1'] ?? afterFail.backgroundJobs?.['sess-bg-1']) !== undefined,
    JSON.stringify({ lostJobs: afterFail.restartLostJobs, bgJobs: afterFail.backgroundJobs }))
  allowPost = true
  triggerHealth?.({ connected: false })
  triggerHealth?.({ connected: true })
  await sleep(120)
  const afterRecover = t.read()
  check('recoverInflight delivers retained turn and job notices on reconnect and clears records',
    posted.length === 2
    && afterRecover.restartLost?.['C_ALLOWED:t1'] === undefined
    && afterRecover.restartLostJobs?.['sess-bg-1'] === undefined,
    `posted=${posted.length} lost=${JSON.stringify(afterRecover.restartLost)} jobs=${JSON.stringify(afterRecover.restartLostJobs)}`)
  t.done()
}

// 6. recallAsk timeout produces zero UnhandledPromiseRejection (N-H1).
{
  const unhandled: unknown[] = []
  const onUnhandled = (err: unknown) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  const home = mkdtempSync(join(dir, 'recall-abort-'))
  const idxPath = recallIndexPath(home)
  mkdirSync(join(idxPath, '..'), { recursive: true })
  writeFileSync(idxPath, `${JSON.stringify({
    sessionId: 'slack-old',
    channel: 'C_ALLOWED',
    ts: Date.now() - 86_400_000,
    role: 'assistant',
    text: 'OCI prod 배포 설정은 port 8080이야.',
  })}\n`)
  let streamCalls = 0
  const t = bootV10({
    home,
    answer: { text: 'ok' },
    config: { recallExpandMs: 30 },
    services: {
      llm: {
        stream: (opts: { signal?: AbortSignal }) => {
          streamCalls++
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise<void>((_resolve, reject) => {
                const onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
                if (opts.signal?.aborted) onAbort()
                else opts.signal?.addEventListener('abort', onAbort, { once: true })
              })
              yield { type: 'text-delta', text: 'never' }
            },
          }
        },
      },
    },
  })
  await sleep(60)
  t.transport.deliver(t.transport.message({ text: '이전에 얘기했던 배포 설정 기억나?' }))
  await sleep(250)
  process.off('unhandledRejection', onUnhandled)
  check('recallAsk timeout actually invokes llm.stream, gives up, and causes zero UnhandledPromiseRejection',
    streamCalls >= 1 && t.logs.some((l) => /given up after/.test(l)) && unhandled.length === 0 && t.transport.posted.length >= 1,
    `streamCalls=${streamCalls} unhandled=${unhandled.length} posted=${t.transport.posted.length}`)
  t.done()
}

// 7. Failed reply delivery does not advance state.history, and secondary catch fallback throw does not escape (N-H3, N-C2).
{
  const unhandled: unknown[] = []
  const onUnhandled = (err: unknown) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  let postMode: 'throw' | 'null' | 'ok' = 'throw'
  const t = bootV10({
    answer: { text: 'hello' },
    transportFactory: () => {
      const base = createFakeTransport({ history: { text: 'prev', lastTs: '500.1' } })
      return {
        ...base,
        async post(target, text, opts) {
          if (postMode === 'throw') throw new Error('slack 503')
          if (postMode === 'null') return null
          return base.post(target, text, opts)
        },
      }
    },
  })
  await sleep(60)
  t.transport.deliver(t.transport.message({ ts: '500.1', text: 'ping1' }))
  await sleep(180)
  const stThrow = t.read()
  postMode = 'null'
  t.transport.deliver(t.transport.message({ ts: '500.2', text: 'ping2' }))
  await sleep(180)
  const stNull = t.read()
  postMode = 'ok'
  t.transport.deliver(t.transport.message({ ts: '500.3', text: 'ping3' }))
  await sleep(180)
  const stOk = t.read()
  process.off('unhandledRejection', onUnhandled)
  check('failed reply delivery (throw or null) does not advance state.history, while successful delivery does',
    stThrow.history?.['C_ALLOWED:t1'] === undefined
    && stNull.history?.['C_ALLOWED:t1'] === undefined
    && stOk.history?.['C_ALLOWED:t1'] === '500.1',
    `throw=${stThrow.history?.['C_ALLOWED:t1']} null=${stNull.history?.['C_ALLOWED:t1']} ok=${stOk.history?.['C_ALLOWED:t1']}`)
  check('failing catch fallback reply does not produce UnhandledPromiseRejection',
    unhandled.length === 0, `unhandled=${unhandled.length}`)
  t.done()
}

// 8. pendingApprovals cleaned up on turn cancel & request.signal abort (N-H4).
{
  const t = bootV10({
    answer: { text: 'done', delayMs: 2000 },
    state: { sessions: { 'C_ALLOWED:t1': 'slack-app1' } },
  })
  await sleep(60)
  t.transport.deliver(t.transport.message({ text: 'do work' }))
  await sleep(60)
  const pending1 = t.emitApproval({ agent: { session: { id: 'slack-app1' } }, reason: 'turn approval' })
  await sleep(40)
  t.transport.deliver(t.transport.message({ text: '그만' }))
  const res1 = await Promise.race([pending1, sleep(500).then(() => 'hung')])
  check('cancelling a running turn resolves its pending approval as cancelled', res1 === 'cancelled', String(res1))

  const ac = new AbortController()
  await sleep(60)
  const pending2 = t.emitApproval({
    agent: { session: { id: 'slack-app1' } },
    reason: 'signal test',
    signal: ac.signal,
  })
  await sleep(40)
  ac.abort()
  const res2 = await Promise.race([pending2, sleep(500).then(() => 'hung')])
  check('aborting request.signal resolves pending approval as cancelled', res2 === 'cancelled', String(res2))
  t.done()
}

// 9. Plugin unload preserves state.inflight, cancels pending approvals, stops queued turns, and unregisters approvalListener (N-H2).
{
  let followupCalls = 0
  const t = bootV10({
    answer: { text: 'slow', delayMs: 2000 },
    state: { sessions: { 'C_ALLOWED:t1': 'slack-u1' } },
    transportFactory: () => createFakeTransport({ marks: true }),
    services: {
      agents: {
        create: async () => { throw new Error('unexpected') },
        resume: async (opts: any) => {
          followupCalls++
          const events: any[] = []
          let cancelFn: (() => void) | null = null
          let idle: Promise<void> = Promise.resolve()
          return {
            agent: {
              session: { header: { id: opts?.resumeSessionId ?? 'slack-u1' }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
              followup: () => {
                events.push({ type: 'turn/start' })
                idle = new Promise<void>((resolve) => {
                  const tm = setTimeout(() => { events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } }); resolve() }, 2000)
                  cancelFn = () => { clearTimeout(tm); events.push({ type: 'turn/end', data: { reason: { kind: 'cancelled' } } }); resolve() }
                })
              },
              whenIdle: () => idle,
              cancel: () => cancelFn?.(),
            },
            dispose: async () => {},
          }
        },
      },
    },
  })
  await sleep(60)
  t.transport.deliver(t.transport.message({ ts: '901.1', text: 'long task' }))
  await sleep(60)
  // Queue a second turn behind it.
  t.transport.deliver(t.transport.message({ ts: '901.2', text: 'queued behind' }))
  const pending = t.emitApproval({ agent: { session: { id: 'slack-u1' } }, reason: 'unload test' })
  await sleep(40)
  const postsBeforeUnload = t.transport.posted.length
  t.done()
  const outcome = await Promise.race([pending, sleep(400).then(() => 'hung')])
  await sleep(120)
  const persisted = t.read()
  const afterUnload = await t.emitApproval({ agent: { session: { id: 'slack-u1' } }, reason: 'post-unload' })
  check('unload cancels pending approvals immediately', outcome === 'cancelled', String(outcome))
  check('unload preserves state.inflight and its marked ts without posting post-unload replies or starting queued turns',
    persisted.inflight?.['C_ALLOWED:t1']?.marked?.includes('901.1')
    && t.transport.posted.length === postsBeforeUnload
    && followupCalls === 1,
    `inflight=${JSON.stringify(persisted.inflight)} posts=${postsBeforeUnload}->${t.transport.posted.length} followups=${followupCalls}`)
  check('unload unregisters approvalListener from root context', afterUnload === undefined, String(afterUnload))
}

// 10. health.activeTurns updates immediately + --drain skips dead PID (N-H5).
{
  const home = mkdtempSync(join(dir, 'active-turns-'))
  const healthFile = join(home, 'health.json')
  const t = bootV10({
    home,
    answer: { text: 'ok', delayMs: 220 },
    config: { healthFile, heartbeatMs: 60_000 },
  })
  await sleep(60)
  t.transport.deliver(t.transport.message({ text: 'work' }))
  await sleep(60)
  const during = JSON.parse(readFileSync(healthFile, 'utf8'))
  await sleep(280)
  const after = JSON.parse(readFileSync(healthFile, 'utf8'))
  check('health.activeTurns increments immediately on turn start without waiting for heartbeatMs',
    during.activeTurns === 1, JSON.stringify(during.activeTurns))
  check('health.activeTurns returns to 0 immediately after turn ends',
    after.activeTurns === 0, JSON.stringify(after.activeTurns))
  t.done()

  const gHome = join(dir, 'drain-dead')
  const dsh = join(gHome, '.dsh')
  mkdirSync(join(dsh, 'profiles', 'agent'), { recursive: true })
  mkdirSync(join(dsh, 'slack-state'), { recursive: true })
  mkdirSync(join(gHome, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(join(dsh, 'profiles', 'agent', 'cordis.patch.yml'), readFileSync(new URL('../profile/cordis.patch.yml', import.meta.url), 'utf8'))
  writeFileSync(join(dsh, '.env'), `DEEPSEEK_API_KEY=sk-test\nSLACK_BOT_TOKEN=${'xoxb'}-1\nSLACK_APP_TOKEN=${'xapp'}-1\n`)
  writeFileSync(join(gHome, 'Library', 'LaunchAgents', 'ai.deepbot.gateway.plist'), '<plist/>')
  const hPath = join(dsh, 'slack-state', 'health.json')
  let now = 1_000_000
  let sleeps = 0
  writeFileSync(hPath, JSON.stringify({ pid: 999, startedAt: now, connected: true, activeTurns: 2, updatedAt: now }))
  const out: string[] = []
  const io: GatewayIO = {
    home: gHome, uid: 501, platform: 'darwin', env: {},
    run: (_cmd, args) => {
      if (args[0] === 'print') return { status: 0, stdout: 'gui/501/ai.deepbot.gateway = {\n\tstate = not running\n}', stderr: '' }
      if (args[0] === 'kickstart') {
        now += 1000
        writeFileSync(hPath, JSON.stringify({ pid: 1000, startedAt: now, connected: true, activeTurns: 0, updatedAt: now }))
      }
      return { status: 0, stdout: '', stderr: '' }
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    out: (s) => out.push(s),
    err: () => {},
    sleep: async (ms) => { sleeps++; now += ms },
    now: () => now,
    waitMs: 5000,
  }
  const code = await gateway(['restart', '--drain', '30'], io)
  check('dsh gateway restart --drain skips draining when gateway process is dead',
    code === 0 && sleeps === 0 && !out.some((l) => /draining/.test(l)),
    `code=${code} sleeps=${sleeps} out=${out.join(' | ')}`)
}

// 11. withTimeout backstop detaches hung turn so activeTurns resets and next turn runs (N-M1).
{
  const home = mkdtempSync(join(dir, 'backstop-'))
  const healthFile = join(home, 'health.json')
  let createCalls = 0
  const t = bootV10({
    home,
    config: { healthFile, runTimeoutMs: 60, heartbeatMs: 60_000 },
    services: {
      agents: {
        create: async (opts: { sessionId?: string }) => {
          createCalls++
          if (createCalls === 1) return await new Promise(() => {})
          const events: any[] = []
          return {
            agent: {
              session: { header: { id: opts.sessionId ?? 's2' }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
              followup: () => {
                events.push(
                  { type: 'turn/start' },
                  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'recovered' }] } } },
                  { type: 'turn/end', data: { reason: { kind: 'completed' } } },
                )
              },
              whenIdle: async () => {},
              cancel: () => {},
            },
            dispose: async () => {},
          }
        },
        resume: async () => { throw new Error('not used') },
      },
    },
  })
  await sleep(60)
  t.transport.deliver(t.transport.message({ text: 'hang me' }))
  await sleep(250)
  const afterHang = JSON.parse(readFileSync(healthFile, 'utf8'))
  t.transport.deliver(t.transport.message({ text: 'next turn' }))
  await sleep(180)
  check('withTimeout backstop detaches hung turn (activeTurns=0) and lets subsequent turn succeed',
    afterHang.activeTurns === 0 && t.transport.posted.some((p) => p.text.includes('recovered')),
    `activeTurns=${afterHang.activeTurns} posted=${JSON.stringify(t.transport.posted.map((p) => p.text))}`)
  t.done()
}

// 12. service/health-check.ts restart cooldown during prolonged outage (N-M2).
{
  const hDir = mkdtempSync(join(dir, 'hc-cooldown-'))
  const hFile = join(hDir, 'health.json')
  const sFile = join(hDir, 'probe.json')
  const env = {
    ...process.env,
    DEEPBOT_HEALTH_FILE: hFile,
    DEEPBOT_HEALTH_STATE: sFile,
    DEEPBOT_SCENARIO_REPORT: join(hDir, 'none.txt'),
    DEEPBOT_SCENARIO_JOB: join(hDir, 'none.plist'),
    DEEPBOT_ALERT_TO: 'U_OP',
    SLACK_BOT_TOKEN: 'placeholder',
    DEEPBOT_RECOVERY_WAIT_MS: '50',
    DEEPBOT_RESTART_COOLDOWN_MS: '600000',
  }
  writeFileSync(hFile, JSON.stringify({ pid: process.pid, connected: false, updatedAt: Date.now(), disconnectedAt: Date.now() - 10_000 }))
  writeFileSync(sFile, JSON.stringify({ lastAlertAt: 0, lastRestartAt: 0, lastRestartAttemptAt: Date.now() - 30_000 }))
  let outCooldown = ''
  try { execFileSync(process.execPath, [PROBE, '--dry-run', '--no-rotate'], { encoding: 'utf8', env }) }
  catch (e: any) { outCooldown = String(e.stdout ?? '') }
  check('health-check skips restart during cooldown when gateway PID is alive and heartbeat is fresh',
    /restart skipped \(cooldown/.test(outCooldown), outCooldown.trim())

  writeFileSync(hFile, JSON.stringify({ pid: process.pid, connected: false, updatedAt: Date.now() - 600_000, disconnectedAt: Date.now() - 600_000 }))
  let outStale = ''
  try { execFileSync(process.execPath, [PROBE, '--dry-run', '--no-rotate'], { encoding: 'utf8', env }) }
  catch (e: any) { outStale = String(e.stdout ?? '') }
  check('health-check still restarts a wedged (stale heartbeat) process even within cooldown',
    /dry-run: would restart/.test(outStale), outStale.trim())
}

// 13. netPolicy.ts plain HTTP proxy enforces idleMs on stalled upstream servers (before headers AND mid-body) (N-L2).
{
  const stalled = createServer((req, res) => {
    if (req.url === '/midbody') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('partial')
      return // intentionally stall mid-body
    }
    // intentionally never respond
  })
  await new Promise<void>((r) => stalled.listen(0, '127.0.0.1', r))
  const stalledPort = (stalled.address() as { port: number }).port
  const proxy = await startPolicyProxy(true, undefined, { idleMs: 120 })
  const started = Date.now()
  const status = await new Promise<number | string>((resolve) => {
    const req = httpGet({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${stalledPort}/hang` }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', (e) => resolve(e.message))
  })
  const elapsed = Date.now() - started

  const midStart = Date.now()
  const midResult = await new Promise<string>((resolve) => {
    const req = httpGet({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${stalledPort}/midbody` }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve(`end:${body}`))
      res.on('error', () => resolve(`err:${body}`))
      res.on('close', () => resolve(`close:${body}`))
    })
    req.on('error', (e) => resolve(`reqerr:${e.message}`))
  })
  const midElapsed = Date.now() - midStart
  await proxy.close()
  stalled.closeAllConnections()
  await new Promise<void>((r) => stalled.close(() => r()))
  check('plain HTTP proxy closes stalled upstream request after idleMs (before headers)',
    elapsed < 2000 && status === 502, `status=${status} elapsed=${elapsed}ms`)
  check('plain HTTP proxy closes client connection when upstream stalls mid-body',
    midElapsed < 2000 && /^(err|close|reqerr):/.test(midResult), `result=${midResult} elapsed=${midElapsed}ms`)
}

// 14. atomicWriteFileSync flushes cleanly and leaves no temp files (N-H3).
{
  const aDir = mkdtempSync(join(dir, 'atomic-'))
  const target = join(aDir, 'sessions.json')
  atomicWriteFileSync(target, '{"ok":true}\n', { mode: 0o600 })
  const files = readdirSync(aDir)
  check('atomicWriteFileSync writes exact content and leaves zero temp siblings',
    readFileSync(target, 'utf8') === '{"ok":true}\n' && files.length === 1 && files[0] === 'sessions.json',
    JSON.stringify(files))
}

rmSync(dir, { recursive: true, force: true })
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
