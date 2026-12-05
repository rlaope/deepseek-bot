/** The window's only way out: a handful of calls, no Node and no socket. */
import { contextBridge, ipcRenderer } from 'electron'
import { CHANNEL, type Bridge } from './ipc.ts'

const bridge: Bridge = {
  start: (conversation) => ipcRenderer.send(CHANNEL.start, conversation),
  send: (frame) => ipcRenderer.invoke(CHANNEL.send, frame),
  newConversation: () => ipcRenderer.send(CHANNEL.fresh),
  switchConversation: (conversation) => ipcRenderer.send(CHANNEL.switch, conversation),
  openExternal: (url) => ipcRenderer.send(CHANNEL.open, url),
  notify: (title, body) => ipcRenderer.send(CHANNEL.notify, title, body),
  onFrame: (listener) => {
    const wrapped = (_event: unknown, frame: Parameters<typeof listener>[0]) => listener(frame)
    ipcRenderer.on(CHANNEL.frame, wrapped)
    return () => ipcRenderer.removeListener(CHANNEL.frame, wrapped)
  },
  onLink: (listener) => {
    const wrapped = (_event: unknown, status: Parameters<typeof listener>[0]) => listener(status)
    ipcRenderer.on(CHANNEL.link, wrapped)
    return () => ipcRenderer.removeListener(CHANNEL.link, wrapped)
  },
}

contextBridge.exposeInMainWorld('deepbot', bridge)
