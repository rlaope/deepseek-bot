/**
 * v0.8 opt-in DM pairing codes, `/stats` visual usage dashboard,
 * `/memory edit` + proactive 85% budget tips, and `core/gates.ts` checks.
 *
 * Run: node test/v08-pairing-stats.test.ts
 */
import './dist-fresh.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvePairing, listPairing, PAIRING_TTL_MS, pairingFile, rejectPairing, requestPairing } from '../dist/core/pairing.js'
import {
  classifyApprovalReply, isChannelAllowed, isMutedForMessage, isUserAllowed, isWordlessText,
  matchForgetCommand, matchRememberCommand, shouldHearQuiet,
} from '../dist/core/gates.js'
import { createUsageTracker, emptyUsageStore } from '../dist/usage.js'
import { gateway } from '../dist/service/gateway.js'
import { App } from '../dist/tui/app.js'
import { commandInfo, createCommands, parseCommand } from '../dist/tui/cli.js'
import { createLocalTransport } from '../dist/transports/local.js'
import { Connection } from '../dist/tui/client.js'
import { createFakeTransport } from './fake-transport.ts'
import { bootAround } from './core-around.ts'
import { fakeClock, fakeTerminal } from './tui-fakes.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-v08-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-home')

// 1. core/pairing.ts — generation, dedupe, expiry, cap, single-use approve/reject, symlink refusal.
{
  const stateDir = join(dir, 'pair-unit')
  mkdirSync(stateDir, { recursive: true })
  const file = pairingFile(stateDir)
  const t0 = Date.parse('2026-11-30T10:00:00Z')

  const first = requestPairing(file, { user: 'U_ALICE', platform: 'slack', channel: 'D01' }, t0)
  check('requestPairing generates 6-char unambiguous code',
    first.ok && !first.existing && /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(first.entry.code),
    JSON.stringify(first))

  const dup = requestPairing(file, { user: 'U_ALICE', platform: 'slack', channel: 'D01' }, t0 + 60_000)
  check('requestPairing reuses active code for same (platform, user)',
    dup.ok && dup.existing && first.ok && dup.entry.code === first.entry.code)

  const bob = requestPairing(file, { user: 'U_BOB', platform: 'discord', channel: 'DM2' }, t0 + 1000)
  check('requestPairing creates distinct code for another user',
    bob.ok && !bob.existing && first.ok && bob.entry.code !== first.entry.code)

  check('listPairing lists active entries and prunes expired ones',
    listPairing(file, t0 + 2000).length === 2
      && listPairing(file, t0 + PAIRING_TTL_MS + 5000).length === 0)

  if (first.ok) {
    const approved = approvePairing(file, first.entry.code.toLowerCase(), t0 + 2000)
    check('approvePairing accepts case-insensitive code and removes it',
      approved.ok && approved.entry.user === 'U_ALICE')
    const again = approvePairing(file, first.entry.code, t0 + 2000)
    check('approvePairing is single-use', !again.ok)
  }

  if (bob.ok) {
    const rejected = rejectPairing(file, bob.entry.code, t0 + 2000)
    check('rejectPairing removes pending code', rejected.ok && rejected.entry.user === 'U_BOB')
    const missing = rejectPairing(file, bob.entry.code, t0 + 2000)
    check('rejectPairing fails on unknown code', !missing.ok)
  }

  // Queue cap (50 entries max).
  const capFile = pairingFile(join(dir, 'pair-cap'))
  mkdirSync(join(dir, 'pair-cap'), { recursive: true })
  let allOk = true
  for (let i = 0; i < 50; i++) {
    const r = requestPairing(capFile, { user: `U_${i}`, platform: 'slack', channel: 'D1' }, t0)
    if (!r.ok) allOk = false
  }
  const over = requestPairing(capFile, { user: 'U_50', platform: 'slack', channel: 'D1' }, t0)
  check('requestPairing enforces 50-entry pending cap', allOk && !over.ok)

  // Reject invalid user IDs (wildcard, newline, control chars, reserved names, token prefixes).
  for (const badUser of ['*', 'local', 'unknown', 'U1\nbad', 'xoxb-secret', 'user with space']) {
    const r = requestPairing(file, { user: badUser, platform: 'slack', channel: 'D1' }, t0)
    check(`requestPairing rejects invalid user id ${JSON.stringify(badUser)}`, !r.ok)
  }

  // Tampered pairing.json entries (wildcard user, I/O in code, ANSI in channel) are filtered/sanitized.
  const tamperDir = join(dir, 'pair-tamper')
  mkdirSync(tamperDir, { recursive: true })
  const tamperFile = pairingFile(tamperDir)
  writeFileSync(tamperFile, JSON.stringify([
    { code: 'ABCDEF', user: '*', platform: 'slack', channel: 'D1', createdAt: t0, expiresAt: t0 + PAIRING_TTL_MS },
    { code: 'ABCDIO', user: 'U_OK', platform: 'slack', channel: 'D1', createdAt: t0, expiresAt: t0 + PAIRING_TTL_MS },
    { code: 'A2B3C4', user: 'U_GOOD', platform: 'sl\x1b[31mack', channel: 'D1\nFAKE', createdAt: t0, expiresAt: t0 + PAIRING_TTL_MS },
  ]))
  const sanitized = listPairing(tamperFile, t0 + 1000)
  check('listPairing filters wildcard/invalid codes and strips ANSI/control chars from labels',
    sanitized.length === 1
      && sanitized[0].user === 'U_GOOD'
      && sanitized[0].platform === 'slack'
      && !sanitized[0].channel.includes('\n'),
    JSON.stringify(sanitized))

  if (process.platform !== 'win32') {
    const symDir = join(dir, 'pair-sym')
    mkdirSync(symDir, { recursive: true })
    const outside = join(dir, 'pair-outside.json')
    writeFileSync(outside, '[]')
    symlinkSync(outside, pairingFile(symDir))
    const blocked = requestPairing(pairingFile(symDir), { user: 'U_SYM', platform: 'slack', channel: 'D1' }, t0)
    check('pairing refuses symlink pairing.json', !blocked.ok && readFileSync(outside, 'utf8') === '[]')

    const realParent = join(dir, 'pair-real-parent')
    mkdirSync(realParent, { recursive: true })
    const symParent = join(dir, 'pair-sym-parent')
    symlinkSync(realParent, symParent)
    const blockedParent = requestPairing(pairingFile(symParent), { user: 'U_SYM2', platform: 'slack', channel: 'D1' }, t0)
    check('pairing refuses symlink parent stateDir', !blockedParent.ok && !existsSync(pairingFile(realParent)))
  }
}

// 2. `dsh gateway pair [list|approve|reject]` end-to-end.
{
  const fakeHome = join(dir, 'gw-pair-home')
  const dshHome = join(fakeHome, '.dsh')
  const profileDir = join(dshHome, 'profiles', 'agent')
  const stateDir = join(dshHome, 'slack-state')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const patchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchPath, [
    '- id: deepbot',
    '  config:',
    '    platform:',
    '      - slack',
    '    targetChannels:',
    '      - C01',
    '    allowedUsers:',
    '      - U_OWNER',
    '',
  ].join('\n'))

  const runGw = async (argv: string[]) => {
    const out: string[] = []
    const err: string[] = []
    const code = await gateway(argv, {
      home: fakeHome,
      env: {},
      tty: false,
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      ask: async () => '',
      run: () => ({ ok: true, out: '', err: '', status: 0 }),
    } as any)
    return { code, out: out.join('\n'), err: err.join('\n') }
  }

  const emptyList = await runGw(['pair', 'list'])
  check('gateway pair list reports when no requests pending',
    emptyList.code === 0 && emptyList.out.includes('no pending pairing requests'), emptyList.out)

  const issued = requestPairing(pairingFile(stateDir), { user: 'U_NEW', platform: 'slack', channel: 'D99' })
  const listed = await runGw(['pair', 'list'])
  check('gateway pair list displays pending code, platform, and user',
    listed.code === 0 && issued.ok && listed.out.includes(issued.entry.code) && listed.out.includes('U_NEW'),
    listed.out)

  if (issued.ok) {
    const approved = await runGw(['pair', 'approve', issued.entry.code, '--no-restart'])
    const updated = readFileSync(patchPath, 'utf8')
    check('gateway pair approve adds user to cordis.patch.yml allowedUsers and consumes code',
      approved.code === 0
        && updated.includes('U_OWNER')
        && updated.includes('U_NEW')
        && listPairing(pairingFile(stateDir)).length === 0,
      `code=${approved.code} out=${approved.out} err=${approved.err}`)

    const repeat = await runGw(['pair', 'approve', issued.entry.code, '--no-restart'])
    check('gateway pair approve fails when code already consumed', repeat.code === 1)
  }

  // Reject flow + bad args.
  const rejReq = requestPairing(pairingFile(stateDir), { user: 'U_DENY', platform: 'telegram', channel: 'T1' })
  if (rejReq.ok) {
    const rejected = await runGw(['pair', 'reject', rejReq.entry.code])
    check('gateway pair reject removes pending code',
      rejected.code === 0 && listPairing(pairingFile(stateDir)).length === 0)
  }
  check('gateway pair approve without code exits 2', (await runGw(['pair', 'approve'])).code === 2)
  check('gateway pair approve with malformed code exits 2', (await runGw(['pair', 'approve', 'BAD'])).code === 2)
  check('gateway pair list with unexpected extra arg exits 2', (await runGw(['pair', 'list', 'extra'])).code === 2)
  check('gateway pair unknown subcommand exits 2', (await runGw(['pair', 'bogus'])).code === 2)

  // Profile write error must NOT consume a valid code.
  const brokenHome = join(dir, 'gw-pair-broken')
  const brokenDsh = join(brokenHome, '.dsh')
  mkdirSync(join(brokenDsh, 'profiles', 'agent'), { recursive: true })
  mkdirSync(join(brokenDsh, 'slack-state'), { recursive: true })
  writeFileSync(join(brokenDsh, 'profiles', 'agent', 'cordis.patch.yml'), '- id: other\n  config:\n    x: 1\n')
  const keepReq = requestPairing(pairingFile(join(brokenDsh, 'slack-state')), { user: 'U_KEEP', platform: 'slack', channel: 'D5' })
  const failedApprove = await (async () => {
    const err: string[] = []
    const code = await gateway(['pair', 'approve', keepReq.ok ? keepReq.entry.code : 'XXXXXX', '--no-restart'], {
      home: brokenHome,
      env: {},
      tty: false,
      out: () => {},
      err: (s: string) => err.push(s),
      ask: async () => '',
      run: () => ({ ok: true, out: '', err: '', status: 0 }),
    } as any)
    return { code, err: err.join('\n') }
  })()
  check('gateway pair approve does not consume code when profile cannot be updated',
    failedApprove.code !== 0 && listPairing(pairingFile(join(brokenDsh, 'slack-state'))).length === 1,
    `code=${failedApprove.code} err=${failedApprove.err}`)
}

// 3. index.ts opt-in DM pairing gate (`pairing: false` default vs `pairing: true`) & config validation.
{
  // Config validation rejects non-boolean `pairing` and `pairing: true` with empty `allowedUsers`.
  const homeCfg = mkdtempSync(join(tmpdir(), 'v08-pair-cfg-'))
  let threwType = false
  try { bootAround(createFakeTransport(), homeCfg, { pairing: 'yes', allowedUsers: ['U1'] }) } catch { threwType = true }
  let threwEmpty = false
  try { bootAround(createFakeTransport(), homeCfg, { pairing: true, allowedUsers: [] }) } catch { threwEmpty = true }
  check('config validation rejects non-boolean pairing and pairing=true with empty allowedUsers', threwType && threwEmpty)
  rmSync(homeCfg, { recursive: true, force: true })

  // Default: pairing is false → unlisted user is silently ignored.
  const homeOff = mkdtempSync(join(tmpdir(), 'v08-pair-off-'))
  const fakeOff = createFakeTransport()
  const coreOff = bootAround(fakeOff, homeOff, { allowedUsers: ['U_OWNER'], language: 'en' }, { answer: 'ok' })
  await new Promise((r) => setTimeout(r, 80))
  fakeOff.deliver(fakeOff.message({ user: 'U_STRANGER', isDm: true, target: { channel: 'D1', threadTs: 't1' }, text: 'hello' }))
  await new Promise((r) => setTimeout(r, 150))
  check('default pairing=false silently ignores unlisted user',
    coreOff.texts().length === 0 && fakeOff.posted.length === 0)
  coreOff.done()
  rmSync(homeOff, { recursive: true, force: true })

  // Opt-in: pairing=true → DM-only, issues one code once per 15 min, does not start a turn, does not spam on 2nd DM.
  const homeOn = mkdtempSync(join(tmpdir(), 'v08-pair-on-'))
  const stateOn = join(dir, 'v08-pair-on-state')
  mkdirSync(stateOn, { recursive: true })
  const fakeOn = createFakeTransport()
  const coreOn = bootAround(fakeOn, homeOn, {
    allowedUsers: ['U_OWNER'],
    pairing: true,
    stateDir: stateOn,
    language: 'en',
  }, { answer: 'ok' })
  await new Promise((r) => setTimeout(r, 80))

  // Public channel mention, byMode chatter, unaddressed message, and 'unknown' user must NOT trigger pairing.
  fakeOn.deliver(fakeOn.message({ user: 'U_STRANGER', isDm: false, target: { channel: 'C1', threadTs: 't1' }, text: 'public mention' }))
  fakeOn.deliver(fakeOn.message({ user: 'U_STRANGER', isDm: true, byMode: true, target: { channel: 'D1', threadTs: 't1' }, text: 'mode only' }))
  fakeOn.deliver(fakeOn.message({ user: 'U_STRANGER', isDm: true, addressed: false, target: { channel: 'D1', threadTs: 't1' }, text: 'lurk' }))
  fakeOn.deliver(fakeOn.message({ user: 'unknown', isDm: true, target: { channel: 'D1', threadTs: 't1' }, text: 'anon' }))
  await new Promise((r) => setTimeout(r, 120))
  check('pairing=true ignores public channels, byMode messages, unaddressed messages, and unknown users',
    fakeOn.posted.length === 0 && listPairing(pairingFile(stateOn)).length === 0)

  // First addressed DM triggers a single pairing code reply.
  fakeOn.deliver(fakeOn.message({ user: 'U_STRANGER', isDm: true, target: { channel: 'D1', threadTs: 't1' }, text: 'hi' }))
  await new Promise((r) => setTimeout(r, 150))
  const postedAfterFirst = fakeOn.posted.length
  const entries = listPairing(pairingFile(stateOn))
  check('pairing=true issues one pairing code in DM and posts approval command without starting a turn',
    coreOn.texts().length === 0
      && postedAfterFirst === 1
      && entries.length === 1
      && fakeOn.posted[0].text.includes(`dsh gateway pair approve ${entries[0].code}`),
    `posted=${JSON.stringify(fakeOn.posted.map((p) => p.text))}`)

  // Second addressed DM from same user within TTL must NOT spam another code reply.
  fakeOn.deliver(fakeOn.message({ user: 'U_STRANGER', isDm: true, target: { channel: 'D1', threadTs: 't1' }, text: 'hello again' }))
  await new Promise((r) => setTimeout(r, 150))
  check('pairing=true does not spam duplicate replies while code is active',
    coreOn.texts().length === 0 && fakeOn.posted.length === 1)

  // Post failure rolls back the pairing code so the user is not stranded for 15 minutes.
  const origPost = fakeOn.post.bind(fakeOn)
  fakeOn.post = async () => { throw new Error('network hiccup') }
  fakeOn.deliver(fakeOn.message({ user: 'U_RETRY', isDm: true, target: { channel: 'D2', threadTs: 't2' }, text: 'first try' }))
  await new Promise((r) => setTimeout(r, 150))
  const afterFail = listPairing(pairingFile(stateOn)).filter((e) => e.user === 'U_RETRY')
  fakeOn.post = origPost
  fakeOn.deliver(fakeOn.message({ user: 'U_RETRY', isDm: true, target: { channel: 'D2', threadTs: 't2' }, text: 'second try' }))
  await new Promise((r) => setTimeout(r, 150))
  const afterRetry = listPairing(pairingFile(stateOn)).filter((e) => e.user === 'U_RETRY')
  check('pairing=true rolls back code on post failure so retry succeeds',
    afterFail.length === 0 && afterRetry.length === 1 && fakeOn.posted.length === 2)

  coreOn.done()
  rmSync(homeOn, { recursive: true, force: true })
}

// 4. usage.ts `dashboard()`, local transport `{ type: 'stats' }`, and TUI `/stats`.
{
  const uStore = emptyUsageStore()
  const tracker = createUsageTracker({ store: uStore })
  check('usage.dashboard reports cleanly when empty',
    tracker.dashboard('tui:main', {}).includes('turns: 0 across 0 conversation(s)')
      && !tracker.dashboard('tui:main', {}).includes('[top conversations]'))

  tracker.record('tui:main', 's1', { uncachedInputTokens: 400, outputTokens: 500, cacheReadTokens: 1600, cacheWriteTokens: 200 })
  tracker.record('tui:main', 's1', { uncachedInputTokens: 600, outputTokens: 800, cacheReadTokens: 2400, cacheWriteTokens: 200 })
  tracker.record('C1:t1', 's2', { uncachedInputTokens: 1000, outputTokens: 1200, cacheReadTokens: 4000, cacheWriteTokens: 0 })

  const dash = tracker.dashboard('tui:main', { 'tui:main': 'Release prep' })
  check('usage.dashboard renders [overall], [this conversation], [top conversations], bars, and custom titles',
    dash.includes('[overall]')
      && dash.includes('[this conversation]')
      && dash.includes('[top conversations]')
      && dash.includes('▰')
      && dash.includes('cache hit')
      && dash.includes('Release prep'),
    dash)

  // Edge cases: prototype key, brackets/ANSI/newlines/emoji in title, NaN fields.
  const edgeStore = emptyUsageStore()
  edgeStore.conversations.toString = { turns: 1, uncached: 100, cached: 50, written: 0, output: 25, lastAt: 1 }
  edgeStore.conversations['C_BRACKET'] = { turns: Number.NaN, uncached: Number.NaN, cached: 500, written: 0, output: 100, lastAt: 1 }
  const edgeTracker = createUsageTracker({ store: edgeStore })
  const edgeDash = edgeTracker.dashboard('toString', { 'C_BRACKET': '[WIP] \x1b[31mFix\n[overall] 🚀' })
  check('usage.dashboard sanitizes brackets/ANSI/newlines, avoids NaN, and handles prototype keys safely',
    !edgeDash.includes('NaN')
      && !edgeDash.includes('\x1b')
      && edgeDash.includes('[(WIP) Fix (overall) 🚀]')
      && edgeDash.includes('[toString]'),
    edgeDash)

  // Local transport handles `{ type: 'stats' }` frame (and catches throwing usageDashboard safely).
  const stateDir = join(dir, 'v08-stats-state')
  const statsWs = join(dir, 'v08-stats-ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(statsWs, { recursive: true })
  const socketPath = join(stateDir, 'tui.sock')
  let receivedStatsKey = ''
  let failStats = false
  const transport = createLocalTransport({
    cfg: { tuiSocket: socketPath, tuiName: 'v08stats' },
    log: () => {},
    sessionCwd: async () => statsWs,
    stateDir,
    usageDashboard: (key) => {
      receivedStatsKey = key
      if (failStats) throw new Error('stats store unreadable')
      return tracker.dashboard(key, { 'tui:main': 'Active chat' })
    },
  })
  await transport.connect({ onMessage: () => {}, onStatus: () => {} })
  const listenSocket = JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v08stats.json'), 'utf8')).socket
  const frames: any[] = []
  const conn = new Connection({ socketPath: listenSocket, onFrame: (f) => frames.push(f), onState: () => {} })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  conn.send({ type: 'stats' })
  await new Promise((r) => setTimeout(r, 150))
  const statsFrame = frames.find((f) => f.type === 'info' && f.title === 'stats' && f.kind === 'info')
  check('local transport responds to stats frame with visual dashboard info card',
    receivedStatsKey.startsWith('tui:')
      && statsFrame !== undefined
      && statsFrame.body.includes('[overall]')
      && statsFrame.body.includes('Active chat'),
    JSON.stringify({ receivedStatsKey, statsFrame }))
  failStats = true
  conn.send({ type: 'stats' })
  await new Promise((r) => setTimeout(r, 150))
  check('local transport returns error info card if usageDashboard throws',
    frames.some((f) => f.type === 'info' && f.title === 'stats' && f.kind === 'error' && f.body.includes('stats store unreadable')))
  conn.close()
  await transport.close()

  // CLI command parsing and dispatch.
  check('/stats is registered in commandInfo and parsed by parseCommand',
    commandInfo().some((c) => c.name === 'stats') && parseCommand('/stats')?.name === 'stats')
  const termStats = fakeTerminal(100, 26)
  const clockStats = fakeClock()
  const sentStats: any[] = []
  const appStats = new App({
    io: termStats.io,
    clock: clockStats,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    commands: () => commandInfo(),
    backend: { send: () => true, cancel() {}, action() {} },
    onExit() {},
  })
  const cmds = createCommands(appStats, {
    conversation: 'conv-1',
    tenant: undefined,
    send: (f) => { sentStats.push(f); return true },
    switchTo() {},
  })
  cmds.intercept('/stats')
  check('/stats dispatches { type: "stats" } frame', sentStats.some((f) => f.type === 'stats'))
}

// 5. `/memory edit [memory|soul|user|agents]` and proactive >=85% memory budget warning.
{
  const ws = join(dir, 'mem-edit-ws')
  mkdirSync(ws, { recursive: true })
  const term = fakeTerminal(100, 28)
  const clock = fakeClock()
  const opened: string[] = []
  const sentFrames: any[] = []
  let cancelNextOpen = false
  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    commands: () => commandInfo(ws),
    openFile: (filePath) => {
      if (cancelNextOpen) { cancelNextOpen = false; return null }
      opened.push(filePath)
      return { ok: true }
    },
    backend: { send: () => true, cancel() {}, action() {} },
    onExit() {},
  })
  const cmds = createCommands(app, {
    conversation: 'conv-1',
    tenant: undefined,
    send: (f) => { sentFrames.push(f); return true },
    switchTo() {},
  })
  app.setStatus({ connected: true, workspace: ws, session: 'conv-1', model: 'deepseek-chat' })
  app.start()
  clock.advance(20)

  cmds.intercept('/memory edit')
  check('/memory edit defaults to MEMORY.md, creates it if missing, and refreshes /memory',
    opened.length === 1
      && opened[0] === join(ws, 'MEMORY.md')
      && existsSync(join(ws, 'MEMORY.md'))
      && sentFrames.some((f) => f.type === 'memory'),
    JSON.stringify({ opened, sentFrames }))

  cmds.intercept('/memory edit soul')
  check('/memory edit soul opens SOUL.md inside workspace',
    opened.length === 2 && opened[1] === join(ws, 'SOUL.md') && existsSync(join(ws, 'SOUL.md')))

  cmds.intercept('/memory edit bogus')
  cmds.intercept('/memory edit constructor')
  cmds.intercept('/memory edit memory extra')
  check('/memory edit rejects unknown target, prototype key, and extra args without opening editor', opened.length === 2)

  // Directory at target path must be refused (not a regular file).
  mkdirSync(join(ws, 'AGENTS.md'))
  cmds.intercept('/memory edit agents')
  check('/memory edit refuses directory target', opened.length === 2)

  // Cancelled openFile (returns null) must NOT refresh /memory.
  const beforeCancel = sentFrames.length
  cancelNextOpen = true
  cmds.intercept('/memory edit')
  check('/memory edit returning null does not refresh /memory', sentFrames.length === beforeCancel)

  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside-user.md')
    writeFileSync(outside, 'do not touch\n')
    symlinkSync(outside, join(ws, 'USER.md'))
    cmds.intercept('/memory edit user')
    check('/memory edit refuses symlink file pointing outside workspace', opened.length === 2)
  }

  // Proactive >=85% budget tip in gateway local `/memory` card (and `/stats` via real apply()).
  const homeBudget = mkdtempSync(join(tmpdir(), 'v08-budget-'))
  writeFileSync(join(homeBudget, 'MEMORY.md'), `# Memory\n- 2026-11-30 ${'x'.repeat(900)}\n`)
  const stateBudget = join(dir, 'v08-budget-state')
  mkdirSync(stateBudget, { recursive: true })
  const sockBudget = join(stateBudget, 'tui.sock')
  const coreBudget = bootAround(undefined, homeBudget, {
    transportFactory: undefined,
    platform: ['local'],
    tuiSocket: sockBudget,
    tuiName: 'v08budget',
    stateDir: stateBudget,
    maxFactsChars: 1000,
    language: 'en',
  }, { answer: 'ok' })
  await new Promise((r) => setTimeout(r, 150))
  const listenBudget = JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v08budget.json'), 'utf8')).socket
  const framesB: any[] = []
  const connB = new Connection({ socketPath: listenBudget, onFrame: (f) => framesB.push(f), onState: () => {} })
  connB.start()
  await new Promise((r) => setTimeout(r, 150))
  connB.send({ type: 'memory' })
  connB.send({ type: 'stats' })
  await new Promise((r) => setTimeout(r, 150))
  const memFrame = framesB.find((f) => f.type === 'info' && f.title === 'memory')
  const liveStatsFrame = framesB.find((f) => f.type === 'info' && f.title === 'stats')
  check('/memory surfaces proactive >=85% budget warning tip',
    memFrame !== undefined && memFrame.body.includes('nearing budget') && memFrame.body.includes('/memory compact'),
    JSON.stringify(memFrame))
  check('real apply() local transport serves /stats dashboard frame',
    liveStatsFrame !== undefined && liveStatsFrame.body.includes('[overall]'),
    JSON.stringify(liveStatsFrame))
  connB.close()
  coreBudget.done()
  await new Promise((r) => setTimeout(r, 80))
  rmSync(homeBudget, { recursive: true, force: true })
}

// 6. core/gates.ts pure ingress gate helpers.
{
  check('isChannelAllowed handles wildcard, direct channel, parent thread, and denial',
    isChannelAllowed('C9', undefined, true, [])
      && isChannelAllowed('C1', undefined, false, ['C1'])
      && isChannelAllowed('T1', 'C1', false, ['C1'])
      && !isChannelAllowed('C2', undefined, false, ['C1']))

  check('isUserAllowed handles empty set, local channel exemption, allowlist match, and denial',
    isUserAllowed('anyone', 'C1', 'tui', new Set())
      && isUserAllowed('local', 'tui', 'tui', new Set(['U1']))
      && isUserAllowed('U1', 'C1', 'tui', new Set(['U1']))
      && !isUserAllowed('U2', 'C1', 'tui', new Set(['U1'])))

  check('shouldHearQuiet enforces thread mode, threadTs, participation, and listen window',
    shouldHearQuiet({ replyMode: 'thread', threadTs: '1', takesPart: true, lastTouchedAt: 1000, now: 2000, listenMs: 5000 })
      && !shouldHearQuiet({ replyMode: 'thread', threadTs: '1', takesPart: true, lastTouchedAt: 1000, now: 9000, listenMs: 5000 })
      && !shouldHearQuiet({ replyMode: 'mention', threadTs: '1', takesPart: true, lastTouchedAt: 1000, now: 2000, listenMs: 5000 }))

  check('isMutedForMessage mutes quiet/byMode messages and allows direct mentions',
    isMutedForMessage(true, false, 1234)
      && isMutedForMessage(false, true, 1234)
      && !isMutedForMessage(false, false, 1234)
      && !isMutedForMessage(true, false, undefined))

  check('isWordlessText detects whitespace and zero-width characters',
    isWordlessText('  \u200b\ufeff \n\t ') && !isWordlessText('  a  '))

  const approveBase = {
    requesterUser: 'U1',
    requireSameUser: true,
    approveWords: ['yes', '허용'],
    denyWords: ['no', '거부'],
    buttonAllowWords: ['Allow'],
    buttonDenyWords: ['Deny'],
  }
  check('classifyApprovalReply resolves requester allow/deny, blocks third-party, and restricts quiet to button words',
    classifyApprovalReply({ ...approveBase, prompt: 'yes', quiet: false, senderUser: 'U1' }) === 'allow'
      && classifyApprovalReply({ ...approveBase, prompt: 'no', quiet: false, senderUser: 'U1' }) === 'deny'
      && classifyApprovalReply({ ...approveBase, prompt: 'yes', quiet: false, senderUser: 'U2' }) === 'wrong-user'
      && classifyApprovalReply({ ...approveBase, prompt: 'Allow', quiet: true, senderUser: 'U1' }) === 'allow'
      && classifyApprovalReply({ ...approveBase, prompt: 'yes', quiet: true, senderUser: 'U1' }) === 'none'
      && classifyApprovalReply({ ...approveBase, prompt: 'Allow', quiet: true, senderUser: 'U2' }) === 'none')

  check('matchRememberCommand parses explicit colon forms and ignores ordinary sentences',
    (() => {
      const m1 = matchRememberCommand('remember: ship on Tuesday')
      const m2 = matchRememberCommand('기억해줘: 점심 12시')
      const m3 = matchRememberCommand('Remember when we deployed?')
      return m1.matched && m1.fact === 'ship on Tuesday'
        && m2.matched && m2.fact === '점심 12시'
        && !m3.matched
    })())

  check('matchForgetCommand parses colon and short bare forms while ignoring conversational continuations',
    (() => {
      const words = ['forget', '잊어줘', '잊어']
      const f1 = matchForgetCommand('forget: old api key', words)
      const f2 = matchForgetCommand('forget old api key', words)
      const f3 = matchForgetCommand('Forget what I said earlier, deploy v2', words)
      const f4 = matchForgetCommand('잊어 버렸는데 다시 알려줘', words)
      return f1.matched && f1.query === 'old api key'
        && f2.matched && f2.query === 'old api key'
        && !f3.matched
        && !f4.matched
    })())
}

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
rmSync(dir, { recursive: true, force: true })

const passed = results.filter((r) => r.ok).length
const failed = results.length - passed
console.log(`\n${passed}/${results.length} v0.8 checks passed`)
process.exit(failed === 0 ? 0 : 1)
