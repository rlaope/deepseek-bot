/**
 * v0.5 cohesion, memory intelligence, performance, and TUI UX checks:
 *   - Recall BM25-lite length normalization, recency weighting, near-duplicate suppression, and `recallStats()`
 *   - `rememberMemory()` dated pinning + dedupe + symlink safety, `searchNotes()`, and `inspectMemory()` hygiene
 *   - Chat `remember:` / `기억해줘:` direct command (and non-hijack of ordinary sentences)
 *   - Unified TUI `/remember`, `/memory` (with recall stats & hygiene), `/recall` (`[notes]` + `[past sessions]`)
 *   - `Screen.put()` printable-ASCII fast path + wide-char release safety
 *   - `Transcript.findLines()` cached block reuse (zero re-layout across incremental keystrokes)
 *   - TUI Command Palette (`Ctrl+P` / empty `Ctrl+K`), `Alt+Up`/`Alt+Down` smooth scroll, and draft badge
 *
 * Run: node test/v05-cohesion.test.ts
 */
import './dist-fresh.ts'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearRecallCache, createRecallContext, recallStats } from '../dist/recallContext.js'
import { inspectMemory, rememberMemory, searchNotes } from '../dist/core/memory.js'
import { Screen } from '../dist/tui/render/screen.js'
import { Transcript } from '../dist/tui/render/transcript.js'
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

const dir = mkdtempSync(join(tmpdir(), 'deepbot-v05-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-home')

// 1. Recall BM25-lite length normalization, recency boost, near-duplicate suppression, and recallStats().
{
  clearRecallCache()
  const idx = join(dir, 'v05-recall.jsonl')
  const now = Date.parse('2026-11-30T00:00:00Z')
  const rows = [
    { ts: now - 10 * 86400_000, role: 'user', sessionId: 's1', channel: 'C1', text: 'canary rollout freezes on Friday evening' },
    { ts: now - 10 * 86400_000, role: 'user', sessionId: 's2', channel: 'C1', text: `canary rollout notes: ${'filler word '.repeat(90)}` },
    { ts: now - 1 * 86400_000, role: 'user', sessionId: 's3', channel: 'C1', text: 'canary rollout schedule moved to Tuesday morning' },
    { ts: now - 1 * 86400_000, role: 'user', sessionId: 's4', channel: 'C1', text: 'canary rollout schedule moved to Tuesday morning!' },
    { ts: now - 5 * 86400_000, role: 'user', sessionId: 's5', channel: 'C1', text: 'canary rollout rollback command is scripts/undo.sh' },
  ]
  writeFileSync(idx, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const rc = createRecallContext({ indexPath: idx, channel: 'C1', now: () => now, topN: 3 })
  const hits = rc.search('canary rollout', 3)
  check('recall BM25 + recency ranks recent concise match above long padded passage',
    hits.length === 3 && hits[0].text.includes('Tuesday morning') && !hits[0].text.includes('filler word'),
    JSON.stringify(hits.map((h) => h.text.slice(0, 45))))
  check('recall suppresses near-duplicate passages so distinct memories fill topN',
    hits.filter((h) => h.text.includes('Tuesday morning')).length === 1 && hits.some((h) => h.text.includes('scripts/undo.sh')),
    JSON.stringify(hits.map((h) => h.text.slice(0, 45))))
  const st = recallStats(idx)
  check('recallStats reports indexed row count and tombstone count', st.rows === 5 && st.tombstones === 0, JSON.stringify(st))

  // Short passages with distinct suffixes ("stage 1" vs "stage 2") must not be collapsed by fuzzy dedupe.
  const idxShort = join(dir, 'v05-recall-short.jsonl')
  writeFileSync(idxShort, [
    { ts: now - 2000, role: 'user', sessionId: 'a1', channel: 'C1', text: 'deploy stage 1' },
    { ts: now - 1000, role: 'user', sessionId: 'a2', channel: 'C1', text: 'deploy stage 2' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n')
  const rcShort = createRecallContext({ indexPath: idxShort, channel: 'C1', now: () => now, topN: 3 })
  const shortHits = rcShort.search('deploy stage', 3)
  check('recall does not collapse distinct short passages (<4 tokens)',
    shortHits.length === 2 && shortHits.some((h) => h.text.includes('stage 1')) && shortHits.some((h) => h.text.includes('stage 2')),
    JSON.stringify(shortHits.map((h) => h.text)))
}

// 2. rememberMemory(), searchNotes(), and inspectMemory() hygiene diagnostics.
{
  const home = join(dir, 'mem-home')
  mkdirSync(join(home, 'memory'), { recursive: true })
  const now = Date.parse('2026-11-30T00:00:00Z')
  const first = rememberMemory(home, 'production deploys require two approvals', { now })
  check('rememberMemory creates dated bullet inside MEMORY.md',
    first.ok && !first.duplicate && first.line === '- 2026-11-30 production deploys require two approvals'
      && readFileSync(join(home, 'MEMORY.md'), 'utf8').includes('- 2026-11-30 production deploys require two approvals'))
  const dup = rememberMemory(home, 'production deploys require two approvals', { now })
  check('rememberMemory deduplicates repeated facts', dup.ok && dup.duplicate)
  const dateOnly = rememberMemory(home, '2026-11-30', { now })
  check('rememberMemory rejects date-only facts instead of colliding with empty lines', !dateOnly.ok && !dateOnly.duplicate)
  const headingLike = rememberMemory(home, '# Memory', { now })
  check('rememberMemory does not falsely collide with markdown headings', headingLike.ok && !headingLike.duplicate)
  writeFileSync(join(home, 'memory', 'ops.md'), '# Ops\n- rollback uses blue-green switch\n')
  const found = searchNotes(home, 'two approvals')
  check('searchNotes finds pinned facts in MEMORY.md', found.length === 1 && found[0].file === 'MEMORY.md', JSON.stringify(found))
  const foundTopic = searchNotes(home, 'blue-green switch')
  check('searchNotes finds topic notes in memory/*.md', foundTopic.length === 1 && foundTopic[0].file === join('memory', 'ops.md'))

  // Duplicate & undated hygiene surfaced by inspectMemory()
  writeFileSync(join(home, 'MEMORY.md'), '# Memory\n- undated rule\n- undated rule\n- 2026-11-30 dated rule\n')
  const insp = inspectMemory(home)
  check('inspectMemory reports duplicateFacts and undatedFacts', insp.duplicateFacts === 1 && insp.undatedFacts === 2, JSON.stringify({ dup: insp.duplicateFacts, undated: insp.undatedFacts }))

  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside-target.md')
    writeFileSync(outside, 'safe\n')
    const symHome = join(dir, 'sym-home')
    mkdirSync(symHome, { recursive: true })
    symlinkSync(outside, join(symHome, 'MEMORY.md'))
    const blocked = rememberMemory(symHome, 'injected')
    check('rememberMemory refuses symlink MEMORY.md', !blocked.ok && readFileSync(outside, 'utf8') === 'safe\n')
  }
}

// 3. Chat `remember:` / `기억해줘:` direct command & non-hijack of ordinary English/Korean sentences.
{
  const home = mkdtempSync(join(tmpdir(), 'v05-core-'))
  const fake = createFakeTransport()
  const core = bootAround(fake, home, { language: 'en' }, { answer: 'ok' })
  await new Promise((r) => setTimeout(r, 80))

  fake.deliver(fake.message({ target: { channel: 'C1', threadTs: 't1' }, text: 'remember: freeze Friday releases' }))
  await new Promise((r) => setTimeout(r, 150))
  check('chat remember: pins fact to MEMORY.md without starting a model turn',
    core.texts().length === 0
      && readFileSync(join(home, 'MEMORY.md'), 'utf8').includes('freeze Friday releases')
      && fake.posted.some((p) => /Remembered in MEMORY\.md/.test(p.text)),
    `turns=${core.texts().length} posted=${JSON.stringify(fake.posted.map((p) => p.text))}`)

  fake.deliver(fake.message({ target: { channel: 'C1', threadTs: 't1' }, text: '기억해줘: 수요일 오후 2시 배포' }))
  await new Promise((r) => setTimeout(r, 150))
  check('chat 기억해줘: pins Korean fact without starting a model turn',
    core.texts().length === 0 && readFileSync(join(home, 'MEMORY.md'), 'utf8').includes('수요일 오후 2시 배포'))

  // Ordinary sentence without colon MUST reach the model.
  fake.deliver(fake.message({ target: { channel: 'C1', threadTs: 't2' }, text: 'Remember when we shipped v0.4?' }))
  await new Promise((r) => setTimeout(r, 200))
  check('chat remember does not hijack ordinary conversational sentences without colon',
    core.texts().length === 1 && core.texts()[0].includes('shipped v0.4'))

  core.done()
  rmSync(home, { recursive: true, force: true })
}

// 4. Local transport `/remember` frame handling end-to-end.
{
  const stateDir = join(dir, 'v05-local-state')
  const ws = join(dir, 'v05-local-ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const sock = join(stateDir, 'tui.sock')
  let rememberedArg = ''
  const transport = createLocalTransport({
    cfg: { tuiSocket: sock, tuiName: 'v05test' },
    log: () => {},
    sessionCwd: async () => ws,
    stateDir,
    rememberMemory: async (_k, fact) => {
      if (fact === 'fail-case') return 'could not remember: invalid fact'
      rememberedArg = fact
      return `saved to MEMORY.md: - 2026-11-30 ${fact}`
    },
  })
  await transport.connect({ onMessage: () => {}, onStatus: () => {} })
  const listenSocket = process.platform === 'win32'
    ? JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v05test.json'), 'utf8')).socket
    : sock
  const received: any[] = []
  const conn = new Connection({ socketPath: listenSocket, onFrame: (f) => received.push(f), onState: () => {} })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  conn.send({ type: 'remember', fact: 'use strict CI gates' })
  await new Promise((r) => setTimeout(r, 150))
  check('local transport handles remember frame and replies with info card',
    rememberedArg === 'use strict CI gates' && received.some((f) => f.type === 'info' && f.title === 'remember' && f.kind === 'ok' && f.body.includes('use strict CI gates')))
  conn.send({ type: 'remember', fact: 'fail-case' })
  await new Promise((r) => setTimeout(r, 150))
  check('local transport emits kind=error when rememberMemory fails',
    received.some((f) => f.type === 'info' && f.title === 'remember' && f.kind === 'error' && f.body.includes('could not remember')))
  conn.close()
  await transport.close()
}

// 5. Screen.put ASCII fast path & Transcript.findLines cache reuse.
{
  const screen = new Screen(20, 2)
  screen.put(0, 0, '한글테스트', 'K')
  // Overwrite second half of '한' (col 1) with ASCII fast path: must release col 0 safely!
  screen.put(1, 0, 'ABC', 'A', 10)
  check('Screen.put ASCII fast path writes cells and safely releases split wide char',
    screen.at(0, 0).ch === ' ' && screen.at(1, 0).ch === 'A' && screen.at(2, 0).ch === 'B' && screen.at(3, 0).ch === 'C' && screen.at(4, 0).ch === '테',
    [0, 1, 2, 3, 4].map((c) => JSON.stringify(screen.at(c, 0).ch)).join(','))

  const tr = new Transcript()
  let layoutCalls = 0
  tr.push({
    id: 'b1',
    version: 1,
    lines() {
      layoutCalls++
      return [
        { spans: [{ text: 'alpha needle line', style: '' }], soft: false },
        { spans: [{ text: 'beta other line', style: '' }], soft: false },
      ]
    },
  })
  const m1 = tr.findLines('alpha', 80)
  const m2 = tr.findLines('beta', 80)
  const m3 = tr.findLines('needle', 80)
  check('Transcript.findLines reuses cached block layout across incremental queries',
    layoutCalls === 1 && m1[0] === 0 && m2[0] === 1 && m3[0] === 0,
    `layoutCalls=${layoutCalls}`)

  const m40 = tr.findLines('beta', 40)
  const m80Again = tr.findLines('needle', 80)
  check('Transcript.findLines at alternate width does not clobber viewport width-80 cache',
    m40[0] === 1 && m80Again[0] === 0 && layoutCalls === 2,
    `layoutCalls=${layoutCalls}`)
}

// 6. TUI Command Palette (Ctrl+P & empty Ctrl+K), /remember command, Alt+Up/Down scroll, draft badge.
{
  check('parseCommand recognizes /remember', parseCommand('/remember keep it simple') !== null)
  const term = fakeTerminal(100, 30)
  const clock = fakeClock()
  const sentFrames: any[] = []
  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    commands: commandInfo,
    intercept: (text) => commands.intercept(text),
    backend: { send: () => true, cancel() {}, action() {} },
    onExit() {},
  })
  const commands = createCommands(app, {
    conversation: 'conv-v05',
    tenant: undefined,
    send: (f) => { sentFrames.push(f); return true },
    switchTo() {},
  })
  app.setStatus({ connected: true, workspace: dir, session: 'conv-v05', model: 'm1' })
  app.start()
  clock.advance(20)

  // /remember dispatches remember frame
  commands.intercept('/remember always verify tests')
  check('/remember dispatches remember ClientFrame', sentFrames.some((f) => f.type === 'remember' && f.fact === 'always verify tests'))

  // Ctrl+P opens Command Palette; picking zero-arg /compact runs it immediately!
  term.type('\x10') // Ctrl+P
  clock.advance(20)
  check('Ctrl+P opens fuzzy Command Palette picker', app.picker !== null && term.screen.text().includes('command palette'))
  term.type('compact')
  clock.advance(20)
  term.type('\r')
  clock.advance(20)
  check('Command Palette executes zero-arg command immediately', app.picker === null && app.compact === true)

  // Empty-box Ctrl+K opens Command Palette; picking arg-taking /remember prefills "/remember " in editor!
  term.type('\x0b') // Ctrl+K on empty box
  clock.advance(20)
  check('Ctrl+K on empty editor opens Command Palette', app.picker !== null)
  term.type('remember')
  clock.advance(20)
  term.type('\r')
  clock.advance(20)
  check('Command Palette prefills arg-taking command into editor', app.picker === null && app.editor.text === '/remember ', JSON.stringify(app.editor.text))

  // Ctrl+K on non-empty editor still performs readline killToEnd()!
  app.editor.set('hello world')
  app.editor.home()
  app.editor.wordRight()
  term.type('\x0b') // Ctrl+K
  clock.advance(20)
  check('Ctrl+K with text in editor still runs killToEnd()', app.picker === null && app.editor.text === 'hello', JSON.stringify(app.editor.text))

  // Ctrl+P with an existing draft stays modal: typing filters palette, Esc/Enter preserves draft without submitting it.
  app.editor.set('unfinished draft')
  term.type('\x10') // Ctrl+P
  clock.advance(20)
  term.type('compact')
  clock.advance(20)
  check('modal Ctrl+P keeps existing editor draft intact while filtering',
    app.picker !== null && app.editor.text === 'unfinished draft',
    JSON.stringify(app.editor.text))
  term.type('\r')
  clock.advance(20)
  check('modal Ctrl+P executes selected zero-arg command without touching or submitting draft',
    app.picker === null && app.compact === false && app.editor.text === 'unfinished draft',
    `compact=${app.compact} draft=${JSON.stringify(app.editor.text)}`)
  term.type('\x10') // Ctrl+P again
  clock.advance(20)
  term.type('\x1b') // Esc
  clock.advance(120)
  check('Esc closes modal Ctrl+P while preserving existing editor draft',
    app.picker === null && app.editor.text === 'unfinished draft')
  app.editor.set('')

  // Draft badge appears on bottom border for multi-line drafts
  app.editor.set('line one\nline two')
  app.terminal.requestRender(true)
  clock.advance(20)
  check('multi-line draft shows lines/chars badge on bottom input border', /2 lines · 17 chars/.test(term.screen.text()))
  app.editor.set('')

  // Alt+Up / Alt+Down scrolls transcript smoothly by 3 lines
  for (let i = 0; i < 30; i++) app.message(`v05-${i}`, `scroll message ${i}`, null, true)
  clock.advance(20)
  const bottomTop = app.transcript.top
  term.type('\x1b[1;3A') // Alt+Up
  clock.advance(20)
  check('Alt+Up scrolls transcript up smoothly by 3 lines', app.transcript.top === Math.max(0, bottomTop - 3), `${bottomTop} -> ${app.transcript.top}`)
  term.type('\x1b[1;3B') // Alt+Down
  clock.advance(20)
  check('Alt+Down scrolls transcript back down by 3 lines', app.transcript.top === bottomTop)

  app.stop(0)
}

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
