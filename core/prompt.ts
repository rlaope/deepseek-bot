/**
 * Prompt text utilities, marker defusal, persona reading, and conversation-key helpers.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OWN_MARKER } from '../shared/markers.js'

/** What a person puts after a one-word message: "stop.", "그만~", "停止。". */
export const TRAILING = /[.!?~,\s。！？，～、]+$/u

export function readTextIfPresent(path: string, limit: number): string | null {
  try {
    if (!existsSync(path)) return null
    const text = readFileSync(path, 'utf8')
    if (text.trim() === '') return null
    return text.length > limit ? text.slice(0, limit) + '\n…(truncated)' : text
  } catch {
    return null
  }
}

const MAX_MEMORY_INDEX_FILES = 60

/** A compact index of the agent's own notes: name and opening line, not the body. */
export function memoryIndex(cwd: string, maxMemoryChars: number): string {
  const dir = join(cwd, 'memory')
  if (!existsSync(dir)) return ''
  const lines: string[] = []
  let omitted = 0
  try {
    const mdFiles = readdirSync(dir).filter((file) => file.endsWith('.md') && file !== 'archive-superseded.md').sort()
    for (const file of mdFiles) {
      if (lines.length >= MAX_MEMORY_INDEX_FILES) {
        omitted++
        continue
      }
      const text = readTextIfPresent(join(dir, file), maxMemoryChars)
      if (text === null) continue
      const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
      const first = body.split('\n').find((l) => l.trim() !== '' && !l.trim().startsWith('<!--')) ?? ''
      lines.push(`- memory/${file} — ${first.trim().slice(0, 100)}`)
    }
  } catch { /* a missing notes directory is normal */ }
  if (omitted > 0) lines.push(`- … (+${omitted} more note(s) in memory/)`)
  return lines.length === 0 ? '' : `[your notes] Topic notes that already exist. Open one when it is relevant:\n${lines.join('\n')}`
}

/**
 * Mark adapter markers inside quoted text so the recall indexer and model never mistake user or file
 * content for adapter structure. `ownLines` preserves exact `OWN_MARKER` at line starts in history.
 */
export function defuse(text: string, ownLines = false): string {
  return text.replace(/[[\uff3b]\s*(this\s+conversation|user\s+message|speaker|your\s+earlier\s+message)\s*[\]\uff3d]/gi, (marker, words, at) =>
    ownLines && marker === OWN_MARKER && (at === 0 || text[at - 1] === '\n') ? marker : `[${words} (quoted)]`)
}

/** The first `# ` heading of the persona file, or null when there is none. */
export function personaName(home: string, personaFile: string, maxPersonaChars: number): string | null {
  const text = readTextIfPresent(join(home, personaFile), maxPersonaChars)
  const heading = text?.split('\n').find((line) => /^#\s+\S/.test(line))
  return heading === undefined ? null : heading.replace(/^#\s+/, '').trim().slice(0, 40)
}

/** Redact the operator's home directory before showing an error in a conversation. */
export function withoutHome(text: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir()
  return typeof home === 'string' && home.length > 1 ? text.split(home).join('~') : text
}

/** Bound a promise with a timeout error. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`turn timed out after ${Math.round(ms / 1000)}s`)), ms)
    promise.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

/** Parse a conversation key ("C1" or "C1:thread" or "discord/123:thread") back into a Target. */
export function targetFromKey(key: string): { channel: string; threadTs: string | null } {
  const separator = key.indexOf(':')
  return separator === -1
    ? { channel: key, threadTs: null }
    : { channel: key.slice(0, separator), threadTs: key.slice(separator + 1) }
}

/** Whole-message command word match, stripping trailing punctuation. */
export function wordIn(text: string, words: readonly string[]): boolean {
  const normalised = text.trim().toLowerCase().replace(TRAILING, '')
  return normalised !== '' && words.some((word) => normalised === word.toLowerCase())
}

/** True when the message is solely a stop/cancel command. */
export function isCancelRequest(text: string, cancelWords: readonly string[]): boolean {
  return wordIn(text, cancelWords)
}
