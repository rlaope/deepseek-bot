/**
 * Inbound message debouncing / coalescing for rapid multi-message bursts.
 *
 * In chat apps (Slack, Discord, Telegram), people often split one thought across
 * 2-4 consecutive short messages. Holding mergeable text messages from the same
 * sender in the same conversation for a short quiet window (`windowMs`) batches
 * them into a single agent turn — cutting redundant LLM calls and replies while
 * immediately flushing commands, approvals, attachments, or sender changes.
 */

export interface DebouncerOptions<T> {
  /** Quiet window in ms before flushing a buffered burst. `0` disables debouncing. */
  windowMs: number
  /** Maximum total wait in ms from the first buffered message before forcing a flush (default `windowMs * 4`). */
  maxWaitMs?: number
  /** Maximum number of messages merged into one batch (default 10). */
  maxMerged?: number
  /** Upper bound on simultaneously buffered conversations (default 500). */
  maxPendingKeys?: number
  /** Return false for messages that must flush immediately (attachments, commands, approvals, quiet chatter). */
  canMerge: (item: T) => boolean
  /** Sender identity within a conversation key; a different sender flushes the previous batch first. */
  senderOf: (item: T) => string
  /** Combine 1+ consecutive messages from the same sender into one message. */
  merge: (items: T[]) => T
  /** Deliver the final (possibly merged) message downstream. */
  onFlush: (item: T) => void
}

interface Batch<T> {
  sender: string
  items: T[]
  firstAt: number
  timer: ReturnType<typeof setTimeout>
}

export function createInboundDebouncer<T>(options: DebouncerOptions<T>) {
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0 ? Math.floor(options.windowMs) : 0
  const rawMaxWait = options.maxWaitMs ?? windowMs * 4
  const maxWaitMs = Number.isFinite(rawMaxWait) ? Math.max(windowMs, Math.floor(rawMaxWait)) : windowMs * 4
  const rawMaxMerged = options.maxMerged ?? 10
  const maxMerged = Number.isFinite(rawMaxMerged) ? Math.max(1, Math.floor(rawMaxMerged)) : 10
  const rawMaxPending = options.maxPendingKeys ?? 500
  const maxPendingKeys = Number.isFinite(rawMaxPending) ? Math.max(1, Math.floor(rawMaxPending)) : 500
  const pending = new Map<string, Batch<T>>()
  let closed = false

  function flushKey(key: string): void {
    const batch = pending.get(key)
    if (batch === undefined) return
    pending.delete(key)
    clearTimeout(batch.timer)
    if (closed || batch.items.length === 0) return
    const merged = batch.items.length === 1 ? batch.items[0] : options.merge(batch.items)
    options.onFlush(merged)
  }

  function push(key: string, item: T): void {
    if (closed) return
    if (windowMs <= 0 || !options.canMerge(item)) {
      flushKey(key)
      options.onFlush(item)
      return
    }
    const sender = options.senderOf(item)
    const existing = pending.get(key)
    if (existing !== undefined && existing.sender !== sender) {
      flushKey(key)
    }
    const current = pending.get(key)
    if (current !== undefined) {
      current.items.push(item)
      clearTimeout(current.timer)
      const elapsed = Date.now() - current.firstAt
      if (current.items.length >= maxMerged || elapsed >= maxWaitMs) {
        flushKey(key)
        return
      }
      const remaining = Math.min(windowMs, Math.max(1, maxWaitMs - elapsed))
      current.timer = setTimeout(() => flushKey(key), remaining)
      current.timer.unref?.()
      return
    }
    if (pending.size >= maxPendingKeys) {
      const oldest = pending.keys().next().value
      if (oldest !== undefined) flushKey(oldest)
    }
    const firstAt = Date.now()
    const timer = setTimeout(() => flushKey(key), windowMs)
    timer.unref?.()
    pending.set(key, { sender, items: [item], firstAt, timer })
  }

  function flushAll(): void {
    for (const key of [...pending.keys()]) flushKey(key)
  }

  function close(): void {
    closed = true
    for (const batch of pending.values()) clearTimeout(batch.timer)
    pending.clear()
  }

  return {
    push,
    flushKey,
    flushAll,
    close,
    size: () => pending.size,
  }
}
