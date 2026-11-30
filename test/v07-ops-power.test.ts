/**
 * v0.7 operational CLI, custom slash prompts, conversation rename, git diff context,
 * multi-codeblock copy, OSC 0 title, completion bell, external $EDITOR, and draft persistence checks.
 *
 * Run: node test/v07-ops-power.test.ts
 */
import './dist-fresh.ts'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gateway } from '../dist/service/gateway.js'
import { readGatewayLogs, runDoctor } from '../dist/service/ops.js'
import { pruneStateData } from '../dist/core/state.js'
import { expandPromptTemplate, loadCustomPrompts } from '../dist/tui/prompts.js'
import { extractCodeBlocks } from '../dist/tui/transcript-tools.js'
import { readGitDiff } from '../dist/tui/files.js'
import { complete } from '../dist/tui/complete.js'
import { loadDraft, saveDraft } from '../dist/tui/history.js'
import { loadTuiPrefs, saveTuiPrefs } from '../dist/tui/prefs.js'
import { App } from '../dist/tui/app.js'
import { commandInfo, createCommands, parseCommand } from '../dist/tui/cli.js'
import { createLocalTransport } from '../dist/transports/local.js'
import { Connection } from '../dist/tui/client.js'
import { fakeClock, fakeTerminal } from './tui-fakes.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-v07-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-home')

// 1. `dsh gateway doctor [--fix] [--json]` & `dsh gateway logs`.
{
  const fakeHome = join(dir, 'ops-home')
  const dshHome = join(fakeHome, '.dsh')
  const agentHome = join(fakeHome, 'dsh-agent')
  const profileDir = join(dshHome, 'profiles', 'agent')
  const runDir = join(dshHome, 'run', 'deepbot-tui')
  const logsDir = join(dshHome, 'logs')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(agentHome, { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(logsDir, { recursive: true })

  const stateDirOps = join(dshHome, 'slack-state')
  mkdirSync(stateDirOps, { recursive: true })
  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    '- id: deepbot',
    '  config:',
    '    platform:',
    '      - local',
    '    targetChannels:',
    '      - tui',
    '',
  ].join('\n'))
  writeFileSync(join(stateDirOps, 'health.json'), JSON.stringify({
    connected: true,
    updatedAt: 1_000_000,
    activeTurns: 0,
    platforms: { local: { connected: true } },
  }))
  // One stale socket (dead pid 999991) and one active socket (live pid 12345).
  writeFileSync(join(runDir, 'stale.json'), JSON.stringify({ pid: 999991, socket: join(runDir, 'stale.sock') }))
  writeFileSync(join(runDir, 'stale.sock'), '')
  writeFileSync(join(runDir, 'live.json'), JSON.stringify({ pid: 12345, socket: join(runDir, 'live.sock') }))
  // Duplicate facts in MEMORY.md so doctor --fix compacts them.
  writeFileSync(join(agentHome, 'MEMORY.md'), '# Memory\n- 2026-01-01 always run gates\n- 2026-11-30 always run gates\n')
  writeFileSync(join(logsDir, 'gateway.log'), 'info started\nwarn retrying\nerror socket refused\ninfo recovered\n')
  writeFileSync(join(logsDir, 'watch.log'), 'watch ok\nwatch failed exit=1\n')

  const makeIO = () => {
    const out: string[] = []
    const err: string[] = []
    return {
      out,
      err,
      io: {
        home: fakeHome,
        env: {},
        uid: 501,
        platform: 'linux',
        nodeVersion: 'v22.20.0',
        run: (cmd: string, args: string[]) => {
          if (cmd === 'which' && args[0] === 'bwrap') return { status: 0, stdout: '/usr/bin/bwrap\n', stderr: '' }
          return { status: 1, stdout: '', stderr: '' }
        },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        out: (s: string) => out.push(s),
        err: (s: string) => err.push(s),
        sleep: async () => {},
        now: () => 1_005_000,
        pidAlive: (pid: number) => pid === 12345,
      },
    }
  }

  const dry = makeIO()
  const rDry = runDoctor(dry.io, { json: true })
  const parsed = JSON.parse(dry.out.join('\n'))
  check('doctor reports stale socket and duplicate memory facts before --fix',
    rDry.code === 0
      && parsed.checks.some((c: any) => c.name === 'sockets' && c.level === 'warn')
      && parsed.checks.some((c: any) => c.name === 'memory' && c.level === 'warn'),
    JSON.stringify(parsed.checks.filter((c: any) => c.name === 'sockets' || c.name === 'memory')))

  const fixed = makeIO()
  const rFix = runDoctor(fixed.io, { fix: true })
  check('doctor --fix removes stale socket, keeps live socket, and compacts MEMORY.md',
    rFix.code === 0
      && rFix.report.fixed === 2
      && !existsSync(join(runDir, 'stale.json'))
      && !existsSync(join(runDir, 'stale.sock'))
      && existsSync(join(runDir, 'live.json'))
      && !readFileSync(join(agentHome, 'MEMORY.md'), 'utf8').includes('2026-01-01'),
    JSON.stringify(rFix.report))

  // Gateway CLI dispatch for `doctor` and `logs`
  const gwLogs = makeIO()
  const logCode = await gateway(['logs', '--errors', '-n', '5'], gwLogs.io)
  check('dsh gateway logs --errors filters error lines cleanly',
    logCode === 0 && gwLogs.out.length === 1 && gwLogs.out[0].includes('error socket refused'),
    JSON.stringify(gwLogs.out))

  const gwWatchLogs = makeIO()
  const wCode = readGatewayLogs(gwWatchLogs.io, { source: 'watch', errorsOnly: true, lines: 10 })
  check('readGatewayLogs --watch --errors reads watch.log errors',
    wCode === 0 && gwWatchLogs.out.length === 1 && gwWatchLogs.out[0].includes('watch failed'))

  const badLines = makeIO()
  const badCode = await gateway(['logs', '-n', '0'], badLines.io)
  check('dsh gateway logs rejects non-positive -n value with exit 2', badCode === 2)
}

// 2. Custom slash prompts (`tui/prompts.ts`) & completion integration.
{
  const ws = join(dir, 'prompt-ws')
  mkdirSync(join(ws, 'prompts'), { recursive: true })
  mkdirSync(join(ws, '.dsh', 'prompts'), { recursive: true })
  writeFileSync(join(ws, 'prompts', 'review.md'), [
    '---',
    'description: Review PR diff carefully',
    'usage: "<target>"',
    '---',
    'Review $ARGUMENTS for bugs and regressions.',
  ].join('\n'))
  writeFileSync(join(ws, '.dsh', 'prompts', 'ship.md'), '# Ship checklist\nVerify build and $1 then $2.')
  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside-prompt.md')
    writeFileSync(outside, '# Secret\nShould never load')
    symlinkSync(outside, join(ws, 'prompts', 'evil.md'))
  }
  const prompts = loadCustomPrompts(ws)
  check('loadCustomPrompts loads prompts/*.md & .dsh/prompts/*.md and ignores outside symlinks',
    prompts.length === 2
      && prompts.some((p) => p.name === 'review' && p.hint === 'Review PR diff carefully' && p.usage === '<target>')
      && prompts.some((p) => p.name === 'ship' && p.hint === 'Ship checklist')
      && !prompts.some((p) => p.name === 'evil'),
    JSON.stringify(prompts.map((p) => ({ name: p.name, hint: p.hint, usage: p.usage }))))

  check('expandPromptTemplate replaces $ARGUMENTS',
    expandPromptTemplate('Review $ARGUMENTS carefully.', 'auth.ts') === 'Review auth.ts carefully.')
  check('expandPromptTemplate replaces positional $1 and $2',
    expandPromptTemplate('Run $1 then $2.', 'build test') === 'Run build then test.')
  check('expandPromptTemplate appends extra args when template has no placeholders',
    expandPromptTemplate('Summarize this repo.', 'focus on TUI') === 'Summarize this repo.\n\nfocus on TUI')

  const infos = commandInfo(ws)
  const comp = complete('/p:re', 5, infos)
  check('complete() suggests custom /p:<name> prompts alongside built-in commands',
    comp !== null && comp.items.some((i) => i.label === '/p:review'),
    JSON.stringify(comp))
}

// 3. Conversation rename (`state.titles` pruning + local transport frame).
{
  const st: any = {
    sessions: { 'local:old': 's1', 'local:fresh': 's2' },
    seen: {},
    standing: {},
    history: {},
    touched: { 'local:old': Date.now() - 40 * 86400_000, 'local:fresh': Date.now() },
    tenantOf: {},
    parentOf: {},
    models: {},
    routes: {},
    muted: {},
    titles: { 'local:old': 'Old Title', 'local:fresh': 'Fresh Title' },
    usage: { total: { input: 0, output: 0, cached: 0, turns: 0 }, conversations: {}, sessions: {} },
  }
  pruneStateData(st, 30)
  check('pruneStateData drops expired titles and retains active titles',
    st.titles['local:old'] === undefined && st.titles['local:fresh'] === 'Fresh Title')

  const stateDir = join(dir, 'v07-local-state')
  const ws = join(dir, 'v07-local-ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const sock = join(stateDir, 'tui.sock')
  let renamedTo = ''
  const transport = createLocalTransport({
    cfg: { tuiSocket: sock, tuiName: 'v07test' },
    log: () => {},
    sessionCwd: async () => ws,
    stateDir,
    renameConversation: (_k, title) => { renamedTo = title; return `renamed conversation to "${title}"` },
  })
  await transport.connect({ onMessage: () => {}, onStatus: () => {} })
  const listenSocket = process.platform === 'win32'
    ? JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v07test.json'), 'utf8')).socket
    : sock
  const received: any[] = []
  const conn = new Connection({ socketPath: listenSocket, onFrame: (f) => received.push(f), onState: () => {} })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  conn.send({ type: 'rename', title: 'v0.7 planning' })
  await new Promise((r) => setTimeout(r, 150))
  check('local transport handles rename frame and replies with ok card',
    renamedTo === 'v0.7 planning' && received.some((f) => f.type === 'info' && f.title === 'rename' && f.kind === 'ok' && f.body.includes('v0.7 planning')))
  conn.close()
  await transport.close()
}

// 4. Multi-codeblock extraction, @diff/@staged completion + real git diff reader, prefs & drafts persistence.
{
  const md = 'One:\n```js\nconst a = 1\n```\nTwo:\n~~~py\nprint(2)\n~~~\n'
  const blocks = extractCodeBlocks(md)
  check('extractCodeBlocks returns all code blocks in order',
    blocks.length === 2 && blocks[0].lang === 'js' && blocks[0].code === 'const a = 1' && blocks[1].lang === 'py' && blocks[1].code === 'print(2)')

  const diffComp = complete('check @di', 9, [], () => ['docs.md'])
  const stagedComp = complete('review @st', 10, [], () => ['src/a.ts'])
  const bareAt = complete('@', 1, [], () => ['README.md'])
  check('complete() offers @diff and @staged for prefix queries without displacing bare @ files',
    diffComp?.items[0]?.label === '@diff'
      && stagedComp?.items[0]?.label === '@staged'
      && bareAt?.items[0]?.label === '@README.md',
    JSON.stringify({ diff: diffComp?.items, staged: stagedComp?.items, bare: bareAt?.items }))

  // Real temp git repository for readGitDiff()
  const gitWs = join(dir, 'git-ws')
  mkdirSync(gitWs, { recursive: true })
  const initRes = spawnSync('git', ['init'], { cwd: gitWs, encoding: 'utf8' })
  if (initRes.status === 0) {
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitWs })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitWs })
    writeFileSync(join(gitWs, 'a.txt'), 'line 1\n')
    spawnSync('git', ['add', 'a.txt'], { cwd: gitWs })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitWs })
    writeFileSync(join(gitWs, 'a.txt'), 'line 1\nline 2\n')
    const unstaged = readGitDiff(gitWs, false)
    spawnSync('git', ['add', 'a.txt'], { cwd: gitWs })
    const staged = readGitDiff(gitWs, true)
    check('readGitDiff reads unstaged and staged diffs from a git workspace',
      unstaged !== null && unstaged.diff.includes('+line 2') && staged !== null && staged.diff.includes('+line 2'))
  }
  check('readGitDiff returns null outside a git workspace', readGitDiff(join(dir, 'prompt-ws'), false) === null)

  // Prefs bell persistence + per-conversation drafts persistence
  const pFile = join(dir, 'tui-prefs.json')
  saveTuiPrefs(pFile, { theme: 'midnight', compact: true, bell: true })
  const loadedPrefs = loadTuiPrefs(pFile, {})
  check('tui-prefs persists bell preference alongside theme and compact',
    loadedPrefs.theme === 'midnight' && loadedPrefs.compact === true && loadedPrefs.bell === true)

  const dFile = join(dir, 'drafts.json')
  saveDraft(dFile, 'conv-a', 'draft for A')
  saveDraft(dFile, 'conv-b', 'draft for B')
  check('drafts store saves and loads per-conversation drafts',
    loadDraft(dFile, 'conv-a') === 'draft for A' && loadDraft(dFile, 'conv-b') === 'draft for B')
  saveDraft(dFile, 'conv-a', '')
  check('saving empty draft clears it while preserving other conversations',
    loadDraft(dFile, 'conv-a') === '' && loadDraft(dFile, 'conv-b') === 'draft for B')
}

// 5. End-to-end App integration: OSC 0 title, bell, Ctrl+G / /edit, /copy code [n], /p:<name>, /rename, @diff, drafts.
{
  const ws = join(dir, 'app-ws')
  mkdirSync(join(ws, 'prompts'), { recursive: true })
  writeFileSync(join(ws, 'prompts', 'triage.md'), 'Triage issue: $ARGUMENTS')
  const term = fakeTerminal(100, 26)
  const clock = fakeClock()
  const sentFrames: any[] = []
  const sentMessages: string[] = []
  const copied: string[] = []
  const draftMap = new Map<string, string>([['conv-2', 'restored conv-2 draft']])
  let editorCalls = 0

  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    commands: () => commandInfo(app.status.workspace),
    intercept: (text) => commands.intercept(text),
    copy: (txt) => { copied.push(txt); return 'clipboard' },
    openEditor: (initial) => { editorCalls++; return `${initial}\nwritten in $EDITOR` },
    loadDraft: (s) => draftMap.get(s) ?? '',
    saveDraft: (s, txt) => { if (txt) draftMap.set(s, txt); else draftMap.delete(s) },
    readDiff: (_w, staged) => ({ diff: staged ? '+staged change' : '+unstaged change', lines: 3, truncated: false }),
    backend: { send: (text) => { sentMessages.push(text); return true }, cancel() {}, action() {} },
    onExit() {},
  })
  const commands = createCommands(app, {
    conversation: 'conv-1',
    tenant: undefined,
    send: (f) => { sentFrames.push(f); return true },
    switchTo() {},
  })
  app.setStatus({ connected: true, workspace: ws, session: 'conv-1', model: 'm1' })
  app.start()
  clock.advance(20)

  // OSC 0 title updates across idle -> running -> approval/question
  const idleTitle = term.screen.state.title
  app.turnStarted()
  clock.advance(20)
  const workingTitle = term.screen.state.title
  app.offer('m1', [{ id: 'approval:allow:local:conv-1', label: 'Allow', style: 'primary' }])
  clock.advance(20)
  const inputTitle = term.screen.state.title
  check('OSC 0 tab title reflects idle, working, and needs-input states',
    idleTitle.includes('deepseek-bot') && workingTitle.includes('working') && inputTitle.includes('needs input'),
    JSON.stringify({ idleTitle, workingTitle, inputTitle }))

  // Bell stays silent when off; rings when enabled on approval and long turn end (>= 5s)
  check('bell stays silent by default', term.screen.state.bells === 0)
  commands.intercept('/bell on')
  app.offer('m2', [{ id: 'approval:allow:local:conv-1', label: 'Allow', style: 'primary' }])
  const bellsAfterOffer = term.screen.state.bells
  clock.advance(6_000)
  app.turnEnded()
  const bellsAfterLongTurn = term.screen.state.bells
  check('/bell on rings on approval prompt and long turn completion (>=5s)',
    app.bell === true && bellsAfterOffer === 1 && bellsAfterLongTurn === 2,
    `offer=${bellsAfterOffer} longTurn=${bellsAfterLongTurn}`)

  // Clear choice so editor receives keys
  app.offer('m2', [])
  clock.advance(20)

  // Ctrl+G opens external $EDITOR and records undo snapshot
  app.editor.set('seed')
  term.type('\x07') // Ctrl+G
  clock.advance(20)
  const afterEditor = app.editor.text
  term.type('\x1f') // Ctrl+_ undo
  clock.advance(20)
  check('Ctrl+G invokes $EDITOR and Ctrl+_ undoes back to pre-editor text',
    editorCalls === 1 && afterEditor === 'seed\nwritten in $EDITOR' && app.editor.text === 'seed',
    JSON.stringify({ editorCalls, afterEditor, afterUndo: app.editor.text }))
  app.editor.set('')

  // /copy code 1 vs /copy code (last) vs out-of-range
  app.message('ans-multi', 'A:\n```ts\nfirst()\n```\nB:\n```py\nsecond()\n```', null, true)
  clock.advance(20)
  commands.intercept('/copy code 1')
  commands.intercept('/copy code')
  commands.intercept('/copy code 5')
  check('/copy code [n] copies selected 1-based block and default copies last block',
    copied[0] === 'first()' && copied[1] === 'second()' && copied.length === 2,
    JSON.stringify(copied))

  // /p:triage expands template & sends to backend
  commands.intercept('/p:triage login crash')
  check('/p:<name> expands custom workspace prompt and sends expanded body',
    sentMessages.includes('Triage issue: login crash'), JSON.stringify(sentMessages))

  // /rename dispatches rename frame
  check('parseCommand recognizes /rename, /prompts, /edit, /bell',
    parseCommand('/rename Sprint 42') !== null
      && parseCommand('/prompts') !== null
      && parseCommand('/edit') !== null
      && parseCommand('/bell on') !== null)
  commands.intercept('/rename Sprint 42')
  check('/rename dispatches rename ClientFrame',
    sentFrames.some((f) => f.type === 'rename' && f.title === 'Sprint 42'))

  // @diff expansion on submit
  sentMessages.length = 0
  term.type('please check @diff and @staged\r')
  clock.advance(20)
  check('@diff and @staged expand into fenced diff blocks in sent payload',
    sentMessages.length === 1 && sentMessages[0].includes('+unstaged change') && sentMessages[0].includes('+staged change'),
    JSON.stringify(sentMessages))

  // Draft persistence across session switch
  app.editor.set('unsent conv-1 note')
  app.setStatus({ session: 'conv-2' })
  // Editor was non-empty on conv-1 -> saved conv-1 draft; clear editor to verify restore on empty box
  const savedConv1 = draftMap.get('conv-1')
  app.editor.set('')
  app.setStatus({ session: 'conv-1' })
  const restoredConv1 = app.editor.text
  check('draft persistence saves unsent draft on session switch and restores on empty box',
    savedConv1 === 'unsent conv-1 note' && restoredConv1 === 'unsent conv-1 note',
    JSON.stringify({ savedConv1, restoredConv1 }))

  app.stop(0)
  check('stop() clears OSC 0 terminal title cleanly', term.screen.state.title === '')
}

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
