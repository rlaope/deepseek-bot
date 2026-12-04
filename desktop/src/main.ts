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
import { app, BrowserWindow, ipcMain, session, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Connection, discover, tooLarge } from '../../tui/client.ts'
import { NAME, type ClientFrame } from '../../tui/protocol.ts'
import { t } from '../../tui/strings.ts'
import { CHANNEL, type LinkStatus } from './ipc.ts'
import { allowed } from './permission.ts'

const explicitSocket = app.commandLine.getSwitchValue('socket') || undefined
const gatewayName = app.commandLine.getSwitchValue('gateway') || undefined

let win: BrowserWindow | null = null
let connection: Connection | null = null

/** A frame from the window, checked: only the few kinds it is offered, each in its shape. */
function outgoing(raw: unknown): ClientFrame | null {
  if (raw === null || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  switch (f.type) {
    case 'message':
      if (typeof f.text !== 'string' || f.text.trim() === '') return null
      return { type: 'message', text: f.text, ...(typeof f.id === 'string' ? { id: f.id } : {}) }
    case 'cancel': return { type: 'cancel' }
    case 'history': return { type: 'history' }
    case 'action': return typeof f.id === 'string' ? { type: 'action', id: f.id } : null
    case 'answer':
      if (typeof f.id !== 'string' || !(f.answers === null || Array.isArray(f.answers))) return null
      return { type: 'answer', id: f.id, answers: f.answers as Extract<ClientFrame, { type: 'answer' }>['answers'] }
    default: return null
  }
}

function connect(conversation: string | null): void {
  connection?.close()
  // Why no socket was found, kept for the screen: the connection itself only knows that the try failed.
  let notFound: string | undefined
  const socketPath = explicitSocket ?? (() => {
    try {
      const found = discover(gatewayName)
      if ('error' in found) { notFound = found.error; return null }
      notFound = undefined
      return found.socket
    } catch (e) {
      notFound = String((e as Error)?.message ?? e)
      return null
    }
  })
  const mine = new Connection({
    socketPath,
    ...(conversation !== null ? { conversation, resume: true } : {}),
    onFrame: (frame) => { if (connection === mine) win?.webContents.send(CHANNEL.frame, frame) },
    onState: (state, detail) => {
      if (connection !== mine) return
      const words = [notFound, detail].filter((x) => x !== undefined && x !== '').join(' · ')
      const status: LinkStatus = { state, ...(words !== '' ? { detail: words } : {}) }
      win?.webContents.send(CHANNEL.link, status)
    },
  })
  connection = mine
  mine.start()
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 560,
    minHeight: 440,
    show: false,
    title: 'deepseek-bot',
    backgroundColor: '#f4f7fc',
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

const fromWindow = (event: { sender: unknown }) => win !== null && event.sender === win.webContents

ipcMain.on(CHANNEL.start, (event, conversation: unknown) => {
  if (!fromWindow(event)) return
  connect(typeof conversation === 'string' && NAME.test(conversation) ? conversation : null)
})

ipcMain.on(CHANNEL.fresh, (event) => {
  if (!fromWindow(event)) return
  connection?.switchTo(null)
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
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') void shell.openExternal(parsed.href)
})

app.whenReady().then(() => {
  // The rule is in permission.ts. Electron allows a permission check by default, so both handlers are set.
  const pageUrl = pathToFileURL(join(__dirname, 'renderer', 'index.html')).href
  const own = (contents: unknown) => win !== null && contents === win.webContents
  session.defaultSession.setPermissionRequestHandler((contents, permission, done, details) => {
    done(allowed({ permission, ownWindow: own(contents), requestingUrl: details.requestingUrl, pageUrl }))
  })
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    allowed({ permission, ownWindow: own(contents), requestingUrl: details.requestingUrl, pageUrl }))
  createWindow()
})
app.on('window-all-closed', () => app.quit())
