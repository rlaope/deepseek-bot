/**
 * What the window may do. It asks for no camera, microphone, location or notification, and is given none.
 * One thing is given, to this window's own page only: writing plain text to the clipboard, for a code
 * block's Copy button. Electron consults this for permission requests and for permission checks alike.
 */
export function allowed(ask: { permission: string; ownWindow: boolean; requestingUrl: string | undefined; pageUrl: string }): boolean {
  return ask.permission === 'clipboard-sanitized-write' && ask.ownWindow && ask.requestingUrl === ask.pageUrl
}
