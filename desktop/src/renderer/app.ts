/**
 * The window: a conversation on the left, the companion on the right. The conversation is the gateway's;
 * this only shows its frames and sends the person's messages. The companion is told the phase worked out
 * in `presence.ts` and nothing else, and the chat works the same when she is hidden or cannot start.
 */
import type { ActionButton, QuestionAnswer, QuestionItem } from '../../../types/transport.ts'
import type { ServerFrame } from '../../../tui/protocol.ts'
import type { Bridge, LinkStatus } from '../ipc.ts'
import type { CompanionHandle, CompanionPrefs, MountOptions } from './character/index.ts'
import { parseMarkdown, type Block, type Inline } from './markdown.ts'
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
const log = $('log')
const banner = $('banner')
const input = $<HTMLTextAreaElement>('input')
const sendButton = $<HTMLButtonElement>('send')
const stopButton = $<HTMLButtonElement>('stop')
const linkLabel = $('link')
const modelLabel = $('model')
const panel = $('companion')
const caption = $('caption')
const canvas = $<HTMLCanvasElement>('canvas')
const unavailable = $('unavailable')
const composer = $<HTMLFormElement>('composer')
const latest = $<HTMLButtonElement>('latest')

if (/Mac/i.test(navigator.userAgent)) document.body.classList.add('mac')

// ---------------------------------------------------------------- the transcript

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
      a.title = part.href
      a.tabIndex = 0
      a.setAttribute('role', 'link')
      const open = () => bridge.openExternal(part.href)
      a.addEventListener('click', open)
      a.addEventListener('keydown', (e) => { if (e.key === 'Enter') open() })
      inline(a, part.c)
      parent.appendChild(a)
    } else {
      const node = el(part.t === 'strong' ? 'strong' : 'em')
      inline(node, part.c)
      parent.appendChild(node)
    }
  }
}

/** A small line icon in the stylesheet's own drawing (24-unit grid, round stroke). */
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

/** Puts a code block's text on the clipboard (the one permission this window is given), and says so on the button. */
async function copyCode(button: HTMLButtonElement, text: string): Promise<void> {
  const words = button.querySelector('span')!
  let ok = true
  try { await navigator.clipboard.writeText(text) } catch { ok = false }
  button.classList.toggle('done', ok)
  button.replaceChildren(icon(...(ok ? CHECK : COPY)), words)
  words.textContent = ok ? 'Copied' : 'Not copied'
  button.setAttribute('aria-label', ok ? 'Copied' : 'Not copied')
  window.setTimeout(() => {
    button.classList.remove('done')
    button.replaceChildren(icon(...COPY), words)
    words.textContent = 'Copy'
    button.setAttribute('aria-label', 'Copy code')
  }, 1600)
}

/** A fenced block: a head with its language (a table written in pipes says "table") and Copy, then the code. */
function codeBlock(lang: string, text: string): HTMLElement {
  const box = el('div', 'code')
  const head = el('div', 'code-head')
  const table = lang.trim() === '' && text.trim() !== '' && text.split('\n').every((line) => /^\s*\|.*\|\s*$/.test(line))
  head.appendChild(el('span', 'lang', lang.trim().slice(0, 24) || (table ? 'table' : 'code')))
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

function markdown(target: HTMLElement, source: string): void {
  const blocks: Block[] = parseMarkdown(source)
  target.replaceChildren()
  for (const b of blocks) {
    if (b.t === 'p') { const p = el('p'); inline(p, b.c); target.appendChild(p) }
    else if (b.t === 'h') { const h = el(`h${Math.min(6, Math.max(1, b.level))}` as 'h1'); inline(h, b.c); target.appendChild(h) }
    else if (b.t === 'pre') target.appendChild(codeBlock(b.lang, b.v))
    else if (b.t === 'list') {
      const list = el(b.ordered ? 'ol' : 'ul')
      for (const item of b.items) { const li = el('li'); inline(li, item); list.appendChild(li) }
      target.appendChild(list)
    } else if (b.t === 'quote') { const q = el('blockquote'); inline(q, b.c); target.appendChild(q) }
    else target.appendChild(el('hr'))
  }
}

/** Her "working" bubble: kept last in the conversation while a turn works and nothing waits for the person. */
const working = el('div', 'msg her working')
working.setAttribute('aria-hidden', 'true')
working.appendChild(el('div', 'dots')).append(el('i'), el('i'), el('i'))

/** Keep the newest line in view, unless the person has scrolled up to read; then offer the way back. */
function follow(change: () => void): void {
  const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  const before = log.scrollHeight
  change()
  if (pinned) log.scrollTop = log.scrollHeight
  else if (log.scrollHeight > before) latest.classList.add('news')
  showLatest()
}
function append(node: HTMLElement): void {
  follow(() => { if (working.isConnected) log.insertBefore(node, working); else log.appendChild(node) })
}

/** Whether the conversation was at its newest line when last scrolled: a resize keeps it there. */
let atEnd = true
function showLatest(): void {
  const gap = log.scrollHeight - log.scrollTop - log.clientHeight
  atEnd = gap < 60
  latest.hidden = gap <= 160
  if (latest.hidden) latest.classList.remove('news')
}
log.addEventListener('scroll', showLatest, { passive: true })
new ResizeObserver(() => { if (atEnd) log.scrollTop = log.scrollHeight; showLatest() }).observe(log)
latest.addEventListener('click', () => {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  log.scrollTo({ top: log.scrollHeight, behavior: still ? 'auto' : 'smooth' })
})

/** A card of hers in this turn that waits for the person: an open question, or an approval not yet decided. */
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

const byTs = (ts: string) => [...log.querySelectorAll<HTMLElement>('[data-ts]')].find((n) => n.dataset.ts === ts) ?? null

function notice(text: string, kind: 'info' | 'error' = 'info', title?: string): void {
  const card = el('div', `msg card${kind === 'error' ? ' error' : ''}`)
  if (title !== undefined && title !== '') card.appendChild(el('h4', undefined, title))
  card.appendChild(el('pre', 'body', text))
  append(card)
}

/** An approval that was answered here, or that nothing waits on any more: its buttons give way to what was decided. */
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

/** The answer as it is being written: text between tool calls, replaced by the turn's own reply when it comes. */
let live: { host: HTMLElement; segment: { node: HTMLElement; raw: string } | null; tools: Map<string, HTMLElement> } | null = null
/** The last turn's streamed text, kept until its reply is posted: the gateway stops typing first and posts second. */
let streamed: HTMLElement | null = null
/** That text, when it was cut by a lost connection: the turn may go on in the gateway, and its text with it. */
let cut: HTMLElement | null = null
let paint = 0

function liveTurn(): NonNullable<typeof live> {
  if (live === null && cut !== null && cut === streamed) {
    // Back after a drop: the text goes on in the same place, so the answer replaces all of it.
    cut.classList.add('live')
    live = { host: cut, segment: null, tools: new Map() }
    cut = null
  }
  if (live === null) {
    streamed = null
    const host = el('div', 'msg bot her live')
    append(host)
    live = { host, segment: null, tools: new Map() }
  }
  return live
}

/** Draw what has streamed so far now, when the frame it was waiting for may come too late. */
function flush(): void {
  if (paint !== 0) { cancelAnimationFrame(paint); paint = 0 }
  const segment = live?.segment
  if (segment != null) markdown(segment.node, segment.raw)
}

function endLive(): void {
  if (live === null) return
  flush()
  live.host.classList.remove('live')
  if (live.host.childElementCount === 0) live.host.remove()
  // A stopped turn's words stay as they were cut: no later answer takes their place.
  else streamed = live.host.classList.contains('stopped') ? null : live.host
  live = null
}

/** The running turn was stopped: what it wrote stays, marked as cut there; with nothing written, a quiet line says so. */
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
    })
  } else if (frame.kind === 'reset') {
    // The model call is being tried again: what it wrote so far is dropped.
    if (live !== null) { for (const node of live.host.querySelectorAll('.seg')) node.remove(); live.segment = null }
  } else if (frame.kind === 'tool') {
    const turn = liveTurn()
    flush()
    turn.segment = null
    // A chip: the tool's name, what it was called on, and (by its icon, and in words for a screen reader) its state.
    const title = frame.title !== undefined && frame.title !== '' ? frame.title : frame.name
    const what = title === frame.name ? '' : title.startsWith(`${frame.name} `) ? title.slice(frame.name.length + 1) : title
    const chip = el('span', 'tool')
    chip.title = title
    chip.appendChild(el('span', 'name', frame.name))
    if (what !== '') chip.appendChild(el('span', 'what', what))
    chip.appendChild(el('span', 'sr', ', running'))
    if (frame.callId !== undefined) turn.tools.set(frame.callId, chip)
    // Calls one after another share a row, and wrap.
    const last = turn.host.lastElementChild
    const row = last !== null && last.classList.contains('tools') ? last : null
    follow(() => (row ?? turn.host.appendChild(el('div', 'tools'))).appendChild(chip))
  } else if (frame.kind === 'tool.result') {
    const chip = live?.tools.get(frame.callId)
    chip?.classList.add(frame.ok ? 'ok' : 'failed')
    const state = chip?.querySelector('.sr')
    if (state != null) state.textContent = frame.ok ? ', done' : ', failed'
  }
  // `thinking` is the model's reasoning. It is not shown here and the companion does not act it out.
}

function onPost(frame: Extract<ServerFrame, { type: 'post' }>, failed: boolean): void {
  const existing = frame.replace !== null ? byTs(frame.replace) : null
  if (frame.answer) {
    // The reply itself takes the place of what was streamed; the tool calls stay above it.
    endLive()
    if (streamed !== null) {
      for (const node of streamed.querySelectorAll('.seg')) node.remove()
      if (streamed.childElementCount === 0) streamed.remove()
      streamed = null
    }
  }
  const host = existing ?? el('div', `msg bot her${frame.answer ? '' : ' note'}`)
  host.dataset.ts = frame.ts
  if (failed) host.classList.add('failed')
  // A post with buttons asks the person something (an approval): it is a card, with a head that says so.
  if (frame.buttons.length > 0 && !host.classList.contains('approval')) {
    host.classList.add('approval')
    const box = el('div', 'card-box')
    box.appendChild(el('div', 'card-head', 'Needs your approval'))
    const said = host.querySelector(':scope > .md')
    if (said !== null) box.appendChild(said)
    host.appendChild(box)
  }
  const box = host.querySelector<HTMLElement>(':scope > .card-box') ?? host
  const body = box.querySelector<HTMLElement>(':scope > .md') ?? box.insertBefore(el('div', 'md'), box.querySelector(':scope > .decision'))
  follow(() => { markdown(body, frame.text); buttonsOf(box, host, frame.buttons) })
  if (existing === null) append(host)
}

/** What the person answered to a question here, kept until the gateway closes it: then the card shows it. */
const answeredHere = new Map<string, Array<{ question: string; said: string | null }>>()

function onQuestion(id: string, items: QuestionItem[]): void {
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
    // Not sent: the question stays open, with why.
    if (why !== null) {
      for (const control of card.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = false
      notice(why, 'error')
      return
    }
    answeredHere.set(id, items.map((item, n) => {
      const given = answers?.[n]
      const said = given === undefined ? [] : [...given.selected, ...(given.custom !== undefined ? [given.custom] : [])]
      // null: skipped; empty: answered with nothing chosen.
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
}

/** A question closed by the gateway: one answered here shows what was said; any other goes away. */
function closeQuestion(id: string): void {
  const card = log.querySelector<HTMLElement>(`[data-question="${CSS.escape(id)}"]`)
  const said = answeredHere.get(id)
  answeredHere.delete(id)
  if (card === null) return
  if (said === undefined) { card.remove(); return }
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
}

// ---------------------------------------------------------------- presence and the companion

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
let linkDetail = ''
let lastTrouble = ''

function focusOf(phase: Phase): { x: number; y: number } | null {
  const at = (r: DOMRect, x: number, y: number) => ({ x: r.left + r.width * x, y: r.top + r.height * y })
  if (phase === 'composing') return at(input.getBoundingClientRect(), 0.5, 0.5)
  if (phase === 'responding' && live !== null) {
    const r = live.host.getBoundingClientRect()
    return { x: r.left + Math.min(r.width, 320) * 0.6, y: Math.min(r.bottom, log.getBoundingClientRect().bottom) - 12 }
  }
  if (phase === 'thinking' || phase === 'responding') return at(log.getBoundingClientRect(), 0.4, 0.85)
  return null
}

function showPresence(): void {
  const phase = phaseOf(presence)
  panel.dataset.phase = phase
  // Also on the window, so the conversation can show that a turn is working before any words arrive
  // (kept in view like a new line).
  if (app.dataset.phase !== phase) follow(() => { app.dataset.phase = phase })
  const detail = phase === 'offline' || phase === 'connecting' ? linkDetail : phase === 'trouble' ? lastTrouble : ''
  caption.textContent = detail === '' ? PHASE_LABEL[phase] : `${PHASE_LABEL[phase]} — ${detail}`
  stopButton.hidden = presence.busy === 0
  showWorking()
  companion?.setPhase(phase, presence.completed)
}

let settleTimer = 0
function dispatch(event: PresenceEvent): void {
  presence = reduce(presence, event, performance.now())
  showPresence()
  // A finished or failed turn is shown for a while, then she is simply here again.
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
  companion?.setPrefs({ tracking: prefs.tracking, reduced: prefs.reduced })
  companion?.setVisible(prefs.shown)
}

function companionFailed(reason: string): void {
  companion?.dispose()
  companion = null
  canvas.hidden = true
  unavailable.hidden = false
  unavailable.textContent = `The companion could not be shown (${reason}). The conversation works as usual.`
}

/** Her code is a script of its own, loaded after the chat is up: if it fails, only she is missing. */
function loadCompanion(): void {
  const script = document.createElement('script')
  script.src = 'companion.js'
  script.addEventListener('error', () => companionFailed('her files did not load'))
  script.addEventListener('load', () => {
    try {
      if (window.DeepbotCompanion === undefined) throw new Error('her files did not load')
      companion = window.DeepbotCompanion.mount({ canvas, focus: focusOf, onLost: companionFailed })
      applyPrefs()
      showPresence()
    } catch (e) {
      companionFailed(String((e as Error)?.message ?? e))
    }
  })
  document.head.appendChild(script)
}

$('follow').addEventListener('click', () => { prefs.tracking = !prefs.tracking; applyPrefs() })
$('calm').addEventListener('click', () => { prefs.reduced = !prefs.reduced; applyPrefs() })
$('hide').addEventListener('click', () => { prefs.shown = false; applyPrefs() })
$('show').addEventListener('click', () => { prefs.shown = true; applyPrefs() })

// ---------------------------------------------------------------- the gateway's frames

let conversation: string | null = null
let resuming = false
/** A history was asked for and not yet shown. */
let historyWanted = false
let sent = 0
const sentTag = Math.random().toString(36).slice(2, 8)

function onFrame(frame: ServerFrame): void {
  switch (frame.type) {
    case 'ready': {
      const changed = conversation !== null && conversation !== frame.conversation
      if (changed) { log.replaceChildren(); live = null; streamed = null; cut = null; answeredHere.clear() }
      conversation = frame.conversation
      try { localStorage.setItem(CONVERSATION_KEY, frame.conversation) } catch { /* not kept */ }
      modelLabel.textContent = frame.effort != null && frame.effort !== '' ? `${frame.model} · ${frame.effort}` : frame.model
      modelLabel.title = `conversation ${frame.conversation}`
      // A conversation picked up again: ask for what was said, once.
      if (resuming) { historyWanted = true; void bridge.send({ type: 'history' }) }
      resuming = false
      break
    }
    case 'history': {
      if (!historyWanted) break
      historyWanted = false
      // What was said before goes above whatever the gateway has already sent since the hello.
      const earlier = document.createDocumentFragment()
      for (const item of frame.items) {
        if (item.role === 'user') earlier.appendChild(el('div', 'msg user', item.text))
        else { const host = el('div', 'msg bot her'); markdown(host.appendChild(el('div', 'md')), item.text); earlier.appendChild(host) }
      }
      log.prepend(earlier)
      log.scrollTop = log.scrollHeight
      break
    }
    case 'typing':
      break
    case 'stream':
      onStream(frame)
      break
    case 'post':
      // The post that ends a turn without its answer (the rule `presence.ts` reads it by): a failed turn.
      onPost(frame, !frame.answer && presence.pending !== null && frame.replace === null && frame.buttons.length === 0)
      // A turn that ends without its answer leaves the gateway's own words: they are what the panel repeats.
      if (!frame.answer) lastTrouble = frame.text.split('\n')[0].slice(0, 140)
      break
    case 'remove':
      byTs(frame.ts)?.remove()
      break
    case 'withdrawn':
      for (const id of frame.ids) log.querySelector<HTMLElement>(`.msg.user[data-id="${CSS.escape(id)}"]`)?.classList.add('withdrawn')
      // A stop of the turn that runs (not of a message still waiting, nor after the turn has ended).
      if (frame.stop === true && presence.busy > 0 && presence.turn !== null) markStopped()
      break
    case 'info':
      notice(frame.body, frame.kind === 'error' ? 'error' : 'info', frame.title)
      if (frame.kind === 'error') lastTrouble = frame.title
      break
    case 'question':
      onQuestion(frame.id, frame.questions)
      break
    case 'question.close':
      closeQuestion(frame.id)
      break
    case 'model':
      modelLabel.textContent = frame.current.effort != null && frame.current.effort !== '' ? `${frame.current.model} · ${frame.current.effort}` : frame.current.model
      break
    case 'error':
      // The conversation asked for could not be picked up: start a new one instead of waiting on it.
      if (frame.hello === true && conversation === null) {
        try { localStorage.removeItem(CONVERSATION_KEY) } catch { /* nothing kept */ }
        resuming = false
        bridge.newConversation()
        notice(`The earlier conversation could not be picked up (${frame.message}). This is a new one.`)
        return
      }
      lastTrouble = frame.message
      notice(`gateway: ${frame.message}`, 'error')
      break
    default:
      break
  }
  const finished = presence.finished
  dispatch({ type: 'frame', frame })
  // Each turn's streamed text is its own: the next turn's must not go on in the same place.
  if (presence.finished !== finished) {
    endLive()
    cut = null
    // Nothing runs any more: an approval still showing its buttons waits for nothing.
    if (presence.busy === 0) for (const host of log.querySelectorAll<HTMLElement>('.approval:not(.decided)')) settle(host, 'closed', 'No longer waiting')
    showWorking()
  }
}

function onLink(status: LinkStatus): void {
  linkDetail = status.detail ?? ''
  linkLabel.dataset.state = status.state
  linkLabel.textContent = status.state === 'connected' ? 'connected' : status.state === 'connecting' ? 'connecting…' : 'not connected'
  // In a narrow window only the dot is drawn: the words are its tooltip.
  linkLabel.title = linkLabel.textContent
  // What is wrong with the connection is said in words, above the conversation, for as long as it is wrong.
  const wrong = status.state !== 'connected' && linkDetail !== ''
  banner.hidden = !wrong
  banner.textContent = wrong ? `Not connected to the gateway: ${linkDetail}` : ''
  if (status.state !== 'connected') { endLive(); cut = streamed }
  dispatch({ type: 'link', state: status.state })
}

// ---------------------------------------------------------------- writing and sending

let composeTimer = 0
function composing(active: boolean): void {
  window.clearTimeout(composeTimer)
  if (active) composeTimer = window.setTimeout(() => composing(false), 1800)
  if (presence.composing !== active) dispatch({ type: 'compose', active })
}

/** The box grows with what is written, up to a few lines; Send is offered only with something to send. */
function grow(): void {
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight + 2, 140)}px`
  sendButton.disabled = input.value.trim() === ''
  // The keys, said under the box while writing: only until a few messages have gone.
  composer.classList.toggle('hinting', input.value !== '' && sent < 3)
}

/** A message on its way: a second Enter or click meanwhile sends nothing. */
let sending = false

async function submit(): Promise<void> {
  const typed = input.value
  const text = typed.trim()
  if (text === '' || sending) return
  if (text === '/new') {
    input.value = ''
    grow()
    composing(false)
    bridge.newConversation()
    return
  }
  const id = `d-${sentTag}-${++sent}`
  sending = true
  let why: string | null
  try { why = await bridge.send({ type: 'message', text, id }) } finally { sending = false }
  // Not sent: the words stay in the box, and why is said.
  if (why !== null) { notice(why, 'error'); return }
  const mine = el('div', 'msg user', text)
  mine.dataset.id = id
  append(mine)
  log.scrollTop = log.scrollHeight
  // Only what was sent leaves the box: words typed after it while it went stay there.
  if (input.value.startsWith(typed)) input.value = input.value.slice(typed.length).trimStart()
  grow()
  composing(input.value.trim() !== '')
}

input.addEventListener('input', () => { grow(); composing(input.value.trim() !== '') })
input.addEventListener('keydown', (e) => {
  // Enter sends; with shift it is a new line. Enter that only confirms an input method's word is neither.
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  void submit()
})
composer.addEventListener('submit', (e) => { e.preventDefault(); void submit() })
// A way to start, from the greeting: it goes into the box to be edited, not sent.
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
  const why = await bridge.send({ type: 'cancel' })
  if (why !== null) { notice(why, 'error'); return }
  dispatch({ type: 'cancel' })
})
$('fresh').addEventListener('click', () => bridge.newConversation())

// ---------------------------------------------------------------- start

bridge.onFrame(onFrame)
bridge.onLink(onLink)
applyPrefs()
showPresence()
let saved: string | null = null
try { saved = localStorage.getItem(CONVERSATION_KEY) } catch { /* a new conversation */ }
resuming = saved !== null
bridge.start(saved)
loadCompanion()
input.focus()
