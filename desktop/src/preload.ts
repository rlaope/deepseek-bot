/** The window's only way out: a handful of calls, no Node and no socket. */
import { contextBridge, ipcRenderer } from 'electron'
import { CHANNEL, type Bridge } from './ipc.ts'

const bridge: Bridge = {
  start: (conversation) => ipcRenderer.send(CHANNEL.start, conversation),
  send: (frame) => ipcRenderer.invoke(CHANNEL.send, frame),
  newConversation: () => ipcRenderer.send(CHANNEL.fresh),
  openExternal: (url) => ipcRenderer.send(CHANNEL.open, url),
  onFrame: (listener) => { ipcRenderer.on(CHANNEL.frame, (_event, frame) => listener(frame)) },
  onLink: (listener) => { ipcRenderer.on(CHANNEL.link, (_event, status) => listener(status)) },
}

contextBridge.exposeInMainWorld('deepbot', bridge)
