/**
 * What crosses between the window and the main process. The window never touches the socket: it hands
 * the main process one of a few frames, and is handed what the gateway said.
 */
import type { ClientFrame, ServerFrame } from '../../tui/protocol.ts'

export const CHANNEL = {
  start: 'deepbot:start',
  send: 'deepbot:send',
  fresh: 'deepbot:new',
  switch: 'deepbot:switch',
  open: 'deepbot:open',
  notify: 'deepbot:notify',
  frame: 'deepbot:frame',
  link: 'deepbot:link',
} as const

/** The frames this window may send (all interactive gateway frames except raw hello). */
export type Outgoing = Exclude<ClientFrame, { type: 'hello' }>

export interface LinkStatus {
  state: 'connecting' | 'connected' | 'disconnected'
  /** Why, in words: no gateway found, refused, when the next attempt is. */
  detail?: string
}

export interface Bridge {
  /** Connect, to a conversation to pick up again or (null) a new one. */
  start(conversation: string | null): void
  /** Resolves to null when the frame went out, or to why it did not. */
  send(frame: Outgoing): Promise<string | null>
  newConversation(): void
  switchConversation(conversation: string | null): void
  openExternal(url: string): void
  notify(title: string, body: string): void
  onFrame(listener: (frame: ServerFrame) => void): () => void
  onLink(listener: (status: LinkStatus) => void): () => void
}
