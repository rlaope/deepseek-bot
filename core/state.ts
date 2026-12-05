/**
 * Durable adapter state (`sessions.json`) with atomic writes, retention pruning, and crash-safe dedupe.
 *
 * Every write goes to a sibling temporary file and replaces the target with `renameSync`, so a crash
 * or a full disk (`ENOSPC`) mid-write never leaves a truncated state file behind.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { emptyUsageStore } from '../usage.js'

const sleepSync = (ms: number) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ }
}

/**
 * Write `data` to `filePath` atomically via a temporary file in the same directory.
 * Flushes (`fsyncSync`) before renaming so a sudden power loss or hard kill does not leave a
 * zero-length or truncated file, and cleans up the temporary file if writing or renaming fails.
 */
export function atomicWriteFileSync(filePath: string, data: string, options?: { mode?: number; fsync?: boolean }): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    const fd = openSync(tmp, 'w', options?.mode)
    try {
      const buf = Buffer.from(data, 'utf8')
      let written = 0
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written)
      }
      if (options?.fsync !== false) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    let attempts = 0
    while (true) {
      try {
        renameSync(tmp, filePath)
        break
      } catch (e: any) {
        if (process.platform === 'win32' && (e?.code === 'EPERM' || e?.code === 'EBUSY') && attempts < 3) {
          attempts++
          sleepSync(15 * attempts)
          continue
        }
        throw e
      }
    }
  } catch (e) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort cleanup */ }
    throw e
  }
}

export interface AdapterState {
  sessions: Record<string, string>
  seen: Record<string, number>
  standing: Record<string, string>
  history: Record<string, string>
  touched: Record<string, number>
  tenantOf: Record<string, string | null>
  parentOf: Record<string, string>
  models: Record<string, { provider: string; model: string; reasoningEffort?: string; effort?: string | null; at?: number }>
  routes: Record<string, string>
  muted: Record<string, number>
  /** Persisted channel -> platform name for multi-messenger routing across restarts. */
  platformOf?: Record<string, string>
  /** Timestamp of the newest watch alert folded into each conversation's history delta. */
  watchAlertSeen?: Record<string, number>
  /** User-assigned conversation titles (`/rename`), keyed by conversation key. */
  titles?: Record<string, string>
  /** Pinned conversations (`/pin`), keyed by conversation key -> pinned timestamp. */
  pinned?: Record<string, number>
  usage: ReturnType<typeof emptyUsageStore>
  inflight?: Record<string, any>
  restartLost?: Record<string, any>
  /** Active background jobs kept across turns, so a crash/restart can report lost background jobs. */
  backgroundJobs?: Record<string, { key: string; target: { channel: string; threadTs: string | null }; labels: string[]; since: number }>
  restartLostJobs?: Record<string, { key: string; target: { channel: string; threadTs: string | null }; labels: string[]; since: number }>
}

export function emptyState(): AdapterState {
  return {
    sessions: {},
    seen: {},
    standing: {},
    history: {},
    touched: {},
    tenantOf: {},
    parentOf: {},
    models: {},
    routes: {},
    muted: {},
    platformOf: {},
    watchAlertSeen: {},
    titles: {},
    pinned: {},
    usage: emptyUsageStore(),
  }
}

function seenJournalPath(statePath: string): string {
  return `${statePath}.seen.log`
}

function replaySeenJournal(statePath: string, seen: Record<string, number>): void {
  const journal = seenJournalPath(statePath)
  if (!existsSync(journal)) return
  try {
    const raw = readFileSync(journal, 'utf8')
    for (const line of raw.split('\n')) {
      if (line === '') continue
      try {
        const parsed = JSON.parse(line)
        if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'number') {
          seen[parsed[0]] = parsed[1]
        }
      } catch { /* ignore truncated trailing line after power loss */ }
    }
  } catch { /* best effort */ }
}

export function loadStateFile(statePath: string, log?: (...parts: unknown[]) => void): AdapterState {
  let state: AdapterState
  if (!existsSync(statePath)) {
    state = emptyState()
    replaySeenJournal(statePath, state.seen)
    return state
  }
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'))
    state = {
      sessions: raw.sessions ?? {},
      seen: raw.seen ?? {},
      standing: raw.standing ?? {},
      history: raw.history ?? {},
      touched: raw.touched ?? {},
      tenantOf: raw.tenantOf ?? {},
      parentOf: raw.parentOf ?? {},
      models: raw.models ?? {},
      routes: raw.routes ?? {},
      muted: raw.muted ?? {},
      platformOf: raw.platformOf ?? {},
      watchAlertSeen: raw.watchAlertSeen && typeof raw.watchAlertSeen === 'object' && !Array.isArray(raw.watchAlertSeen) ? raw.watchAlertSeen : {},
      titles: raw.titles && typeof raw.titles === 'object' && !Array.isArray(raw.titles) ? raw.titles : {},
      pinned: raw.pinned && typeof raw.pinned === 'object' && !Array.isArray(raw.pinned) ? raw.pinned : {},
      usage: raw.usage ?? emptyUsageStore(),
      inflight: {},
      restartLost: { ...(raw.restartLost ?? {}), ...(raw.inflight ?? {}) },
      backgroundJobs: {},
      restartLostJobs: { ...(raw.restartLostJobs ?? {}), ...(raw.backgroundJobs ?? {}) },
    }
    replaySeenJournal(statePath, state.seen)
    return state
  } catch (e) {
    const backup = `${statePath}.corrupt-${Date.now()}`
    try { copyFileSync(statePath, backup) } catch { /* best effort backup */ }
    log?.(`state file unreadable (${String((e as Error)?.message ?? e)}); backed up to ${backup} and starting fresh`)
    state = emptyState()
    replaySeenJournal(statePath, state.seen)
    return state
  }
}

export function pruneStateData(state: AdapterState, retentionDays: number, log?: (...parts: unknown[]) => void): number {
  const now = Date.now()
  const seenCutoff = now - 24 * 3600 * 1000
  for (const [k, v] of Object.entries(state.seen) as Array<[string, number]>) {
    if (v < seenCutoff) delete state.seen[k]
  }

  const days = Number(retentionDays) > 0 ? Number(retentionDays) : 30
  const retentionCutoff = now - days * 24 * 3600 * 1000
  const conversations = (state.usage?.conversations ?? {}) as Record<string, { lastAt?: number; lastSessionId?: string }>
  let dropped = 0
  const droppedChannels = new Set<string>()
  for (const key of new Set([
    ...Object.keys(state.sessions),
    ...Object.keys(state.touched ?? {}),
    ...Object.keys(state.muted ?? {}),
    ...Object.keys(state.titles ?? {}),
    ...Object.keys(state.pinned ?? {}),
    ...Object.keys(state.standing ?? {}).filter((k) => k.startsWith('__webhook__:')),
    ...Object.keys(state.routes ?? {}).filter((k) => k.startsWith('__webhook__:')),
    ...Object.keys(conversations).filter((k) => k.startsWith('__webhook__:')),
  ])) {
    // Pinned conversations with an active session mapping are explicitly kept by the user and exempt from retention pruning.
    if (state.pinned && Object.hasOwn(state.pinned, key) && typeof state.pinned[key] === 'number' && Object.hasOwn(state.sessions, key)) continue
    const rawTouched = state.touched?.[key] ?? conversations[key]?.lastAt ?? state.muted?.[key] ?? state.pinned?.[key]
    // Synthetic webhook keys without any timestamp are orphaned metadata and should be reclaimed once retention passes.
    const touchedAt = rawTouched !== undefined ? Number(rawTouched) : (key.startsWith('__webhook__:') ? 0 : NaN)
    if (!Number.isFinite(touchedAt) || touchedAt >= retentionCutoff) continue
    delete state.sessions[key]
    delete state.standing[key]
    delete state.history[key]
    if (state.tenantOf) delete state.tenantOf[key]
    if (state.parentOf) delete state.parentOf[key]
    if (state.models) delete state.models[key]
    if (state.routes) delete state.routes[key]
    if (state.muted) delete state.muted[key]
    if (state.touched) delete state.touched[key]
    if (state.watchAlertSeen) delete state.watchAlertSeen[key]
    if (state.titles) delete state.titles[key]
    if (state.pinned) delete state.pinned[key]
    delete conversations[key]
    droppedChannels.add(key.split(':')[0])
    dropped++
  }
  if (state.platformOf) {
    const activeChannels = new Set<string>()
    for (const key of [
      ...Object.keys(state.sessions),
      ...Object.keys(state.touched ?? {}),
      ...Object.keys(state.muted ?? {}),
      ...Object.keys(state.standing ?? {}),
      ...Object.keys(state.history ?? {}),
      ...Object.keys(state.models ?? {}),
      ...Object.keys(state.routes ?? {}),
      ...Object.keys(conversations),
    ]) activeChannels.add(key.split(':')[0])
    for (const ch of Object.keys(state.platformOf)) {
      if (droppedChannels.has(ch) || !activeChannels.has(ch)) {
        if (!activeChannels.has(ch)) delete state.platformOf[ch]
      }
    }
  }
  for (const [key, choice] of Object.entries(state.models ?? {}) as Array<[string, { at?: number }]>) {
    if (state.sessions[key] === undefined && state.touched?.[key] === undefined && Number(choice?.at ?? 0) < retentionCutoff) {
      delete state.models[key]
    }
  }
  const live = new Set(Object.values(conversations).map((c) => c.lastSessionId).filter((id): id is string => typeof id === 'string'))
  const snapshots = state.usage?.sessions ?? {}
  for (const sessionId of Object.keys(snapshots)) {
    if (live.has(sessionId)) continue
    if (dropped > 0) delete snapshots[sessionId]
  }
  if (dropped > 0) log?.(`state pruned: ${dropped} conversation(s) quiet for more than ${days} days`)
  return dropped
}

export function createStateStore(options: {
  statePath: string
  retentionDays: number
  log?: (...parts: unknown[]) => void
  debounceMs?: number
}) {
  const MAX_SEEN = 10_000
  const state = loadStateFile(options.statePath, options.log)
  const debounceMs = options.debounceMs ?? 500
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let pendingPrune = false

  function prune() {
    return pruneStateData(state, options.retentionDays, options.log)
  }

  function writeNow(withPrune: boolean, fsync = true) {
    try {
      if (withPrune) prune()
      atomicWriteFileSync(options.statePath, JSON.stringify(state, null, 1), { fsync })
      // Compact away the append-only seen journal now that all seen entries live in sessions.json.
      try { rmSync(seenJournalPath(options.statePath), { force: true }) } catch { /* best effort */ }
    } catch (e) {
      options.log?.('state write failed', String(e))
    }
  }

  function saveNow() {
    if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null }
    pendingPrune = false
    writeNow(true, true)
  }

  function scheduleSave(withPrune: boolean) {
    if (withPrune) pendingPrune = true
    if (saveTimer !== null) return
    saveTimer = setTimeout(() => {
      const doPrune = pendingPrune
      saveTimer = null
      pendingPrune = false
      writeNow(doPrune, true)
    }, debounceMs)
    saveTimer.unref?.()
  }

  function save() {
    scheduleSave(true)
  }

  function alreadySeen(eventId: string | undefined): boolean {
    if (!eventId) return false
    if (Object.hasOwn(state.seen, eventId)) return true
    state.seen[eventId] = Date.now()
    // Bound seen table by timestamp (not Object.keys order, which puts numeric IDs first) in batches of 1,000.
    const keys = Object.keys(state.seen)
    if (keys.length > MAX_SEEN) {
      const target = Math.max(0, MAX_SEEN - 1000)
      keys.sort((a, b) => (Number(state.seen[a]) || 0) - (Number(state.seen[b]) || 0))
      const overflow = keys.length - target
      for (let i = 0; i < overflow; i++) delete state.seen[keys[i]]
    }
    // Append O(1) crash-safe journal line (~40 bytes) instead of synchronously serializing and renaming
    // the entire sessions.json on every inbound event. Compacted automatically on the next saveNow().
    try {
      const dir = dirname(options.statePath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      appendFileSync(seenJournalPath(options.statePath), JSON.stringify([eventId, state.seen[eventId]]) + '\n')
    } catch {
      writeNow(false, false)
    }
    scheduleSave(false)
    return false
  }

  return { state, prune, save, saveNow, alreadySeen }
}
