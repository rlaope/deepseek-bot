/**
 * One-time DM pairing codes (`dsh gateway pair`): lets a new user request access via DM without
 * manually copying platform user IDs, while keeping `allowedUsers` strictly operator-approved.
 *
 * Stored atomically (`0o600`) at `$DSH_HOME/slack-state/pairing.json`. Codes expire after 15 min,
 * are single-use on approval, validate user IDs strictly, and refuse symlinks.
 */
import { randomInt } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from './state.js'

export interface PairingEntry {
  code: string
  user: string
  platform: string
  channel: string
  createdAt: number
  expiresAt: number
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_LEN = 6
export const PAIRING_TTL_MS = 15 * 60_000
const MAX_PENDING = 50
export const PAIRING_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/
export const PAIRING_USER_RE = /^[A-Za-z0-9_-]{1,128}$/
const DISALLOWED_USERS = new Set(['local', 'unknown'])
const TOKEN_PREFIX_RE = /^(?:xox[a-z]-|xapp-|sk-|ghp_|gho_)/i

export function pairingFile(stateDir: string): string {
  return join(stateDir, 'pairing.json')
}

export function isValidPairingUser(user: string): boolean {
  if (!PAIRING_USER_RE.test(user)) return false
  if (DISALLOWED_USERS.has(user.toLowerCase())) return false
  if (TOKEN_PREFIX_RE.test(user)) return false
  return true
}

function sanitizeLabel(value: string, maxLen: number): string {
  return value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, maxLen)
}

function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink() } catch { return false }
}

function hasSymlinkPath(file: string): boolean {
  return isSymlink(file) || isSymlink(dirname(file))
}

function readEntries(file: string, now: number): PairingEntry[] {
  if (!existsSync(file) || hasSymlinkPath(file)) return []
  try {
    if (!lstatSync(file).isFile()) return []
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((e: any): e is PairingEntry =>
        typeof e?.code === 'string' && PAIRING_CODE_RE.test(e.code)
        && typeof e?.user === 'string' && isValidPairingUser(e.user)
        && typeof e?.platform === 'string'
        && typeof e?.channel === 'string'
        && typeof e?.createdAt === 'number' && Number.isFinite(e.createdAt)
        && typeof e?.expiresAt === 'number' && Number.isFinite(e.expiresAt)
        && e.expiresAt > now)
      .map((e) => ({
        ...e,
        platform: sanitizeLabel(e.platform, 32) || 'chat',
        channel: sanitizeLabel(e.channel, 128),
      }))
  } catch {
    return []
  }
}

function writeEntries(file: string, entries: PairingEntry[]): boolean {
  if (hasSymlinkPath(file)) return false
  try {
    atomicWriteFileSync(file, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

function generateCode(taken: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    let code = ''
    for (let i = 0; i < CODE_LEN; i++) code += ALPHABET[randomInt(ALPHABET.length)]
    if (!taken.has(code)) return code
  }
  let fallback = ''
  for (let i = 0; i < CODE_LEN; i++) fallback += ALPHABET[randomInt(ALPHABET.length)]
  return fallback
}

/** Issue a 6-char pairing code for `(platform, user)`, or reuse their active code if unexpired. */
export function requestPairing(
  file: string,
  req: { user: string; platform: string; channel: string },
  now: number = Date.now(),
): { ok: true; entry: PairingEntry; existing: boolean } | { ok: false; reason: string } {
  const user = req.user.trim()
  if (!isValidPairingUser(user)) return { ok: false, reason: 'invalid user id' }
  if (hasSymlinkPath(file)) return { ok: false, reason: 'refusing symlink pairing file' }
  const platform = sanitizeLabel(req.platform, 32) || 'chat'
  const channel = sanitizeLabel(req.channel, 128)
  const entries = readEntries(file, now)
  const existing = entries.find((e) => e.user === user && e.platform === platform)
  if (existing !== undefined) return { ok: true, entry: existing, existing: true }
  if (entries.length >= MAX_PENDING) return { ok: false, reason: 'pairing queue full' }
  const taken = new Set(entries.map((e) => e.code))
  const entry: PairingEntry = {
    code: generateCode(taken),
    user,
    platform,
    channel,
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
  }
  entries.push(entry)
  if (!writeEntries(file, entries)) return { ok: false, reason: 'could not write pairing file' }
  return { ok: true, entry, existing: false }
}

/** List all unexpired pending pairing requests, newest first. */
export function listPairing(file: string, now: number = Date.now()): PairingEntry[] {
  return readEntries(file, now).sort((a, b) => b.createdAt - a.createdAt)
}

/** Consume a valid pairing code and return its entry so the caller can add `entry.user` to `allowedUsers`. */
export function approvePairing(
  file: string,
  rawCode: string,
  now: number = Date.now(),
): { ok: true; entry: PairingEntry } | { ok: false; reason: string } {
  const code = rawCode.trim().toUpperCase()
  if (!PAIRING_CODE_RE.test(code)) return { ok: false, reason: 'invalid pairing code format (expected 6 alphanumeric chars)' }
  if (hasSymlinkPath(file)) return { ok: false, reason: 'refusing symlink pairing file' }
  const entries = readEntries(file, now)
  const idx = entries.findIndex((e) => e.code === code)
  if (idx === -1) return { ok: false, reason: `pairing code ${code} not found or expired` }
  const [entry] = entries.splice(idx, 1)
  if (!writeEntries(file, entries)) return { ok: false, reason: 'could not update pairing file' }
  return { ok: true, entry }
}

/** Remove a pending pairing code without granting access. */
export function rejectPairing(
  file: string,
  rawCode: string,
  now: number = Date.now(),
): { ok: true; entry: PairingEntry } | { ok: false; reason: string } {
  return approvePairing(file, rawCode, now)
}
