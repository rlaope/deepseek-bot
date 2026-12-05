/**
 * The window: Control Plane drawer on the left (Chats, Agents & Cache X-Ray, Memory & Watches),
 * conversation in the center, and Deepseek-chan companion on the right.
 *
 * Talks exclusively to the local deepseek-bot gateway socket through the sandboxed preload bridge.
 */
import type { ActionButton, QuestionAnswer, QuestionItem } from '../../../types/transport.ts'
import type { ConversationItem, InlineAttachment, ModelChoice, ModelItem, ServerFrame } from '../../../tui/protocol.ts'
import type { AgentItem, JobItem, Usage } from '../../../tui/bridge.ts'
import type { Bridge, LinkStatus } from '../ipc.ts'
import type { CompanionHandle, CompanionPrefs, MountOptions } from './character/index.ts'
import { parseInline, parseMarkdown, type Block, type Inline } from './markdown.ts'
import { initialPresence, PHASE_LABEL, phaseOf, reduce, type Phase, type PresenceEvent } from './presence.ts'

declare global {
  interface Window {
    deepbot: Bridge
    /** Set by the companion's own script. `current` is the one mounted, for a check that reads her pose. */
    DeepbotCompanion?: { mount(options: MountOptions): CompanionHandle; current: CompanionHandle | null }
  }
}

const bridge = window.deepbot
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const app = $('app')
const chatMain = $('chat')
const log = $('log')
const banner = $('banner')
const input = $<HTMLTextAreaElement>('input')
const sendButton = $<HTMLButtonElement>('send')
const stopButton = $<HTMLButtonElement>('stop')
const linkLabel = $('link')
const modelButton = $<HTMLButtonElement>('model')
const ctxPill = $<HTMLButtonElement>('ctx-pill')
const panel = $('companion')
const caption = $('caption')
const canvas = $<HTMLCanvasElement>('canvas')
const unavailable = $('unavailable')
const unavailableText = $('unavailable-text')
const retryCompanionBtn = $<HTMLButtonElement>('retry-companion')
const companionHud = $('companion-hud')
const composer = $<HTMLFormElement>('composer')
const latest = $<HTMLButtonElement>('latest')

// Control Plane v2 elements
const drawer = $('drawer')
const drawerBtn = $<HTMLButtonElement>('drawer-btn')
const drawerClose = $<HTMLButtonElement>('drawer-close')
const sessSearch = $<HTMLInputElement>('sess-search')
const sessList = $('sess-list')
const sessNewBtn = $<HTMLButtonElement>('sess-new')
const agentsBadge = $('agents-badge')
const agentsList = $('agents-list')
const jobsList = $('jobs-list')
const xrayPct = $('xray-pct')
const xrayFill = $('xray-fill')
const xrayMeta = $('xray-meta')
const memOut = $('mem-out')
const recallForm = $<HTMLFormElement>('recall-form')
const recallQuery = $<HTMLInputElement>('recall-q')
const rememberForm = $<HTMLFormElement>('remember-form')
const rememberFact = $<HTMLInputElement>('remember-fact')
const modelPop = $('model-pop')
const effortRow = $('effort-row')
const modelList = $('model-list')
const modelReset = $<HTMLButtonElement>('model-reset')
const themeBtn = $<HTMLButtonElement>('theme-btn')
const cmdBtn = $<HTMLButtonElement>('cmd-btn')
const attachBtn = $<HTMLButtonElement>('attach')
const attachInput = $<HTMLInputElement>('attach-input')
const attachmentsEl = $('attachments')
const slashMenu = $('slash-menu')
const paletteBackdrop = $('palette-backdrop')
const paletteInput = $<HTMLInputElement>('palette-input')
const paletteList = $('palette-list')

if (/Mac/i.test(navigator.userAgent)) document.body.classList.add('mac')

// ---------------------------------------------------------------- theme toggle (auto -> light -> dark)

const THEME_KEY = 'deepbot.theme'
type ThemeMode = 'auto' | 'light' | 'dark'
let themeMode: ThemeMode = (() => {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'auto') return saved
  } catch { /* ignore */ }
  return 'auto'
})()

function applyTheme(): void {
  if (themeMode === 'auto') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.dataset.theme = themeMode
  themeBtn.dataset.tip = `Theme: ${themeMode === 'auto' ? 'System' : themeMode === 'light' ? 'Light' : 'Dark'}`
  try { localStorage.setItem(THEME_KEY, themeMode) } catch { /* ignore */ }
}
applyTheme()
themeBtn.addEventListener('click', () => {
  themeMode = themeMode === 'auto' ? 'light' : themeMode === 'light' ? 'dark' : 'auto'
  applyTheme()
})

// ---------------------------------------------------------------- DOM & Markdown helpers

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function inline(parent: Node, parts: Inline[]): void {
  for (const part of parts) {
    if (part.t === 'text') parent.appendChild(document.createTextNode(part.v))
    else if (part.t === 'code') parent.appendChild(el('code', undefined, part.v))
    else if (part.t === 'link') {
      const a = el('a')
      a.href = part.href
      a.title = part.href
      a.rel = 'noopener noreferrer'
      const open = (e: Event) => { e.preventDefault(); bridge.openExternal(part.href) }
      a.addEventListener('click', open)
      a.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(e) })
      inline(a, part.c)
      parent.appendChild(a)
    } else {
      const tag = part.t === 'strong' ? 'strong' : part.t === 'del' ? 'del' : 'em'
      const node = el(tag)
      inline(node, part.c)
      parent.appendChild(node)
    }
  }
}

function icon(...paths: string[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}
const COPY = ['M9 8.5V6.5A2.5 2.5 0 0 1 11.5 4h6A2.5 2.5 0 0 1 20 6.5v6a2.5 2.5 0 0 1-2.5 2.5h-2', 'M6.5 9h6A2.5 2.5 0 0 1 15 11.5v6a2.5 2.5 0 0 1-2.5 2.5h-6A2.5 2.5 0 0 1 4 17.5v-6A2.5 2.5 0 0 1 6.5 9Z']
const CHECK = ['m5 12.5 4.5 4.5L19 7.5']

const copyTimers = new WeakMap<HTMLButtonElement, number>()
async function copyCode(button: HTMLButtonElement, text: string): Promise<void> {
  const words = button.querySelector('span')!
  let ok = true
  try { await navigator.clipboard.writeText(text) } catch { ok = false }
  const prev = copyTimers.get(button)
  if (prev !== undefined) window.clearTimeout(prev)
  button.classList.toggle('done', ok)
  button.replaceChildren(icon(...(ok ? CHECK : COPY)), words)
  words.textContent = ok ? 'Copied' : 'Not copied'
  button.setAttribute('aria-label', ok ? 'Copied' : 'Not copied')
  copyTimers.set(button, window.setTimeout(() => {
    copyTimers.delete(button)
    button.classList.remove('done')
    button.replaceChildren(icon(...COPY), words)
    words.textContent = 'Copy'
    button.setAttribute('aria-label', 'Copy code')
  }, 1600))
}

function tryHtmlTable(text: string): HTMLElement | null {
  const rows = text.trim().split('\n').map((r) => r.trim())
  if (rows.length < 2 || !rows.every((r) => r.startsWith('|') && r.endsWith('|'))) return null
  const splitRow = (r: string) => r.slice(1, -1).split('|').map((c) => c.trim())
  const sep = splitRow(rows[1])
  if (!sep.every((c) => /^:?-{1,}:?$/.test(c))) return null
  const wrap = el('div', 'table-wrap')
  const tbl = el('table', 'md-table')
  const thead = el('thead')
  const hr = el('tr')
  for (const h of splitRow(rows[0])) {
    const th = el('th')
    inline(th, parseInline(h))
    hr.appendChild(th)
  }
  thead.appendChild(hr)
  tbl.appendChild(thead)
  const tbody = el('tbody')
  for (const bodyRow of rows.slice(2)) {
    const tr = el('tr')
    for (const cell of splitRow(bodyRow)) {
      const td = el('td')
      inline(td, parseInline(cell))
      tr.appendChild(td)
    }
    tbody.appendChild(tr)
  }
  tbl.appendChild(tbody)
  wrap.appendChild(tbl)
  return wrap
}

function codeBlock(lang: string, text: string): HTMLElement {
  if (lang.trim() === '') {
    const htmlTable = tryHtmlTable(text)
    if (htmlTable !== null) return htmlTable
  }
  const box = el('div', 'code')
  const head = el('div', 'code-head')
  head.appendChild(el('span', 'lang', lang.trim().slice(0, 24) || 'code'))
  const copy = el('button', 'copy')
  copy.type = 'button'
  copy.setAttribute('aria-label', 'Copy code')
  copy.append(icon(...COPY), el('span', undefined, 'Copy'))
  copy.addEventListener('click', () => { void copyCode(copy, text) })
  head.appendChild(copy)
  const pre = el('pre')
  pre.appendChild(el('code', undefined, text))
  box.append(head, pre)
  return box
}

function blockToNode(b: Block): HTMLElement {
  if (b.t === 'p') { const p = el('p'); inline(p, b.c); return p }
  if (b.t === 'h') { const h = el(`h${Math.min(6, Math.max(1, b.level))}` as 'h1'); inline(h, b.c); return h }
  if (b.t === 'pre') return codeBlock(b.lang, b.v)
  if (b.t === 'list') {
    const list = el(b.ordered ? 'ol' : 'ul')
    for (const item of b.items) { const li = el('li'); inline(li, item); list.appendChild(li) }
    return list
  }
  if (b.t === 'quote') { const q = el('blockquote'); inline(q, b.c); return q }
  return el('hr')
}

// Incremental block-level Markdown patcher: preserves settled block DOM nodes during streaming so
// text selection, horizontal <pre> scroll positions, and Copy buttons are never destroyed on every frame.
const renderedKeys = new WeakMap<HTMLElement, string[]>()

function markdown(target: HTMLElement, source: string): void {
  const blocks: Block[] = parseMarkdown(source)
  const prevKeys = renderedKeys.get(target) ?? []
  const nextKeys = blocks.map((b) => JSON.stringify(b))
  let common = 0
  while (common < prevKeys.length && common < nextKeys.length && common < target.children.length && prevKeys[common] === nextKeys[common]) {
    common++
  }
  while (target.children.length > common) target.lastElementChild?.remove()
  for (let i = common; i < blocks.length; i++) {
    target.appendChild(blockToNode(blocks[i]))
  }
  renderedKeys.set(target, nextKeys)
}

// ---------------------------------------------------------------- transcript scroll & state

const working = el('div', 'msg her working')
working.setAttribute('aria-hidden', 'true')
working.appendChild(el('div', 'dots')).append(el('i'), el('i'), el('i'))

let atEnd = true
let userScrolledUp = false

log.addEventListener('wheel', (e) => {
  if (e.deltaY < 0) userScrolledUp = true
}, { passive: true })

function follow(change: () => void): void {
  const gapBefore = log.scrollHeight - log.scrollTop - log.clientHeight
  const pinned = !userScrolledUp && gapBefore < 60
  const before = log.scrollHeight
  change()
  if (pinned) log.scrollTop = log.scrollHeight
  else if (log.scrollHeight > before) latest.classList.add('news')
  showLatest()
}
function append(node: HTMLElement): void {
  follow(() => { if (working.isConnected) log.insertBefore(node, working); else log.appendChild(node) })
}

function showLatest(): void {
  const gap = log.scrollHeight - log.scrollTop - log.clientHeight
  if (gap < 24) userScrolledUp = false
  atEnd = !userScrolledUp && gap < 60
  latest.hidden = gap <= 160
  if (latest.hidden) latest.classList.remove('news')
}
log.addEventListener('scroll', showLatest, { passive: true })
new ResizeObserver(() => {
  updateFocusCache()
  if (atEnd) log.scrollTop = log.scrollHeight
  showLatest()
}).observe(log)
latest.addEventListener('click', () => {
  userScrolledUp = false
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  log.scrollTo({ top: log.scrollHeight, behavior: still ? 'auto' : 'smooth' })
})

function waitingOnPerson(): boolean {
  for (let n = log.lastElementChild; n !== null && !n.classList.contains('user'); n = n.previousElementSibling) {
    if (n.matches('.question:not(.answered)') || n.querySelector(':scope > .card-box > .buttons') !== null) return true
  }
  return false
}
function showWorking(): void {
  const want = phaseOf(presence) === 'thinking' && !waitingOnPerson()
  if (want && log.lastElementChild !== working) follow(() => log.appendChild(working))
  else if (!want && working.isConnected) working.remove()
}

const byTs = (ts: string) => log.querySelector<HTMLElement>(`[data-ts="${CSS.escape(ts)}"]`)

function notice(text: string, kind: 'info' | 'error' = 'info', title?: string): void {
  const card = el('div', `msg card${kind === 'error' ? ' error' : ''}`)
  if (title !== undefined && title !== '') card.appendChild(el('h4', undefined, title))
  card.appendChild(el('pre', 'body', text))
  append(card)
}

function settle(host: HTMLElement, how: 'allowed' | 'denied' | 'chosen' | 'closed', words: string): void {
  const box = host.querySelector<HTMLElement>(':scope > .card-box')
  if (box === null) return
  host.classList.add('decided')
  box.querySelector(':scope > .buttons')?.remove()
  box.querySelector(':scope > .decision')?.remove()
  const head = box.querySelector(':scope > .card-head')
  if (head !== null) head.textContent = 'Approval'
  const line = el('div', 'decision', words)
  line.dataset.how = how
  box.appendChild(line)
  updateCompanionHud()
}

function buttonsOf(box: HTMLElement, host: HTMLElement, buttons: ActionButton[]): void {
  box.querySelector(':scope > .buttons')?.remove()
  if (buttons.length === 0) return
  const row = el('div', 'buttons')
  for (const b of buttons) {
    const button = el('button', b.style === 'primary' ? 'primary' : b.style === 'danger' ? 'danger' : undefined, b.label)
    button.type = 'button'
    button.addEventListener('click', async () => {
      for (const other of row.querySelectorAll('button')) other.disabled = true
      const why = await bridge.send({ type: 'action', id: b.id })
      if (why !== null) {
        for (const other of row.querySelectorAll('button')) other.disabled = false
        notice(why, 'error')
        return
      }
      if (b.style === 'primary') settle(host, 'allowed', 'Allowed')
      else if (b.style === 'danger') settle(host, 'denied', 'Denied')
      else settle(host, 'chosen', `Chose “${b.label}”`)
      showWorking()
    })
    row.appendChild(button)
  }
  box.appendChild(row)
}

// ---------------------------------------------------------------- live streaming + thinking + tool details/diffs

interface LiveState {
  host: HTMLElement
  segment: { node: HTMLElement; raw: string } | null
  thinking: { details: HTMLDetailsElement; pre: HTMLPreElement; raw: string } | null
  tools: Map<string, { chip: HTMLElement; detail: HTMLElement; title: string }>
}

let live: LiveState | null = null
/** FIFO queue of completed streamed turn hosts awaiting their final `post(answer: true)` (fixes multi-turn race). */
const streamedQueue: HTMLElement[] = []
let cut: HTMLElement | null = null
let paint = 0

function liveTurn(): LiveState {
  if (live === null && cut !== null) {
    const idx = streamedQueue.indexOf(cut)
    if (idx !== -1) streamedQueue.splice(idx, 1)
    cut.classList.add('live')
    live = { host: cut, segment: null, thinking: null, tools: new Map() }
    cut = null
  }
  if (live === null) {
    const host = el('div', 'msg bot her live')
    append(host)
    live = { host, segment: null, thinking: null, tools: new Map() }
  }
  return live
}

function flush(): void {
  if (paint !== 0) { cancelAnimationFrame(paint); paint = 0 }
  const segment = live?.segment
  if (segment != null) markdown(segment.node, segment.raw)
  const th = live?.thinking
  if (th != null) th.pre.textContent = th.raw
}

function endLive(): void {
  if (live === null) return
  flush()
  live.host.classList.remove('live')
  if (live.host.childElementCount === 0) live.host.remove()
  else if (!live.host.classList.contains('stopped')) streamedQueue.push(live.host)
  live = null
}

function markStopped(): void {
  if (live !== null && live.host.querySelector('.seg') !== null) {
    flush()
    const host = live.host
    host.classList.add('stopped')
    follow(() => host.appendChild(el('span', 'cut', 'Stopped')))
  } else {
    const line = el('div', 'msg event')
    line.appendChild(el('span', undefined, 'Stopped'))
    append(line)
  }
}

function renderDiffInto(pre: HTMLPreElement, diffs: Array<{ path: string; old: string; new: string; oldCut?: boolean; newCut?: boolean }>): void {
  pre.replaceChildren()
  for (const d of diffs) {
    pre.appendChild(el('span', 'diff-line hunk', `@@ ${d.path} @@`))
    if (d.old !== '') {
      for (const line of d.old.split('\n')) pre.appendChild(el('span', 'diff-line del', `- ${line}`))
      if (d.oldCut) pre.appendChild(el('span', 'diff-line hunk', '  … (old truncated)'))
    }
    if (d.new !== '') {
      for (const line of d.new.split('\n')) pre.appendChild(el('span', 'diff-line add', `+ ${line}`))
      if (d.newCut) pre.appendChild(el('span', 'diff-line hunk', '  … (new truncated)'))
    }
  }
}

function onStream(frame: Extract<ServerFrame, { type: 'stream' }>): void {
  if (frame.kind === 'text') {
    const turn = liveTurn()
    if (turn.segment === null) {
      turn.segment = { node: el('div', 'seg md'), raw: '' }
      follow(() => turn.host.appendChild(turn.segment!.node))
    }
    turn.segment.raw += frame.text
    if (paint === 0) paint = requestAnimationFrame(() => {
      paint = 0
      const segment = live?.segment
      if (segment != null) follow(() => markdown(segment.node, segment.raw))
      const th = live?.thinking
      if (th != null) th.pre.textContent = th.raw
    })
  } else if (frame.kind === 'thinking') {
    const turn = liveTurn()
    if (turn.thinking === null) {
      const details = el('details', 'thinking')
      details.appendChild(el('summary', undefined, 'Reasoning'))
      const pre = el('pre')
      details.appendChild(pre)
      follow(() => turn.host.insertBefore(details, turn.host.firstChild))
      turn.thinking = { details, pre, raw: '' }
    }
    turn.thinking.raw += frame.text
    if (paint === 0) paint = requestAnimationFrame(() => {
      paint = 0
      const th = live?.thinking
      if (th != null) th.pre.textContent = th.raw
      const segment = live?.segment
      if (segment != null) follow(() => markdown(segment.node, segment.raw))
    })
  } else if (frame.kind === 'reset') {
    if (live !== null) {
      for (const node of live.host.querySelectorAll('.seg')) node.remove()
      live.segment = null
    }
  } else if (frame.kind === 'tool') {
    const turn = liveTurn()
    flush()
    turn.segment = null
    const title = frame.title !== undefined && frame.title !== '' ? frame.title : frame.name
    const what = title === frame.name ? '' : title.startsWith(`${frame.name} `) ? title.slice(frame.name.length + 1) : title
    const chip = el('span', 'tool')
    chip.title = title
    chip.appendChild(el('span', 'name', frame.name))
    if (what !== '') chip.appendChild(el('span', 'what', what))
    chip.appendChild(el('span', 'sr', ', running'))

    const detail = el('div', 'tool-detail')
    detail.hidden = true

    const last = turn.host.lastElementChild
    const row = last !== null && last.classList.contains('tools') ? last : null
    follow(() => {
      const targetRow = row ?? turn.host.appendChild(el('div', 'tools'))
      targetRow.appendChild(chip)
      turn.host.appendChild(detail)
    })

    if (Array.isArray(frame.diff) && frame.diff.length > 0) {
      chip.classList.add('clickable')
      const head = el('div', 'tool-detail-head', `${title} · diff (${frame.diff.length} file${frame.diff.length > 1 ? 's' : ''})`)
      const pre = el('pre')
      renderDiffInto(pre, frame.diff)
      detail.append(head, pre)
      chip.addEventListener('click', () => { detail.hidden = !detail.hidden })
    }
    if (frame.callId !== undefined) turn.tools.set(frame.callId, { chip, detail, title })
  } else if (frame.kind === 'tool.result') {
    const entry = live?.tools.get(frame.callId)
    if (entry !== undefined) {
      entry.chip.classList.add(frame.ok ? 'ok' : 'failed')
      const state = entry.chip.querySelector('.sr')
      if (state != null) state.textContent = frame.ok ? ', done' : ', failed'
      const bodyText = typeof frame.text === 'string' ? frame.text.trim() : ''
      if (bodyText !== '') {
        entry.chip.classList.add('clickable')
        if (entry.detail.childElementCount === 0) {
          entry.chip.addEventListener('click', () => { entry.detail.hidden = !entry.detail.hidden })
        }
        const head = el('div', 'tool-detail-head', `${entry.title} · ${frame.ok ? 'output' : 'error'}`)
        const pre = el('pre', undefined, bodyText.slice(0, 6000))
        entry.detail.append(head, pre)
      }
    }
  }
}

function classifySettledStatus(text: string): { how: 'allowed' | 'denied' | 'closed'; label: string } {
  const lastLine = text.trim().split('\n').pop() ?? ''
  if (/✅|allow|허용/i.test(lastLine)) return { how: 'allowed', label: lastLine.replace(/^[✅❌⏹⏱]\s*/, '') || 'Allowed' }
  if (/❌|deny|denied|거부/i.test(lastLine)) return { how: 'denied', label: lastLine.replace(/^[✅❌⏹⏱]\s*/, '') || 'Denied' }
  return { how: 'closed', label: lastLine.replace(/^[✅❌⏹⏱]\s*/, '') || 'Settled' }
}

function onPost(frame: Extract<ServerFrame, { type: 'post' }>, failed: boolean): void {
  const existing = frame.replace !== null ? byTs(frame.replace) : null
  if (frame.answer) {
    // Pop only the oldest streamed turn host (FIFO) so a queued turn 2 is never clobbered by turn 1's answer.
    if (streamedQueue.length > 0) {
      const doneHost = streamedQueue.shift()!
      for (const node of doneHost.querySelectorAll('.seg')) node.remove()
      if (doneHost.childElementCount === 0) doneHost.remove()
    } else if (live !== null) {
      endLive()
      const doneHost = streamedQueue.shift()
      if (doneHost !== undefined) {
        for (const node of doneHost.querySelectorAll('.seg')) node.remove()
        if (doneHost.childElementCount === 0) doneHost.remove()
      }
    }
  }
  const host = existing ?? el('div', `msg bot her${frame.answer ? '' : ' note'}`)
  host.dataset.ts = frame.ts
  if (failed) host.classList.add('failed')
  if (frame.buttons.length > 0 && !host.classList.contains('approval')) {
    host.classList.add('approval')
    const box = el('div', 'card-box')
    box.appendChild(el('div', 'card-head', 'Needs your approval'))
    const said = host.querySelector(':scope > .md')
    if (said !== null) box.appendChild(said)
    host.appendChild(box)
    bridge.notify('Approval needed — deepseek-bot', frame.text.split('\n')[0] ?? 'A command needs your approval.')
  }
  const box = host.querySelector<HTMLElement>(':scope > .card-box') ?? host
  const body = box.querySelector<HTMLElement>(':scope > .md') ?? box.insertBefore(el('div', 'md'), box.querySelector(':scope > .decision'))
  follow(() => {
    markdown(body, frame.text)
    buttonsOf(box, host, frame.buttons)
    if (host.classList.contains('approval') && frame.buttons.length === 0 && !host.classList.contains('decided')) {
      const settled = classifySettledStatus(frame.text)
      settle(host, settled.how, settled.label)
    }
  })
  if (existing === null) append(host)
  updateCompanionHud()
}

// ---------------------------------------------------------------- interactive questions (deduplicated)

const answeredHere = new Map<string, Array<{ question: string; said: string | null }>>()

function onQuestion(id: string, items: QuestionItem[]): void {
  // Deduplicate on reconnect: if this question card is already open in the log, keep it instead of appending a second copy.
  if (log.querySelector(`[data-question="${CSS.escape(id)}"]`) !== null) return
  bridge.notify('Question — deepseek-bot', items[0]?.question ?? 'Deepseek-chan has a question for you.')
  const card = el('form', 'msg her question')
  card.dataset.question = id
  const box = card.appendChild(el('div', 'card-box'))
  box.appendChild(el('div', 'card-head', items.length > 1 ? 'Some questions for you' : 'A question for you'))
  const inner = box.appendChild(el('div', 'q-body'))
  for (const [n, item] of items.entries()) {
    const set = el('fieldset')
    set.appendChild(el('legend', undefined, item.header !== undefined && item.header !== '' ? `${item.header}: ${item.question}` : item.question))
    if (item.detail !== undefined && item.detail !== '') set.appendChild(el('div', 'detail', item.detail))
    for (const option of item.options) {
      const label = el('label')
      const pick = el('input')
      pick.type = item.multiSelect ? 'checkbox' : 'radio'
      pick.name = `q${n}`
      pick.value = option.label
      const words = el('span', undefined, option.label)
      if (option.description !== undefined && option.description !== '') words.appendChild(el('small', undefined, option.description))
      label.append(pick, words)
      set.appendChild(label)
    }
    const own = el('input')
    own.type = 'text'
    own.name = `c${n}`
    own.placeholder = 'Or in your own words'
    set.appendChild(own)
    inner.appendChild(set)
  }
  const row = el('div', 'buttons')
  const answer = el('button', 'primary', 'Answer')
  answer.type = 'submit'
  const skip = el('button', undefined, 'Skip')
  skip.type = 'button'
  row.append(answer, skip)
  inner.appendChild(row)
  const reply = async (answers: QuestionAnswer[] | null) => {
    for (const control of card.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = true
    const why = await bridge.send({ type: 'answer', id, answers })
    if (why !== null) {
      for (const control of card.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = false
      notice(why, 'error')
      return
    }
    answeredHere.set(id, items.map((item, n) => {
      const given = answers?.[n]
      const said = given === undefined ? [] : [...given.selected, ...(given.custom !== undefined ? [given.custom] : [])]
      return { question: item.question, said: answers === null ? null : said.join(', ') }
    }))
  }
  card.addEventListener('submit', (e) => {
    e.preventDefault()
    const data = new FormData(card)
    void reply(items.map((item, n) => {
      const custom = String(data.get(`c${n}`) ?? '').trim()
      return { id: item.id, selected: data.getAll(`q${n}`).map(String), ...(custom !== '' ? { custom } : {}) }
    }))
  })
  skip.addEventListener('click', () => { void reply(null) })
  append(card)
  updateCompanionHud()
}

function closeQuestion(id: string): void {
  const cards = [...log.querySelectorAll<HTMLElement>(`[data-question="${CSS.escape(id)}"]`)]
  const said = answeredHere.get(id)
  answeredHere.delete(id)
  if (cards.length === 0) return
  for (let i = 1; i < cards.length; i++) cards[i].remove()
  const card = cards[0]
  if (said === undefined) { card.remove(); updateCompanionHud(); return }
  follow(() => {
    card.classList.add('answered')
    const head = card.querySelector('.card-head')
    if (head !== null) head.textContent = said.every((s) => s.said === null) ? 'Skipped' : said.every((s) => s.said === '') ? 'Sent with nothing chosen' : 'Answered'
    const inner = el('div', 'q-body')
    for (const s of said) {
      inner.appendChild(el('p', 'asked', s.question))
      inner.appendChild(el('span', `chosen${s.said === null || s.said === '' ? ' skipped' : ''}`, s.said === null ? 'Skipped' : s.said === '' ? 'Nothing chosen' : s.said))
    }
    card.querySelector('.q-body')?.replaceWith(inner)
  })
  updateCompanionHud()
}

// ---------------------------------------------------------------- presence, cached focus, lazy companion

const PREFS_KEY = 'deepbot.companion'
const CONVERSATION_KEY = 'deepbot.conversation'

interface Prefs extends CompanionPrefs { shown: boolean }
function loadPrefs(): Prefs {
  const base: Prefs = { shown: true, tracking: true, reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches }
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null')
    if (saved !== null && typeof saved === 'object') {
      for (const key of ['shown', 'tracking', 'reduced'] as const) if (typeof saved[key] === 'boolean') base[key] = saved[key]
    }
  } catch { /* the defaults */ }
  return base
}

const prefs = loadPrefs()
let presence = initialPresence()
let companion: CompanionHandle | null = null
let companionRequested = false
let linkDetail = ''
let lastTrouble = ''
let latestUsage: Usage | null = null
let latestAgents: AgentItem[] = []
let latestJobs: JobItem[] = []

// Cache composer & log boxes outside rAF so companion eye-focus never triggers synchronous layout reflows.
let cachedInputBox = input.getBoundingClientRect()
let cachedLogBox = log.getBoundingClientRect()
function updateFocusCache(): void {
  cachedInputBox = input.getBoundingClientRect()
  cachedLogBox = log.getBoundingClientRect()
}
window.addEventListener('resize', updateFocusCache, { passive: true })

function focusOf(phase: Phase): { x: number; y: number } | null {
  const at = (r: DOMRect, x: number, y: number) => ({ x: r.left + r.width * x, y: r.top + r.height * y })
  if (phase === 'composing') return at(cachedInputBox, 0.5, 0.5)
  if (phase === 'thinking' || phase === 'responding') return at(cachedLogBox, 0.4, 0.82)
  return null
}

function updateCompanionHud(): void {
  const waiting = waitingOnPerson()
  const runningAgents = latestAgents.filter((a) => a.status === 'running').length
  const ctxPct = latestUsage?.contextPct ?? null
  if (waiting) {
    companionHud.hidden = false
    companionHud.className = 'companion-hud warn'
    companionHud.textContent = 'Needs your input — jump to card'
    companionHud.onclick = () => {
      userScrolledUp = false
      log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' })
    }
  } else if (runningAgents > 0) {
    companionHud.hidden = false
    companionHud.className = 'companion-hud'
    companionHud.textContent = `${runningAgents} subagent${runningAgents > 1 ? 's' : ''} working`
    companionHud.onclick = () => openDrawerTab('agents')
  } else if (ctxPct !== null && ctxPct >= 85) {
    companionHud.hidden = false
    companionHud.className = 'companion-hud warn'
    companionHud.textContent = `Context ${Math.round(ctxPct)}% · Run /dream?`
    companionHud.onclick = () => { openDrawerTab('memory'); void bridge.send({ type: 'memory', action: 'dream' }) }
  } else {
    companionHud.hidden = true
    companionHud.onclick = null
  }
}

function showPresence(): void {
  const phase = phaseOf(presence)
  panel.dataset.phase = phase
  if (app.dataset.phase !== phase) follow(() => { app.dataset.phase = phase })
  const detail = phase === 'offline' || phase === 'connecting' ? linkDetail : phase === 'trouble' ? lastTrouble : ''
  caption.textContent = detail === '' ? PHASE_LABEL[phase] : `${PHASE_LABEL[phase]} — ${detail}`
  stopButton.hidden = presence.busy === 0
  showWorking()
  updateCompanionHud()
  companion?.setPhase(phase, presence.completed)
}

let settleTimer = 0
function dispatch(event: PresenceEvent): void {
  presence = reduce(presence, event, performance.now())
  showPresence()
  window.clearTimeout(settleTimer)
  const until = Math.min(presence.outcome?.until ?? Infinity, presence.pending?.until ?? Infinity)
  if (until !== Infinity) settleTimer = window.setTimeout(() => dispatch({ type: 'tick' }), Math.max(0, until - performance.now()) + 10)
}

function applyPrefs(): void {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch { /* not kept */ }
  panel.hidden = !prefs.shown
  app.classList.toggle('alone', !prefs.shown)
  $('show').hidden = prefs.shown
  $('follow').setAttribute('aria-pressed', String(prefs.tracking))
  $('calm').setAttribute('aria-pressed', String(prefs.reduced))
  // Lazy-load WebGL companion only when shown (saves ~74 MB VRAM when user prefers companion hidden).
  if (prefs.shown && !companionRequested) loadCompanion()
  companion?.setPrefs({ tracking: prefs.tracking, reduced: prefs.reduced })
  companion?.setVisible(prefs.shown)
  updateFocusCache()
}

function companionFailed(reason: string): void {
  companion?.dispose()
  companion = null
  canvas.hidden = true
  unavailable.hidden = false
  unavailableText.textContent = `The companion could not be shown (${reason}). The conversation works as usual.`
}

function mountCompanionNow(): void {
  if (window.DeepbotCompanion === undefined) throw new Error('her files did not load')
  canvas.hidden = false
  unavailable.hidden = true
  companion = window.DeepbotCompanion.mount({ canvas, focus: focusOf, onLost: companionFailed })
  companion.setPrefs({ tracking: prefs.tracking, reduced: prefs.reduced })
  companion.setVisible(prefs.shown)
  showPresence()
}

function loadCompanion(): void {
  companionRequested = true
  if (window.DeepbotCompanion !== undefined) {
    try { mountCompanionNow() } catch (e) { companionFailed(String((e as Error)?.message ?? e)) }
    return
  }
  const script = document.createElement('script')
  script.src = 'companion.js'
  script.addEventListener('error', () => companionFailed('her files did not load'))
  script.addEventListener('load', () => {
    try { mountCompanionNow() } catch (e) { companionFailed(String((e as Error)?.message ?? e)) }
  })
  document.head.appendChild(script)
}

retryCompanionBtn.addEventListener('click', () => {
  companionRequested = false
  loadCompanion()
})

$('follow').addEventListener('click', () => { prefs.tracking = !prefs.tracking; applyPrefs() })
$('calm').addEventListener('click', () => { prefs.reduced = !prefs.reduced; applyPrefs() })
$('hide').addEventListener('click', () => { prefs.shown = false; applyPrefs() })
$('show').addEventListener('click', () => { prefs.shown = true; applyPrefs() })

// ---------------------------------------------------------------- Control Plane Drawer (Chats, Agents & Cache X-Ray, Memory)

let drawerTab: 'chats' | 'agents' | 'memory' = 'chats'
let cachedSessions: ConversationItem[] = []
let currentModelChoice: ModelChoice | null = null
let cachedModels: ModelItem[] = []

function openDrawerTab(tab: 'chats' | 'agents' | 'memory'): void {
  drawerTab = tab
  drawer.hidden = false
  app.classList.add('drawer-open')
  for (const btn of drawer.querySelectorAll<HTMLButtonElement>('.dtab')) {
    const on = btn.dataset.tab === tab
    btn.classList.toggle('on', on)
    btn.setAttribute('aria-selected', String(on))
  }
  for (const pane of drawer.querySelectorAll<HTMLElement>('.drawer-pane')) {
    pane.hidden = pane.dataset.pane !== tab
  }
  if (tab === 'chats') void bridge.send({ type: 'sessions', ...(sessSearch.value.trim() !== '' ? { query: sessSearch.value.trim() } : {}) })
  updateFocusCache()
}

function toggleDrawer(): void {
  if (drawer.hidden) openDrawerTab(drawerTab)
  else {
    drawer.hidden = true
    app.classList.remove('drawer-open')
    updateFocusCache()
  }
}

drawerBtn.addEventListener('click', toggleDrawer)
drawerClose.addEventListener('click', toggleDrawer)
for (const btn of drawer.querySelectorAll<HTMLButtonElement>('.dtab')) {
  btn.addEventListener('click', () => openDrawerTab(btn.dataset.tab as 'chats' | 'agents' | 'memory'))
}

function relativeTime(ms: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (sec < 60) return 'now'
  if (sec < 3600) return `${Math.floor(sec / 60)}m`
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`
  return `${Math.floor(sec / 86400)}d`
}

function renderSessions(items: ConversationItem[]): void {
  cachedSessions = items
  sessList.replaceChildren()
  if (items.length === 0) {
    sessList.appendChild(el('div', 'dempty', 'No conversations yet.'))
    return
  }
  for (const item of items) {
    const row = el('div', `sess-row${item.conversation === conversation ? ' active' : ''}`)
    row.setAttribute('role', 'listitem')
    const top = el('div', 'sess-top')
    top.appendChild(el('span', 'sess-title', item.title || item.conversation))
    const pin = el('button', `sess-pin${item.pinned ? ' on' : ''}`, item.pinned ? '★' : '☆')
    pin.type = 'button'
    pin.title = item.pinned ? 'Unpin' : 'Pin to top'
    pin.addEventListener('click', (e) => {
      e.stopPropagation()
      if (item.conversation === conversation) {
        void bridge.send({ type: 'pin', pinned: !item.pinned }).then(() => bridge.send({ type: 'sessions' }))
      }
    })
    top.appendChild(pin)
    const meta = el('div', 'sess-meta')
    meta.appendChild(el('span', undefined, `${item.turns} turn${item.turns === 1 ? '' : 's'}`))
    meta.appendChild(el('span', undefined, '·'))
    meta.appendChild(el('span', undefined, relativeTime(item.lastAt)))
    if (item.tenant) { meta.appendChild(el('span', undefined, '·')); meta.appendChild(el('span', undefined, item.tenant)) }
    row.append(top, meta)
    row.addEventListener('click', () => {
      if (item.conversation === conversation) return
      resuming = true
      historyWanted = false
      bridge.switchConversation(item.conversation)
    })
    sessList.appendChild(row)
  }
}

let sessSearchTimer = 0
sessSearch.addEventListener('input', () => {
  window.clearTimeout(sessSearchTimer)
  sessSearchTimer = window.setTimeout(() => {
    void bridge.send({ type: 'sessions', ...(sessSearch.value.trim() !== '' ? { query: sessSearch.value.trim() } : {}) })
  }, 180)
})
sessNewBtn.addEventListener('click', () => startFreshConversation())

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function renderPanel(agents: AgentItem[], jobs: JobItem[], usage: Usage): void {
  latestAgents = agents
  latestJobs = jobs
  latestUsage = usage

  // Context & Prefix-Cache X-Ray
  const pct = usage.contextPct !== null && Number.isFinite(usage.contextPct) ? Math.min(100, Math.max(0, Math.round(usage.contextPct))) : null
  const cached = usage.cached ?? 0
  const cachePct = usage.input > 0 && cached > 0 ? Math.min(100, Math.round((cached / usage.input) * 100)) : null
  if (pct !== null || cachePct !== null) {
    ctxPill.hidden = false
    const bits: string[] = []
    if (pct !== null) bits.push(`ctx ${pct}%`)
    if (cachePct !== null) bits.push(`cache ${cachePct}%`)
    ctxPill.textContent = bits.join(' · ')
    ctxPill.className = `ctx-pill${pct !== null && pct >= 85 ? ' hot' : pct !== null && pct >= 65 ? ' warn' : ''}`
    xrayPct.textContent = pct !== null ? `${pct}%` : `${cachePct}%`
    xrayFill.style.width = `${pct ?? cachePct ?? 0}%`
    xrayFill.className = `xray-fill${pct !== null && pct >= 85 ? ' hot' : pct !== null && pct >= 65 ? ' warn' : ''}`
    xrayMeta.textContent = `in ${formatTokens(usage.input)} · out ${formatTokens(usage.output)}${cachePct !== null ? ` · cache hit ${cachePct}%` : ''}`
  }

  const runningCount = agents.filter((a) => a.status === 'running').length + jobs.filter((j) => j.status === 'running').length
  agentsBadge.hidden = runningCount === 0
  agentsBadge.textContent = String(runningCount)

  agentsList.replaceChildren()
  if (agents.length === 0) {
    agentsList.appendChild(el('div', 'dempty', 'No subagents in this session.'))
  } else {
    for (const a of agents) {
      const card = el('div', 'agent-card')
      const top = el('div', 'agent-row')
      top.appendChild(el('strong', undefined, a.label || a.id))
      top.appendChild(el('span', `agent-status ${a.status}`, a.status))
      const sub = el('div', 'agent-row')
      sub.appendChild(el('span', undefined, `${a.mode || 'agent'} · ${formatTokens(a.tokens ?? 0)} tok`))
      if (a.status === 'running') {
        const stop = el('button', 'pill-btn danger', 'Interrupt')
        stop.type = 'button'
        stop.addEventListener('click', () => { void bridge.send({ type: 'agent.interrupt', id: a.id }) })
        sub.appendChild(stop)
      }
      card.append(top, sub)
      agentsList.appendChild(card)
    }
  }

  jobsList.replaceChildren()
  if (jobs.length === 0) {
    jobsList.appendChild(el('div', 'dempty', 'No background jobs.'))
  } else {
    for (const j of jobs) {
      const card = el('div', 'agent-card')
      const top = el('div', 'agent-row')
      top.appendChild(el('strong', undefined, j.label || j.id))
      top.appendChild(el('span', `agent-status ${j.status}`, j.status))
      const sub = el('div', 'agent-row')
      sub.appendChild(el('span', undefined, j.kind || 'job'))
      if (j.status === 'running') {
        const kill = el('button', 'pill-btn danger', 'Kill')
        kill.type = 'button'
        kill.addEventListener('click', () => { void bridge.send({ type: 'job.kill', id: j.id, owner: j.owner }) })
        sub.appendChild(kill)
      }
      card.append(top, sub)
      jobsList.appendChild(card)
    }
  }
  updateCompanionHud()
}

ctxPill.addEventListener('click', () => openDrawerTab('agents'))
$('agents-refresh').addEventListener('click', () => { void bridge.send({ type: 'status' }) })
$('mem-inspect').addEventListener('click', () => { void bridge.send({ type: 'memory' }) })
$('mem-compact').addEventListener('click', () => { void bridge.send({ type: 'memory', action: 'compact' }) })
$('mem-dream').addEventListener('click', () => { void bridge.send({ type: 'memory', action: 'dream' }) })
$('mem-watches').addEventListener('click', () => { void bridge.send({ type: 'watches' }) })
recallForm.addEventListener('submit', (e) => {
  e.preventDefault()
  const q = recallQuery.value.trim()
  if (q === '') return
  void bridge.send({ type: 'recall', query: q })
})
rememberForm.addEventListener('submit', (e) => {
  e.preventDefault()
  const f = rememberFact.value.trim()
  if (f === '') return
  rememberFact.value = ''
  void bridge.send({ type: 'remember', fact: f })
})

// ---------------------------------------------------------------- Model & Reasoning Effort Picker

function renderModelPopover(current: ModelChoice, items: ModelItem[]): void {
  currentModelChoice = current
  cachedModels = items
  effortRow.replaceChildren()
  if (current.efforts.length > 0) {
    effortRow.hidden = false
    for (const ef of current.efforts) {
      const btn = el('button', `effort-chip${current.effort === ef ? ' on' : ''}`, ef)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        void bridge.send({ type: 'model', provider: current.provider, model: current.model, effort: ef })
        modelPop.hidden = true
      })
      effortRow.appendChild(btn)
    }
  } else {
    effortRow.hidden = true
  }
  modelList.replaceChildren()
  for (const item of items) {
    const active = item.provider === current.provider && item.id === current.model
    const btn = el('button', `model-opt${active ? ' on' : ''}`)
    btn.type = 'button'
    btn.appendChild(el('strong', undefined, item.name || item.id))
    btn.appendChild(el('small', undefined, `${item.provider} / ${item.id}${item.efforts?.length ? ` · efforts: ${item.efforts.join('/')}` : ''}`))
    btn.addEventListener('click', () => {
      void bridge.send({ type: 'model', provider: item.provider, model: item.id })
      modelPop.hidden = true
    })
    modelList.appendChild(btn)
  }
}

modelButton.addEventListener('click', (e) => {
  e.stopPropagation()
  if (!modelPop.hidden) { modelPop.hidden = true; return }
  modelPop.hidden = false
  void bridge.send({ type: 'models' })
})
modelReset.addEventListener('click', () => {
  void bridge.send({ type: 'model', provider: null })
  modelPop.hidden = true
})
document.addEventListener('click', (e) => {
  if (!modelPop.hidden && !modelPop.contains(e.target as Node) && e.target !== modelButton) modelPop.hidden = true
})

// ---------------------------------------------------------------- Image Attachments (paste / drop / picker)

const pendingAttachments: InlineAttachment[] = []

function renderAttachments(): void {
  attachmentsEl.replaceChildren()
  attachmentsEl.hidden = pendingAttachments.length === 0
  for (const [idx, att] of pendingAttachments.entries()) {
    const chip = el('div', 'att-chip')
    const img = el('img')
    img.src = `data:${att.mediaType};base64,${att.base64}`
    img.alt = att.name
    chip.append(img, el('span', undefined, att.name.slice(0, 22)))
    const rm = el('button', 'att-rm', '×')
    rm.type = 'button'
    rm.setAttribute('aria-label', `Remove ${att.name}`)
    rm.addEventListener('click', () => { pendingAttachments.splice(idx, 1); renderAttachments(); grow() })
    chip.appendChild(rm)
    attachmentsEl.appendChild(chip)
  }
}

async function addImageFiles(files: Iterable<File>): Promise<void> {
  for (const file of files) {
    if (pendingAttachments.length >= 4) { notice('At most 4 images per message.', 'info'); break }
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) continue
    if (file.size > 650_000) { notice(`${file.name} is too large for inline transport (>650 KB).`, 'error'); continue }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    })
    const comma = dataUrl.indexOf(',')
    if (comma === -1) continue
    pendingAttachments.push({
      name: file.name || `image-${pendingAttachments.length + 1}.png`,
      mediaType: file.type,
      base64: dataUrl.slice(comma + 1),
    })
  }
  renderAttachments()
  grow()
}

attachBtn.addEventListener('click', () => attachInput.click())
attachInput.addEventListener('change', () => {
  if (attachInput.files) void addImageFiles(attachInput.files)
  attachInput.value = ''
})
input.addEventListener('paste', (e) => {
  const items = e.clipboardData?.files
  if (items && items.length > 0) {
    const imgs = [...items].filter((f) => f.type.startsWith('image/'))
    if (imgs.length > 0) { e.preventDefault(); void addImageFiles(imgs) }
  }
})
chatMain.addEventListener('dragover', (e) => { e.preventDefault(); chatMain.classList.add('drop-hover') })
chatMain.addEventListener('dragleave', () => chatMain.classList.remove('drop-hover'))
chatMain.addEventListener('drop', (e) => {
  e.preventDefault()
  chatMain.classList.remove('drop-hover')
  if (e.dataTransfer?.files) void addImageFiles(e.dataTransfer.files)
})

// ---------------------------------------------------------------- Slash Commands & Command Palette (Cmd+K)

interface SlashDef {
  cmd: string
  desc: string
  run: (arg: string) => void
}

const SLASH_COMMANDS: SlashDef[] = [
  { cmd: '/new', desc: 'Start a fresh conversation', run: () => startFreshConversation() },
  { cmd: '/sessions', desc: 'Open conversations sidebar', run: (q) => { sessSearch.value = q; openDrawerTab('chats') } },
  { cmd: '/model', desc: 'Switch model or reasoning effort', run: () => { modelPop.hidden = false; void bridge.send({ type: 'models' }) } },
  { cmd: '/effort', desc: 'Cycle reasoning effort (next)', run: () => { void bridge.send({ type: 'effort', step: 1 }) } },
  { cmd: '/memory', desc: 'Inspect memory (or compact / dream / log)', run: (arg) => {
    const a = arg.trim().toLowerCase()
    openDrawerTab('memory')
    if (a === 'compact' || a === 'dream' || a === 'log') void bridge.send({ type: 'memory', action: a })
    else void bridge.send({ type: 'memory' })
  } },
  { cmd: '/dream', desc: 'Consolidate daily notes into MEMORY.md', run: () => { openDrawerTab('memory'); void bridge.send({ type: 'memory', action: 'dream' }) } },
  { cmd: '/recall', desc: 'Search past conversations', run: (arg) => {
    if (arg === '') { openDrawerTab('memory'); recallQuery.focus(); return }
    openDrawerTab('memory')
    recallQuery.value = arg
    void bridge.send({ type: 'recall', query: arg })
  } },
  { cmd: '/remember', desc: 'Save a durable fact to MEMORY.md', run: (arg) => {
    if (arg === '') { openDrawerTab('memory'); rememberFact.focus(); return }
    void bridge.send({ type: 'remember', fact: arg })
  } },
  { cmd: '/forget', desc: 'Remove a remembered fact', run: (arg) => { if (arg !== '') void bridge.send({ type: 'forget', query: arg }) } },
  { cmd: '/watches', desc: 'Show configured watches', run: () => { openDrawerTab('memory'); void bridge.send({ type: 'watches' }) } },
  { cmd: '/status', desc: 'Show gateway & model status', run: () => { void bridge.send({ type: 'status' }) } },
  { cmd: '/stats', desc: 'Show token & cost statistics', run: () => { void bridge.send({ type: 'stats' }) } },
  { cmd: '/usage', desc: 'Show session token usage', run: () => { void bridge.send({ type: 'usage' }) } },
  { cmd: '/rename', desc: 'Rename current conversation', run: (arg) => { if (arg !== '') void bridge.send({ type: 'rename', title: arg }) } },
  { cmd: '/pin', desc: 'Pin or unpin current conversation', run: () => { void bridge.send({ type: 'pin' }) } },
  { cmd: '/agents', desc: 'Show subagents, jobs & Prefix-Cache X-Ray', run: () => openDrawerTab('agents') },
  { cmd: '/help', desc: 'List available desktop commands', run: () => {
    notice(SLASH_COMMANDS.map((c) => `${c.cmd.padEnd(11)} ${c.desc}`).join('\n'), 'info', 'Desktop Commands')
  } },
]

function dispatchSlash(text: string): boolean {
  if (!text.startsWith('/')) return false
  const [rawCmd, ...rest] = text.split(/\s+/)
  const cmd = rawCmd.toLowerCase()
  const arg = rest.join(' ').trim()
  const found = SLASH_COMMANDS.find((c) => c.cmd === cmd)
  if (found !== undefined) {
    found.run(arg)
    return true
  }
  notice(`Unknown command "${rawCmd}". Type /help or press ⌘K to see available commands.`, 'error')
  return true
}

function updateSlashMenu(): void {
  const val = input.value.trimStart()
  if (!val.startsWith('/') || val.includes('\n') || val.includes(' ')) {
    slashMenu.hidden = true
    return
  }
  const needle = val.toLowerCase()
  const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(needle))
  if (matches.length === 0) { slashMenu.hidden = true; return }
  slashMenu.replaceChildren()
  for (const [i, item] of matches.entries()) {
    const btn = el('button', `slash-item${i === 0 ? ' on' : ''}`)
    btn.type = 'button'
    btn.append(el('code', undefined, item.cmd), el('span', undefined, item.desc))
    btn.addEventListener('click', () => {
      slashMenu.hidden = true
      input.value = ''
      grow()
      composing(false)
      item.run('')
      input.focus()
    })
    slashMenu.appendChild(btn)
  }
  slashMenu.hidden = false
}

function openPalette(): void {
  paletteBackdrop.hidden = false
  paletteInput.value = ''
  renderPalette('')
  paletteInput.focus()
}
function closePalette(): void {
  paletteBackdrop.hidden = true
  input.focus()
}
function renderPalette(q: string): void {
  const needle = q.trim().toLowerCase()
  const matches = SLASH_COMMANDS.filter((c) => needle === '' || c.cmd.includes(needle) || c.desc.toLowerCase().includes(needle))
  paletteList.replaceChildren()
  for (const [i, item] of matches.entries()) {
    const btn = el('button', `slash-item${i === 0 ? ' on' : ''}`)
    btn.type = 'button'
    btn.append(el('code', undefined, item.cmd), el('span', undefined, item.desc))
    btn.addEventListener('click', () => { closePalette(); item.run('') })
    paletteList.appendChild(btn)
  }
}
cmdBtn.addEventListener('click', openPalette)
paletteBackdrop.addEventListener('click', (e) => { if (e.target === paletteBackdrop) closePalette() })
paletteInput.addEventListener('input', () => renderPalette(paletteInput.value))
paletteInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closePalette() }
  else if (e.key === 'Enter') {
    e.preventDefault()
    paletteList.querySelector<HTMLButtonElement>('.slash-item')?.click()
  }
})

// ---------------------------------------------------------------- gateway frames

let conversation: string | null = null
let resuming = false
let historyWanted = false
let sent = 0
const sentTag = Math.random().toString(36).slice(2, 8)

function startFreshConversation(): void {
  resuming = false
  historyWanted = false
  streamedQueue.length = 0
  cut = null
  bridge.newConversation()
}

function onFrame(frame: ServerFrame): void {
  switch (frame.type) {
    case 'ready': {
      const changed = conversation !== null && conversation !== frame.conversation
      if (changed) {
        log.replaceChildren()
        live = null
        streamedQueue.length = 0
        cut = null
        answeredHere.clear()
      }
      conversation = frame.conversation
      try { localStorage.setItem(CONVERSATION_KEY, frame.conversation) } catch { /* not kept */ }
      modelButton.textContent = frame.effort != null && frame.effort !== '' ? `${frame.model} · ${frame.effort}` : frame.model
      modelButton.title = `conversation ${frame.conversation}`
      if (resuming) { historyWanted = true; void bridge.send({ type: 'history' }) }
      resuming = false
      if (!drawer.hidden && drawerTab === 'chats') void bridge.send({ type: 'sessions' })
      break
    }
    case 'history': {
      if (!historyWanted) break
      historyWanted = false
      // Deduplicate against missed `kept` posts already flushed before history arrived.
      const existingTexts = new Set<string>()
      for (const n of log.querySelectorAll<HTMLElement>('.msg.bot .md, .msg.user')) {
        const t = n.textContent?.trim()
        if (t) existingTexts.add(t)
      }
      const earlier = document.createDocumentFragment()
      for (const item of frame.items) {
        if (item.role === 'assistant' && existingTexts.has(item.text.trim())) continue
        if (item.role === 'user') earlier.appendChild(el('div', 'msg user', item.text))
        else { const host = el('div', 'msg bot her'); markdown(host.appendChild(el('div', 'md')), item.text); earlier.appendChild(host) }
      }
      log.prepend(earlier)
      userScrolledUp = false
      log.scrollTop = log.scrollHeight
      showLatest()
      break
    }
    case 'typing':
      break
    case 'stream':
      onStream(frame)
      // Avoid redundant presence/DOM churn for ignored thinking tokens once responding.
      if (frame.kind === 'thinking' && phaseOf(presence) === 'responding') return
      break
    case 'post':
      onPost(frame, !frame.answer && presence.pending !== null && frame.replace === null && frame.buttons.length === 0)
      if (!frame.answer && frame.buttons.length === 0) {
        const firstLine = frame.text.split('\n').find((l) => l.trim() !== '') ?? ''
        if (firstLine !== '') lastTrouble = firstLine.slice(0, 140)
      }
      break
    case 'remove':
      byTs(frame.ts)?.remove()
      break
    case 'withdrawn':
      for (const id of frame.ids) log.querySelector<HTMLElement>(`.msg.user[data-id="${CSS.escape(id)}"]`)?.classList.add('withdrawn')
      if (frame.stop === true && presence.busy > 0 && presence.turn !== null) markStopped()
      break
    case 'info':
      if (!drawer.hidden && drawerTab === 'memory' && /memory|dream|recall|watch|remember|forget/i.test(frame.title)) {
        memOut.textContent = `${frame.title}\n\n${frame.body}`
      } else {
        notice(frame.body, frame.kind === 'error' ? 'error' : 'info', frame.title)
      }
      if (frame.kind === 'error') lastTrouble = frame.title
      break
    case 'sessions':
      renderSessions(frame.items)
      return
    case 'models':
      renderModelPopover(frame.current, frame.items)
      return
    case 'panel':
      renderPanel(frame.agents, frame.jobs, frame.usage)
      return
    case 'question':
      onQuestion(frame.id, frame.questions)
      break
    case 'question.close':
      closeQuestion(frame.id)
      break
    case 'model':
      modelButton.textContent = frame.current.effort != null && frame.current.effort !== '' ? `${frame.current.model} · ${frame.current.effort}` : frame.current.model
      if (!modelPop.hidden) renderModelPopover(frame.current, cachedModels)
      return
    case 'error':
      if (frame.hello === true) {
        try { localStorage.removeItem(CONVERSATION_KEY) } catch { /* nothing kept */ }
        resuming = false
        historyWanted = false
        bridge.newConversation()
        notice(`The earlier conversation could not be picked up (${frame.message}). This is a new one.`)
        return
      }
      lastTrouble = frame.message
      notice(`gateway: ${frame.message}`, 'error')
      break
    default:
      return
  }
  const finished = presence.finished
  dispatch({ type: 'frame', frame })
  if (presence.finished !== finished) {
    endLive()
    cut = null
    if (presence.busy === 0) for (const host of log.querySelectorAll<HTMLElement>('.approval:not(.decided)')) settle(host, 'closed', 'No longer waiting')
    showWorking()
  }
}

function onLink(status: LinkStatus): void {
  linkDetail = status.detail ?? ''
  linkLabel.dataset.state = status.state
  linkLabel.textContent = status.state === 'connected' ? 'connected' : status.state === 'connecting' ? 'connecting…' : 'not connected'
  linkLabel.title = linkLabel.textContent
  const wrong = status.state !== 'connected' && linkDetail !== ''
  banner.hidden = !wrong
  banner.textContent = wrong ? `Not connected to the gateway: ${linkDetail}` : ''
  if (status.state !== 'connected') {
    endLive()
    cut = streamedQueue.length > 0 ? streamedQueue[streamedQueue.length - 1] : null
  }
  dispatch({ type: 'link', state: status.state })
}

// ---------------------------------------------------------------- writing, sending & keyboard shortcuts

let composeTimer = 0
function composing(active: boolean): void {
  window.clearTimeout(composeTimer)
  if (active) composeTimer = window.setTimeout(() => composing(false), 1800)
  if (presence.composing !== active) dispatch({ type: 'compose', active })
}

function grow(): void {
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight + 2, 140)}px`
  sendButton.disabled = input.value.trim() === '' && pendingAttachments.length === 0
  composer.classList.toggle('hinting', input.value !== '' && sent < 3)
  updateSlashMenu()
}

let sending = false

async function submit(): Promise<void> {
  const typed = input.value
  const text = typed.trim()
  if ((text === '' && pendingAttachments.length === 0) || sending) return
  slashMenu.hidden = true
  if (pendingAttachments.length === 0 && dispatchSlash(text)) {
    input.value = ''
    grow()
    composing(false)
    return
  }
  const id = `d-${sentTag}-${++sent}`
  const attachments = pendingAttachments.length > 0 ? pendingAttachments.splice(0) : undefined
  if (attachments !== undefined) renderAttachments()
  sending = true
  let why: string | null
  try {
    why = await bridge.send({ type: 'message', text, id, ...(attachments !== undefined ? { attachments } : {}) })
  } finally {
    sending = false
  }
  if (why !== null) {
    if (attachments !== undefined) { pendingAttachments.push(...attachments); renderAttachments() }
    notice(why, 'error')
    return
  }
  const shownText = attachments !== undefined
    ? `${text}${text !== '' ? '\n' : ''}[attached: ${attachments.map((a) => a.name).join(', ')}]`
    : text
  const mine = el('div', 'msg user', shownText)
  mine.dataset.id = id
  userScrolledUp = false
  append(mine)
  log.scrollTop = log.scrollHeight
  if (input.value.startsWith(typed)) input.value = input.value.slice(typed.length).trimStart()
  grow()
  composing(input.value.trim() !== '')
}

input.addEventListener('input', () => { grow(); composing(input.value.trim() !== '') })
input.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !slashMenu.hidden) { e.preventDefault(); slashMenu.hidden = true; return }
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  void submit()
})
composer.addEventListener('submit', (e) => { e.preventDefault(); void submit() })
for (const starter of document.querySelectorAll<HTMLButtonElement>('.starter')) {
  starter.addEventListener('click', () => {
    input.value = starter.textContent?.trim() ?? ''
    grow()
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    composing(true)
  })
}
sendButton.addEventListener('click', () => input.focus())
stopButton.addEventListener('click', async () => {
  if (stopButton.disabled) return
  stopButton.disabled = true
  try {
    const why = await bridge.send({ type: 'cancel' })
    if (why !== null) { notice(why, 'error'); return }
    dispatch({ type: 'cancel' })
  } finally {
    stopButton.disabled = false
  }
})
$('fresh').addEventListener('click', startFreshConversation)

// Global power-user shortcuts: Cmd+K command palette, Cmd+B Control Plane sidebar, Cmd+N new chat, Esc stop/close.
window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey
  if (mod && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    if (paletteBackdrop.hidden) openPalette(); else closePalette()
  } else if (mod && e.key.toLowerCase() === 'b') {
    e.preventDefault()
    toggleDrawer()
  } else if (mod && e.key.toLowerCase() === 'n') {
    e.preventDefault()
    startFreshConversation()
  } else if (e.key === 'Escape') {
    if (!paletteBackdrop.hidden) { closePalette(); return }
    if (!modelPop.hidden) { modelPop.hidden = true; return }
    if (presence.busy > 0 && !stopButton.hidden) stopButton.click()
  }
})

// ---------------------------------------------------------------- start

bridge.onFrame(onFrame)
bridge.onLink(onLink)
applyPrefs()
showPresence()
let saved: string | null = null
try { saved = localStorage.getItem(CONVERSATION_KEY) } catch { /* a new conversation */ }
resuming = saved !== null
bridge.start(saved)
input.focus()
