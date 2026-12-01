/**
 * Zero-dependency voice-note / audio transcription hook for messenger attachments.
 *
 * Supports two opt-in modes so users can send voice notes on Telegram, Discord, or Slack:
 *   1. Local CLI command (`transcribeCommand`, e.g. `whisper-cli -m model.bin -f {file}`):
 *      parsed into argv without a shell and executed via `execFile`.
 *   2. OpenAI-compatible HTTP endpoint (`transcribeUrl`, e.g. `https://api.openai.com/v1/audio/transcriptions`
 *      or a local server `http://127.0.0.1:8080/v1/audio/transcriptions`): multipart `FormData` upload.
 */
import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { readFileSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { basename } from 'node:path'
import { addressKind, isMetadataHost, requestHost } from '../netPolicy.js'
import { readBoundedBytes } from './attachments.js'

export interface TranscribeOptions {
  /** Local CLI template; `{file}` is replaced with the audio path (or appended if omitted). */
  command?: string
  /** OpenAI-compatible HTTP `/audio/transcriptions` URL. */
  url?: string
  /** Optional bearer token for `url`. */
  token?: string
  /** Model name passed in multipart form (default `'whisper-1'`). */
  model?: string
  /** Audio MIME type (default `'audio/ogg'`). */
  mimetype?: string
  /** Max execution / HTTP timeout in ms (default 60,000). */
  timeoutMs?: number
  /** Max transcript characters returned (default 4,000). */
  maxChars?: number
  fetchImpl?: typeof fetch
  log?: (...parts: unknown[]) => void
}

/**
 * Split a command string into argv tokens respecting single and double quotes,
 * without invoking a shell (`/bin/sh -c`).
 */
export function splitCommandArgs(command: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < command.length && (command[i + 1] === '"' || (process.platform !== 'win32' && command[i + 1] === '\\'))) {
        current += command[++i]
      } else {
        current += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current !== '') { args.push(current); current = '' }
    } else {
      current += ch
    }
  }
  if (current !== '') args.push(current)
  return args
}

export function isAudioMime(mimetype: string | undefined, fileName?: string): boolean {
  const mime = String(mimetype ?? '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  if (typeof fileName === 'string' && /\.(?:ogg|oga|opus|mp3|m4a|wav|webm|flac|aac)$/i.test(fileName)) return true
  return false
}

export async function transcribeAudioFile(filePath: string, options: TranscribeOptions): Promise<string | null> {
  const timeoutMs = Math.max(1000, Math.floor(options.timeoutMs ?? 60_000))
  const maxChars = Math.max(200, Math.floor(options.maxChars ?? 4000))
  const log = options.log ?? (() => {})

  if (typeof options.command === 'string' && options.command.trim() !== '') {
    const parts = splitCommandArgs(options.command.trim())
    if (parts.length === 0) return null
    const bin = parts[0]
    let replaced = false
    const args = parts.slice(1).map((token) => {
      if (token.includes('{file}')) {
        replaced = true
        return token.replaceAll('{file}', filePath)
      }
      return token
    })
    if (!replaced) args.push(filePath)
    return await new Promise<string | null>((resolve) => {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 128 * 1024, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
        if (err) {
          log(`voice transcription command failed: ${String(err.message)}${stderr ? ` — ${String(stderr).slice(0, 160)}` : ''}`)
          resolve(null)
          return
        }
        const cleaned = String(stdout ?? '').trim()
        resolve(cleaned === '' ? null : cleaned.slice(0, maxChars))
      })
    })
  }

  if (typeof options.url === 'string' && options.url.trim() !== '') {
    let parsed: URL
    try { parsed = new URL(options.url.trim()) } catch {
      log('voice transcription refused: invalid transcribeUrl')
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      log(`voice transcription refused: unsupported scheme ${parsed.protocol}`)
      return null
    }
    const host = requestHost(parsed.hostname)
    if (isMetadataHost(host) || (isIP(host) !== 0 && addressKind(host) === 'metadata')) {
      log(`voice transcription refused: metadata address ${host}`)
      return null
    }
    // Check DNS resolution against cloud metadata endpoints when using the real network.
    if (isIP(host) === 0 && options.fetchImpl === undefined) {
      try {
        const resolved = await lookup(host, { all: true })
        if (resolved.some((r) => addressKind(r.address) === 'metadata')) {
          log(`voice transcription refused: ${host} resolves to metadata address`)
          return null
        }
      } catch {
        log(`voice transcription refused: DNS lookup failed for ${host}`)
        return null
      }
    }
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1'
    const doFetch = options.fetchImpl ?? fetch
    try {
      const MAX_AUDIO_BYTES = 25 * 1024 * 1024
      if (statSync(filePath).size > MAX_AUDIO_BYTES) {
        log(`voice transcription skipped: audio file exceeds ${MAX_AUDIO_BYTES} bytes`)
        return null
      }
      const bytes = readFileSync(filePath)
      const form = new FormData()
      form.append('file', new Blob([bytes], { type: options.mimetype || 'audio/ogg' }), basename(filePath))
      form.append('model', options.model || 'whisper-1')
      const headers: Record<string, string> = {}
      if (typeof options.token === 'string' && options.token !== '') {
        if (parsed.protocol === 'https:' || isLoopback) {
          headers.Authorization = `Bearer ${options.token}`
        } else {
          log('voice transcription refused: bearer token cannot be sent over non-loopback HTTP')
          return null
        }
      }
      const res = await doFetch(parsed.toString(), {
        method: 'POST',
        headers,
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      const rawBuf = await readBoundedBytes(res, 256 * 1024).catch(() => null)
      const raw = rawBuf !== null ? rawBuf.toString('utf8') : ''
      if (!res.ok) {
        log(`voice transcription HTTP ${res.status}: ${raw.slice(0, 160)}`)
        return null
      }
      let text = raw.trim()
      if (text.startsWith('{')) {
        try {
          const parsedBody = JSON.parse(text) as { text?: unknown }
          if (typeof parsedBody.text === 'string') text = parsedBody.text.trim()
        } catch { /* keep raw text */ }
      }
      return text === '' ? null : text.slice(0, maxChars)
    } catch (e) {
      log(`voice transcription request failed: ${String((e as Error)?.message ?? e)}`)
      return null
    }
  }

  return null
}

/** Build an optional attachment transcriber bound to transport config & credential resolver. */
export function createAttachmentTranscriber(host: {
  cfg: Record<string, any>
  credential?: (ref: string) => Promise<string | null | undefined>
  fetchImpl?: typeof fetch
  log?: (...parts: unknown[]) => void
}): ((filePath: string, mimetype: string) => Promise<string | null>) | undefined {
  const command = typeof host.cfg?.transcribeCommand === 'string' && host.cfg.transcribeCommand.trim() !== ''
    ? host.cfg.transcribeCommand.trim() : undefined
  const url = typeof host.cfg?.transcribeUrl === 'string' && host.cfg.transcribeUrl.trim() !== ''
    ? host.cfg.transcribeUrl.trim() : undefined
  if (command === undefined && url === undefined) return undefined
  return async (filePath: string, mimetype: string): Promise<string | null> => {
    // Only default to OPENAI_API_KEY when targeting official api.openai.com over HTTPS;
    // local/custom endpoints must explicitly configure transcribeTokenRef so keys never leak.
    let tokenRef: string | undefined = typeof host.cfg?.transcribeTokenRef === 'string' && host.cfg.transcribeTokenRef.trim() !== ''
      ? host.cfg.transcribeTokenRef.trim()
      : undefined
    if (tokenRef === undefined && url !== undefined) {
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'https:' && parsed.hostname === 'api.openai.com') tokenRef = 'OPENAI_API_KEY'
      } catch { /* invalid URL handled in transcribeAudioFile */ }
    }
    const resolved = url !== undefined && tokenRef !== undefined && typeof host.credential === 'function'
      ? await host.credential(tokenRef).catch(() => undefined)
      : undefined
    const token = typeof resolved === 'string' && resolved !== '' ? resolved : undefined
    return transcribeAudioFile(filePath, {
      command,
      url,
      token,
      model: typeof host.cfg?.transcribeModel === 'string' ? host.cfg.transcribeModel : 'whisper-1',
      mimetype,
      fetchImpl: host.fetchImpl,
      log: host.log,
    })
  }
}
