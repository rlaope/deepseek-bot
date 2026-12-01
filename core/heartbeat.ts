/**
 * Proactive agent heartbeat (`HEARTBEAT.md`) with active-hours gating.
 *
 * Unlike shell-only `watch/watch.ts`, a heartbeat wakes the agent itself on a configured
 * cadence to review `HEARTBEAT.md` (open goals, reminders, pending checks) and report to
 * `homeChannel` only when something genuinely needs attention — staying silent (`NO_REPLY`)
 * otherwise.
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvesInside } from '../safeWrite.js'
import { defuse } from './prompt.js'

export interface ActiveHoursWindow {
  startMin: number
  endMin: number
}

/**
 * Parse `"HH:MM-HH:MM"` (24h local time, `00:00`..`23:59`, supports wrap-around like `"22:00-06:00"`).
 * Returns `null` for malformed specs or zero-length windows (`start === end`).
 */
export function parseActiveHours(spec: unknown): ActiveHoursWindow | null {
  if (typeof spec !== 'string') return null
  const m = /^(\d{2}):(\d{2})\s*-\s*(\d{2}):(\d{2})$/.exec(spec.trim())
  if (m === null) return null
  const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4])
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return null
  const startMin = sh * 60 + sm
  const endMin = eh * 60 + em
  if (startMin === endMin) return null
  return { startMin, endMin }
}

/** Whether `now` falls inside the configured local active-hours window (unset = always active). */
export function isWithinActiveHours(spec: string | undefined, now: Date = new Date()): boolean {
  if (spec === undefined || spec.trim() === '') return true
  const win = parseActiveHours(spec)
  if (win === null) return false
  const cur = now.getHours() * 60 + now.getMinutes()
  if (win.startMin < win.endMin) {
    return cur >= win.startMin && cur < win.endMin
  }
  // Wrap-around window (e.g. 22:00-06:00).
  return cur >= win.startMin || cur < win.endMin
}

/**
 * Read `HEARTBEAT.md` safely from the agent home. Returns `null` if the file is absent,
 * a symlink outside home, or contains only headings/comments/whitespace (preventing
 * wasted LLM calls when there are no active checklist items).
 */
export function readHeartbeatChecklist(home: string, fileName = 'HEARTBEAT.md', maxChars = 4000): string | null {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) return null
  const full = join(home, fileName)
  if (!existsSync(full)) return null
  try {
    const st = lstatSync(full)
    if (!st.isFile() || st.size > 256 * 1024 || !resolvesInside(home, full)) return null
    const raw = readFileSync(full, 'utf8')
    const stripped = raw
      .replace(/<!--[\s\S]*?-->/g, '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
    if (stripped.length === 0) return null
    return raw.trim().slice(0, maxChars)
  } catch {
    return null
  }
}

/** Build the framed prompt for a proactive heartbeat check. */
export function buildHeartbeatPrompt(checklist: string, nowIso: string): string {
  return [
    `[proactive heartbeat — ${nowIso}]`,
    'Review the checklist below and check if anything requires action or reporting right now.',
    'If nothing needs attention, reply with exactly NO_REPLY and nothing else.',
    'If something does need attention, report it concisely.',
    '',
    defuse(checklist),
  ].join('\n')
}
