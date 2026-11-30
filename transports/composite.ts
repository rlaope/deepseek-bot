/**
 * Several transports as one: serves any combination of Slack, Telegram, Discord and the terminal (`local`)
 * under one policy, one queue, and one state file.
 *
 * Routing order for `forTarget(target)`:
 *   1. A part whose `claims(target)` returns true (e.g. `local` claims `tui`).
 *   2. The part that last delivered an inbound message or button press for `target.channel`,
 *      or the persisted platform owner supplied by `ownerFor(channel)` across restarts.
 *   3. A part whose `platformName` matches an explicit `<platform>/` channel prefix.
 *   4. The primary (first non-claiming) part, preserving single-messenger fallback behavior.
 */
import type { ActionEvent, InboundMessage, Target } from '../types/transport.js'

interface Part {
  platformName?: string
  connect(handlers: unknown): Promise<void>
  post(target: Target, text: string, options?: unknown): Promise<unknown>
  fetchHistory(target: Target, options: unknown): Promise<unknown>
  fetchAttachments(message: InboundMessage, stamp: string): Promise<unknown>
  identity(): Promise<{ name: string; id: string; team?: string }>
  close(): Promise<boolean>
  claims?(target: Target): boolean
  ready?(): boolean
  hasSocket?(): boolean
  supportsButtons?: boolean
  [key: string]: any
}

export interface CompositeOptions {
  /** Persisted platform name for a channel (from state), used after a restart before new messages arrive. */
  ownerFor?: (channel: string) => string | undefined
  /** Called whenever a part receives traffic for a channel so the core can persist channel -> platform. */
  onRoute?: (channel: string, platformName: string) => void
}

export function createCompositeTransport(parts: Part[], options: CompositeOptions = {}) {
  if (parts.length === 0) throw new Error('a composite transport needs at least one part')
  const primary = parts.find((p) => typeof p.claims !== 'function') ?? parts[0]
  const connected = new Set<Part>()
  /** Learned channel -> part ownership for multi-messenger deployments (bounded LRU). */
  const MAX_OWNERS = 2000
  const owners = new Map<string, Part>()
  function rememberOwner(channel: string, part: Part): void {
    owners.delete(channel)
    owners.set(channel, part)
    if (owners.size > MAX_OWNERS) owners.delete(owners.keys().next().value!)
  }
  const byName = new Map<string, Part>()
  for (const part of parts) {
    if (typeof part.platformName === 'string' && part.platformName !== '') byName.set(part.platformName, part)
  }
  /** The primary failed to say who it is, and another part answered for it. */
  let primaryUnverified = false

  function forTarget(target: Target | null | undefined): Part {
    if (target != null) {
      for (const p of parts) if (typeof p.claims === 'function' && p.claims(target)) return p
      const learned = owners.get(target.channel)
      if (learned !== undefined) return learned
      const savedName = options.ownerFor?.(target.channel)
      if (savedName !== undefined) {
        const saved = byName.get(savedName)
        if (saved !== undefined) return saved
      }
      const slash = target.channel.indexOf('/')
      if (slash > 0) {
        const named = byName.get(target.channel.slice(0, slash))
        if (named !== undefined) return named
      }
    }
    return primary
  }

  return {
    forTarget,
    get supportsButtons() { return primary.supportsButtons === true },
    async identity() {
      try {
        const me = await primary.identity()
        primaryUnverified = false
        return me
      } catch (e) {
        for (const part of parts) {
          if (part === primary) continue
          try { const me = await part.identity(); primaryUnverified = true; return me } catch { /* try the next */ }
        }
        throw e
      }
    },

    /** Whether the part that owns a conversation is currently connected and ready. */
    connectedFor: (target: Target) => {
      const part = forTarget(target)
      return connected.has(part) && (typeof part.ready === 'function' ? part.ready() : true)
    },

    /** Per-part live connection snapshot for health diagnostics. */
    platformStatuses: () => Object.fromEntries(parts.map((p, i) => [
      p.platformName ?? `part-${i}`,
      connected.has(p) && (typeof p.ready === 'function' ? p.ready() : true),
    ])),

    /**
     * Connect every part not yet connected — claiming (`local`) parts first so the terminal works
     * even while a messenger fails to authenticate. Wraps inbound callbacks per part so channel
     * ownership is learned automatically across multiple messengers.
     */
    async connect(handlers: any) {
      const order = [...parts.filter((p) => typeof p.claims === 'function'), ...parts.filter((p) => typeof p.claims !== 'function')]
      let failure: unknown = null
      for (const part of order) {
        if (connected.has(part)) continue
        try {
          if (part === primary && primaryUnverified) { await primary.identity(); primaryUnverified = false }
          const wrapped = handlers && typeof handlers === 'object' ? {
            ...handlers,
            onMessage: (message: InboundMessage) => {
              if (message?.target?.channel) {
                rememberOwner(message.target.channel, part)
                if (typeof part.platformName === 'string' && message.addressed) options.onRoute?.(message.target.channel, part.platformName)
              }
              handlers.onMessage?.(message)
            },
            ...(typeof handlers.onAction === 'function' ? {
              onAction: (action: ActionEvent) => {
                if (action?.target?.channel) {
                  rememberOwner(action.target.channel, part)
                  if (typeof part.platformName === 'string') options.onRoute?.(action.target.channel, part.platformName)
                }
                handlers.onAction(action)
              },
            } : {}),
          } : handlers
          await part.connect(wrapped)
          connected.add(part)
        } catch (e) { failure ??= e }
      }
      if (failure !== null) throw failure
    },

    post: (target: Target, text: string, postOptions?: unknown) => forTarget(target).post(target, text, postOptions),
    fetchHistory: (target: Target, histOptions: unknown) => forTarget(target).fetchHistory(target, histOptions),
    fetchAttachments: (message: InboundMessage, stamp: string) => forTarget(message.target).fetchAttachments(message, stamp),

    /** Whether at least one non-claiming platform (or the primary) is ready to send. */
    ready: () => parts.some((p) => typeof p.claims !== 'function' && (typeof p.ready === 'function' ? p.ready() : true))
      || (typeof primary.ready === 'function' ? primary.ready() : true),
    hasSocket: () => parts.some((p) => typeof p.hasSocket === 'function' && p.hasSocket()),
    authenticate: () => primary.authenticate?.(),
    historyRaw: (...args: unknown[]) => primary.historyRaw?.(...args),

    async close() {
      const closed = await Promise.all(parts.map((p) => p.close().catch(() => false)))
      connected.clear()
      owners.clear()
      return closed.some((c) => c === true)
    },
  }
}
