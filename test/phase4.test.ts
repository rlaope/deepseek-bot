/**
 * Phase 4 checks:
 *   - TUI commands `/memory`, `/recall`, `/forget`, `/watches`, `/status`, `/export`, `/attach`
 *   - TUI `Ctrl+F` in-transcript search
 *   - Local socket transport handling info commands and inline image attachments (`fetchAttachments`)
 *   - `service/os-service.ts` Linux systemd --user & macOS launchd controllers + unit generators
 *   - `service/confined-runner.sh` Linux `bwrap` backend profile generation
 *   - `dsh gateway setup --add` and `dsh gateway restart --drain`
 *
 * Run: node test/phase4.test.ts
 */
import './dist-fresh.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLocalTransport } from '../dist/transports/local.js'
import { Connection } from '../dist/tui/client.js'
import { bind, createCommands, parseCommand } from '../dist/tui/cli.js'
import { App } from '../dist/tui/app.js'
import { exportTranscriptMarkdown, loadLocalImageAttachment } from '../dist/tui/transcript-tools.js'
import { createServiceController, renderSystemdGatewayUnit, renderSystemdHealthUnits } from '../dist/service/os-service.js'
import { gateway, readProfile, type GatewayIO } from '../dist/service/gateway.js'
import { fakeClock, fakeTerminal } from './tui-fakes.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-phase4-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-home')

// 1. TUI slash command parsing, /export, /attach, and Ctrl+F transcript find.
{
  for (const cmd of ['/memory', '/recall deploy', '/forget old-fact', '/watches', '/status', '/export out.md', '/attach pic.png look']) {
    check(`parseCommand recognizes ${cmd.split(' ')[0]}`, parseCommand(cmd) !== null)
  }

  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  // Minimal valid 1x1 PNG bytes
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082', 'hex')
  writeFileSync(join(ws, 'sample.png'), pngBytes)
  const loaded = loadLocalImageAttachment('sample.png', ws)
  check('loadLocalImageAttachment reads valid PNG', !('error' in loaded) && loaded.attachment.mediaType === 'image/png' && loaded.attachment.name === 'sample.png')
  const badExt = loadLocalImageAttachment('notes.txt', ws)
  check('loadLocalImageAttachment rejects missing/unsupported files', 'error' in badExt)

  const term = fakeTerminal(100, 30)
  const clock = fakeClock()
  const sentBackend: Array<{ text: string; attachments?: any[] }> = []
  const sentFrames: any[] = []
  const app = new App({
    io: term.io,
    clock,
    env: {},
    backend: {
      send(text, _id, attachments) { sentBackend.push({ text, attachments }); return true },
      cancel() {},
      action() {},
    },
    onExit() {},
  })
  app.setStatus({ connected: true, workspace: ws, session: 'conv-1', model: 'm1' })
  const commands = createCommands(app, {
    conversation: 'conv-1',
    tenant: undefined,
    send(frame) { sentFrames.push(frame); return true },
    switchTo() {},
  })
  app.start()
  app.message('1', 'first answer about alpha-needle', null, true)
  app.message('2', 'second answer about beta-other', null, true)

  // Test /memory, /recall, /forget, /watches, /status frames
  commands.intercept('/memory')
  commands.intercept('/recall alpha')
  commands.intercept('/forget alpha')
  commands.intercept('/watches')
  commands.intercept('/status')
  check('commands dispatch memory/recall/forget/watches/status frames',
    sentFrames.map((f) => f.type).join(',') === 'memory,recall,forget,watches,status',
    sentFrames.map((f) => f.type).join(','))

  // Test info frame binding
  bind(app, { type: 'info', title: 'memory', body: 'SOUL.md 100/6000', kind: 'info' }, commands)

  // Test /export
  commands.intercept('/export saved.md')
  const expPath = join(ws, 'saved.md')
  check('/export writes Markdown transcript to workspace', existsSync(expPath) && readFileSync(expPath, 'utf8').includes('alpha-needle'))

  // Test /attach
  commands.intercept('/attach sample.png describe this')
  check('/attach sends message with inline PNG attachment',
    sentBackend.length === 1 && sentBackend[0].text === 'describe this' && sentBackend[0].attachments?.length === 1 && sentBackend[0].attachments[0].mediaType === 'image/png')

  // Test Ctrl+F transcript find (and verify '?' types into find query instead of opening shortcuts)
  term.type('\x06') // Ctrl+F
  term.type('alpha-needle')
  term.type('\r')
  clock.advance(50)
  const screenAfterFind = term.screen.text()
  check('Ctrl+F transcript find shows match count in hint bar', /\(find\) alpha-needle · 1\/1/.test(screenAfterFind), screenAfterFind.split('\n').slice(-2).join(' | '))
  term.type('?')
  clock.advance(50)
  check('typing ? during Ctrl+F appends to query instead of opening shortcuts', /\(find\) alpha-needle\?/.test(term.screen.text()))
  term.type('\x1b') // Esc closes find
  const exported = exportTranscriptMarkdown(app.exportMarkdown(), ws, 'conv-1', '')
  check('exportTranscriptMarkdown creates default filename when empty', !('error' in exported) && existsSync(exported.path))
  const quotedExport = exportTranscriptMarkdown(app.exportMarkdown(), ws, 'conv-1', '"quoted-out.md"')
  check('exportTranscriptMarkdown strips matching quotes', !('error' in quotedExport) && existsSync(join(ws, 'quoted-out.md')))
  if (process.platform !== 'win32') {
    const outsideTarget = join(dir, 'outside-export.md')
    writeFileSync(outsideTarget, 'untouched')
    symlinkSync(outsideTarget, join(ws, 'evil-export.md'))
    const symRes = exportTranscriptMarkdown('pwned', ws, 'conv-1', 'evil-export.md')
    check('exportTranscriptMarkdown refuses workspace symlink overwrite', 'error' in symRes && readFileSync(outsideTarget, 'utf8') === 'untouched')
    const danglingTarget = join(dir, 'dangling-target.md')
    const danglingLink = join(dir, 'dangling-link.md')
    symlinkSync(danglingTarget, danglingLink)
    const danglingRes = exportTranscriptMarkdown('pwned', ws, 'conv-1', danglingLink)
    check('exportTranscriptMarkdown refuses dangling symlink outside workspace', 'error' in danglingRes && !existsSync(danglingTarget))
  }
  app.stop(0)
}

// 2. Local transport end-to-end: info frames + inline image fetchAttachments.
{
  const stateDir = join(dir, 'local-state')
  const ws = join(dir, 'local-ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const sock = join(stateDir, 'tui.sock')
  const inbound: any[] = []
  const transport = createLocalTransport({
    cfg: { tuiSocket: sock, tuiName: 'p4test' },
    log: () => {},
    sessionCwd: async () => ws,
    stateDir,
    inspectMemory: async () => 'SOUL.md 120/6000',
    searchRecall: async (_k, q) => `1. [2026-11-30 · user] hit for ${q}`,
    forgetMemory: async (_k, q) => `forgot ${q}`,
    listWatches: async () => '- disk (host, change)',
    gatewayStatus: () => 'pid: 1 · connected: yes',
  })
  await transport.connect({
    onMessage: (m) => inbound.push(m),
    onStatus: () => {},
  })
  const listenSocket = process.platform === 'win32'
    ? JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'p4test.json'), 'utf8')).socket
    : sock
  const received: any[] = []
  const conn = new Connection({
    socketPath: listenSocket,
    onFrame: (f) => received.push(f),
    onState: () => {},
  })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  conn.send({ type: 'memory' })
  conn.send({ type: 'recall', query: 'deploy' })
  conn.send({ type: 'forget', query: 'secret' })
  conn.send({ type: 'watches' })
  conn.send({ type: 'status' })
  const pngB64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082', 'hex').toString('base64')
  conn.send({ type: 'message', text: 'check image', attachments: [{ name: 'pic.png', mediaType: 'image/png', base64: pngB64 }] })
  await new Promise((r) => setTimeout(r, 200))

  const infos = received.filter((f) => f.type === 'info')
  check('local transport answers all 5 info frames', infos.length === 5 && infos.some((f) => f.body.includes('SOUL.md')) && infos.some((f) => f.body.includes('hit for deploy')), `${infos.length} info frames`)
  check('local transport delivers message with inline image attachment', inbound.length === 1 && inbound[0].files.length === 1)
  if (inbound.length === 1) {
    const manifest = await transport.fetchAttachments(inbound[0], 'p4')
    check('local transport fetchAttachments writes image inside workspace cwd and returns vision bytes',
      manifest.text.includes('pic.png')
        && existsSync(join(ws, 'attachments', 'p4-pic.png'))
        && (manifest.images?.length ?? 0) === 1
        && manifest.images![0].mediaType === 'image/png',
      `${manifest.images?.length ?? 0} images`)
  }
  conn.close()
  await transport.close()
}

// 3. service/os-service.ts Linux systemd --user & macOS launchd controllers.
{
  const calls: string[][] = []
  const linuxCtl = createServiceController({
    platform: 'linux',
    uid: 1000,
    run: (cmd, args) => {
      calls.push([cmd, ...args])
      if (args.includes('show')) return { status: 0, stdout: 'ActiveState=active\nMainPID=4321\n', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    },
    err: () => {},
  })
  const st = linuxCtl.inspect('gateway')
  check('systemd controller parses ActiveState and MainPID', linuxCtl.backend === 'systemd' && st.loaded && st.pid === 4321)
  check('systemd controller supports start/restart/stop', linuxCtl.start('gateway', '/u') && linuxCtl.restart('gateway') && linuxCtl.stop('gateway'))
  const unit = renderSystemdGatewayUnit({ runScript: '/opt/run-gateway.sh', agentHome: '/home/u/agent', profile: 'agent', dshHome: '/home/u/.dsh' })
  const healthUnits = renderSystemdHealthUnits({ nodeBin: '/usr/bin/node', healthScript: '/opt/health-check.mjs', alertTo: 'discord:123' })
  check('systemd unit renderers produce valid service and timer sections',
    unit.includes('ExecStart=/bin/bash /opt/run-gateway.sh') && unit.includes('DSH_HOME=/home/u/.dsh')
      && healthUnits.service.includes('DEEPBOT_ALERT_TO=discord:123') && healthUnits.timer.includes('OnUnitActiveSec=300s'))
}

// 4. service/confined-runner.sh Linux bwrap profile generation.
if (process.platform !== 'win32') {
  const RUNNER = fileURLToPath(new URL('../service/confined-runner.sh', import.meta.url))
  const mainHome = join(dir, 'bwrap-main')
  const tenantWs = join(mainHome, 'tenants', 't1')
  const insideDeny = join(tenantWs, 'secret.txt')
  const dshMock = join(dir, 'dsh-bwrap')
  mkdirSync(tenantWs, { recursive: true })
  mkdirSync(join(dshMock, 'dsh-runtimes'), { recursive: true })
  writeFileSync(insideDeny, 'nope')
  const out = execFileSync('/bin/bash', [RUNNER, '--print-profile', '--ro-bind', '/', '/', '--bind', tenantWs, tenantWs, '--', 'echo', 'ok'], {
    encoding: 'utf8',
    env: { ...process.env, DEEPBOT_SANDBOX_BACKEND: 'bwrap', DEEPBOT_HOME: mainHome, DEEPBOT_DENY_READ: insideDeny, DSH_HOME: dshMock },
  })
  const lines = out.trim().split('\n')
  const bindWsIdx = lines.indexOf('--bind')
  const denyIdx = lines.lastIndexOf(insideDeny)
  const runtimesIdx = lines.indexOf(join(dshMock, 'dsh-runtimes'))
  const dshRemountIdx = lines.findIndex((l, i) => l === '--remount-ro' && lines[i + 1] === dshMock)
  const mainTmpfsIdx = lines.findIndex((l, i) => l === '--tmpfs' && lines[i + 1] === mainHome)
  const mainRemountIdx = lines.findIndex((l, i) => l === '--remount-ro' && lines[i + 1] === mainHome)
  check('confined-runner bwrap emits dsh-runtimes before remount-ro, masks parent agent home for tenants, and masks deny-read after workspace bind',
    runtimesIdx !== -1 && dshRemountIdx > runtimesIdx
      && mainTmpfsIdx !== -1 && mainTmpfsIdx < bindWsIdx && mainRemountIdx > bindWsIdx
      && denyIdx > bindWsIdx,
    `runtimes=${runtimesIdx} dshRo=${dshRemountIdx} mainTmp=${mainTmpfsIdx} bindWs=${bindWsIdx} mainRo=${mainRemountIdx} deny=${denyIdx}`)

  // bwrap must fail closed if commandNetwork file exists for the agent home.
  const netDir = join(dir, 'dsh-net')
  const netKey = createHash('sha256').update(realpathSync(tenantWs)).digest('hex').slice(0, 16)
  mkdirSync(join(netDir, 'deepbot', 'command-network'), { recursive: true })
  writeFileSync(join(netDir, 'deepbot', 'command-network', `${netKey}.json`), JSON.stringify({ port: 9999, pid: process.pid }))
  let failedClosed = false
  try {
    execFileSync('/bin/bash', [RUNNER, '--print-profile', '--ro-bind', '/', '/', '--bind', tenantWs, tenantWs, '--', 'echo', 'ok'], {
      encoding: 'utf8',
      env: { ...process.env, DEEPBOT_SANDBOX_BACKEND: 'bwrap', DEEPBOT_HOME: tenantWs, DSH_HOME: netDir },
      stdio: 'pipe',
    })
  } catch (e: any) {
    failedClosed = /commandNetwork/i.test(String(e.stderr ?? ''))
  }
  check('confined-runner bwrap fails closed when commandNetwork proxy file exists', failedClosed)
}

// 5. dsh gateway setup --add, restart --drain (macOS launchd), and Linux systemd dispatch.
{
  const gHome = join(dir, 'gw-home')
  const dsh = join(gHome, '.dsh')
  mkdirSync(join(dsh, 'profiles', 'agent'), { recursive: true })
  mkdirSync(join(dsh, 'slack-state'), { recursive: true })
  mkdirSync(join(gHome, 'Library', 'LaunchAgents'), { recursive: true })
  const template = readFileSync(new URL('../profile/cordis.patch.yml', import.meta.url), 'utf8')
  const profilePath = join(dsh, 'profiles', 'agent', 'cordis.patch.yml')
  writeFileSync(profilePath, template)
  writeFileSync(join(dsh, '.env'), 'DEEPSEEK_API_KEY=sk-test\nSLACK_BOT_TOKEN=xoxb-1\nSLACK_APP_TOKEN=xapp-1\n')
  writeFileSync(join(gHome, 'Library', 'LaunchAgents', 'ai.deepbot.gateway.plist'), '<plist/>')
  const healthPath = join(dsh, 'slack-state', 'health.json')
  let now = 1_000_000
  let ticks = 0
  writeFileSync(healthPath, JSON.stringify({ pid: 100, startedAt: now, connected: true, activeTurns: 1, updatedAt: now }))
  const out: string[] = []
  const err: string[] = []
  const io: GatewayIO = {
    home: gHome, uid: 501, platform: 'darwin',
    env: { DISCORD_BOT_TOKEN: 'aaa.bbb.ccc' },
    run: (_cmd, args) => {
      if (args[0] === 'print') return { status: 0, stdout: 'gui/501/ai.deepbot.gateway = {\n\tpid = 100\n}', stderr: '' }
      if (args[0] === 'kickstart') {
        now += 1000
        writeFileSync(healthPath, JSON.stringify({ pid: 101, startedAt: now, connected: true, activeTurns: 0, updatedAt: now }))
      }
      return { status: 0, stdout: '', stderr: '' }
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ id: '1', username: 'bot' }) }),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    sleep: async (ms) => {
      now += ms
      ticks++
      if (ticks === 1) writeFileSync(healthPath, JSON.stringify({ pid: 100, startedAt: 1_000_000, connected: true, activeTurns: 0, updatedAt: now }))
    },
    now: () => now,
    waitMs: 5000,
  }
  const addCode = await gateway(['setup', 'discord', '--add', '--no-verify', '--no-restart'], io)
  const lists = readProfile(readFileSync(profilePath, 'utf8'))
  check('dsh gateway setup --add keeps existing slack messenger alongside discord',
    addCode === 0 && !('error' in lists) && lists.platform.includes('slack') && lists.platform.includes('discord'),
    JSON.stringify(lists))

  const drainCode = await gateway(['restart', '--drain', '5'], io)
  check('dsh gateway restart --drain waits for activeTurns to reach 0 before kickstart',
    drainCode === 0 && out.some((l) => /draining 1 active turn/.test(l)) && out.some((l) => /all active turns finished/.test(l)),
    out.join(' | '))

  // Linux systemd dispatch via service/os-service.ts inside gateway.ts
  const sysCalls: string[][] = []
  const linuxUnit = join(gHome, '.config', 'systemd', 'user', 'deepbot-gateway.service')
  mkdirSync(join(gHome, '.config', 'systemd', 'user'), { recursive: true })
  writeFileSync(linuxUnit, '[Unit]\n')
  const linuxCode = await gateway(['restart'], {
    ...io,
    platform: 'linux',
    run: (cmd, args) => {
      sysCalls.push([cmd, ...args])
      if (args.includes('show')) return { status: 0, stdout: 'ActiveState=active\nMainPID=200\n', stderr: '' }
      if (args.includes('restart')) {
        now += 1000
        writeFileSync(healthPath, JSON.stringify({ pid: 201, startedAt: now, connected: true, activeTurns: 0, updatedAt: now }))
      }
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  check('dsh gateway restart dispatches systemctl --user on Linux',
    linuxCode === 0 && sysCalls.some((c) => c[0] === 'systemctl' && c.includes('restart') && c.includes('deepbot-gateway.service')),
    JSON.stringify(sysCalls))
}

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
