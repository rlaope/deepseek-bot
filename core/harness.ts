/**
 * DeepSeek Harness API boundary.
 *
 * Isolates the non-public runtime conventions recovered from DeepSeek Harness `0.2.0-rc.2`
 * (see `docs/harness-api-notes.md`) in one place, with a boot-time contract check so an
 * incompatible harness upgrade is surfaced loudly rather than failing silently mid-turn.
 */
import { randomUUID } from 'node:crypto'
import type { TurnSummary } from '../types/core.js'
import type { AttachmentsService } from '../types/dsh.js'

/** Recursively freeze an object tree, mirroring `@deepseek-ai/dsh-llm`'s message constructor. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as Record<string, unknown>)[key])
    Object.freeze(value)
  }
  return value
}

/**
 * Construct a frozen, identified user message accepted by `agent.followup()`.
 * The `id` is load-bearing: without it, session resume fails validation on the next read.
 */
export function userMessage(content: string | unknown[]) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  return deepFreeze(structuredClone({
    content: blocks,
    source: { kind: 'user' },
    role: 'user',
    id: randomUUID(),
  }))
}

/**
 * Fold a session log interval `[firstSeq, endSeq ?? session.seq)` into final assistant text,
 * turn outcome reason, and tool names invoked.
 */
export function summarizeTurn(session: { seq: number; eventAt: (seq: number) => any }, firstSeq: number, endSeq?: number): TurnSummary {
  let started = false
  let text = ''
  let reason: any = undefined
  const toolsUsed: string[] = []
  const length = typeof endSeq === 'number' && Number.isFinite(endSeq)
    ? Math.min(session.seq, Math.max(firstSeq, Math.floor(endSeq)))
    : session.seq
  for (let seq = firstSeq; seq < length; seq++) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    if (event.type === 'turn/start') { started = true; continue }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = (event.data?.message?.content ?? [])
        .filter((b: any) => b.type === 'text')
        .map((b: any) => b.text)
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'tool/call') {
      const name = event.data?.name ?? event.data?.toolName ?? event.data?.call?.name
      if (typeof name === 'string') toolsUsed.push(name)
    }
    if (event.type === 'turn/end') reason = event.data?.reason
  }
  return { text, reason, toolsUsed }
}

/** Admit downloaded images through the harness attachment service; degrades gracefully when absent. */
export async function admitImages(
  ctx: { get: (name: string) => unknown },
  images: unknown,
  log: (...parts: unknown[]) => void,
): Promise<unknown[]> {
  if (!Array.isArray(images) || images.length === 0) return []
  const attachments = ctx.get('attachments') as AttachmentsService | undefined
  if (!attachments?.saveImages) {
    log('images: the attachments service is not composed — the model gets paths, not pictures')
    return []
  }
  try {
    const refs = await attachments.saveImages(images.map((image: any) => ({
      data: new Uint8Array(image.bytes),
      mediaType: image.mediaType,
      ...(image.name !== undefined ? { name: image.name } : {}),
    })))
    log(`images: admitted ${refs.length} through the attachments service`)
    return refs
  } catch (e: any) {
    log(`image admission refused: ${String(e?.message ?? e)} — the file path stays in the prompt`)
    return []
  }
}

/**
 * Inspect expected non-public Harness services and methods on `ctx`.
 * Never throws; logs a single clear warning when an upgrade changes or drops a method.
 */
export function checkHarnessContract(
  ctx: { get?: (name: string) => any; on?: unknown },
  log: (...parts: unknown[]) => void,
): { ok: boolean; missing: string[] } {
  const missing: string[] = []
  if (typeof ctx?.get !== 'function') {
    missing.push('ctx.get')
  } else {
    const required: Array<[string, string[]]> = [
      ['agents', ['create', 'resume']],
      ['sessions', ['flush']],
      ['agentDefaultModel', ['currentSelection']],
      ['credentials', ['resolve']],
    ]
    for (const [serviceName, methods] of required) {
      const svc = ctx.get(serviceName)
      if (!svc) { missing.push(serviceName); continue }
      for (const method of methods) {
        if (typeof svc[method] !== 'function') missing.push(`${serviceName}.${method}`)
      }
    }
  }
  if (missing.length > 0) {
    log(`harness contract warning: missing expected runtime surface (${missing.join(', ')}) — check docs/harness-api-notes.md`)
  }
  return { ok: missing.length === 0, missing }
}
