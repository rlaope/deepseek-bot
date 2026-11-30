/**
 * v0.6 flagship UX, memory self-maintenance, rendering fast paths, and core bugfix checks:
 *   - progress.ts tracks fallback message ts when edit posts a replacement message
 *   - transports/marks.ts normalizes VS16 and skin-tone modifiers consistently with reactionIn
 *   - index.ts recoverInflight distinguishes pre-mute vs post-mute lost turns, and avoids duplicate stop notices
 *   - core/memory.ts compactMemory() deduplicates keeping newest date, prunes expired, refuses symlinks
 *   - /memory compact round-trip through CLI and local transport
 *   - recallContext.ts contiguous phrase boost outranks scattered token mentions
 *   - Editor undo/redo (Ctrl+_ / Alt+Z, Alt+U / Alt+Shift+Z), including accidental Ctrl+C recovery
 *   - Prompt-to-prompt turn jumping (Ctrl+Up / Ctrl+Down)
 *   - /copy code & Alt+Y last fenced code block extraction (``` and ~~~ and unclosed)
 *   - Markdown nested emphasis (**a _b_ c** / _a **b** c_ -> boldItalic)
 *   - resolveCarriageReturns() progress-bar overwrite semantics in toolBlock & outputBlock
 *   - ASCII fast path in wrap() and expandTabs()
 *
 * Run: node test/v06-flagship.test.ts
 */
import './dist-fresh.ts'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProgressTracker } from '../dist/progress.js'
import { reactionMarks } from '../dist/transports/marks.js'
import { compactMemory, inspectMemory } from '../dist/core/memory.js'
import { clearRecallCache, createRecallContext } from '../dist/recallContext.js'
import { extractLastCodeBlock } from '../dist/tui/transcript-tools.js'
import { InputParser } from '../dist/tui/render/input.js'
import { Editor } from '../dist/tui/render/editor.js'
import { inline } from '../dist/tui/render/markdown.js'
import { expandTabs, resolveCarriageReturns } from '../dist/tui/render/width.js'
import { extract, wrap } from '../dist/tui/render/text.js'
import { outputBlock, toolCallBlock } from '../dist/tui/blocks.js'
import { App } from '../dist/tui/app.js'
import { commandInfo, createCommands } from '../dist/tui/cli.js'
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

const dir = mkdtempSync(join(tmpdir(), 'deepbot-v06-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-home')

// 1. progress.ts updates entry.ts when edit falls back to a new message id.
{
  let nowMs = 1_000
  const postedIds: string[] = []
  let call = 0
  const tracker = createProgressTracker({
    throttleMs: 500,
    label: 'working',
    now: () => nowMs,
    onPosted: (_k, ts) => postedIds.push(ts),
    post: async (_target, _text, opts) => {
      call++
      if (opts?.replace === undefined) return { ts: 'msg-1' }
      // Simulate transport falling back to a brand-new message when edit failed.
      return { ts: 'msg-2' }
    },
  })
  await tracker.note('C1:t1', { channel: 'C1', threadTs: 't1' }, 'read')
  nowMs += 1_000
  await tracker.note('C1:t1', { channel: 'C1', threadTs: 't1' }, 'bash')
  const taken = tracker.take('C1:t1')
  check('progress.ts tracks replacement fallback ts and notifies onPosted',
    call === 2 && taken?.ts === 'msg-2' && postedIds.join(',') === 'msg-1,msg-2',
    `taken=${taken?.ts} posted=${postedIds.join(',')}`)
}

// 2. transports/marks.ts normalizes skin-tone modifiers consistently with reactionIn.
{
  const added: string[] = []
  const marks = reactionMarks({
    names: { seen: 'eyes', working: ['one'], done: 'check', failed: 'x', stopped: 'stop', quiet: 'salute' },
    reactions: { '👍': '+1' },
    add: async (_ch, _ts, name) => { added.push(name); return 'ok' },
    log: () => {},
    refusal: 'refused',
    retryMs: 1,
  })
  marks.react({ channel: 'C1', threadTs: null }, 'm1', '👍🏽')
  await new Promise((r) => setTimeout(r, 30))
  check('marks.react matches skin-toned variant via bareEmoji normalization',
    added.includes('+1'), JSON.stringify(added))
}

// 3. index.ts recoverInflight muted timestamp distinction.
{
  const home = mkdtempSync(join(tmpdir(), 'v06-recover-'))
  const now = Date.now()
  const fake = createFakeTransport()
  const core = bootAround(fake, home, { language: 'en' }, {
    answer: 'ok',
    state: {
      touched: {},
      muted: {
        'C1:pre': now - 5_000,
        'C1:post': now - 10_000,
      },
      inflight: {
        'C1:pre': { channel: 'C1', threadTs: 'pre', since: now - 6_000, quiet: false },
        'C1:post': { channel: 'C1', threadTs: 'post', since: now - 2_000, quiet: false },
      },
    },
  })
  await new Promise((r) => setTimeout(r, 150))
  const postedPre = fake.posted.some((p) => p.target.threadTs === 'pre')
  const postedPost = fake.posted.some((p) => p.target.threadTs === 'post' && /restart/i.test(p.text))
  check('recoverInflight drops pre-mute lost turn silently', !postedPre)
  check('recoverInflight still reports post-mute lost turn after restart', postedPost, JSON.stringify(fake.posted))
  core.done()
  rmSync(home, { recursive: true, force: true })
}

// 4. core/memory.ts compactMemory() deduplication, newest-date preference, retention pruning, symlink refusal.
{
  const home = join(dir, 'compact-home')
  mkdirSync(home, { recursive: true })
  const now = Date.parse('2026-11-30T00:00:00Z')
  writeFileSync(join(home, 'MEMORY.md'), [
    '# Memory',
    '<!-- keep this comment -->',
    '- 2026-01-01 freeze Friday deploys',
    '- 2026-11-20 freeze Friday deploys',
    '- undated unique note',
    '- 2020-01-01 ancient expired fact',
    '- 2026-11-28 another unique note',
    '- 2026-11-25 another unique note',
    '',
  ].join('\n'))
  const beforeInsp = inspectMemory(home)
  const res = compactMemory(home, { retentionDays: 365, now })
  const after = readFileSync(join(home, 'MEMORY.md'), 'utf8')
  check('compactMemory removes duplicates and expired facts while keeping newest dates and comments',
    beforeInsp.duplicateFacts === 2
      && res.ok
      && res.removedDuplicates === 2
      && res.removedExpired === 1
      && res.afterChars < res.beforeChars
      && after.includes('<!-- keep this comment -->')
      && after.includes('- 2026-11-20 freeze Friday deploys')
      && !after.includes('- 2026-01-01 freeze Friday deploys')
      && after.includes('- 2026-11-28 another unique note')
      && !after.includes('- 2026-11-25 another unique note')
      && !after.includes('ancient expired fact')
      && after.includes('- undated unique note'),
    JSON.stringify({ res, after }))

  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside-compact.md')
    writeFileSync(outside, '- dup\n- dup\n')
    const symHome = join(dir, 'sym-compact')
    mkdirSync(symHome, { recursive: true })
    symlinkSync(outside, join(symHome, 'MEMORY.md'))
    const blocked = compactMemory(symHome)
    check('compactMemory refuses symlink MEMORY.md', !blocked.ok && readFileSync(outside, 'utf8') === '- dup\n- dup\n')
  }
}

// 5. Local transport `/memory compact` round-trip.
{
  const stateDir = join(dir, 'v06-local-state')
  const ws = join(dir, 'v06-local-ws')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const sock = join(stateDir, 'tui.sock')
  let seenAction: string | undefined
  const transport = createLocalTransport({
    cfg: { tuiSocket: sock, tuiName: 'v06test' },
    log: () => {},
    sessionCwd: async () => ws,
    stateDir,
    inspectMemory: async (_k, action) => {
      seenAction = action
      return action === 'compact' ? 'compacted MEMORY.md: removed 2 duplicate(s) · saved 64 chars' : 'workspace: ~/agent'
    },
  })
  await transport.connect({ onMessage: () => {}, onStatus: () => {} })
  const listenSocket = process.platform === 'win32'
    ? JSON.parse(readFileSync(join(process.env.DSH_HOME!, 'run', 'deepbot-tui', 'v06test.json'), 'utf8')).socket
    : sock
  const received: any[] = []
  const conn = new Connection({ socketPath: listenSocket, onFrame: (f) => received.push(f), onState: () => {} })
  conn.start()
  await new Promise((r) => setTimeout(r, 150))
  conn.send({ type: 'memory', action: 'compact' })
  await new Promise((r) => setTimeout(r, 150))
  check('local transport routes memory action=compact and returns ok card',
    seenAction === 'compact' && received.some((f) => f.type === 'info' && f.title === 'memory · compact' && f.kind === 'ok' && f.body.includes('compacted MEMORY.md')))
  conn.close()
  await transport.close()
}

// 6. recallContext.ts contiguous phrase boost.
{
  clearRecallCache()
  const idx = join(dir, 'v06-phrase-recall.jsonl')
  const now = Date.parse('2026-11-30T00:00:00Z')
  writeFileSync(idx, [
    { ts: now - 1000, role: 'user', sessionId: 's1', channel: 'C1', text: 'canary checks passed before final rollout window' },
    { ts: now - 2000, role: 'user', sessionId: 's2', channel: 'C1', text: 'canary rollout schedule approved for staging ops' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n')
  const rc = createRecallContext({ indexPath: idx, channel: 'C1', now: () => now, topN: 2 })
  const hits = rc.search('canary rollout', 2)
  check('recall phrase boost ranks contiguous "canary rollout" above scattered tokens of same length',
    hits.length === 2 && hits[0].text.includes('canary rollout'),
    JSON.stringify(hits))
}

// 7. Editor undo/redo & InputParser Ctrl+_ decoding.
{
  const parser = new InputParser()
  const ev = parser.feed('\x1f')
  check('InputParser decodes 0x1f as ctrl+_',
    ev.length === 1 && ev[0].type === 'key' && ev[0].ctrl && ev[0].name === 'char' && ev[0].ch === '_',
    JSON.stringify(ev))

  const ed = new Editor()
  for (const ch of 'hello world') ed.insert(ch)
  ed.killWord()
  check('editor killWord removes last word and enables undo', ed.text === 'hello ' && ed.canUndo)
  const u1 = ed.undo()
  check('editor undo restores killed word', u1 && ed.text === 'hello world', JSON.stringify(ed.text))
  const r1 = ed.redo()
  check('editor redo reapplies killWord', r1 && ed.text === 'hello ', JSON.stringify(ed.text))
  ed.undo()
  ed.clear()
  check('editor clear() is recoverable via undo()', ed.text === '' && ed.undo() && ed.text === 'hello world')
  ed.submit()
  check('editor submit() resets undo/redo stacks', !ed.canUndo && !ed.canRedo)
}

// 8. extractLastCodeBlock, Markdown nested emphasis, resolveCarriageReturns, and ASCII wrap fast path.
{
  const mdSample = 'Intro\n```bash\necho first\n```\nMiddle\n~~~ts\nconst x = 1\nconst y = 2\n~~~\nOutro'
  const last = extractLastCodeBlock(mdSample)
  check('extractLastCodeBlock returns last fenced block across ``` and ~~~',
    last !== null && last.lang === 'ts' && last.code === 'const x = 1\nconst y = 2',
    JSON.stringify(last))
  const unclosed = extractLastCodeBlock('Here:\n```py\nprint(42)')
  check('extractLastCodeBlock handles unclosed streaming fence',
    unclosed !== null && unclosed.lang === 'py' && unclosed.code === 'print(42)')
  check('extractLastCodeBlock returns null when no code block exists', extractLastCodeBlock('plain answer only') === null)

  const st = {
    text: 'T', bold: 'B', italic: 'I', boldItalic: 'BI', strike: 'S', code: 'C',
    heading: 'H', quote: 'Q', codeBlock: 'K', dim: 'D', link: 'L',
    keyword: 'KW', string: 'ST', comment: 'CM', number: 'NU',
  }
  const nested1 = inline('**bold _inner_ end**', st.text, st)
  const nested2 = inline('_italic **inner** end_', st.text, st)
  check('markdown nested emphasis promotes _inside **bold**_ to boldItalic',
    nested1.some((sp) => sp.style === 'BI' && sp.text === 'inner'), JSON.stringify(nested1))
  check('markdown nested emphasis promotes **inside _italic_** to boldItalic',
    nested2.some((sp) => sp.style === 'BI' && sp.text === 'inner'), JSON.stringify(nested2))

  check('resolveCarriageReturns keeps final progress overwrite',
    resolveCarriageReturns('Downloading 10%\rDownloading 50%\rDownloading 100%') === 'Downloading 100%')
  check('resolveCarriageReturns preserves line when trailing \\r present',
    resolveCarriageReturns('Done 100%\r\nNext line') === 'Done 100%\nNext line')
  const tb = toolCallBlock({ callId: 'c1', name: 'bash', title: 'curl' }, { expanded: true }, 'truecolor')
  tb.result(true, 'fetch 10%\rfetch 50%\rfetch 100%\n')
  const tbText = tb.lines(80).map((l) => l.spans.map((s) => s.text).join('')).join('\n')
  check('toolBlock renders resolved progress line without intermediate ticks',
    tbText.includes('fetch 100%') && !tbText.includes('fetch 10%'), JSON.stringify(tbText))
  const ob = outputBlock('truecolor')
  ob.append('step 1\rstep 2\rstep 3')
  const obText = ob.lines(80).map((l) => l.spans.map((s) => s.text).join('')).join('\n')
  check('outputBlock resolves streaming carriage-return progress',
    obText.includes('step 3') && !obText.includes('step 1'), JSON.stringify(obText))

  // Verify ASCII wrap() fast path round-trips exact text via extract() on tricky edge cases.
  const edgeCases = [
    { text: '    abc', w: 3 },
    { text: 'abc   ', w: 3 },
    { text: 'a b cdef', w: 4 },
    { text: '   abcdef', w: 4 },
    { text: 'alpha  beta   gamma delta', w: 8 },
    { text: 'superlongwordwithoutspaces here', w: 6 },
  ]
  let wrapOk = true
  for (const { text, w } of edgeCases) {
    const pieces = wrap(text, w)
    const lines = pieces.map((p, i) => ({ spans: [{ text: p.text, style: '' }], soft: i > 0, ...(i > 0 ? { gap: p.gap } : {}) }))
    const roundTrip = extract(lines, { line: 0, col: 0 }, { line: lines.length - 1, col: 1000 })
    if (roundTrip !== text.replace(/ +$/, '') || pieces.some((p) => p.text.length > w)) {
      wrapOk = false
      break
    }
  }
  check('ASCII wrap() fast path preserves width limits and exact copy gaps on edge cases', wrapOk)
  check('ASCII expandTabs() fast path aligns tabs identically', expandTabs('a\tb\ncd\te', 4) === 'a   b\ncd  e')
}

// 9. TUI App integration: Ctrl+C -> Ctrl+_ undo, Alt+U redo, /copy code & Alt+Y, Ctrl+Up/Down turn jump, /memory compact.
{
  const term = fakeTerminal(100, 24)
  const clock = fakeClock()
  const sentFrames: any[] = []
  const copiedTexts: string[] = []
  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    commands: commandInfo,
    intercept: (text) => commands.intercept(text),
    copy: (txt) => { copiedTexts.push(txt); return 'clipboard' },
    backend: { send: () => true, cancel() {}, action() {} },
    onExit() {},
  })
  const commands = createCommands(app, {
    conversation: 'conv-v06',
    tenant: undefined,
    send: (f) => { sentFrames.push(f); return true },
    switchTo() {},
  })
  app.setStatus({ connected: true, workspace: dir, session: 'conv-v06', model: 'm1' })
  app.start()
  clock.advance(20)

  // /memory compact dispatches action: 'compact'
  commands.intercept('/memory compact')
  check('/memory compact dispatches memory frame with action=compact',
    sentFrames.some((f) => f.type === 'memory' && f.action === 'compact'))

  // Accidental Ctrl+C clear is recovered via Ctrl+_ and redone via Alt+U
  term.type('important draft prompt')
  clock.advance(20)
  term.type('\x03') // Ctrl+C clears box
  clock.advance(20)
  const clearedText = app.editor.text
  term.type('\x1f') // Ctrl+_ undo
  clock.advance(20)
  const undoneText = app.editor.text
  term.type('\x1bu') // Alt+U redo
  clock.advance(20)
  check('TUI Ctrl+C clear is recovered by Ctrl+_ and redone by Alt+U',
    clearedText === '' && undoneText === 'important draft prompt' && app.editor.text === '',
    `cleared=${JSON.stringify(clearedText)} undone=${JSON.stringify(undoneText)} redone=${JSON.stringify(app.editor.text)}`)

  // /copy code and Alt+Y copy last fenced code block from assistant answer
  app.message('ans-1', 'Run this:\n```sh\npnpm test\n```\nAll set.', null, true)
  clock.advance(20)
  commands.intercept('/copy code')
  clock.advance(20)
  check('/copy code copies only the last fenced code block', copiedTexts[copiedTexts.length - 1] === 'pnpm test', JSON.stringify(copiedTexts))
  copiedTexts.length = 0
  term.type('\x1by') // Alt+Y
  clock.advance(20)
  check('Alt+Y shortcut copies last fenced code block', copiedTexts[0] === 'pnpm test', JSON.stringify(copiedTexts))

  // Ctrl+Up / Ctrl+Down jump between user prompt turns
  for (let i = 1; i <= 4; i++) {
    term.type(`turn question ${i}\r`)
    clock.advance(20)
    app.message(`a-${i}`, Array.from({ length: 12 }, (_, k) => `answer ${i} line ${k}`).join('\n'), null, true)
    clock.advance(20)
  }
  const bottomTop = app.transcript.top
  term.type('\x1b[1;5A') // Ctrl+Up
  clock.advance(20)
  const afterUp1 = app.transcript.top
  term.type('\x1b[1;5A') // Ctrl+Up again
  clock.advance(20)
  const afterUp2 = app.transcript.top
  term.type('\x1b[1;5B') // Ctrl+Down
  clock.advance(20)
  const afterDown = app.transcript.top
  check('Ctrl+Up / Ctrl+Down jump cleanly between user turns',
    afterUp1 < bottomTop && afterUp2 < afterUp1 && afterDown === afterUp1,
    `bottom=${bottomTop} up1=${afterUp1} up2=${afterUp2} down=${afterDown}`)

  app.stop(0)
}

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
