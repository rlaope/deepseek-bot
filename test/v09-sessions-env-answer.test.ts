/**
 * v0.9 session pinning (`/pin`), pre-filtered `/sessions [query]`, standalone HTML transcript export
 * (`/export --html`), `dsh gateway env [check]`, anchored rate limiter, and `core/answer.ts` checks.
 *
 * Run: node test/v09-sessions-env-answer.test.ts
 */
import './dist-fresh.ts'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState, loadStateFile, pruneStateData } from '../dist/core/state.js'
import { createAnchoredRateLimiter, planTurnDelivery } from '../dist/core/answer.js'
import { exportTranscriptHtml, renderTranscriptHtml } from '../dist/tui/transcript-tools.js'
import { Picker } from '../dist/tui/picker.js'
import { App } from '../dist/tui/app.js'
import { commandInfo, createCommands, parseCommand } from '../dist/tui/cli.js'
import { createLocalTransport } from '../dist/transports/local.js'
import { Connection } from '../dist/tui/client.js'
import { gateway } from '../dist/service/gateway.js'
import { bootAround } from './core-around.ts'
import { fakeClock, fakeTerminal } from './tui-fakes.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-v09-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-home')

// 1. State persistence & pruning for `pinned`, plus local transport & apply() `/pin` + `/sessions` sort order.
{
  const stFile = join(dir, 'sessions-pin.json')
  const fresh = emptyState()
  check('emptyState initializes pinned map', typeof fresh.pinned === 'object' && fresh.pinned !== null)

  const now = Date.now()
  const oldTs = now - 40 * 86400_000
  writeFileSync(stFile, JSON.stringify({
    sessions: { 'tui:old-pinned': 's-old-pin', 'tui:old-unpinned': 's-old', 'tui:keep': 's-keep' },
    touched: { 'tui:old-pinned': oldTs, 'tui:old-unpinned': oldTs, 'tui:keep': now },
    pinned: { 'tui:old-pinned': oldTs, 'tui:orphan-pin': oldTs, 'tui:keep': now },
  }))
  const loaded = loadStateFile(stFile)
  check('loadStateFile preserves pinned timestamps',
    loaded.pinned?.['tui:old-pinned'] === oldTs && loaded.pinned?.['tui:keep'] === now)
  pruneStateData(loaded, 30)
  check('pruneStateData protects pinned sessions while dropping expired unpinned and orphan entries',
    loaded.sessions['tui:old-pinned'] === 's-old-pin'
    && loaded.pinned?.['tui:old-pinned'] === oldTs
    && loaded.sessions['tui:old-unpinned'] === undefined
    && loaded.pinned?.['tui:orphan-pin'] === undefined
    && loaded.pinned?.['tui:keep'] === now)

  // Corrupted non-object `pinned` in sessions.json must be sanitized so pruneStateData never throws.
  const corruptPinFile = join(dir, 'sessions-corrupt-pin.json')
  writeFileSync(corruptPinFile, JSON.stringify({ sessions: {}, pinned: '123', titles: ['bad'] }))
  const loadedCorrupt = loadStateFile(corruptPinFile)
  let pruneThrew = false
  try { pruneStateData(loadedCorrupt, 30) } catch { pruneThrew = true }
  check('loadStateFile sanitizes corrupted non-object pinned/titles maps',
    !pruneThrew && typeof loadedCorrupt.pinned === 'object' && !Array.isArray(loadedCorrupt.pinned))

  // Local transport `{ type: 'pin' }` handling + validation + error capture.
  const stateDir = join(dir, 'v09-pin-state')
  const ws = join(dir, 'v09-pin-ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const sock = join(stateDir, 'tui.sock')
  const seenPins: Array<{ key: string; pinned?: boolean }> = []
  let failPin = false
  const transport = createLocalTransport({
    cfg: { tuiSocket: sock, tuiName: 'v09pin' },
    log: () => {},
    sessionCwd: async () => ws,
    stateDir,
    pinConversation: (key, pinned) => {
      if (failPin) throw new Error('disk full')
      seenPins.push({ key, pinned })
      return pinned === false ? 'unpinned conversation' : 'pinned conversation (shown first in /sessions)'
    },
  })
  await transport.connect({ onMessage: () => {}, onStatus: () => {} })
  const listenSocket = JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v09pin.json'), 'utf8')).socket
  const frames: any[] = []
  const conn = new Connection({ socketPath: listenSocket, onFrame: (f) => frames.push(f), onState: () => {} })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  conn.send({ type: 'pin' })
  conn.send({ type: 'pin', pinned: false })
  conn.send({ type: 'pin', pinned: 'yes' as any })
  await new Promise((r) => setTimeout(r, 150))
  check('local transport handles pin toggle/explicit and rejects invalid pinned type',
    seenPins.length === 2
      && seenPins[0].pinned === undefined
      && seenPins[1].pinned === false
      && frames.some((f) => f.type === 'info' && f.title === 'pin' && f.kind === 'ok' && f.body.includes('pinned'))
      && frames.some((f) => f.type === 'error' && f.code === 'bad-frame'),
    JSON.stringify({ seenPins, frames }))
  failPin = true
  conn.send({ type: 'pin' })
  await new Promise((r) => setTimeout(r, 120))
  check('local transport returns error info card if pinConversation throws',
    frames.some((f) => f.type === 'info' && f.title === 'pin' && f.kind === 'error' && f.body.includes('disk full')))
  conn.close()
  await transport.close()

  // Real apply(): pinned older session sorts BEFORE newer unpinned session in `/sessions`.
  const homeLive = mkdtempSync(join(tmpdir(), 'v09-live-'))
  const stateLive = join(dir, 'v09-live-state')
  mkdirSync(stateLive, { recursive: true })
  const sockLive = join(stateLive, 'tui.sock')
  const tNow = Date.now()
  writeFileSync(join(stateLive, 'sessions.json'), JSON.stringify({
    sessions: { 'tui:older-pin': 's-1', 'tui:newer-unpin': 's-2' },
    touched: { 'tui:older-pin': tNow - 60_000, 'tui:newer-unpin': tNow - 1_000 },
    titles: { 'tui:older-pin': 'Pinned release', 'tui:newer-unpin': 'Recent chat' },
    pinned: { 'tui:older-pin': tNow - 50_000 },
    seen: {}, standing: {}, history: {},
  }))
  const coreLive = bootAround(undefined, homeLive, {
    transportFactory: undefined,
    platform: ['local'],
    tuiSocket: sockLive,
    tuiName: 'v09live',
    stateDir: stateLive,
    language: 'en',
  }, { answer: 'ok' })
  await new Promise((r) => setTimeout(r, 150))
  const listenLive = JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v09live.json'), 'utf8')).socket
  const framesLive: any[] = []
  const connLive = new Connection({ socketPath: listenLive, onFrame: (f) => framesLive.push(f), onState: () => {} })
  connLive.start()
  await new Promise((r) => setTimeout(r, 150))
  connLive.send({ type: 'sessions' })
  await new Promise((r) => setTimeout(r, 150))
  const sessFrame = framesLive.find((f) => f.type === 'sessions')
  check('real apply() sorts pinned sessions first in /sessions with pinned=true',
    sessFrame !== undefined
      && sessFrame.items.length === 2
      && sessFrame.items[0].conversation === 'older-pin'
      && sessFrame.items[0].pinned === true
      && sessFrame.items[1].conversation === 'newer-unpin'
      && sessFrame.items[1].pinned === false,
    JSON.stringify(sessFrame))
  connLive.close()
  coreLive.done()
  await new Promise((r) => setTimeout(r, 80))
  rmSync(homeLive, { recursive: true, force: true })
}

// 2. Picker `initialQuery` & CLI `/sessions [query]`, `/pin [on|off]`, and `/export --html`.
{
  const picker = new Picker({
    title: 'sessions',
    initialQuery: 'deploy',
    rows: [
      { label: '★ Release deploy checklist', detail: '1m ago · c1' },
      { label: 'Lunch notes', detail: '2m ago · c2' },
      { label: 'Staging deploy', detail: '3m ago · c3' },
    ],
    onPick: () => {},
  })
  check('Picker applies initialQuery immediately on construction',
    picker.query === 'deploy' && picker.shown.length === 2 && picker.shown[0] === 0 && picker.shown[1] === 2)

  // Pinned ★ prefix must not demote a pinned session below an unpinned match with the same leading word.
  const pinOrderPicker = new Picker({
    title: 'sessions',
    initialQuery: 'release',
    rows: [
      { label: '★ Release v0.9', detail: '1m ago · c1' },
      { label: 'Release notes', detail: '2m ago · c2' },
    ],
    onPick: () => {},
  })
  check('Picker.refilter keeps ★ pinned row above unpinned row on equal prefix match',
    pinOrderPicker.shown.length === 2 && pinOrderPicker.shown[0] === 0 && pinOrderPicker.shown[1] === 1,
    JSON.stringify(pinOrderPicker.shown))

  const ws = join(dir, 'cli-ws')
  mkdirSync(ws, { recursive: true })
  const term = fakeTerminal(100, 26)
  const clock = fakeClock()
  const sentFrames: any[] = []
  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    commands: () => commandInfo(ws),
    backend: { send: () => true, cancel() {}, action() {} },
    onExit() {},
  })
  const cmds = createCommands(app, {
    conversation: 'conv-1',
    tenant: undefined,
    send: (f) => { sentFrames.push(f); return true },
    switchTo() {},
  })
  app.setStatus({ connected: true, workspace: ws, session: 'conv-1', model: 'm1' })
  app.start()
  clock.advance(20)

  check('/pin is registered in commandInfo and parseCommand',
    commandInfo().some((c) => c.name === 'pin') && parseCommand('/pin on')?.name === 'pin')

  cmds.intercept('/pin')
  cmds.intercept('/pin on')
  cmds.intercept('/pin off')
  cmds.intercept('/pin invalid-arg')
  const pinFrames = sentFrames.filter((f) => f.type === 'pin')
  check('/pin dispatches toggle/on/off frames and ignores invalid args',
    pinFrames.length === 3 && pinFrames[0].pinned === undefined && pinFrames[1].pinned === true && pinFrames[2].pinned === false)

  cmds.intercept('/sessions release')
  cmds.listed([
    { conversation: 'c1', sessionId: 's1', lastAt: Date.now(), turns: 3, tenant: null, title: 'Release v0.9', pinned: true },
    { conversation: 'c2', sessionId: 's2', lastAt: Date.now() - 1000, turns: 1, tenant: null, title: 'Other chat', pinned: false },
  ])
  clock.advance(20)
  const screenText = term.screen.text()
  check('/sessions <query> opens picker pre-filtered with ★ pinned marker',
    screenText.includes('★ Release v0.9') && !screenText.includes('Other chat'),
    screenText.slice(0, 300))

  // `/export --html` forms (`--html file`, `--html=file`, `file --html`, and unknown flag refusal).
  cmds.intercept('/export --html report.html')
  cmds.intercept('/export --html=eq.html')
  cmds.intercept('/export trail.html --html')
  cmds.intercept('/export --pdf bad.pdf')
  check('/export --html supports leading, =, and trailing flags and rejects unknown --flags',
    existsSync(join(ws, 'report.html'))
      && readFileSync(join(ws, 'report.html'), 'utf8').includes('<!doctype html>')
      && existsSync(join(ws, 'eq.html'))
      && existsSync(join(ws, 'trail.html'))
      && !existsSync(join(ws, '--pdf bad.pdf'))
      && !existsSync(join(ws, 'bad.pdf')))
}

// 3. `renderTranscriptHtml()` XSS safety & `exportTranscriptHtml()` symlink/dir guards.
{
  const md = [
    '# Heading <script>alert(1)</script>',
    '',
    'Text with **bold**, *italic*, `<code>`, [safe](https://example.com/a?x=1&y=2), and [xss](javascript:alert(1)).',
    '',
    '> Quote line',
    '',
    '- item one',
    '- item two',
    '',
    '```ts" onclick="alert(1)',
    'const x = "<img src=x onerror=alert(1)>"',
    '```',
  ].join('\n')
  const html = renderTranscriptHtml(md, 'Title <script>')
  check('renderTranscriptHtml escapes HTML, blocks javascript: links, sanitizes code lang, and renders markdown',
    !html.includes('<script>alert(1)</script>')
      && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;')
      && !html.includes('href="javascript:')
      && html.includes('href="https://example.com/a?x=1&amp;y=2"')
      && html.includes('<strong>bold</strong>')
      && html.includes('<em>italic</em>')
      && html.includes('<code>&lt;code&gt;</code>')
      && html.includes('<blockquote>Quote line</blockquote>')
      && html.includes('<ul>\n<li>item one</li>\n<li>item two</li>\n</ul>')
      && html.includes('<pre><code class="language-ts">')
      && !html.includes('onclick='),
    html)

  const starUrlHtml = renderTranscriptHtml('See [glob](https://example.com/**foo**) and [a](https://x.com/*1) *y*', 'Star URL')
  check('renderTranscriptHtml does not corrupt href attributes containing * or **',
    starUrlHtml.includes('href="https://example.com/**foo**"')
      && starUrlHtml.includes('href="https://x.com/*1"')
      && !starUrlHtml.includes('href="https://example.com/<strong'),
    starUrlHtml)

  const expWs = join(dir, 'exp-ws')
  mkdirSync(expWs, { recursive: true })
  mkdirSync(join(expWs, 'as-dir.html'))
  const dirErr = exportTranscriptHtml('# hi', expWs, 'c1', 'as-dir.html')
  check('exportTranscriptHtml refuses overwriting a directory', !dirErr.ok)

  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside-exp.html')
    writeFileSync(outside, 'keep')
    symlinkSync(outside, join(expWs, 'link.html'))
    const symErr = exportTranscriptHtml('# hi', expWs, 'c1', 'link.html')
    check('exportTranscriptHtml refuses overwriting a symlink', !symErr.ok && readFileSync(outside, 'utf8') === 'keep')
  }
}

// 4. `dsh gateway env [check]` credential audit (source, format, shadowing, permissions, zero secret leaks).
{
  const fakeHome = join(dir, 'env-home')
  const dshHome = join(fakeHome, '.dsh')
  const profileDir = join(dshHome, 'profiles', 'agent')
  mkdirSync(profileDir, { recursive: true })
  const secretSlackBot = `${'xoxb'}-${'1'.repeat(10)}-${'2'.repeat(10)}-FAKEVALUEXYZ`
  const secretSlackApp = `${'xapp'}-1-A123456-${'9'.repeat(9)}-FAKEAPPXYZ`
  const secretMcp = 'mcp-top-secret-token-999'

  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    '- id: deepbot',
    '  config:',
    '    platform:',
    '      - slack',
    '    targetChannels:',
    '      - C01',
    '- insert:',
    '    - id: mcp-demo',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: "demo"',
    '        transport: stdio',
    '        command: "/usr/bin/env"',
    '        env:',
    '          DEMO_TOKEN: !!js "process.env.DEMO_TOKEN ?? \'\'"',
    '',
  ].join('\n'))
  writeFileSync(join(dshHome, '.env'), `SLACK_BOT_TOKEN=${secretSlackBot}\nSLACK_APP_TOKEN=${secretSlackApp}\nDEMO_TOKEN=${secretMcp}\n`, { mode: 0o600 })
  writeFileSync(join(dshHome, '.credentials.yaml'), `refs:\n  SLACK_BOT_TOKEN: "${secretSlackBot}"\n`)

  const runGw = async (argv: string[], env: Record<string, string> = {}) => {
    const out: string[] = []
    const err: string[] = []
    const code = await gateway(argv, {
      home: fakeHome,
      env,
      tty: false,
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      ask: async () => '',
      run: () => ({ status: 0, stdout: '', stderr: '' }),
    } as any)
    return { code, out: out.join('\n'), err: err.join('\n') }
  }

  const okJson = await runGw(['env', 'check', '--json'])
  const parsed = JSON.parse(okJson.out)
  check('gateway env check --json validates app-store format + shadowing, daemon visibility, and never prints secret values',
    okJson.code === 0
      && parsed.ok === true
      && !okJson.out.includes(secretSlackBot)
      && !okJson.out.includes(secretSlackApp)
      && !okJson.out.includes(secretMcp)
      && parsed.credentials.some((c: any) => c.key === 'SLACK_BOT_TOKEN' && c.source === 'app-store' && c.daemonVisible === true && c.shadowed === true && c.formatOk === true && typeof c.note === 'string' && c.note.includes('shadowed'))
      && parsed.credentials.some((c: any) => c.key === 'SLACK_APP_TOKEN' && c.source === 'env-file' && c.daemonVisible === true && c.formatOk === true)
      && parsed.credentials.some((c: any) => c.key === 'DEEPSEEK_API_KEY' && c.source === 'missing' && c.required === false)
      && parsed.credentials.some((c: any) => c.key === 'DEMO_TOKEN' && c.group === 'mcp' && c.source === 'env-file' && c.daemonVisible === true),
    okJson.out)

  // Malformed token in ~/.dsh/.env fails format check without leaking token value.
  writeFileSync(join(dshHome, '.env'), `SLACK_BOT_TOKEN=${secretSlackBot}\nSLACK_APP_TOKEN=not-an-xapp-token\nDEMO_TOKEN=${secretMcp}\n`, { mode: 0o600 })
  const badFmt = await runGw(['env', '--json'])
  const badParsed = JSON.parse(badFmt.out)
  check('gateway env detects malformed token format in .env and exits 1 without leaking token value',
    badFmt.code === 1
      && badParsed.ok === false
      && !badFmt.out.includes('not-an-xapp-token')
      && badParsed.credentials.some((c: any) => c.key === 'SLACK_APP_TOKEN' && c.formatOk === false),
    badFmt.out)

  // MCP token only in ~/.dsh/.credentials.yaml (not in ~/.dsh/.env) MUST fail (MCP does not read app store).
  // Shell-only platform token (process.env only) MUST also fail daemonVisible check.
  writeFileSync(join(dshHome, '.env'), '', { mode: 0o600 })
  writeFileSync(join(dshHome, '.credentials.yaml'), `refs:\n  SLACK_BOT_TOKEN: "${secretSlackBot}"\n  DEMO_TOKEN: "${secretMcp}"\n`)
  const mcpStoreOnly = await runGw(['env', '--json'], { SLACK_APP_TOKEN: secretSlackApp })
  const mcpParsed = JSON.parse(mcpStoreOnly.out)
  check('gateway env rejects MCP key present only in app-store and shell-only daemon tokens',
    mcpStoreOnly.code === 1
      && mcpParsed.ok === false
      && mcpParsed.credentials.some((c: any) => c.key === 'DEMO_TOKEN' && c.group === 'mcp' && c.source === 'missing' && c.daemonVisible === false && c.note?.includes('MCP servers do not read'))
      && mcpParsed.credentials.some((c: any) => c.key === 'SLACK_APP_TOKEN' && c.source === 'process.env' && c.daemonVisible === false && c.note?.includes('supervised gateway')),
    mcpStoreOnly.out)

  // Restore valid .env for permission check.
  writeFileSync(join(dshHome, '.env'), `SLACK_BOT_TOKEN=${secretSlackBot}\nSLACK_APP_TOKEN=${secretSlackApp}\nDEMO_TOKEN=${secretMcp}\n`, { mode: 0o600 })
  writeFileSync(join(dshHome, '.credentials.yaml'), `refs:\n  SLACK_BOT_TOKEN: "${secretSlackBot}"\n`)

  if (process.platform !== 'win32') {
    chmodSync(join(dshHome, '.env'), 0o644)
    const permRes = await runGw(['env'])
    check('gateway env warns on world-readable ~/.dsh/.env permissions',
      permRes.out.includes('should be 600') && !permRes.out.includes(secretSlackBot), permRes.out)
    chmodSync(join(dshHome, '.env'), 0o600)
  }

  // Directory at ~/.dsh/.env must not crash envCheck with EISDIR.
  const dirEnvHome = join(dir, 'env-dir-home')
  mkdirSync(join(dirEnvHome, '.dsh', 'profiles', 'agent'), { recursive: true })
  mkdirSync(join(dirEnvHome, '.dsh', '.env'), { recursive: true })
  writeFileSync(join(dirEnvHome, '.dsh', 'profiles', 'agent', 'cordis.patch.yml'), '- id: deepbot\n  config:\n    platform:\n      - local\n    targetChannels:\n      - tui\n')
  const dirEnvRes = await gateway(['env', '--json'], {
    home: dirEnvHome, env: {}, tty: false, out: () => {}, err: () => {}, ask: async () => '', run: () => ({ status: 0, stdout: '', stderr: '' }),
  } as any)
  check('gateway env handles directory at ~/.dsh/.env without throwing EISDIR', dirEnvRes === 0)

  check('gateway env unknown subcommand exits 2', (await runGw(['env', 'bogus'])).code === 2)
}

// 5. `core/answer.ts`: anchored rate limiter (minute-boundary flake fix) & `planTurnDelivery()`.
{
  // Minute-boundary burst: 59_990ms -> 60_010ms (20ms apart, crossing 60_000ms calendar minute).
  let now = 59_990
  const limiter = createAnchoredRateLimiter(20, 60_000, () => now)
  let allowed = 0
  let notices = 0
  let suppressed = 0
  for (let i = 0; i < 30; i++) {
    if (i === 15) now = 60_010 // crosses calendar minute boundary!
    const d = limiter.take()
    if (d === 'allow') allowed++
    else if (d === 'suppress-notice') notices++
    else suppressed++
  }
  check('createAnchoredRateLimiter enforces 20/min across calendar-minute boundary (no double burst)',
    allowed === 20 && notices === 1 && suppressed === 9,
    JSON.stringify({ allowed, notices, suppressed }))
  now += 60_000
  check('createAnchoredRateLimiter resets cleanly after full 60s window elapses', limiter.take() === 'allow')

  // NTP backward clock jump must reset window instead of staying stuck suppressing.
  for (let i = 0; i < 25; i++) limiter.take()
  now -= 120_000
  check('createAnchoredRateLimiter resets on backward clock jump', limiter.take() === 'allow')

  const say = {
    sessionLost: '[session lost]',
    timedOut: '[timed out]',
    stopped: '[stopped]',
    unknownReason: 'unknown',
    unfinished: (r: string) => `[unfinished: ${r}]`,
  }

  const pQuiet = planTurnDelivery({ reason: { kind: 'completed' }, rawText: '[quiet]', sessionLost: false, quiet: false, isLocal: false, reactions: ['👍'], say })
  check('planTurnDelivery classifies [quiet] as quiet', pQuiet.kind === 'quiet')

  const pReact = planTurnDelivery({ reason: { kind: 'completed' }, rawText: '[react:👍]', sessionLost: false, quiet: false, isLocal: false, reactions: ['👍'], say })
  check('planTurnDelivery classifies reaction-only answer as react', pReact.kind === 'react' && pReact.reaction === '👍')

  const pSilent = planTurnDelivery({ reason: { kind: 'completed' }, rawText: 'NO_REPLY', sessionLost: false, quiet: true, isLocal: false, reactions: null, say })
  check('planTurnDelivery classifies quiet NO_REPLY as silent', pSilent.kind === 'silent' && pSilent.reasonLabel === 'no reply')

  const pTextLost = planTurnDelivery({ reason: { kind: 'completed' }, rawText: '[react:👍]\nHere is the fix.', sessionLost: true, quiet: false, isLocal: false, reactions: ['👍'], say })
  check('planTurnDelivery prefixes sessionLost on text answers and keeps inline reaction',
    pTextLost.kind === 'text' && pTextLost.reaction === '👍' && pTextLost.text === '[session lost]\n\nHere is the fix.')

  const pCancelLocal = planTurnDelivery({ reason: { kind: 'cancelled', cause: 'user' }, rawText: '', sessionLost: false, quiet: false, isLocal: true, reactions: null, say })
  check('planTurnDelivery marks local user cancel as terminalSelfMarked with mark=stopped',
    pCancelLocal.kind === 'cancelled' && pCancelLocal.mark === 'stopped' && pCancelLocal.terminalSelfMarked === true)

  const pTimeout = planTurnDelivery({ reason: { kind: 'cancelled', cause: 'timed out' }, rawText: '', sessionLost: false, quiet: false, isLocal: false, reactions: null, say })
  check('planTurnDelivery marks timeout cancel as failed with timedOut message',
    pTimeout.kind === 'cancelled' && pTimeout.mark === 'failed' && pTimeout.message === '[timed out]')

  const pFail = planTurnDelivery({ reason: { kind: 'error' }, rawText: '', sessionLost: false, quiet: false, isLocal: false, reactions: null, say })
  check('planTurnDelivery classifies abnormal end as failed',
    pFail.kind === 'failed' && pFail.message === '[unfinished: error]')
}

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
rmSync(dir, { recursive: true, force: true })

const passed = results.filter((r) => r.ok).length
const failed = results.length - passed
console.log(`\n${passed}/${results.length} v0.9 checks passed`)
process.exit(failed === 0 ? 0 : 1)
