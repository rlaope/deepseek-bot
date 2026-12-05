/**
 * deepseek-bot in a window.
 *
 *   electron . [--gateway=<name>] [--socket=<path>]
 *
 * Like `dsh`, this is only a screen: it finds a running gateway whose deepbot row serves `platform:
 * 'local'` and talks to it over the same socket, with the terminal's own connection code. The
 * conversation, its session and its memory stay in the gateway. It reads no credential, writes no
 * profile and starts no gateway: with none running it says so and keeps looking.
 */
import { app, BrowserWindow, ipcMain, nativeTheme, Notification, session, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Connection, discover, tooLarge } from '../../tui/client.ts'
import { NAME, type ClientFrame, type InlineAttachment } from '../../tui/protocol.ts'
import { t } from '../../tui/strings.ts'
import { CHANNEL, type LinkStatus } from './ipc.ts'
import { allowed } from './permission.ts'

const explicitSocket = app.commandLine.getSwitchValue('socket') || undefined
const gatewayName = app.commandLine.getSwitchValue('gateway') || undefined
const customUserData = app.commandLine.hasSwitch('user-data-dir')

let win: BrowserWindow | null = null
let connection: Connection | null = null

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function validateAttachments(raw: unknown): InlineAttachment[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return undefined
  const out: InlineAttachment[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return undefined
    const a = item as Record<string, unknown>
    if (typeof a.name !== 'string' || a.name === '' || a.name.length > 200) return undefined
    if (typeof a.mediaType !== 'string' || !ALLOWED_IMAGE_TYPES.has(a.mediaType)) return undefined
    if (typeof a.base64 !== 'string' || a.base64.length === 0 || a.base64.length > 900_000) return undefined
    out.push({ name: a.name, mediaType: a.mediaType, base64: a.base64 })
  }
  return out
}

/** A frame from the window, strictly validated before forwarding to the local gateway socket. */
function outgoing(raw: unknown): ClientFrame | null {
  if (raw === null || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  switch (f.type) {
    case 'message': {
      const attachments = validateAttachments(f.attachments)
      const text = typeof f.text === 'string' ? f.text : ''
      if (text.trim() === '' && attachments === undefined) return null
      return {
        type: 'message',
        text,
        ...(typeof f.id === 'string' && f.id.length <= 80 ? { id: f.id } : {}),
        ...(attachments !== undefined ? { attachments } : {}),
      }
    }
    case 'cancel': return { type: 'cancel' }
    case 'history': return { type: 'history' }
    case 'usage': return { type: 'usage' }
    case 'stats': return { type: 'stats' }
    case 'watches': return { type: 'watches' }
    case 'status': return { type: 'status' }
    case 'models': return { type: 'models' }
    case 'sessions': return { type: 'sessions', ...(typeof f.query === 'string' ? { query: f.query.slice(0, 120) } : {}) }
    case 'rename': return typeof f.title === 'string' && f.title.trim() !== '' ? { type: 'rename', title: f.title.slice(0, 120) } : null
    case 'pin': return { type: 'pin', ...(typeof f.pinned === 'boolean' ? { pinned: f.pinned } : {}) }
    case 'memory': {
      const action = f.action
      if (action !== undefined && action !== 'compact' && action !== 'dream' && action !== 'log') return null
      const typedAction = action as 'compact' | 'dream' | 'log' | undefined
      return { type: 'memory', ...(typedAction !== undefined ? { action: typedAction } : {}) }
    }
    case 'remember': return typeof f.fact === 'string' && f.fact.trim() !== '' ? { type: 'remember', fact: f.fact.slice(0, 2000) } : null
    case 'recall': return typeof f.query === 'string' && f.query.trim() !== '' ? { type: 'recall', query: f.query.slice(0, 400) } : null
    case 'forget': return typeof f.query === 'string' && f.query.trim() !== '' ? { type: 'forget', query: f.query.slice(0, 400) } : null
    case 'model': {
      const provider = f.provider
      if (provider !== null && typeof provider !== 'string') return null
      if (f.model !== undefined && typeof f.model !== 'string') return null
      if (f.effort !== undefined && f.effort !== null && typeof f.effort !== 'string') return null
      return {
        type: 'model',
        provider: provider as string | null,
        ...(typeof f.model === 'string' ? { model: f.model } : {}),
        ...(f.effort !== undefined ? { effort: f.effort as string | null } : {}),
      }
    }
    case 'effort': return f.step === 1 || f.step === -1 ? { type: 'effort', step: f.step } : null
    case 'withdraw':
      if (!Array.isArray(f.ids) || !f.ids.every((x) => typeof x === 'string')) return null
      return { type: 'withdraw', ids: f.ids }
    case 'view': {
      if (f.kind !== 'main' && f.kind !== 'agent' && f.kind !== 'job') return null
      return {
        type: 'view',
        kind: f.kind,
        ...(typeof f.id === 'string' ? { id: f.id } : {}),
        ...(typeof f.owner === 'string' ? { owner: f.owner } : {}),
      }
    }
    case 'agent.send':
      return typeof f.id === 'string' && typeof f.text === 'string' && f.text.trim() !== '' ? { type: 'agent.send', id: f.id, text: f.text } : null
    case 'agent.interrupt':
      return typeof f.id === 'string' && f.id !== '' ? { type: 'agent.interrupt', id: f.id } : null
    case 'job.kill':
      return typeof f.id === 'string' && typeof f.owner === 'string' ? { type: 'job.kill', id: f.id, owner: f.owner } : null
    case 'action': return typeof f.id === 'string' && f.id.length <= 200 ? { type: 'action', id: f.id } : null
    case 'answer': {
      if (typeof f.id !== 'string' || f.id === '') return null
      if (f.answers === null) return { type: 'answer', id: f.id, answers: null }
      if (!Array.isArray(f.answers)) return null
      const cleaned: NonNullable<Extract<ClientFrame, { type: 'answer' }>['answers']> = []
      for (const item of f.answers) {
        if (item === null || typeof item !== 'object') return null
        const a = item as Record<string, unknown>
        if (typeof a.id !== 'string' || !Array.isArray(a.selected) || !a.selected.every((s) => typeof s === 'string')) return null
        if (a.custom !== undefined && typeof a.custom !== 'string') return null
        cleaned.push({ id: a.id, selected: a.selected as string[], ...(typeof a.custom === 'string' ? { custom: a.custom } : {}) })
      }
      return { type: 'answer', id: f.id, answers: cleaned }
    }
    default: return null
  }
}

function sendToWindow(channel: string, payload: unknown): void {
  if (win !== null && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload)
  }
}

function connect(conversation: string | null): void {
  connection?.close()
  // Why no socket was found, kept for the screen: the connection itself only knows that the try failed.
  let notFound: string | undefined
  const socketPath = explicitSocket ?? (() => {
    notFound = undefined
    try {
      const found = discover(gatewayName)
      if ('error' in found) { notFound = found.error; return null }
      return found.socket
    } catch (e) {
      notFound = String((e as Error)?.message ?? e)
      return null
    }
  })
  const mine = new Connection({
    socketPath,
    ...(conversation !== null ? { conversation, resume: true } : {}),
    onFrame: (frame) => { if (connection === mine) sendToWindow(CHANNEL.frame, frame) },
    onState: (state, detail) => {
      if (connection !== mine) return
      if (state === 'connected') notFound = undefined
      const words = [state === 'connecting' ? undefined : notFound, detail].filter((x) => x !== undefined && x !== '').join(' · ')
      const status: LinkStatus = { state, ...(words !== '' ? { detail: words } : {}) }
      sendToWindow(CHANNEL.link, status)
    },
  })
  connection = mine
  mine.start()
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 620,
    minHeight: 460,
    show: false,
    title: 'deepseek-bot',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0b1228' : '#f4f7fc',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  const contents = win.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  // A check that drives the window must not take the keyboard from whoever is at the machine.
  win.once('ready-to-show', () => { if (process.env.DEEPBOT_DESKTOP_INACTIVE === '1') win?.showInactive(); else win?.show() })
  win.on('closed', () => { win = null; connection?.close(); connection = null })
  void win.loadFile(join(__dirname, 'renderer', 'index.html'))
}

const fromWindow = (event: { sender: unknown }) => win !== null && !win.isDestroyed() && event.sender === win.webContents

ipcMain.on(CHANNEL.start, (event, conversation: unknown) => {
  if (!fromWindow(event)) return
  connect(typeof conversation === 'string' && NAME.test(conversation) ? conversation : null)
})

ipcMain.on(CHANNEL.fresh, (event) => {
  if (!fromWindow(event)) return
  connection?.switchTo(null)
})

ipcMain.on(CHANNEL.switch, (event, conversation: unknown) => {
  if (!fromWindow(event)) return
  if (conversation === null) { connection?.switchTo(null); return }
  if (typeof conversation === 'string' && NAME.test(conversation)) connection?.switchTo(conversation)
})

ipcMain.handle(CHANNEL.send, (event, raw: unknown): string | null => {
  if (!fromWindow(event)) return 'not sent'
  const frame = outgoing(raw)
  if (frame === null) return 'not sent: not a frame this window may send'
  if (connection?.send(frame) === true) return null
  return tooLarge(frame) ?? t().notSent
})

ipcMain.on(CHANNEL.open, (event, url: unknown) => {
  if (!fromWindow(event) || typeof url !== 'string') return
  let parsed: URL
  try { parsed = new URL(url) } catch { return }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') void shell.openExternal(parsed.href).catch(() => {})
})

ipcMain.on(CHANNEL.notify, (event, title: unknown, body: unknown) => {
  if (!fromWindow(event) || typeof title !== 'string' || typeof body !== 'string') return
  if (win?.isFocused() || process.env.DEEPBOT_DESKTOP_INACTIVE === '1') return
  if (!Notification.isSupported()) return
  const note = new Notification({ title: title.slice(0, 80), body: body.slice(0, 200) })
  note.on('click', () => { if (win !== null && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus() } })
  note.show()
})

const gotLock = customUserData ? true : app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win !== null && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    // The rule is in permission.ts. Electron allows a permission check by default, so both handlers are set.
    const pageUrl = pathToFileURL(join(__dirname, 'renderer', 'index.html')).href
    const own = (contents: unknown) => win !== null && !win.isDestroyed() && contents === win.webContents
    session.defaultSession.setPermissionRequestHandler((contents, permission, done, details) => {
      done(allowed({ permission, ownWindow: own(contents), requestingUrl: details.requestingUrl, pageUrl }))
    })
    session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
      allowed({ permission, ownWindow: own(contents), requestingUrl: details.requestingUrl, pageUrl }))
    createWindow()
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' || process.env.DEEPBOT_DESKTOP_INACTIVE === '1') app.quit()
  })
}
