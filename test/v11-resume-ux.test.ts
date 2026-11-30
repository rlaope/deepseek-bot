/**
 * v0.11 resume flexibility & TUI/reconnect UX checks:
 *   - `--resume=<id>` / `--tenant=<name>` / `--name=<gw>` / `--socket=<path>` routing & parsing
 *   - Server-side `resolveConversation`: `last`, exact ID, unambiguous prefix, `/rename` title, refusal on missing/ambiguous
 *   - Client `/resume`: empty opens `/sessions`, numeric before list or out-of-range refuses cleanly
 *   - Initial `hello` refusal recovery via `Connection.switchTo()` on an open socket (no deadlock)
 *   - Direct `conversationHistory` via `sessionQuery.observeSession()` (zero recall index needed) + `onGone` recall fallback
 *   - `/rename` & `/pin` preserve `state.touched`; `/sessions <query>` filters server-side; `expandDshHome` `~` consistency
 *   - Chronological `history()` prepend above replayed `kept` replies without clobbering newer `lastAnswerText`
 *   - `app.clear(false)` resets tokens, contextPct, panel, view, focus, undo stack, and activity flag
 *   - `app.reconnected(0)` clears stale question/choice/side-view and returns unexecuted `pending` back to editor
 *   - Offline `action()` / `answer()` preserve choice/question without false transcript logs
 *   - Refused `/resume` (`rolledBack`) preserves active turn UI; reconnect avoids duplicate `tenantTalking` notices
 *   - Modal pickers (`/sessions`, `/model`, `/theme`) protect active drafts from `Backspace`, `/`, `Ctrl+U/W/K/D`
 *   - Offline `/interview`, `/remember`, `/rename` restore command text and avoid stuck interview banner
 *   - `parseCommand` multiline guard on no-arg commands, `Ctrl+F` grapheme backspace & `escStops()`, `Ctrl+D` modal guard
 *
 * Run: node test/v11-resume-ux.test.ts
 */
import './dist-fresh.ts'
import './scratch-dsh-home.ts'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import { recallIndexPath } from '../dist/recallContext.js'
import { createLocalTransport } from '../dist/transports/local.js'
import { App } from '../dist/tui/app.js'
import { Connection } from '../dist/tui/client.js'
import { bind, createCommands, parseArgs, parseCommand, resumeHint, route } from '../dist/tui/cli.js'
import { draftsFile, historyFile } from '../dist/tui/history.js'
import { discoveryDir, encode, expandDshHome, FrameReader, type ServerFrame } from '../dist/tui/protocol.js'
import { ESCAPE_MS } from '../dist/tui/render/terminal.js'
import { fakeClock, fakeTerminal } from './tui-fakes.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (fn: () => boolean, ms = 3000) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    if (fn()) return true
    await sleep(15)
  }
  return fn()
}
const dir = mkdtempSync(join(tmpdir(), 'deepbot-v11-'))
const listenPath = () => {
  const discDir = discoveryDir(process.env)
  const info = JSON.parse(readFileSync(join(discDir, 'v11.json'), 'utf8'))
  return info.socket as string
}

// 1. CLI `--flag=value` routing & parsing + `expandDshHome` `~` consistency + `parseCommand` guards.
{
  check('route() sends --resume=last and --tenant=acme to tui',
    route(['--resume=last']) === 'tui' && route(['--tenant=acme']) === 'tui' && route(['--name=dev']) === 'tui')
  const parsed = parseArgs(['--resume=548075', '--tenant=acme', '--name=work', '--socket=/tmp/x.sock'])
  check('parseArgs() parses --flag=value syntax for all four flags',
    !('error' in parsed) && parsed.resume === '548075' && parsed.tenant === 'acme' && parsed.name === 'work' && parsed.socket === '/tmp/x.sock',
    JSON.stringify(parsed))
  const emptyVal = parseArgs(['--resume='])
  check('parseArgs() rejects empty --resume=', 'error' in emptyVal, JSON.stringify(emptyVal))
  const protoFlag = parseArgs(['constructor=1'])
  check('parseArgs() rejects prototype keys like constructor=1', 'error' in protoFlag, JSON.stringify(protoFlag))

  const envTilde = { DSH_HOME: '~/my-dsh' }
  const expectedHome = join(homedir(), 'my-dsh')
  check('expandDshHome expands ~ consistently across discoveryDir, historyFile, and draftsFile',
    expandDshHome(envTilde) === expectedHome
    && discoveryDir(envTilde).startsWith(expectedHome)
    && historyFile(envTilde).startsWith(expectedHome)
    && draftsFile(envTilde).startsWith(expectedHome))

  check('parseCommand rejects multiline / trailing prose on no-arg commands and newline after command name',
    parseCommand('/quit\nkeep writing') === null
    && parseCommand('/clear something') === null
    && parseCommand('/tenant\nacme') === null
    && parseCommand('/resume\nlast') === null)
  check('parseCommand handles uppercase command names cleanly',
    parseCommand('/HELP')?.name === 'help' && parseCommand('/RESUME last')?.args === 'last')
  check('resumeHint includes optional /rename title',
    resumeHint('abc-123', 'Release Checklist').includes('Release Checklist') && resumeHint('abc-123', 'Release Checklist').includes('dsh --resume abc-123'))
}

// 2. Server-side resolveConversation, direct sessionQuery history, /rename & /pin preserving touched, and /sessions query.
{
  const home = mkdtempSync(join(dir, 'gw-home-'))
  const stateDir = mkdtempSync(join(dir, 'gw-state-'))
  const oldTs1 = Date.now() - 120_000
  const oldTs2 = Date.now() - 60_000
  const newestTs = Date.now() - 10_000
  writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify({
    sessions: {
      'tui:548075aa-1111': 'sess-1',
      'tui:548075bb-2222': 'sess-2',
      'tui:9999aaaa-3333': 'sess-3',
    },
    touched: {
      'tui:548075aa-1111': oldTs1,
      'tui:548075bb-2222': newestTs,
      'tui:9999aaaa-3333': oldTs2,
    },
    titles: {
      'tui:548075aa-1111': 'Release Checklist',
      'tui:9999aaaa-3333': 'Incident Triage',
    },
    seen: {},
    standing: {},
    history: {},
  }))

  let observeCalls = 0
  let disposedLease = 0
  let turn1Started = false
  let releaseTurn1: (() => void) | null = null
  const turn1Done = new Promise<void>((r) => { releaseTurn1 = r })
  const disposers: Array<() => unknown> = []
  const stubs: Record<string, unknown> = {
    agents: {
      create: async (opts: any) => {
        const events: any[] = []
        return {
          agent: {
            session: { header: { id: opts?.sessionId ?? 'live-turn1-sess' }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
            followup: () => {
              turn1Started = true
              events.push(
                { type: 'turn/start' },
                { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
                { type: 'turn/end', data: { reason: { kind: 'completed' } } },
              )
            },
            whenIdle: async () => { await turn1Done },
            cancel: () => { releaseTurn1?.() },
          },
          dispose: async () => {},
        }
      },
      resume: async () => { throw new Error('not needed') },
    },
    sessions: { flush: async () => {} },
    sessionQuery: {
      observeSession: async (id: string) => {
        observeCalls++
        if (id !== 'sess-1') return { events: [], [Symbol.dispose]() { disposedLease++ } }
        return {
          events: [
            { type: 'user/message', data: { message: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'SYSTEM INSTRUCTIONS' }] } } },
            { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context.' }] } },
            { type: 'user/message', data: { content: [{ type: 'text', text: 'Time sampled while preparing the current turn.' }] } },
            { type: 'user/message', data: { content: [{ type: 'text', text: '<system-reminder>hidden</system-reminder>' }] } },
            { type: 'user/message', data: { content: [{ type: 'text', text: '[this conversation]\nchannel=tui\n[user message]\ncheck deploy status' }] } },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Deploy is green on staging.' }] } } },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '[no reply]' }] } } },
          ],
          [Symbol.dispose]() { disposedLease++ },
        }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    agentPresets: { resolve: async (id: string) => ({ id }), acquireScope: () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }), mount: async () => {} },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set: () => {}, defaultPreset: 'standard' },
    fs: { resolve: async () => home, processPath: (p: string) => p },
  }
  const ctx: any = {
    get: (name: string) => stubs[name],
    effect: (fn: () => unknown) => { const r = fn(); if (typeof r === 'function') disposers.push(r as () => unknown); return r },
    on: (name: string, fn: () => unknown) => { if (name === 'dispose') disposers.push(fn); return () => {} },
    logger: { info: () => {} },
  }
  ctx.root = ctx

  apply(ctx, { platform: 'local', targetChannels: ['*'], tuiName: 'v11', stateDir, autoIndex: false })
  const discFile = join(discoveryDir(process.env), 'v11.json')
  await until(() => { try { readFileSync(discFile, 'utf8'); return true } catch { return false } })
  const sockPath = listenPath()

  const sendRaw = async (frames: Array<Record<string, unknown>>, expectCount: number): Promise<ServerFrame[]> => {
    const sock = connect(sockPath)
    sock.setEncoding('utf8')
    const reader = new FrameReader()
    const got: ServerFrame[] = []
    sock.on('data', (chunk: string) => {
      for (const r of reader.push(chunk)) if (r.frame) got.push(r.frame as unknown as ServerFrame)
    })
    await new Promise<void>((resolve) => sock.on('connect', () => resolve()))
    for (const f of frames) sock.write(encode(f as any))
    await until(() => got.length >= expectCount, 2000)
    sock.destroy()
    return got
  }

  // `last` resolves to newest touched (`548075bb-2222`).
  const rLast = await sendRaw([{ type: 'hello', version: 1, conversation: 'last', resume: true }], 1)
  check('hello resume="last" resolves to most recently active conversation',
    rLast[0]?.type === 'ready' && rLast[0].conversation === '548075bb-2222', JSON.stringify(rLast[0]))

  // Unique prefix resolves (`9999aa` -> `9999aaaa-3333`) and carries title.
  const rPrefix = await sendRaw([{ type: 'hello', version: 1, conversation: '9999aa', resume: true }], 1)
  check('hello resume=<unique prefix> resolves canonical ID and returns custom title',
    rPrefix[0]?.type === 'ready' && rPrefix[0].conversation === '9999aaaa-3333' && rPrefix[0].title === 'Incident Triage',
    JSON.stringify(rPrefix[0]))

  // Ambiguous prefix (`548075`) is refused with hello: true.
  const rAmbig = await sendRaw([{ type: 'hello', version: 1, conversation: '548075', resume: true }], 1)
  check('hello resume=<ambiguous prefix> is refused with hello: true instead of creating a new session',
    rAmbig[0]?.type === 'error' && rAmbig[0].hello === true && /ambiguous/i.test(rAmbig[0].message), JSON.stringify(rAmbig[0]))

  // Nonexistent ID is refused with hello: true.
  const rMissing = await sendRaw([{ type: 'hello', version: 1, conversation: 'does-not-exist', resume: true }], 1)
  check('hello resume=<unknown> is refused with hello: true instead of creating a blank session',
    rMissing[0]?.type === 'error' && rMissing[0].hello === true && /not found/i.test(rMissing[0].message), JSON.stringify(rMissing[0]))

  // Case-insensitive `/rename` title resolves (`release checklist` -> `548075aa-1111`) AND direct `sessionQuery` loads history with zero recall index!
  const rTitleHist = await sendRaw([
    { type: 'hello', version: 1, conversation: 'release checklist', resume: true },
    { type: 'history' },
  ], 2)
  const readyTitle = rTitleHist.find((f) => f.type === 'ready') as Extract<ServerFrame, { type: 'ready' }> | undefined
  const histFrame = rTitleHist.find((f) => f.type === 'history') as Extract<ServerFrame, { type: 'history' }> | undefined
  check('hello resume=<title> resolves case-insensitively',
    readyTitle?.conversation === '548075aa-1111', JSON.stringify(readyTitle))
  check('conversationHistory reads directly from sessionQuery.observeSession, strips preamble, skips [no reply], and disposes lease',
    observeCalls >= 1 && disposedLease >= 1
    && histFrame?.items.length === 2
    && histFrame.items[0].role === 'user' && histFrame.items[0].text === 'check deploy status'
    && histFrame.items[1].role === 'assistant' && histFrame.items[1].text === 'Deploy is green on staging.',
    JSON.stringify({ observeCalls, disposedLease, items: histFrame?.items }))

  // `/rename` and `/pin` do NOT overwrite `state.touched`!
  await sendRaw([
    { type: 'hello', version: 1, conversation: '548075aa-1111' },
    { type: 'rename', title: 'Updated Checklist' },
    { type: 'pin', pinned: true },
  ], 3)
  const stAfterMeta = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8'))
  check('/rename and /pin preserve original state.touched timestamp instead of resetting to now',
    stAfterMeta.touched['tui:548075aa-1111'] === oldTs1 && stAfterMeta.titles['tui:548075aa-1111'] === 'Updated Checklist',
    `touched=${stAfterMeta.touched['tui:548075aa-1111']} expected=${oldTs1}`)

  // `/sessions` with server-side multi-word `query` and Unicode NFC/NFD normalization.
  const rQuery = await sendRaw([
    { type: 'hello', version: 1 },
    { type: 'sessions', query: 'incident 9999aa' },
  ], 2)
  const sessFrame = rQuery.find((f) => f.type === 'sessions') as Extract<ServerFrame, { type: 'sessions' }> | undefined
  check('/sessions with multi-word query matches across title and conversation id',
    sessFrame?.items.length === 1 && sessFrame.items[0].conversation === '9999aaaa-3333', JSON.stringify(sessFrame?.items))

  // Unicode NFD Korean title matches NFC query on `/resume` and `/sessions`.
  const koreanNfd = '배포 체크리스트'.normalize('NFD')
  const koreanNfc = '배포 체크리스트'.normalize('NFC')
  await sendRaw([
    { type: 'hello', version: 1, conversation: '9999aaaa-3333' },
    { type: 'rename', title: koreanNfd },
  ], 2)
  const rNfcResume = await sendRaw([{ type: 'hello', version: 1, conversation: koreanNfc, resume: true }], 1)
  check('Unicode NFD/NFC normalized titles resolve cleanly on --resume',
    rNfcResume[0]?.type === 'ready' && rNfcResume[0].conversation === '9999aaaa-3333', JSON.stringify(rNfcResume[0]))

  // Resuming an active turn-1 conversation (busy before state.sessions persistence) succeeds.
  const liveSock = connect(sockPath)
  liveSock.setEncoding('utf8')
  const liveReader = new FrameReader()
  const liveFrames: ServerFrame[] = []
  liveSock.on('data', (chunk: string) => { for (const r of liveReader.push(chunk)) if (r.frame) liveFrames.push(r.frame as unknown as ServerFrame) })
  await new Promise<void>((r) => liveSock.on('connect', () => r()))
  liveSock.write(encode({ type: 'hello', version: 1, conversation: 'turn1-live' }))
  await until(() => liveFrames.some((f) => f.type === 'ready'))
  liveSock.write(encode({ type: 'message', text: 'first turn in flight' }))
  await until(() => turn1Started, 2000)
  const rLiveResume = await sendRaw([{ type: 'hello', version: 1, conversation: 'turn1-live', resume: true }], 1)
  check('hello resume=<active turn-1 conversation> succeeds before state.sessions is persisted',
    rLiveResume[0]?.type === 'ready' && rLiveResume[0].conversation === 'turn1-live' && rLiveResume[0].busy >= 1,
    JSON.stringify(rLiveResume[0]))
  releaseTurn1?.()
  liveSock.destroy()

  // Recovery from initial `hello` refusal on the same open socket (U-C2) + pre-ready `/sessions` + live `/rename` title sync!
  const connStates: Array<[string, string | undefined]> = []
  const connFrames: ServerFrame[] = []
  const conn = new Connection({
    socketPath: sockPath,
    conversation: 'totally-missing-id',
    resume: true,
    onFrame: (f) => connFrames.push(f),
    onState: (s, d) => connStates.push([s, d]),
  })
  conn.start()
  await until(() => connStates.some(([s, d]) => s === 'disconnected' && /refused/.test(d ?? '')))
  check('Connection reports refusal on invalid initial --resume without crashing',
    conn.connected === false && conn.hasBeenReady === false)
  // Pre-ready `/sessions` succeeds on the still-open socket so the user can pick a real session!
  const preReadySent = conn.send({ type: 'sessions' })
  await until(() => connFrames.some((f) => f.type === 'sessions'))
  check('Connection.send({ type: "sessions" }) works after initial --resume refusal before ready',
    preReadySent === true && connFrames.some((f) => f.type === 'sessions' && f.items.length >= 3))
  // Now recover via switchTo(null) on the STILL-OPEN socket!
  conn.switchTo(null)
  await until(() => conn.connected === true)
  check('Connection.switchTo() recovers cleanly after initial hello refusal without deadlock',
    conn.connected === true && conn.hasBeenReady === true && typeof conn.conversation === 'string',
    `connected=${conn.connected} conv=${conn.conversation}`)
  // `/rename` updates `conn.title` immediately via info.conversationTitle.
  conn.send({ type: 'rename', title: 'Live Renamed' })
  await until(() => conn.title === 'Live Renamed')
  check('/rename updates Connection.title immediately for exit resumeHint',
    conn.title === 'Live Renamed', `title=${JSON.stringify(conn.title)}`)
  conn.close()

  for (const fn of disposers) { try { fn() } catch { /* ignore */ } }
  await sleep(60)
}

// 3. `onGone` recovers prior turns from recall index for local/TUI sessions when session log disappears (U-H5).
{
  const home = mkdtempSync(join(dir, 'ongone-home-'))
  const stateDir = mkdtempSync(join(dir, 'ongone-state-'))
  const idxPath = recallIndexPath(home)
  mkdirSync(join(idxPath, '..'), { recursive: true })
  writeFileSync(idxPath, [
    JSON.stringify({ sessionId: 'tui-gone-sess', channel: 'tui', ts: Date.now() - 10_000, role: 'user', text: 'our codename is Orion' }),
    JSON.stringify({ sessionId: 'tui-gone-sess', channel: 'tui', ts: Date.now() - 9_000, role: 'assistant', text: 'Got it, Orion noted.' }),
  ].join('\n') + '\n')
  writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify({
    sessions: { 'tui:conv-gone': 'tui-gone-sess' },
    seen: {}, standing: {}, history: {},
  }))
  const followups: string[] = []
  const disposers: Array<() => unknown> = []
  const makeAgent = (sid: string) => {
    const events: any[] = []
    return {
      agent: {
        session: { header: { id: sid }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
        followup: (msg: any) => {
          followups.push((msg?.content ?? []).map((b: any) => b?.text ?? '').join(''))
          events.push(
            { type: 'turn/start' },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Orion confirmed' }] } } },
            { type: 'turn/end', data: { reason: { kind: 'completed' } } },
          )
        },
        whenIdle: async () => {},
        cancel: () => {},
      },
      dispose: async () => {},
    }
  }
  const stubs: Record<string, unknown> = {
    agents: {
      resume: async (opts: any) => { throw new Error(`session "${opts.resumeSessionId}" not found`) },
      create: async (opts: any) => makeAgent(opts?.sessionId ?? 'tui-fresh'),
    },
    sessions: { flush: async () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    agentPresets: { resolve: async (id: string) => ({ id }), acquireScope: () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }), mount: async () => {} },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set: () => {}, defaultPreset: 'standard' },
    fs: { resolve: async () => home, processPath: (p: string) => p },
  }
  const ctx: any = {
    get: (name: string) => stubs[name],
    effect: (fn: () => unknown) => { const r = fn(); if (typeof r === 'function') disposers.push(r as () => unknown); return r },
    on: (name: string, fn: () => unknown) => { if (name === 'dispose') disposers.push(fn); return () => {} },
    logger: { info: () => {} },
  }
  ctx.root = ctx

  apply(ctx, { platform: 'local', targetChannels: ['*'], tuiName: 'v11-gone', stateDir, autoIndex: false })
  const discFile = join(discoveryDir(process.env), 'v11-gone.json')
  await until(() => { try { readFileSync(discFile, 'utf8'); return true } catch { return false } })
  const sockPath = JSON.parse(readFileSync(discFile, 'utf8')).socket as string
  const sock = connect(sockPath)
  sock.setEncoding('utf8')
  const reader = new FrameReader()
  const got: ServerFrame[] = []
  sock.on('data', (chunk: string) => { for (const r of reader.push(chunk)) if (r.frame) got.push(r.frame as unknown as ServerFrame) })
  await new Promise<void>((r) => sock.on('connect', () => r()))
  sock.write(encode({ type: 'hello', version: 1, conversation: 'conv-gone' }))
  await until(() => got.some((f) => f.type === 'ready'))
  sock.write(encode({ type: 'message', text: 'what was the codename?' }))
  await until(() => followups.length >= 1, 3000)
  check('TUI onGone recovers prior conversation turns from recall index into the new session prompt',
    followups[0].includes('our codename is Orion') && followups[0].includes('[your earlier message] Got it, Orion noted.'),
    followups[0].slice(0, 220))
  sock.destroy()
  for (const fn of disposers) { try { fn() } catch { /* ignore */ } }
  await sleep(60)
}

// 4. App UX: history prepend order, clear(false) full reset, reconnected(0) recovery, offline action/answer, modal pickers, offline commands, Ctrl+F & Ctrl+D.
{
  const term = fakeTerminal(96, 30)
  const clock = fakeClock()
  let online = true
  let exited = false
  const copied: string[] = []
  const sentFrames: any[] = []
  const savedDrafts = new Map<string, string>()
  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    copy: (txt) => { copied.push(txt); return 'osc52' },
    intercept: (txt) => cmds.intercept(txt),
    saveDraft: (session, text) => { savedDrafts.set(session, text) },
    loadDraft: (session) => savedDrafts.get(session) ?? '',
    backend: {
      send: (text) => { if (!online) return false; sentFrames.push({ type: 'message', text }); return true },
      cancel: () => {},
      action: (id) => { if (!online) return false; sentFrames.push({ type: 'action', id }); return true },
      answer: (id, answers) => { if (!online) return false; sentFrames.push({ type: 'answer', id, answers }); return true },
    },
    onExit: () => { exited = true },
  })
  const link = {
    conversation: 'c1' as string | null,
    tenant: undefined as string | undefined,
    send: (frame: any) => { if (!online) return false; sentFrames.push(frame); return true },
    switchTo: (conv: string | null, tenant?: string, resume?: boolean) => { sentFrames.push({ type: 'switchTo', conv, tenant, resume }) },
  }
  const cmds = createCommands(app, link)
  app.start()

  // Initial empty state has no conversation activity (suppresses empty-session resumeHint on exit).
  check('fresh session has hasConversationActivity=false before any turn or history', app.hasConversationActivity === false)

  // Chronological history prepend: kept reply arrives BEFORE history(), history inserts ABOVE it and preserves newer lastAnswerText!
  app.message('ts-kept', 'newest kept reply', null, true)
  check('answer message() alone sets hasConversationActivity=true', app.hasConversationActivity === true)
  app.history([
    { role: 'user', text: 'older question' },
    { role: 'assistant', text: 'older answer' },
  ])
  const exported = app.exportMarkdown()
  check('history() prepends earlier messages above already-replayed kept replies',
    exported.indexOf('older answer') < exported.indexOf('newest kept reply'),
    `older=${exported.indexOf('older answer')} kept=${exported.indexOf('newest kept reply')}`)
  app.copyLastAnswer()
  check('history() preserves newer kept reply as lastAnswerText instead of clobbering it with older history',
    app.hasConversationActivity === true && copied.at(-1) === 'newest kept reply', JSON.stringify(copied))

  // Offline action() keeps choice visible; online action() clears it.
  app.offer('ts-app', [{ id: 'approval:allow:k', label: 'Allow', style: 'primary' }])
  online = false
  term.type('\r')
  check('offline approval button pick keeps choice visible for retry', app.choice !== null)
  online = true
  term.type('\r')
  check('online approval button pick clears choice and sends action',
    app.choice === null && sentFrames.some((f) => f.type === 'action' && f.id === 'approval:allow:k'))

  // Offline answer() keeps question open without falsely logging `? question → answer`.
  app.ask('q-off', [{ id: 'q1', question: 'Deploy target?', options: [{ label: 'staging' }], multiSelect: false }])
  online = false
  term.type('\r')
  check('offline question answer keeps question open and does not falsely log it in transcript',
    app.question !== null && !app.exportMarkdown().includes('? Deploy target? → staging'))

  // Ctrl+D is blocked while a question is open!
  term.type('\x04')
  check('Ctrl+D does not exit dsh while a question modal is open', exited === false)

  // Reconnect with busy=0 clears stale question/choice, resets side view, and returns unexecuted pending messages back to editor!
  online = true
  app.turnStarted()
  app.sendAs('queued msg', 'queued msg')
  app.offer('ts-stale', [{ id: 'approval:allow:stale', label: 'Allow' }])
  app.reconnected(0)
  check('reconnected(0) clears stale question and choice and returns unexecuted pending messages to editor box',
    app.question === null && app.choice === null && app.editor.text.includes('queued msg'),
    `q=${app.question !== null} c=${app.choice !== null} editor=${JSON.stringify(app.editor.text)}`)

  // clear(false) resets tokens, contextPct, panel, focus, view, and editor undo stack!
  app.editor.set('first draft')
  app.editor.insert(' edit')
  app.setStatus({ tokens: 4200, contextPct: 68.5 })
  app.setPanel([{ id: 'a1', label: 'worker', status: 'running', mode: 'continuable', startedAt: Date.now() }], [])
  app.clear(false)
  check('clear(false) resets token/context metrics, undo stack, and activity flag',
    app.status.tokens === 0 && app.status.contextPct === null && !app.editor.canUndo && app.hasConversationActivity === false,
    JSON.stringify({ tokens: app.status.tokens, pct: app.status.contextPct, undo: app.editor.canUndo, act: app.hasConversationActivity }))

  // Modal picker (/sessions, /theme) protects an existing draft from /, Backspace, Ctrl+U/W/K/D/J/_!
  app.editor.set('important unsent draft')
  app.editor.insert('!')
  cmds.intercept('/theme')
  term.type('\x7f') // Backspace on empty filter
  term.type('/')    // Slash on empty filter
  term.type('\x15') // Ctrl+U
  term.type('\x17') // Ctrl+W
  term.type('\x1b[106;5u') // Ctrl+J (CSI u)
  term.type('\x1b[127;5u') // Ctrl+Backspace (CSI u)
  term.type('\x1f') // Ctrl+_ (undo)
  term.type('\x04') // Ctrl+D
  check('modal /theme picker protects hidden draft from Backspace, /, Ctrl+U/W/J/Backspace/_/D and does not exit',
    app.picker !== null && app.editor.text === 'important unsent draft!' && exited === false,
    `picker=${app.picker !== null} draft=${JSON.stringify(app.editor.text)} exited=${exited}`)
  term.type('\x1b') // Esc closes picker
  clock.advance(ESCAPE_MS + 10)
  check('Esc closes modal picker with hidden draft intact', app.picker === null && app.editor.text === 'important unsent draft!')

  // Ctrl+D during Ctrl+R history search does not exit dsh even when box is empty.
  app.editor.set('')
  term.type('\x12') // Ctrl+R
  term.type('\x04') // Ctrl+D while searching
  check('Ctrl+D during Ctrl+R search does not exit dsh', exited === false)
  term.type('\x1b')
  clock.advance(ESCAPE_MS + 10)

  // /resume empty opens /sessions; /resume 1 before listing refuses cleanly; /resume 9999 (4-digit UUID prefix) resolves server-side.
  sentFrames.length = 0
  app.editor.set('')
  cmds.intercept('/resume')
  check('empty /resume sends { type: "sessions" } instead of erroring',
    sentFrames.length === 1 && sentFrames[0].type === 'sessions', JSON.stringify(sentFrames))
  sentFrames.length = 0
  cmds.intercept('/resume 1')
  check('/resume 1 before /sessions refuses cleanly instead of creating conversation "1"',
    sentFrames.length === 0 && app.exportMarkdown().includes('run /sessions first'),
    JSON.stringify(sentFrames))
  sentFrames.length = 0
  cmds.intercept('/resume 9999')
  check('/resume 9999 (4+ digit numeric UUID prefix) routes to server-side resume instead of failing list index',
    sentFrames.length === 1 && sentFrames[0].type === 'switchTo' && sentFrames[0].conv === '9999' && sentFrames[0].resume === true,
    JSON.stringify(sentFrames))

  // Offline /interview does not stick interview banner and restores command text; offline /remember restores too.
  online = false
  app.editor.set('')
  cmds.intercept('/interview auth redesign')
  check('offline /interview does not stick interview banner and restores command text',
    app.interview === null && app.editor.text === '/interview auth redesign',
    `interview=${app.interview !== null} editor=${JSON.stringify(app.editor.text)}`)
  app.editor.set('')
  cmds.intercept('/remember always test on windows')
  check('offline /remember restores command text in editor',
    app.editor.text === '/remember always test on windows', JSON.stringify(app.editor.text))

  // No duplicate tenantTalking on reconnect to same tenant conversation!
  online = true
  const beforeTenantReady = app.exportMarkdown()
  const countTenant = (s: string) => (s.match(/talking in the workspace of tenant acme/g) ?? []).length
  bind(app, { type: 'ready', version: 1, conversation: 'c-tenant', workspace: '/w', tenant: 'acme', model: 'm', busy: 0 }, cmds)
  bind(app, { type: 'ready', version: 1, conversation: 'c-tenant', workspace: '/w', tenant: 'acme', model: 'm', busy: 0 }, cmds)
  const afterTenantReady = app.exportMarkdown()
  check('reconnecting to the same tenant conversation does not duplicate tenantTalking notice',
    countTenant(afterTenantReady) - countTenant(beforeTenantReady) === 1,
    `delta=${countTenant(afterTenantReady) - countTenant(beforeTenantReady)}`)

  // Re-selecting the current conversation via /resume does not send duplicate { type: 'history' }.
  sentFrames.length = 0
  cmds.intercept('/resume c-tenant')
  sentFrames.length = 0
  bind(app, { type: 'ready', version: 1, conversation: 'c-tenant', workspace: '/w', tenant: 'acme', model: 'm', busy: 0 }, cmds)
  check('re-selecting the current conversation does not request duplicate history',
    !sentFrames.some((f) => f.type === 'history'), JSON.stringify(sentFrames))

  // Switching conversations with a paste chip in editor saves the unchipped pasted text to prevSession draft!
  app.editor.set('')
  const longPaste = Array.from({ length: 12 }, (_, i) => `pasted line ${i + 1}`).join('\n')
  term.type(`\x1b[200~${longPaste}\x1b[201~`)
  const hadChip = app.pasteChips >= 1 && !app.editor.text.includes('pasted line 1')
  bind(app, { type: 'ready', version: 1, conversation: 'c-other', workspace: '/w', tenant: 'acme', model: 'm', busy: 0 }, cmds)
  check('switching conversations unchips paste chips when saving the previous session draft',
    hadChip && savedDrafts.get('c-tenant') === longPaste && app.pasteChips === 0,
    `hadChip=${hadChip} saved=${JSON.stringify((savedDrafts.get('c-tenant') ?? '').slice(0, 40))} chips=${app.pasteChips}`)

  // Ctrl+F: grapheme backspace does not split ZWJ emoji, and escStops() is false while find bar is open.
  app.turnStarted()
  term.type('\x06') // Ctrl+F
  term.type('a👨‍👩‍👧‍👦')
  const withEmoji = term.screen.text()
  term.type('\x7f') // Backspace removes the entire ZWJ emoji grapheme, leaving only 'a'
  term.type('\x04') // Ctrl+D blocked while find bar is open
  const screenFind = term.screen.text()
  check('Ctrl+F hides "esc to interrupt" on working line, blocks Ctrl+D, and backspaces full ZWJ emoji grapheme',
    withEmoji.includes('(find) a') && withEmoji.includes('👨')
    && screenFind.includes('(find) a ·') && !screenFind.includes('· esc to interrupt)') && exited === false && !screenFind.includes('👨'),
    `withEmoji=${withEmoji.split('\n').at(-1)} | after=${screenFind.split('\n').at(-1)}`)
  term.type('\x1b')
  clock.advance(ESCAPE_MS + 10)

  // Refused switch (`rolledBack`) preserves active running turn without clearing screen!
  const beforeRollback = app.exportMarkdown()
  cmds.rolledBack('tenant mismatch')
  check('rolledBack preserves active turn spinner and transcript instead of clearing screen',
    app.status.running === true && app.exportMarkdown().includes('could not switch: tenant mismatch') && app.exportMarkdown().length > beforeRollback.length)

  app.stop(0)
}

try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows EBUSY */ }
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
