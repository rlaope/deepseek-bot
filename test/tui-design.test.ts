/**
 * v0.4 TUI visual design & UX overhaul checks:
 *   - 5 curated theme presets (`deepseek`, `midnight`, `emerald`, `amber`, `light`) + `/theme` picker
 *   - Persisted TUI preferences (`tui/prefs.ts`) + `DEEPBOT_TUI_THEME` env override
 *   - Structured rounded info cards (`infoCardBlock`) with memory progress bars & clean copy
 *   - Markdown heading hierarchy, task checkboxes (`☑` / `☐`), blockquote & code rails
 *   - `Ctrl+F` in-transcript visual match highlighting (active vs other matches)
 *   - Focus-reactive input box borders, welcome card divider, and divider scroll percentage
 *   - `/copy` & `Ctrl+Y` last-answer clipboard copy and `/compact` density mode
 *
 * Run: node test/tui-design.test.ts
 */
import './dist-fresh.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { App } from '../dist/tui/app.js'
import { bind, createCommands, help, parseCommand } from '../dist/tui/cli.js'
import { infoCardBlock } from '../dist/tui/blocks.js'
import { loadTuiPrefs, saveTuiPrefs } from '../dist/tui/prefs.js'
import { markdown } from '../dist/tui/render/markdown.js'
import { currentTheme, palette, sgr, theme, THEME_NAMES, themeGeneration, useBackground, useTheme } from '../dist/tui/render/style.js'
import { extract } from '../dist/tui/render/text.js'
import { stringWidth } from '../dist/tui/render/width.js'
import { fakeClock, fakeTerminal } from './tui-fakes.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-tui-design-'))

// 1. Theme presets, generation bumping, and background auto-adaptation isolation.
{
  useTheme('deepseek')
  useBackground('dark')
  const g0 = themeGeneration()
  const deepPrimary = [...palette.primary]
  check('useTheme switches to midnight and updates palette + generation',
    useTheme('midnight') && currentTheme() === 'midnight' && themeGeneration() > g0 && palette.primary[0] !== deepPrimary[0])
  const midnightPrimary = [...palette.primary]
  useBackground('light')
  check('useBackground does not clobber explicit named theme preset',
    currentTheme() === 'midnight' && palette.primary[0] === midnightPrimary[0])
  for (const name of THEME_NAMES) {
    check(`theme preset "${name}" activates cleanly`, useTheme(name) && currentTheme() === name)
  }
  useTheme('deepseek')
  useBackground('dark')
}

// 2. Persisted TUI preferences (save, load, env override, corrupt fallback).
{
  const file = join(dir, 'tui-prefs.json')
  saveTuiPrefs(file, { theme: 'emerald', compact: true })
  const loaded = loadTuiPrefs(file, {})
  check('loadTuiPrefs restores saved theme and compact mode', loaded.theme === 'emerald' && loaded.compact === true, JSON.stringify(loaded))
  const overridden = loadTuiPrefs(file, { DEEPBOT_TUI_THEME: 'amber' })
  check('DEEPBOT_TUI_THEME env overrides saved theme', overridden.theme === 'amber' && overridden.compact === true)
  const corrupt = join(dir, 'bad-prefs.json')
  writeFileSync(corrupt, '{broken')
  const fallback = loadTuiPrefs(corrupt, {})
  check('corrupt prefs file falls back to empty defaults', fallback.theme === undefined && fallback.compact === undefined)
}

// 3. Markdown heading hierarchy & task list checkboxes.
{
  const styles = {
    text: 'T', bold: 'B', italic: 'I', boldItalic: 'BI', strike: 'S', code: 'C',
    heading: 'H1', heading2: 'H2', heading3: 'H3',
    quote: 'Q', quoteBar: 'QB', codeBlock: 'K', codeBar: 'CB', dim: 'D', ok: 'OK',
    link: 'L', keyword: 'KW', string: 'ST', comment: 'CM', number: 'NU',
  }
  const lines = markdown('# Top\n## Mid\n### Sub\n- [x] shipped\n- [ ] next\n> note', 60, styles, { text: '  ', style: '', decor: true })
  const styleOf = (idx: number, token: string) => lines[idx]?.spans.find((sp) => sp.text.includes(token))?.style ?? ''
  check('markdown renders distinct H1/H2/H3 heading styles',
    styleOf(0, 'Top') === 'H1' && styleOf(1, 'Mid') === 'H2' && styleOf(2, 'Sub') === 'H3',
    [styleOf(0, 'Top'), styleOf(1, 'Mid'), styleOf(2, 'Sub')].join(','))
  check('markdown renders task list checkboxes ☑ (ok) and ☐ (dim)',
    lines[3].spans.some((sp) => sp.decor && sp.text === '☑ ' && sp.style === 'OK')
      && lines[4].spans.some((sp) => sp.decor && sp.text === '☐ ' && sp.style === 'D'))
  check('markdown blockquote uses quoteBar style',
    lines[5].spans.some((sp) => sp.decor && sp.text === '│ ' && sp.style === 'QB'))
}

// 4. Structured infoCardBlock: rounded borders, memory progress bars, narrow fallback, clean copy.
{
  const body = [
    'workspace: ~/agent',
    '  SOUL.md        1200/6000 chars (20%)',
    '  MEMORY.md      5200/4000 chars (OVER +1200)',
    '1. [2026-11-30 · user] deploy note',
  ].join('\n')
  const card = infoCardBlock('memory', body, 'info', 'truecolor')
  const wide = card.lines(80)
  const text = wide.map((l) => l.spans.map((sp) => sp.text).join('')).join('\n')
  check('infoCardBlock renders rounded card with title bar and memory progress bars',
    text.includes('╭─ ◆ memory ') && text.includes('╰') && text.includes('▰') && text.includes('OVER +1200'),
    text.split('\n')[0])
  const copied = extract(wide, { line: 1, col: 0 }, { line: 1, col: 79 })
  check('infoCardBlock marks border glyphs as decor so copy excludes borders',
    copied.includes('workspace: ~/agent') && !copied.includes('│'),
    JSON.stringify(copied))
  const narrow = card.lines(20).map((l) => l.spans.map((sp) => sp.text).join('')).join('\n')
  check('infoCardBlock falls back cleanly on narrow terminals (<26 cols)',
    narrow.includes('◆ memory') && !narrow.includes('╭'))

  // Wrapped recall hit preserves spaces on extract() AND keeps distinct span styles across wrap.
  const wrapCard = infoCardBlock('recall', '1. [2026-11-30 · user] alpha beta gamma delta epsilon zeta eta theta', 'info', 'truecolor')
  const wrapLines = wrapCard.lines(40)
  const extractedWrap = extract(wrapLines, { line: 1, col: 0 }, { line: wrapLines.length - 2, col: 39 })
  check('infoCardBlock preserves spaces when copying soft-wrapped lines',
    extractedWrap.includes('epsilon zeta') && !extractedWrap.includes('epsilonzeta'),
    JSON.stringify(extractedWrap))
  check('infoCardBlock keeps multi-span colors on wrapped recall hits',
    wrapLines[1].spans.some((sp) => sp.text.includes('[2026-11-30') && sp.style === sgr(theme.thinking, 'truecolor'))
      && wrapLines[1].spans.some((sp) => sp.text.includes('1. ') && sp.style === sgr(theme.accent, 'truecolor')))

  // /help fits cleanly inside an 80-col terminal card room (room = 74) without wrapping command rows.
  const help80 = help(74).split('\n')
  const cmdRows80 = help80.slice(0, help80.indexOf(''))
  check('/help 2-column grid fits cleanly within 80-col card room (74 cols)',
    cmdRows80.every((r) => stringWidth(r) <= 74) && cmdRows80.some((r) => r.includes('/resume [n|last|id|title]')),
    `max=${Math.max(...cmdRows80.map(stringWidth))}`)
  const help50 = help(44).split('\n')
  check('/help falls back to single column on narrow widths', help50.every((r) => !r.includes('/resume') || stringWidth(r) <= 44))
}

// 5. End-to-end App UX: /theme picker, /compact, /copy & Ctrl+Y, Ctrl+F highlight, focus border, scroll %.
{
  const term = fakeTerminal(100, 30)
  const clock = fakeClock()
  const copied: string[] = []
  const savedPrefs: Array<{ theme: string; compact: boolean }> = []
  const app = new App({
    io: term.io,
    clock,
    env: { COLORTERM: 'truecolor' },
    platform: 'darwin',
    version: '0.2.0',
    copy: (txt) => { copied.push(txt); return 'osc52' },
    onPrefsChange: (p) => savedPrefs.push(p),
    backend: { send: () => true, cancel() {}, action() {} },
    onExit() {},
  })
  app.setStatus({ connected: true, workspace: '/tmp/ws', session: 'conv-design', model: 'deepseek-v4.1' })
  const commands = createCommands(app, {
    conversation: 'conv-design',
    tenant: undefined,
    send: () => true,
    switchTo() {},
  })
  app.start()
  clock.advance(20)

  // Welcome box hairline divider + focused input box border
  const initialScreen = term.screen.text()
  check('welcome box includes hairline divider before shortcuts', initialScreen.includes('├') && initialScreen.includes('┤'))
  const topCorner = term.screen.find('╭─')
  const editorTopRow = term.screen.find('│ ›')!.row - 1
  const focusedBorderStyle = term.screen.grid[editorTopRow * 100].style
  check('focused editor input box uses borderFocus primary style',
    focusedBorderStyle === sgr(theme.borderFocus, 'truecolor'),
    `${focusedBorderStyle} vs ${sgr(theme.borderFocus, 'truecolor')}`)
  void topCorner

  // Disconnected border uses warn style
  app.setStatus({ connected: false, link: 'reconnecting' })
  clock.advance(20)
  const offlineBorderStyle = term.screen.grid[editorTopRow * 100].style
  check('disconnected editor input box border switches to warn style',
    offlineBorderStyle === sgr(theme.warn, 'truecolor'))
  app.setStatus({ connected: true })
  clock.advance(20)

  // /theme picker and direct switch
  check('parseCommand recognizes /theme, /compact, /copy',
    parseCommand('/theme midnight') !== null && parseCommand('/compact') !== null && parseCommand('/copy') !== null)
  commands.intercept('/theme')
  clock.advance(20)
  check('/theme without args opens interactive theme picker',
    app.picker !== null && term.screen.text().includes('midnight') && term.screen.text().includes('emerald'))
  term.type('\x1b') // close picker
  clock.advance(50)
  commands.intercept('/theme emerald')
  clock.advance(20)
  check('/theme emerald switches active theme and triggers onPrefsChange',
    currentTheme() === 'emerald' && savedPrefs.some((p) => p.theme === 'emerald'))

  // /copy before any answer notices honestly; after an answer copies cleanly (both /copy and Ctrl+Y)
  commands.intercept('/copy')
  clock.advance(20)
  check('/copy with no answer notices honestly', term.screen.text().includes('no assistant answer'))
  app.message('a1', 'Final polished answer with needle-word inside.', null, true)
  clock.advance(20)
  commands.intercept('/copy')
  clock.advance(20)
  check('/copy copies last assistant answer to clipboard',
    copied.length === 1 && copied[0] === 'Final polished answer with needle-word inside.')
  term.type('\x19') // Ctrl+Y
  clock.advance(20)
  check('Ctrl+Y copies last assistant answer to clipboard', copied.length === 2)

  // Info frame renders as rounded card
  bind(app, { type: 'info', title: 'status', body: 'pid: 12 · connected: yes', kind: 'info' }, commands)
  clock.advance(20)
  check('info frame renders via infoCardBlock with rounded header', term.screen.text().includes('╭─ ◆ status '))

  // Ctrl+F visually highlights matched cells on screen — including after Unicode case-expansion ('İ') & wide chars.
  app.message('a2', 'İstanbul 한글 🚀 target-end', null, true)
  clock.advance(20)
  term.type('\x06') // Ctrl+F
  term.type('target-end')
  clock.advance(20)
  const hitPos = term.screen.find('target-end')
  const hitStyle = hitPos !== null ? term.screen.grid[hitPos.row * 100 + hitPos.col].style : ''
  const prevCharStyle = hitPos !== null ? term.screen.grid[hitPos.row * 100 + hitPos.col - 1].style : ''
  check('Ctrl+F aligns highlight accurately after Turkish İ, Hangul, and emoji',
    hitPos !== null && hitStyle === sgr(theme.matchCurrent, 'truecolor') && prevCharStyle !== sgr(theme.matchCurrent, 'truecolor'),
    JSON.stringify({ hitPos, same: hitStyle === sgr(theme.matchCurrent, 'truecolor') }))
  term.type('\x1b') // close find
  clock.advance(50)

  // Scroll position indicator appears on divider when scrolled up, and /compact does not fabricate unseen lines.
  for (let i = 0; i < 30; i++) app.message(`m-${i}`, `long scroll line ${i}`, null, true)
  clock.advance(20)
  app.transcript.scroll(-10)
  app.terminal.requestRender(true)
  clock.advance(20)
  check('divider displays scroll percentage badge when scrolled up',
    /↑ \d+%/.test(term.screen.text()) || term.screen.text().includes(' top '),
    term.screen.text().split('\n').find((l) => l.includes('───')) ?? '')

  // /compact toggles compact mode off/on while scrolled up without inflating unseen count.
  const unseenBefore = app.transcript.unseen
  commands.intercept('/compact')
  clock.advance(20)
  commands.intercept('/compact')
  clock.advance(20)
  check('/compact refolds banner without adding false unseen lines while scrolled up',
    app.transcript.unseen === unseenBefore && savedPrefs.some((p) => p.compact === true),
    `unseen ${unseenBefore} -> ${app.transcript.unseen}`)
  commands.intercept('/compact')
  clock.advance(20)

  // /copy works after history() (resumed conversation) AND after streamed delta() ended via turnEnded().
  app.clear(false)
  app.history([{ role: 'user', text: 'earlier q' }, { role: 'assistant', text: 'resumed answer body' }])
  clock.advance(20)
  commands.intercept('/copy')
  clock.advance(20)
  check('/copy copies assistant answer restored by history()', copied[copied.length - 1] === 'resumed answer body', copied[copied.length - 1])
  app.turnStarted()
  app.delta('streamed partial answer')
  app.turnEnded()
  clock.advance(20)
  commands.intercept('/copy')
  clock.advance(20)
  check('/copy copies streamed answer finalized by closeAnswer()', copied[copied.length - 1] === 'streamed partial answer', copied[copied.length - 1])

  app.stop(0)
  useTheme('deepseek')
  useBackground('dark')
}

rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
