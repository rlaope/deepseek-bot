#!/usr/bin/env node
/**
 * deepbot watch — "tell me when this changes".
 *
 * A watch is a command, a cadence, and a place to report. This script runs on the
 * host (launchd, every minute) and decides what is due; it is deliberately NOT a
 * long-lived process, so a crash costs one interval rather than the feature.
 *
 * Rules that matter, all from SPEC §7 and the M4 acceptance criteria:
 *   - The first observation is a BASELINE, not a change. Telling someone "it
 *     changed" the moment you first look at it is a false alarm by construction.
 *   - Silent when nothing changed. A watch that speaks every interval is not a
 *     watch, it is a heartbeat, and it trains its owner to ignore it.
 *   - Rate-limited. A flapping condition fires once, then the suppression count
 *     is reported when the window reopens, so the owner learns both that it
 *     flapped and how badly.
 *   - Every alert carries what changed and what it changed from.
 *
 * Config (default ~/.dsh/watches.json):
 *   { "watches": [
 *       { "id": "disk", "name": "disk free", "command": "df -h / | tail -1",
 *         "intervalSeconds": 300, "channel": "U0123", "rateLimitMinutes": 30 } ] }
 *
 * Usage: node ~/.dsh/service/watch.mjs [--config FILE] [--state FILE] [--dry-run] [--force]
 *        (the deployed copy of dist/watch/watch.js, which runs the same way)
 * Exit:  0 nothing to do, 1 at least one alert was emitted, 2 setup problem
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const force = args.includes('--force')
function flag(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}

const HOME = homedir()
const DSH_HOME = process.env.DSH_HOME || join(HOME, '.dsh')
const CONFIG = flag('config', process.env.DEEPBOT_WATCH_CONFIG ?? join(DSH_HOME, 'watches.json'))
const STATE = flag('state', process.env.DEEPBOT_WATCH_STATE ?? join(DSH_HOME, 'watch-state.json'))
const ALERTS_LOG = flag('alerts-log', process.env.DEEPBOT_WATCH_ALERTS_LOG ?? join(DSH_HOME, 'slack-state', 'watch-alerts.jsonl'))
const CREDENTIALS = join(DSH_HOME, '.env')
const COMMAND_TIMEOUT_MS = Number(process.env.DEEPBOT_WATCH_TIMEOUT_MS ?? 60000)
const MAX_OUTPUT_CHARS = Number(process.env.DEEPBOT_WATCH_MAX_CHARS ?? 1500)
// The sandbox runner for watches the agent wrote: next to this script (the runtime copy that
// install-watch.sh makes), or the repository's own, two levels up from the build in dist/watch/.
const HERE = dirname(fileURLToPath(import.meta.url))
const RUNNER = process.env.DEEPBOT_CONFINED_RUNNER
  ?? [join(HERE, 'confined-runner.sh'), join(HERE, '..', '..', 'service', 'confined-runner.sh')].find((path) => existsSync(path))
  ?? null

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`)
}

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}
function saveJson(path, value) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(value, null, 1))
    renameSync(tmp, path)
  } catch { /* best effort */ }
}

/**
 * Run a watch's command. One the agent wrote runs inside the read-confining sandbox the agent's own
 * commands get, read-only, because a watch only observes. It used to run as `/bin/sh -c` here, every
 * minute, outside the sandbox and the approval gate: a file the model wrote was a command with the
 * user's full rights. With no runner there is no sandbox, and such a watch does not run at all.
 */
function runCommand(command, confined) {
  if (confined && RUNNER === null) {
    return { ok: false, output: '', error: 'refused: no confined runner, and a watch the agent wrote does not run unconfined' }
  }
  const [file, argv] = confined
    ? [RUNNER, ['--ro-bind', '/', '/', '--die-with-parent', '--', '/bin/sh', '-c', command]]
    : ['/bin/sh', ['-c', command]]
  try {
    const out = execFileSync(file, argv, { timeout: COMMAND_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, output: out.trim() }
  } catch (e) {
    const out = String(e?.stdout ?? '').trim()
    return { ok: false, output: out, error: String(e?.message ?? e) }
  }
}

/**
 * Text for Slack, as text. The agent writes a watch's name and the output is fetched, so either could carry
 * `<!channel>`, which Slack sends as a ping. Its own copy, not the transport's: this file is deployed alone.
 */
function slackText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function fingerprint(result) {
  return createHash('sha256').update(`${result.ok ? 'ok' : 'err'}\n${result.output}`).digest('hex').slice(0, 16)
}

function envCredential(key: string): string {
  if (typeof process.env[key] === 'string' && process.env[key] !== '') return process.env[key]!
  try {
    const line = readFileSync(CREDENTIALS, 'utf8').split('\n').find((l) => l.startsWith(`${key}=`))
    if (line) return line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '')
  } catch { /* fall through to .credentials.yaml */ }
  try {
    const yamlPath = join(DSH_HOME, '.credentials.yaml')
    const raw = readFileSync(yamlPath, 'utf8')
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const m = raw.match(new RegExp(`^\\s*["']?${escaped}["']?\\s*:\\s*(.+)$`, 'm'))
    if (m) return m[1].trim().replace(/^["']|["']$/g, '')
  } catch { /* absent */ }
  return ''
}

/**
 * Parse a delivery target:
 *   - `discord:<channelId>`
 *   - `telegram:<chatId>`
 *   - `webhook:<https://...>`
 *   - `slack:<channel>` or bare `<channel>` (Slack, backward compatible)
 */
function parseTarget(raw: string): { platform: 'slack' | 'discord' | 'telegram' | 'webhook'; dest: string } {
  if (raw.startsWith('discord:')) return { platform: 'discord', dest: raw.slice('discord:'.length) }
  if (raw.startsWith('telegram:')) return { platform: 'telegram', dest: raw.slice('telegram:'.length) }
  if (raw.startsWith('webhook:')) return { platform: 'webhook', dest: raw.slice('webhook:'.length) }
  if (raw.startsWith('slack:')) return { platform: 'slack', dest: raw.slice('slack:'.length) }
  return { platform: 'slack', dest: raw }
}

function isMetadataOrBadWebhookHost(urlStr: string): string | null {
  let u: URL
  try { u = new URL(urlStr) } catch { return 'invalid webhook URL' }
  const host = u.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback)) return 'webhook URL must use https'
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === 'metadata' || host === '100.100.100.200') {
    return 'webhook URL points to a metadata service'
  }
  return null
}

async function deliverAlert(rawTarget: string, text: string, confined: boolean): Promise<{ ok: boolean; error?: string; channel: string }> {
  const { platform, dest } = parseTarget(rawTarget)
  if (dest === '') return { ok: false, error: 'empty target', channel: rawTarget }
  if (platform === 'webhook' && confined) {
    return { ok: false, error: 'agent-written watches may not deliver to webhook targets', channel: dest }
  }
  const signal = AbortSignal.timeout(15_000)
  if (platform === 'slack') {
    const token = envCredential('SLACK_BOT_TOKEN')
    if (token === '') return { ok: false, error: 'no Slack token available', channel: dest }
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ channel: dest, text }),
      signal,
    })
    const body = (await res.json()) as { ok?: boolean; error?: string }
    return body.ok ? { ok: true, channel: dest } : { ok: false, error: String(body.error ?? `HTTP ${res.status}`), channel: dest }
  }
  if (platform === 'discord') {
    const token = envCredential('DISCORD_BOT_TOKEN')
    if (token === '') return { ok: false, error: 'no Discord token available', channel: dest }
    const res = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(dest)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text.slice(0, 2000), allowed_mentions: { parse: [] } }),
      signal,
    })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, channel: dest }
    return { ok: true, channel: dest }
  }
  if (platform === 'telegram') {
    const token = envCredential('TELEGRAM_BOT_TOKEN')
    if (token === '') return { ok: false, error: 'no Telegram token available', channel: dest }
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: dest, text: text.slice(0, 4096) }),
      signal,
    })
    const body = (await res.json()) as { ok?: boolean; description?: string }
    return body.ok ? { ok: true, channel: dest } : { ok: false, error: String(body.description ?? `HTTP ${res.status}`), channel: dest }
  }
  const badUrl = isMetadataOrBadWebhookHost(dest)
  if (badUrl !== null) return { ok: false, error: badUrl, channel: dest }
  const res = await fetch(dest, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    redirect: 'error',
    signal,
  })
  return res.ok ? { ok: true, channel: dest } : { ok: false, error: `HTTP ${res.status}`, channel: dest }
}

function recordDeliveredAlert(channel: string, watchId: string, name: string, text: string): void {
  try {
    mkdirSync(dirname(ALERTS_LOG), { recursive: true })
    const entry = JSON.stringify({ ts: Date.now(), channel, watchId, name, text })
    // Keep the ledger bounded to the newest 200 entries so it never grows without limit.
    let lines: string[] = []
    if (existsSync(ALERTS_LOG)) {
      lines = readFileSync(ALERTS_LOG, 'utf8').split('\n').filter((l) => l.trim() !== '')
    }
    lines.push(entry)
    if (lines.length > 200) lines = lines.slice(-200)
    writeFileSync(ALERTS_LOG, `${lines.join('\n')}\n`)
  } catch { /* best effort */ }
}

/**
 * Evaluate whether a watch observation should fire an alert WITHOUT mutating `record`.
 * State commits happen only once delivery succeeds (or on baseline/no-fire), so rate-limited
 * or failed deliveries never silently swallow a trigger.
 */
function evaluateWatch(
  watch: any,
  result: { ok: boolean; output: string; error?: string },
  record: any,
  confined: boolean,
): { fire: boolean; label: string; baselineOnly?: boolean; nextTriggered?: boolean } {
  const mode = typeof watch.mode === 'string' ? watch.mode : 'change'
  const print = fingerprint(result)
  const boundedOut = result.output.slice(0, MAX_OUTPUT_CHARS)
  if (mode === 'exit-nonzero') {
    const triggered = !result.ok
    const wasTriggered = record.lastTriggered === true
    if (record.fingerprint === null) {
      if (!triggered) return { fire: false, label: 'baseline', baselineOnly: true, nextTriggered: false }
      return { fire: true, label: 'failed', nextTriggered: true }
    }
    if (triggered && !wasTriggered) return { fire: true, label: 'failed', nextTriggered: true }
    if (!triggered && wasTriggered) return { fire: true, label: 'recovered', nextTriggered: false }
    return { fire: false, label: 'unchanged', nextTriggered: triggered }
  }
  if (mode === 'match') {
    if (!result.ok) {
      const wasErr = record.lastError !== null
      return { fire: !wasErr, label: 'failed', nextTriggered: false }
    }
    if (typeof watch.pattern !== 'string' || watch.pattern === '' || watch.pattern.length > 256) return { fire: false, label: 'invalid' }
    let matched = false
    if (confined) {
      // Agent-written watches use plain substring matching to eliminate ReDoS risk against host watches.
      matched = boundedOut.includes(watch.pattern)
    } else {
      try { matched = new RegExp(watch.pattern).test(boundedOut) } catch { return { fire: false, label: 'invalid-regex' } }
    }
    const wasTriggered = record.lastTriggered === true
    if (record.fingerprint === null && !matched) return { fire: false, label: 'baseline', baselineOnly: true, nextTriggered: false }
    if (matched && !wasTriggered) return { fire: true, label: 'matched', nextTriggered: true }
    return { fire: false, label: 'unchanged', nextTriggered: matched }
  }
  if (mode === 'threshold') {
    if (!result.ok) {
      const wasErr = record.lastError !== null
      return { fire: !wasErr, label: 'failed', nextTriggered: false }
    }
    const numMatch = /-?\d+(?:\.\d+)?/.exec(boundedOut)
    const value = numMatch ? Number(numMatch[0]) : NaN
    const above = typeof watch.above === 'number' ? watch.above : null
    const below = typeof watch.below === 'number' ? watch.below : null
    const crossed = Number.isFinite(value) && ((above !== null && value > above) || (below !== null && value < below))
    const wasTriggered = record.lastTriggered === true
    if (record.fingerprint === null && !crossed) return { fire: false, label: 'baseline', baselineOnly: true, nextTriggered: false }
    if (crossed && !wasTriggered) return { fire: true, label: `crossed threshold (${value})`, nextTriggered: true }
    return { fire: false, label: 'unchanged', nextTriggered: crossed }
  }
  // Default: 'change'
  if (record.fingerprint === null) return { fire: false, label: 'baseline', baselineOnly: true }
  return { fire: print !== record.fingerprint, label: 'changed' }
}

const summary = { due: 0, changed: 0, alerted: 0, suppressed: 0, errors: 0 }

/**
 * Two sources, merged by id:
 *   - the host config (the operator's own file)
 *   - $DEEPBOT_HOME/watches/*.json — watches the AGENT created
 *
 * The second one exists so the agent can set up a watch with the file tools it
 * already has, rather than needing a new model-facing tool. That keeps the
 * surface small and the mechanism inspectable: a watch is a readable file.
 */
function loadAgentWatches() {
  const dir = join(process.env.DEEPBOT_HOME ?? join(HOME, 'dsh-agent'), 'watches')
  if (!existsSync(dir)) return []
  const found = []
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue
      // Only a plain file of reasonable size. The agent writes this directory: a FIFO here blocked
      // the read forever and stopped every watch, the operator's included.
      const stat = lstatSync(join(dir, entry))
      if (!stat.isFile() || stat.size > 64 * 1024) { log(`skipping ${entry} in the agent's watches: not a plain file under 64 KiB`); continue }
      const one = loadJson(join(dir, entry), null)
      if (one === null) continue
      if (Array.isArray(one.watches)) found.push(...one.watches)
      else if (typeof one.id === 'string') found.push(one)
    }
  } catch { /* a broken file must not stop the host's own watches */ }
  return found
}

// Contract: a MISSING host config is fine (the agent may be the only source),
// but an unparseable one is a setup error and must not pass silently — that is
// how a disabled watch looks identical to a working one.
let hostConfig = { watches: [] }
if (existsSync(CONFIG)) {
  const parsed = loadJson(CONFIG, null)
  if (parsed === null) { console.error(`watch config at ${CONFIG} is not valid JSON`); process.exit(2) }
  if (parsed.watches !== undefined && !Array.isArray(parsed.watches)) {
    console.error(`watch config at ${CONFIG} has a non-array "watches"`)
    process.exit(2)
  }
  hostConfig = parsed
}

const merged = new Map()
// Which watches an agent file touched. Kept outside the entries, so no field in a file can claim
// the host's trust — and an agent file that reuses a host watch's id is confined like any other.
const agentWritten = new Set()
for (const watch of Array.isArray(hostConfig?.watches) ? hostConfig.watches : []) {
  if (typeof watch?.id === 'string') merged.set(watch.id, watch)
}
for (const watch of loadAgentWatches()) {
  if (typeof watch?.id !== 'string') continue
  // An agent watch must not hijack an operator-configured host watch's id or channel.
  if (merged.has(watch.id)) {
    log(`skipping agent watch ${watch.id}: id already defined by host config`)
    continue
  }
  merged.set(watch.id, watch)
  agentWritten.add(watch.id)
}
const config = { watches: [...merged.values()] }
if (config.watches.length === 0) {
  log(`no watches configured (host ${CONFIG}, agent <home>/watches) — nothing to do`)
  process.exit(0)
}
const state = loadJson(STATE, { watches: {} })
state.watches ??= {}

const now = Date.now()
const pendings = []

// An id is a key in the state object, so it is a plain name and not one Object.prototype already has:
// "__proto__" landed on the prototype and skipped the baseline.
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id) && !(id in Object.prototype)
for (const watch of config.watches) {
  if (!validId(watch?.id) || typeof watch?.command !== 'string') {
    log(`skipping an invalid watch entry: ${JSON.stringify(watch)?.slice(0, 120)}`)
    summary.errors++
    continue
  }
  const record = state.watches[watch.id] ??= { lastRunAt: 0, fingerprint: null, lastOutput: null, lastAlertAt: 0, suppressed: 0, lastError: null }
  const intervalMs = Math.max(60, Number(watch.intervalSeconds ?? 300)) * 1000
  if (!force && now - record.lastRunAt < intervalMs) continue
  summary.due++

  const confined = agentWritten.has(watch.id)
  const result = runCommand(watch.command, confined)
  if (!result.ok && confined) log(`watch ${watch.id}: confined run failed — ${String(result.error).split('\n')[0].slice(0, 160)}`)
  record.lastRunAt = now
  const print = fingerprint(result)
  const decision = evaluateWatch(watch, result, record, confined)

  if (decision.baselineOnly) {
    record.fingerprint = print
    record.lastOutput = result.output.slice(0, MAX_OUTPUT_CHARS)
    record.lastError = result.ok ? null : result.error
    if (decision.nextTriggered !== undefined) record.lastTriggered = decision.nextTriggered
    log(`watch ${watch.id}: baseline recorded (${result.ok ? 'ok' : 'error'}), not alerting`)
    continue
  }

  if (!decision.fire) {
    record.fingerprint = print
    record.lastOutput = result.output.slice(0, MAX_OUTPUT_CHARS)
    record.lastError = result.ok ? null : result.error
    if (decision.nextTriggered !== undefined) record.lastTriggered = decision.nextTriggered
    continue
  }
  summary.changed++

  const rateLimitMs = Math.max(0, Number(watch.rateLimitMinutes ?? 30)) * 60000
  const withinLimit = rateLimitMs > 0 && record.lastAlertAt > 0 && now - record.lastAlertAt < rateLimitMs
  if (withinLimit) {
    record.suppressed = (record.suppressed ?? 0) + 1
    summary.suppressed++
    log(`watch ${watch.id}: ${decision.label} but suppressed by the rate limit (${record.suppressed} pending)`)
    // Keep lastTriggered uncommitted so the condition still alerts once the rate limit window reopens.
    record.fingerprint = print
    record.lastOutput = result.output.slice(0, MAX_OUTPUT_CHARS)
    continue
  }

  const suppressedNote = record.suppressed > 0 ? `\n(and ${record.suppressed} earlier change(s) were suppressed by the rate limit)` : ''
  const body = result.ok ? result.output.slice(0, MAX_OUTPUT_CHARS) : `the check FAILED: ${result.error}`
  const targetPlatform = typeof watch.channel === 'string' ? parseTarget(watch.channel).platform : 'slack'
  const rawName = String(watch.name ?? watch.id)
  const safeBody = (targetPlatform === 'slack' ? slackText(body) : body).replace(/`(?=`)/g, '`\u200b')
  const text = targetPlatform === 'slack'
    ? `:eyes: *${slackText(rawName)}* ${decision.label}.\n\`\`\`\n${safeBody}\n\`\`\`${suppressedNote}`
    : `👀 **${rawName}** ${decision.label}.\n\`\`\`\n${safeBody}\n\`\`\`${suppressedNote}`

  pendings.push({ watch, text, record, print, result, nextTriggered: decision.nextTriggered, confined })
}

for (const { watch, text, record, print, result, nextTriggered, confined } of pendings) {
  const commit = () => {
    record.fingerprint = print
    record.lastOutput = result.output.slice(0, MAX_OUTPUT_CHARS)
    record.lastError = result.ok ? null : result.error
    if (nextTriggered !== undefined) record.lastTriggered = nextTriggered
    record.lastAlertAt = now
    record.suppressed = 0
  }
  if (dryRun) { log(`DRY-RUN alert to ${watch.channel ?? '(no channel)'}: ${text.replace(/\n/g, ' | ')}`); commit(); summary.alerted++; continue }
  const channel = watch.channel
  if (typeof channel !== 'string' || channel === '') { log(`watch ${watch.id}: nowhere to report (no channel)`); summary.errors++; continue }
  try {
    const res = await deliverAlert(channel, text, confined)
    if (!res.ok) { log(`watch ${watch.id}: post failed (${res.error})`); summary.errors++; continue }
    log(`watch ${watch.id}: alert posted to ${channel}`)
    commit()
    recordDeliveredAlert(res.channel, watch.id, String(watch.name ?? watch.id), text)
    summary.alerted++
  } catch (e) {
    log(`watch ${watch.id}: post threw (${String(e?.message ?? e)})`)
    summary.errors++
  }
}

saveJson(STATE, state)
log(`done — due ${summary.due}, changed ${summary.changed}, alerted ${summary.alerted}, suppressed ${summary.suppressed}, errors ${summary.errors}`)
process.exit(summary.alerted > 0 ? 1 : 0)
