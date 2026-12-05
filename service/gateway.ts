/**
 * `dsh gateway`: connect the bot to a messenger, and run the gateway service — for a person at a
 * terminal, or for an agent that has none.
 *
 *   dsh gateway setup [slack|telegram|discord|local]   at a terminal: the guided setup
 *   dsh gateway setup <platform> [--channels <ids|*>] [--users <ids>] [--profile <name>] [--no-verify] [--no-restart]
 *   dsh gateway remove <platform> [--profile <name>] [--no-restart]
 *   dsh gateway start | stop | restart
 *   dsh gateway status [--json] [--profile <name>]
 *   dsh gateway manifest slack
 *   dsh gateway mcp add <name> [--env NAME[=value]]... [--ask <tool>]... [--no-ask] -- <command> [args...]
 *   dsh gateway mcp add <name> --url <url> [--bearer NAME] [--ask <tool>]... [--no-ask]
 *   dsh gateway mcp list | remove <name>
 *
 * At a terminal `setup` is a guided setup: menus chosen with ↑↓ and Enter, the browser opened where a
 * token is made, each token checked as it is pasted. Without a terminal — an agent, a script — every
 * answer comes another way: a token from the environment variable of its own name, the channels from
 * --channels, the people from --users; a missing answer is an error that names it, and nothing is
 * written. A token is never taken as an argument: arguments show in `ps` and in shell history.
 *
 * What it writes: tokens to ~/.dsh/.env (mode 600), and the platform, channel and people lines of the
 * profile's deepbot row; `mcp add` also a row of its own for the server and its askTools entries. Nothing
 * else in either file changes. The bot's own agent cannot set up or
 * remove a platform: its commands may not write those files, and that is intended. Its sandbox confines
 * writes only, though, so start, stop and restart — calls to launchd — are not kept from it.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { dirname, join, resolve } from 'node:path'
import { stringWidth } from '../tui/render/width.js'
import { findSecrets } from '../tools/secret-patterns.js'
import {
  blankOrComment, deepbotRow, envSet, envValue, failed, indentOf, mergeIds, parseIds, quoted, readList, readProfile, routeKeys,
  scalar, storeEntries, storeRefs, TOKEN_SHAPED, whereIs, writeProfile, type DeepbotLists, type ListField, type ListKey, type Where,
} from './profile-yaml.js'
import { createServiceController } from './os-service.js'
import { readGatewayLogs, runDoctor } from './ops.js'
import { approvePairing, isValidPairingUser, listPairing, PAIRING_CODE_RE, pairingFile, rejectPairing } from '../core/pairing.js'

export { envSet, envValue, mergeIds, parseIds, readProfile, storeRefs, writeProfile, type DeepbotLists }

export const GATEWAY_COMMANDS = new Set(['setup', 'remove', 'start', 'stop', 'restart', 'status', 'manifest', 'mcp', 'doctor', 'logs', 'pair', 'env'])
const GATEWAY_LABEL = 'ai.deepbot.gateway'
const HEALTH_LABEL = 'ai.deepbot.health'
const PLUTIL = '/usr/bin/plutil'
const DOCS = 'https://github.com/rlaope/deepseek-bot/blob/master/docs/setup.md'
/** The probe calls a heartbeat older than this stale; status uses the same line. */
const STALE_MS = 5 * 60 * 1000

export interface RunResult { status: number | null; stdout: string; stderr: string }
export interface FetchResponse { ok: boolean; status: number; json(): Promise<any> }
export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<FetchResponse>

/** Everything that reaches outside this module, so a suite can run it with no launchctl, network or terminal. */
export interface GatewayIO {
  home: string
  env: Record<string, string | undefined>
  uid: number
  run: (cmd: string, args: string[]) => RunResult
  fetch: Fetch
  /** A question at the terminal, null when cancelled. Absent without a terminal: every answer must come another way. */
  ask?: (question: string, secret: boolean) => Promise<string | null>
  /** A menu at the terminal: the index chosen, 'back' (Esc) or 'quit' (Ctrl+C). Absent without a terminal. */
  choose?: (title: string, options: Choice[], initial: number) => Promise<number | 'back' | 'quit'>
  /** Open a link in the browser; false when it could not be. */
  openUrl?: (url: string) => boolean
  out: (text: string) => void
  err: (text: string) => void
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** How long a (re)start may take to connect. */
  waitMs?: number
  /** Target OS platform override for tests (defaults to `process.platform`). */
  platform?: string
}

// ── Platforms ─────────────────────────────────────────────────────────────────

type Platform = 'slack' | 'telegram' | 'discord' | 'local'
interface TokenSpec { key: string; label: string; shape: RegExp; expect: string }
interface PlatformSpec { tokens: TokenSpec[]; guide: string[]; whoami: string }

const PLATFORMS: Record<Platform, PlatformSpec> = {
  slack: {
    tokens: [
      { key: 'SLACK_BOT_TOKEN', label: 'Slack bot token', shape: /^xoxb-[A-Za-z0-9-]+$/, expect: 'xoxb-…' },
      { key: 'SLACK_APP_TOKEN', label: 'Slack app-level token', shape: /^xapp-[A-Za-z0-9-]+$/, expect: 'xapp-…' },
    ],
    guide: [
      'Slack: create the app from a manifest — `dsh gateway manifest slack`, then https://api.slack.com/apps → Create New App → From a manifest.',
      'Then Basic Information → App-Level Tokens → generate one with connections:write (xapp-…), and Install App → the bot token (xoxb-…).',
      `Without the manifest: ${DOCS}#slack`,
    ],
    whoami: 'a member id (U…): your profile → ⋮ → Copy member ID',
  },
  telegram: {
    tokens: [{ key: 'TELEGRAM_BOT_TOKEN', label: 'Telegram bot token', shape: /^\d+:[A-Za-z0-9_-]+$/, expect: '123456:AA…, from @BotFather' }],
    guide: [
      'Telegram: @BotFather → /newbot gives the token. In groups, turn privacy mode off (/setprivacy) for it to see messages.',
      `${DOCS}#telegram`,
    ],
    whoami: 'a numeric user id: @userinfobot replies with yours',
  },
  discord: {
    tokens: [{ key: 'DISCORD_BOT_TOKEN', label: 'Discord bot token', shape: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, expect: 'three parts separated by dots' }],
    guide: [
      'Discord: an application at https://discord.com/developers/applications → Bot → Reset Token; turn on the Message Content intent.',
      `${DOCS}#discord`,
    ],
    whoami: 'a numeric user id: Developer Mode on, then right-click your name → Copy User ID',
  },
  local: { tokens: [], guide: ['The terminal, dsh: no token.'], whoami: '' },
}
const isPlatform = (name: string | undefined): name is Platform => name !== undefined && Object.hasOwn(PLATFORMS, name)

/** The bot scopes docs/setup.md lists: im:history and mpim:history are what DMs (`message.im`) and group DMs (`message.mpim`) need. */
const SLACK_BOT_SCOPES = ['app_mentions:read', 'chat:write', 'channels:read', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'users:read', 'files:read', 'files:write', 'reactions:read', 'reactions:write']

/** A Slack app manifest with what docs/setup.md asks for: Socket Mode, the scopes, the events, interactivity. */
export function slackManifest(): Record<string, unknown> {
  return {
    display_information: { name: 'deepseek-bot', description: 'An always-on agent on DeepSeek Harness' },
    features: {
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: 'deepseek-bot', always_online: true },
    },
    oauth_config: { scopes: { bot: SLACK_BOT_SCOPES } },
    settings: {
      // The channel events let replyMode 'thread' hear a thread's messages without a mention; with 'mention' they are dropped.
      // A group DM's messages come only with message.mpim; Slack does not say that its mentions come as app_mention.
      event_subscriptions: { bot_events: ['app_mention', 'message.im', 'message.mpim', 'message.channels', 'message.groups'] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  }
}

// ── Ids ───────────────────────────────────────────────────────────────────────

const ID = /^[A-Za-z0-9_-]+$/
// YAML / .env / .credentials.yaml helpers live in ./profile-yaml.ts (re-exported above).

// ── Files ─────────────────────────────────────────────────────────────────────

/**
 * Write through a link to the file it names, by a rename. The mode is the file's own, or `mode` for a new
 * one — or `mode` always where `exact` (the credential file is 600 whatever it was).
 */
function writeFile(path: string, text: string, mode: number, exact = false): void {
  const target = existsSync(path) ? realpathSync(path) : path
  const final = !exact && existsSync(target) ? statSync(target).mode & 0o777 : mode
  const temp = join(dirname(target), `.${process.pid}.${Date.now()}.tmp`)
  // It holds the tokens until the rename: a failure on the way must not leave it beside them.
  try {
    writeFileSync(temp, text, { mode: 0o600 })
    chmodSync(temp, final)
    renameSync(temp, target)
  } catch (e) {
    rmSync(temp, { force: true })
    throw e
  }
}

const readText = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '')

function serviceController(io: GatewayIO) {
  return createServiceController({ platform: io.platform, uid: io.uid, run: io.run, err: io.err })
}

function paths(io: GatewayIO) {
  const dsh = join(io.home, '.dsh')
  const ctl = serviceController(io)
  return {
    dsh,
    env: join(dsh, '.env'),
    store: join(dsh, '.credentials.yaml'),
    health: join(dsh, 'slack-state', 'health.json'),
    log: join(dsh, 'slack-state', 'deepbot.log'),
    plist: ctl.unitPath(io.home, 'gateway'),
    healthPlist: ctl.unitPath(io.home, 'health'),
  }
}
type Paths = ReturnType<typeof paths>

const tilde = (io: GatewayIO, path: string) => (path.startsWith(`${io.home}/`) ? `~${path.slice(io.home.length)}` : path)

// ── The service ───────────────────────────────────────────────────────────────

function service(io: GatewayIO, label: string): { loaded: boolean; pid: number | null } {
  return serviceController(io).inspect(label === HEALTH_LABEL ? 'health' : 'gateway')
}

interface Health {
  pid?: number
  startedAt?: number
  connected?: boolean
  connectedAt?: number | null
  lastError?: string | null
  updatedAt?: number
  activeTurns?: number
  platforms?: Record<string, { connected?: boolean; connectedAt?: number | null; disconnectedAt?: number | null; lastError?: string | null }>
}
function readHealth(p: Paths): Health | null {
  try { return JSON.parse(readFileSync(p.health, 'utf8')) } catch { return null }
}

/** How long to watch, once a platform has connected, for another one failing after it. */
const SETTLE_MS = 5000

/**
 * Wait for a process started at or after `since` to say it is up: connected, where it serves a
 * messenger. With several, the health file has one flag for all of them and the first to connect sets
 * it, so this watches a little longer for a platform failing after it, and says what it cannot tell.
 */
async function reportConnection(io: GatewayIO, p: Paths, since: number, messengers: number): Promise<number> {
  const waitMs = io.waitMs ?? 60000
  const deadline = io.now() + waitMs
  const fresh = (h: Health | null) => h !== null && (h.startedAt ?? 0) >= since
  let health = readHealth(p)
  while (!(fresh(health) && (messengers === 0 || health.connected === true))) {
    if (io.now() >= deadline) {
      const last = fresh(health) && health.lastError ? ` — last error: ${health.lastError}` : ''
      io.err(`not connected within ${Math.round(waitMs / 1000)}s${last}. It may still be starting: dsh gateway status, and the log at ${tilde(io, p.log)}`)
      return 1
    }
    await io.sleep(1000)
    health = readHealth(p)
  }
  if (messengers === 0) { io.out(`running (pid ${health.pid ?? '?'})`); return 0 }
  if (messengers === 1) { io.out(`connected (pid ${health.pid ?? '?'})`); return 0 }
  await io.sleep(SETTLE_MS)
  const later = readHealth(p)
  if (fresh(later) && later.lastError) {
    io.err(`a platform connected, and another reported an error: ${later.lastError}. The log: ${tilde(io, p.log)}`)
    return 1
  }
  const plats = later?.platforms && typeof later.platforms === 'object' ? Object.entries(later.platforms as Record<string, { connected?: boolean }>) : []
  const up = plats.filter(([, s]) => s?.connected === true).map(([name]) => name)
  if (up.length > 0) {
    io.out(`connected (pid ${health.pid ?? '?'}) — ${up.join(', ')}`)
  } else {
    io.out(`connected (pid ${health.pid ?? '?'}) — a platform did; with ${messengers} the health file does not say which, so message the one you set up`)
  }
  return 0
}

async function restartGateway(io: GatewayIO, p: Paths, messengers: number, drainSeconds = 0): Promise<number> {
  if (drainSeconds > 0) {
    const ctl = serviceController(io)
    const drainDeadline = io.now() + drainSeconds * 1000
    const sample = () => {
      const current = readHealth(p)
      const st = ctl.inspect('gateway')
      const isAlive = st.pid !== null && (current?.pid === undefined || current.pid === st.pid)
      return { isAlive, active: isAlive ? Number(current?.activeTurns ?? 0) : 0 }
    }
    let snap = sample()
    if (snap.active > 0) {
      io.out(`draining ${snap.active} active turn(s) before restart (up to ${drainSeconds}s)…`)
      while (snap.active > 0 && io.now() < drainDeadline) {
        await io.sleep(500)
        snap = sample()
      }
      if (snap.active > 0) io.out(`drain window elapsed with ${snap.active} turn(s) still running — restarting now`)
      else if (snap.isAlive) io.out('all active turns finished — restarting now')
      else io.out('gateway process already exited — restarting now')
    }
  }
  io.out('restarting the gateway (a turn running now is cut off, and its conversation is told so)')
  const since = io.now()
  if (!serviceController(io).restart('gateway', true)) return 1
  return reportConnection(io, p, since, messengers)
}

async function start(io: GatewayIO, p: Paths, messengers: number): Promise<number> {
  if (!existsSync(p.plist)) {
    io.err('the gateway service is not installed: run install.sh, or service/install-service.sh in the source checkout')
    return 1
  }
  const ctl = serviceController(io)
  const gateway = ctl.inspect('gateway')
  const since = io.now()
  if (!gateway.loaded) {
    if (!ctl.start('gateway', p.plist)) return 1
  } else if (gateway.pid === null) {
    // Loaded with no process: launchd is between restarts of one that keeps exiting. Start it now and see.
    if (!ctl.restart('gateway', false)) return 1
  }
  // The probe was stopped with it; without it nothing restarts a gateway that drops.
  if (existsSync(p.healthPlist) && !ctl.inspect('health').loaded && !ctl.start('health', p.healthPlist)) return 1
  if (gateway.loaded && gateway.pid !== null) { io.out(`already running (pid ${gateway.pid})`); return 0 }
  return reportConnection(io, p, since, messengers)
}

function stop(io: GatewayIO, p: Paths): number {
  const ctl = serviceController(io)
  const gateway = ctl.inspect('gateway')
  const probe = ctl.inspect('health')
  if (!gateway.loaded && !probe.loaded) { io.out('not running'); return 0 }
  // The probe first: left running, it would try to restart the gateway, fail, and alert that it is down.
  if (probe.loaded && !ctl.stop('health')) return 1
  if (gateway.loaded && !ctl.stop('gateway')) {
    // The gateway is still up: put its probe back, or nothing restarts it when it drops.
    if (probe.loaded && existsSync(p.healthPlist)) ctl.start('health', p.healthPlist)
    return 1
  }
  io.out('stopped, with its health probe. Both start again at login, or with: dsh gateway start')
  return 0
}

// ── Tokens with the platform ──────────────────────────────────────────────────

type Verified = { ok: true; who: string; name?: string; app?: string } | { ok: false; reason: string; unreachable?: boolean }

/** The Slack app an app-level token belongs to: the part after `xapp-1-`, up to the next dash. */
const appOfAppToken = (token: string | undefined) => /^xapp-\d+-([A-Z0-9]+)-/.exec(token ?? '')?.[1]

/** Ask the platform who the token belongs to — and, for a Slack bot token, which app it is from. */
async function verifyToken(fetch: Fetch, key: string, token: string): Promise<Verified> {
  const call = async (url: string, init: { method?: string; headers?: Record<string, string> }) => {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) })
      let body: any = null
      try { body = await r.json() } catch { /* not JSON */ }
      return { status: r.status, ok: r.ok, body }
    } catch (e) {
      return { error: `could not reach ${new URL(url).host} (${String((e as Error)?.message ?? e)})` }
    }
  }
  const unreachable = (reason: string): Verified => ({ ok: false, reason, unreachable: true })
  const bearer = { Authorization: `Bearer ${token}` }
  if (key === 'SLACK_BOT_TOKEN') {
    const r = await call('https://slack.com/api/auth.test', { method: 'POST', headers: bearer })
    if ('error' in r) return unreachable(r.error)
    if (r.body?.ok !== true) return { ok: false, reason: `Slack refused it (${r.body?.error ?? `HTTP ${r.status}`})` }
    // Which app the bot is, to hold against the app-level token's; unknown when this is refused (users:read).
    const bot = r.body.bot_id ? await call(`https://slack.com/api/bots.info?bot=${encodeURIComponent(r.body.bot_id)}`, { method: 'GET', headers: bearer }) : null
    const app = bot !== null && !('error' in bot) && bot.body?.ok === true ? bot.body.bot?.app_id : undefined
    return { ok: true, who: `@${r.body.user} in ${r.body.team}`, name: r.body.user, ...(app ? { app } : {}) }
  }
  if (key === 'SLACK_APP_TOKEN') {
    // Asks for a Socket Mode URL and does not open it, so a running gateway's connection is untouched.
    const r = await call('https://slack.com/api/apps.connections.open', { method: 'POST', headers: bearer })
    if ('error' in r) return unreachable(r.error)
    return r.body?.ok === true ? { ok: true, who: 'Socket Mode is on' } : { ok: false, reason: `Slack refused it (${r.body?.error ?? `HTTP ${r.status}`})` }
  }
  if (key === 'TELEGRAM_BOT_TOKEN') {
    const r = await call(`https://api.telegram.org/bot${token}/getMe`, { method: 'GET' })
    if ('error' in r) return unreachable(r.error.split(token).join('…'))
    return r.body?.ok === true ? { ok: true, who: `@${r.body.result?.username}`, name: r.body.result?.username } : { ok: false, reason: `Telegram refused it (${r.body?.description ?? `HTTP ${r.status}`})` }
  }
  if (key === 'DISCORD_BOT_TOKEN') {
    const r = await call('https://discord.com/api/v10/users/@me', { method: 'GET', headers: { Authorization: `Bot ${token}` } })
    if ('error' in r) return unreachable(r.error)
    return r.ok && r.body?.id ? { ok: true, who: `${r.body.username} (${r.body.id})`, name: r.body.username } : { ok: false, reason: `Discord refused it (${r.body?.message ?? `HTTP ${r.status}`})` }
  }
  return { ok: false, reason: `no check for ${key}` }
}

/** Discord's application behind a bot token: its id (for the invite link), its intents, and who owns it. */
type DiscordApp = { ok: true; who: string; name: string; id: string; flags: number; owner: { id: string; username: string } | null } | { ok: false; reason: string; unreachable?: boolean }
async function discordApp(fetch: Fetch, token: string): Promise<DiscordApp> {
  try {
    const r = await fetch('https://discord.com/api/v10/applications/@me', { method: 'GET', headers: { Authorization: `Bot ${token}` }, signal: AbortSignal.timeout(10000) })
    let body: any = null
    try { body = await r.json() } catch { /* not JSON */ }
    if (!r.ok || !body?.id) return { ok: false, reason: `Discord refused it (${body?.message ?? `HTTP ${r.status}`})` }
    // An id goes into a link the person opens: digits, or nothing is believed of the answer.
    if (!/^\d+$/.test(String(body.id))) return { ok: false, reason: 'Discord answered with no application id' }
    const name = String(body.bot?.username ?? body.name ?? 'the bot')
    // A team's application has the team as its owner, a pseudo-user no one can be: the person is the team's owner.
    const person = body.team?.owner_user_id
      ? { id: String(body.team.owner_user_id), username: String(body.team.members?.find((m: any) => String(m?.user?.id) === String(body.team.owner_user_id))?.user?.username ?? 'the team owner') }
      : body.owner?.id ? { id: String(body.owner.id), username: String(body.owner.username ?? body.owner.id) } : null
    const owner = person !== null && /^\d+$/.test(person.id) ? person : null
    return { ok: true, who: `the bot "${name}"`, name, id: String(body.id), flags: Number(body.flags ?? 0), owner }
  } catch (e) {
    return { ok: false, reason: `could not reach discord.com (${String((e as Error)?.message ?? e)})`, unreachable: true }
  }
}

// ── Arguments ─────────────────────────────────────────────────────────────────

interface Options {
  positional: string[]; profile?: string; channels?: string; users?: string; verify: boolean; restart: boolean; json: boolean; help: boolean; drain?: string; add: boolean
  /** doctor / logs flags */
  fix: boolean; errors: boolean; lines?: string; watch: boolean; recall: boolean; health: boolean
  /** mcp add: the server's command line (after --), its environment, a URL instead, and the tools asked for. */
  command: string[] | null; env: string[]; url?: string; bearer?: string; ask: string[]; noAsk: boolean
}

const ALLOWED: Record<string, string[]> = {
  setup: ['--profile', '--channels', '--users', '--no-verify', '--no-restart', '--add'],
  remove: ['--profile', '--no-restart'],
  start: [], stop: [], restart: ['--drain'],
  status: ['--profile', '--json'],
  doctor: ['--profile', '--fix', '--json'],
  logs: ['--errors', '--watch', '--recall', '--health', '-n', '--lines'],
  pair: ['--profile', '--no-restart'],
  env: ['--profile', '--json'],
  manifest: [],
  mcp: ['--profile', '--no-restart', '--env', '--url', '--bearer', '--ask', '--no-ask'],
}

function parseOptions(command: string, argv: string[]): Options | { error: string } {
  const o: Options = { positional: [], verify: true, restart: true, json: false, help: false, add: false, fix: false, errors: false, watch: false, recall: false, health: false, command: null, env: [], ask: [], noAsk: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    // What follows -- is the server's own command line, its flags included.
    if (a === '--' && command === 'mcp') { o.command = argv.slice(i + 1); break }
    if (a === '-h' || a === '--help') { o.help = true; continue }
    if (!a.startsWith('-')) { o.positional.push(a); continue }
    if (!ALLOWED[command].includes(a)) return { error: `${command}: unknown option ${a}` }
    if (a === '--no-verify') o.verify = false
    else if (a === '--no-restart') o.restart = false
    else if (a === '--json') o.json = true
    else if (a === '--no-ask') o.noAsk = true
    else if (a === '--add') o.add = true
    else if (a === '--fix') o.fix = true
    else if (a === '--errors') o.errors = true
    else if (a === '--watch') o.watch = true
    else if (a === '--recall') o.recall = true
    else if (a === '--health') o.health = true
    else {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) return { error: `${a} needs a value` }
      if (a === '--env' || a === '--ask') o[a.slice(2) as 'env' | 'ask'].push(value)
      else if (a === '-n' || a === '--lines') o.lines = value
      else o[a.slice(2) as 'profile' | 'channels' | 'users' | 'url' | 'bearer' | 'drain'] = value
      i++
    }
  }
  return o
}

const GATEWAY_USAGE = `dsh gateway — connect the bot to a messenger, and run its service

  dsh gateway setup                 at a terminal: pick a messenger with ↑↓ and Enter, and follow along
  dsh gateway setup <slack|telegram|discord|local> [--channels <ids|*>] [--users <ids>] [--profile <name>] [--no-verify] [--no-restart]
  dsh gateway remove <slack|telegram|discord|local> [--profile <name>] [--no-restart]
  dsh gateway start | stop | restart
  dsh gateway status [--json] [--profile <name>]
  dsh gateway doctor [--fix] [--json] [--profile <name>]
  dsh gateway logs [--errors] [--watch|--recall|--health] [-n <lines>]
  dsh gateway pair [list | approve <CODE> | reject <CODE>] [--profile <name>] [--no-restart]
  dsh gateway env [check] [--profile <name>] [--json]
  dsh gateway manifest slack
  dsh gateway mcp add <name> [--env NAME[=value]]... [--ask <tool>]... [--no-ask] [--profile <name>] [--no-restart] -- <command> [args...]
  dsh gateway mcp add <name> --url <url> [--bearer NAME] [--ask <tool>]... [--no-ask] [--profile <name>] [--no-restart]
  dsh gateway mcp list [--profile <name>]
  dsh gateway mcp remove <name> [--profile <name>] [--no-restart]

  setup       at a terminal, a guided setup: the browser opens where each token is made, each token is
              checked as it is pasted, and a restart is offered at the end. Without a terminal (an
              agent, a script) it saves the platform's tokens to ~/.dsh/.env, checks them, adds the
              platform to the profile and restarts the gateway. A token is read from the environment
              variable of its name (SLACK_BOT_TOKEN and SLACK_APP_TOKEN, TELEGRAM_BOT_TOKEN,
              DISCORD_BOT_TOKEN) — never taken as an argument. One the DeepSeek Harness app already
              holds (~/.dsh/.credentials.yaml) is used as it is; change that one in the app.
              A flag, or a platform's token in the environment, means a script: the guided setup is
              skipped even at a terminal. One messenger at a time, beside the terminal: a new one
              replaces the one there (its tokens stay where they are).
  --channels  channel ids to answer in, added to the list; * for every channel the bot is in
  --users     user ids that may talk to it, added to allowedUsers; with none listed anyone who can
              reach the bot may
  --no-verify do not ask the platform whether the tokens work
  remove      takes the platform out of the profile; its tokens stay where they are
  stop        stops the gateway and its health probe, until the next login or start
  status      exit 0 when the gateway runs, is connected and has its tokens; --json for a program
  manifest    a Slack app manifest: api.slack.com/apps → Create New App → From a manifest
  mcp add     connects an MCP server, whose tools the agent then has as mcp__<name>__<tool>: a row for it in
              the profile, its credentials in ~/.dsh/.env, and a restart. A local server is the command
              after --, found on PATH and written by its absolute path (the gateway's PATH is launchd's);
              a hosted one is --url. --env NAME passes a credential, read from the environment variable
              of that name (or asked for at a terminal), never taken as an argument; NAME=value passes a
              setting that is not a secret, written into the profile. --bearer NAME sends one as
              "Authorization: Bearer". Every call of its tools is asked for in the conversation, as a
              destructive command is; --ask <tool> asks for only those (a trailing * names every tool
              that starts with it), --no-ask for none.
  mcp list    the MCP servers in the profile, and whether each credential they read is set
  mcp remove  takes out a server mcp add put in, and its askTools entries; its credentials stay

  Exit: 0 done; 1 failed, not connected, or a platform that could not be reached; 2 a missing or
  invalid answer (nothing written); 130 cancelled.
`

// ── Commands ──────────────────────────────────────────────────────────────────

function profileName(io: GatewayIO, p: Paths, given: string | undefined): string {
  if (given !== undefined) return given
  if (io.env.DEEPBOT_PROFILE) return io.env.DEEPBOT_PROFILE
  if (existsSync(p.plist)) {
    const r = io.run(PLUTIL, ['-extract', 'EnvironmentVariables.DEEPBOT_PROFILE', 'raw', '-o', '-', p.plist])
    if (r.status === 0 && r.stdout.trim() !== '') return r.stdout.trim()
  }
  return 'agent'
}

interface Loaded { name: string; path: string; text: string; lists: DeepbotLists }
function loadProfile(io: GatewayIO, p: Paths, given: string | undefined): Loaded | { error: string; code: number } {
  const name = profileName(io, p, given)
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)) return { error: `not a profile name: ${name}`, code: 2 }
  const path = join(p.dsh, 'profiles', name, 'cordis.patch.yml')
  if (!existsSync(path)) return { error: `no profile at ${tilde(io, path)}: install deepseek-bot first (install.sh), or name one with --profile`, code: 1 }
  const text = readFileSync(path, 'utf8')
  const lists = readProfile(text)
  if ('error' in lists) return { error: `${tilde(io, path)}: ${lists.error}. Edit the deepbot row by hand.`, code: 1 }
  return { name, path, text, lists }
}

const messengersOf = (platforms: string[]) => platforms.filter((name) => name !== 'local')
const describeChannels = (ids: string[]) => (ids.includes('*') ? '* (every channel the bot is in)' : ids.join(', '))
const describeUsers = (ids: string[]) => (ids.length === 0 ? 'anyone who can reach the bot' : ids.join(', '))

async function setup(io: GatewayIO, p: Paths, o: Options): Promise<number> {
  const named = o.positional[0]
  if (named !== undefined && !isPlatform(named)) { io.err(`setup: ${named} is not one of slack, telegram, discord or local\n\n${GATEWAY_USAGE}`); return 2 }
  const platform = named as Platform | undefined
  // At a terminal it is the guided setup: a menu, the browser, each token checked as it is pasted — unless
  // the answers came with it. A flag, or a token in the environment, means a script or an agent at a
  // terminal: those take the path below, where nothing they said is dropped.
  const given = o.channels !== undefined || o.users !== undefined || !o.verify || !o.restart
    || (platform !== undefined && PLATFORMS[platform].tokens.some((t) => io.env[t.key]))
  if (io.choose !== undefined && io.ask !== undefined && !given) return wizard(io, p, o, platform)
  // Without one — an agent, a script — every answer comes from the environment and the flags, and nothing is asked.
  if (platform === undefined) { io.err(`setup: which platform? slack, telegram, discord or local — or run it at a terminal for the guided setup\n\n${GATEWAY_USAGE}`); return 2 }
  const spec = PLATFORMS[platform]
  const channels = o.channels === undefined ? undefined : parseIds(o.channels, true)
  if (channels === null) { io.err(`--channels: ids are letters, digits, - and _, separated by spaces or commas, or * alone (got: ${o.channels})`); return 2 }
  const users = o.users === undefined ? undefined : parseIds(o.users, false)
  if (users === null) { io.err(`--users: ids are letters, digits, - and _, separated by spaces or commas (got: ${o.users})`); return 2 }
  const profile = loadProfile(io, p, o.profile)
  if ('error' in profile) { io.err(profile.error); return profile.code }
  const { lists } = profile

  for (const line of spec.guide) io.out(line)

  // Tokens: every answer is gathered and checked before anything is written.
  const envText = readText(p.env)
  const store = storeEntries(readText(p.store))
  const tokens: TokenAnswer[] = []
  const missing: string[] = []
  for (const t of spec.tokens) {
    const given = io.env[t.key]?.trim()
    // A harness set up before this: a token the app already holds is used as it is. Another one cannot be put
    // in its place from here — the harness reads the app's store before ~/.dsh/.env, and this never writes it.
    // The same token given again is not a conflict (an agent re-running setup); it is compared in memory only.
    if (store.has(t.key)) {
      if (given && given !== store.get(t.key)) {
        io.err(`${t.key} is held by the DeepSeek Harness app (${tilde(io, p.store)}), which the harness reads before ${tilde(io, p.env)}: one written here would never be read. Change it in the app. Nothing was written.`)
        return 2
      }
      io.out(`${t.key}: held by the DeepSeek Harness app${given ? ' (the same token)' : ''}, used as it is`)
      continue
    }
    if (!given) {
      if (envValue(envText, t.key) !== undefined) io.out(`${t.key}: already set, kept`)
      else missing.push(t.key)
      continue
    }
    if (!t.shape.test(given)) { io.err(`${t.key} does not look like a ${t.label} (expected ${t.expect}); nothing was written`); return 2 }
    tokens.push({ key: t.key, value: given, from: 'from the environment' })
  }
  if (missing.length > 0) {
    io.err(`missing: ${missing.join(', ')}. Give ${missing.length > 1 ? 'them as environment variables' : 'it as an environment variable'} — ${missing.map((k) => `${k}=…`).join(' ')} dsh gateway setup ${platform}${io.ask === undefined ? ' — or run dsh gateway setup at a terminal' : ' — or run dsh gateway setup with no flags, for the guided setup'}. Nothing was written.`)
    return 2
  }
  if (o.verify) {
    let botApp: string | undefined
    for (const t of tokens) {
      const r = await verifyToken(io.fetch, t.key, t.value)
      // Refused is a wrong answer (2); unreachable says nothing about the token (1).
      if (r.ok === false) { io.err(`${t.key}: ${r.reason}. Nothing was written (--no-verify skips this check).`); return r.unreachable ? 1 : 2 }
      io.out(`${t.key}: works — ${r.who}`)
      if (t.key === 'SLACK_BOT_TOKEN') botApp = r.app
    }
    // Two tokens from two apps both work, and the bot then listens as one app and posts as another. Held
    // against the app-level token the harness will read: the app's store before anything in ~/.dsh/.env.
    const appToken = store.has('SLACK_APP_TOKEN') ? store.get('SLACK_APP_TOKEN') : (tokens.find((t) => t.key === 'SLACK_APP_TOKEN')?.value ?? envValue(envText, 'SLACK_APP_TOKEN'))
    const appApp = appOfAppToken(appToken)
    if (botApp !== undefined && appApp !== undefined && botApp !== appApp) {
      io.err(`the bot token is from Slack app ${botApp} and the app-level token from ${appApp}: both must come from one app. Nothing was written.`)
      return 2
    }
  }

  const written = commitPlatform(p, profile, platform, tokens, channels, users, false, o.add)
  if (failed(written)) { io.err(`${tilde(io, profile.path)}: ${written.error}. Nothing was written.`); return 1 }
  const { next } = written
  for (const t of tokens) io.out(`${t.key}: saved to ${tilde(io, p.env)} (${t.from})`)
  io.out(`profile ${profile.name}: platform ${next.platform.join(', ')}`)
  io.out(`  channels: ${describeChannels(next.targetChannels)}`)
  io.out(`  people:   ${describeUsers(next.allowedUsers)}`)
  if (written.replaced.length > 0) io.out(`  note: ${platform} replaces ${written.replaced.join(', ')} — one messenger at a time; its tokens stay where they are`)
  if (written.channelsReset) io.out(`  note: the channel list was ${written.replaced.join(', ')}'s; it now answers in every ${platform} channel it is in (--channels narrows it)`)
  else if (platform !== 'local' && channels === undefined && !next.targetChannels.includes('*')) io.out(`  note: it answers only in the channels listed; add this platform's with --channels`)
  if (platform !== 'local' && users === undefined) {
    io.out(next.allowedUsers.length === 0
      ? `  note: anyone who can message the bot on ${platform} can run it; --users limits who (${spec.whoami})`
      : `  note: no one on ${platform} is answered until their id is in allowedUsers: --users (${spec.whoami})`)
  }

  if (!written.changed) { io.out('nothing changed'); return 0 }
  return applyChange(io, p, o, next.platform)
}

interface TokenAnswer { key: string; value: string; from: string }

/**
 * Write a platform's tokens to ~/.dsh/.env and its lists to the deepbot row. Nothing is restarted here.
 *
 * One messenger at a time, beside the terminal: the composite transport sends every conversation the
 * terminal does not claim to the first messenger, so a second one listed would never be answered. A new
 * messenger replaces the one there; the old one's channel ids mean nothing to it, so a narrowed channel
 * list starts again at every channel, and its people are replaced by the ones given (kept when none are,
 * which answers nobody new: closed, not open).
 */
function commitPlatform(p: Paths, profile: Loaded, platform: Platform, tokens: TokenAnswer[], channels: string[] | undefined, users: string[] | undefined, replaceUsers = false, add = false): { error: string } | { next: DeepbotLists; changed: boolean; replaced: string[]; channelsReset: boolean } {
  const { lists } = profile
  // The gateway refuses to start with replyMode thread or all on Discord or Telegram (Slack's only): said here, before
  // anything is written, rather than as a gateway that does not come up.
  if (platform === 'discord' || platform === 'telegram') {
    const lines = profile.text.split('\n')
    const row = deepbotRow(lines)
    const mode = 'error' in row ? null : readList(lines, row, 'replyMode')
    const value = mode === null || failed(mode) ? null : mode.values[0]
    if (value === 'thread' || value === 'all') return { error: `replyMode is ${value}, which works on Slack only: on ${platform} it would do nothing, and the gateway would not start with it. Set replyMode: mention in the deepbot row, then run this again` }
  }
  const replaced = platform === 'local' || add ? [] : messengersOf(lists.platform).filter((name) => name !== platform)
  const kept = lists.platform.filter((name) => !replaced.includes(name))
  const terminal = kept.includes('local') || platform === 'local'
  const switched = replaced.length > 0
  const channelsReset = switched && channels === undefined && !lists.targetChannels.includes('*')
  const next: DeepbotLists = {
    platform: kept.includes(platform) ? kept : [...kept, platform],
    targetChannels: switched
      ? (channels === undefined || channels.includes('*') ? ['*'] : [...channels, ...(terminal ? ['tui'] : [])])
      : mergeIds(lists.targetChannels, platform === 'local' ? [...(channels ?? []), 'tui'] : (channels ?? [])),
    allowedUsers: users === undefined ? lists.allowedUsers : switched || replaceUsers ? users : mergeIds(lists.allowedUsers, users),
  }
  const text = writeProfile(profile.text, next)
  if (typeof text !== 'string') return text
  const envText = readText(p.env)
  let env = envText
  for (const t of tokens) env = envSet(env, t.key, t.value)
  if (env !== envText) writeFile(p.env, env, 0o600, true)
  if (text !== profile.text) writeFile(profile.path, text, 0o644)
  return { next, changed: env !== envText || text !== profile.text, replaced, channelsReset }
}

async function applyChange(io: GatewayIO, p: Paths, o: Options, platforms: string[]): Promise<number> {
  if (!o.restart) { io.out('not restarted (--no-restart): it takes effect at the next start — dsh gateway restart'); return 0 }
  if (!service(io, GATEWAY_LABEL).loaded) { io.out('the gateway is not running; it takes effect when it starts — dsh gateway start'); return 0 }
  return restartGateway(io, p, messengersOf(platforms).length)
}

async function remove(io: GatewayIO, p: Paths, o: Options): Promise<number> {
  const platform = o.positional[0]
  if (!isPlatform(platform)) { io.err('remove: which platform? slack, telegram, discord or local'); return 2 }
  const profile = loadProfile(io, p, o.profile)
  if ('error' in profile) { io.err(profile.error); return profile.code }
  const { platform: current } = profile.lists
  if (!current.includes(platform)) { io.out(`${platform} is not in profile ${profile.name}; nothing changed`); return 0 }
  const rest = current.filter((name) => name !== platform)
  if (rest.length === 0) { io.err(`${platform} is the only platform in profile ${profile.name}; the gateway needs one. Set up another first.`); return 1 }
  const text = writeProfile(profile.text, { platform: rest })
  if (typeof text !== 'string') { io.err(`${tilde(io, profile.path)}: ${text.error}. Nothing was written.`); return 1 }
  writeFile(profile.path, text, 0o644)
  io.out(`profile ${profile.name}: platform ${rest.join(', ')}`)
  if (tokenKeys(platform).length > 0) io.out(`  its tokens stay where they are: ${tokenKeys(platform).join(', ')}`)
  return applyChange(io, p, o, rest)
}
const tokenKeys = (platform: Platform) => PLATFORMS[platform].tokens.map((t) => t.key)

interface Status {
  service: { installed: boolean; running: boolean; pid: number | null }
  profile: { name: string; path: string; platforms: string[]; channels: string[]; allowedUsers: string[] } | { error: string }
  /** Where a running gateway finds each credential: the app's store, ~/.dsh/.env, or nowhere (null). */
  credentials: Record<string, Where>
  health: { connected: boolean; connectedAt: number | null; lastError: string | null; heartbeatAgeMs: number | null } | null
  healthy: boolean
}

function status(io: GatewayIO, p: Paths, o: Options): number {
  const gateway = service(io, GATEWAY_LABEL)
  const loaded = loadProfile(io, p, o.profile)
  const envText = readText(p.env)
  const held = storeRefs(readText(p.store))
  const credentials: Record<string, Where> = {}
  const platforms = 'error' in loaded ? [] : loaded.lists.platform
  const platformKeys = platforms.filter(isPlatform).flatMap(tokenKeys)
  for (const key of platformKeys) credentials[key] = whereIs(key, held, envText)
  const needed = platformKeys.every((key) => credentials[key] !== null)
  // The model's key — reported, not required: the harness may reach its model another way (a subscription is unverified here).
  const routed = routeKeys('error' in loaded ? '' : loaded.text)
  const modelKeys = routed.length > 0 ? routed : ['DEEPSEEK_API_KEY']
  for (const key of modelKeys) credentials[key] = whereIs(key, held, envText)
  const h = readHealth(p)
  const age = h?.updatedAt === undefined ? null : io.now() - h.updatedAt
  const connected = messengersOf(platforms).length === 0 || h?.connected === true
  const s: Status = {
    service: { installed: existsSync(p.plist), running: gateway.loaded && gateway.pid !== null, pid: gateway.pid },
    profile: 'error' in loaded ? { error: loaded.error } : { name: loaded.name, path: loaded.path, platforms, channels: loaded.lists.targetChannels, allowedUsers: loaded.lists.allowedUsers },
    credentials,
    health: h === null ? null : { connected: h.connected === true, connectedAt: h.connectedAt ?? null, lastError: h.lastError ?? null, heartbeatAgeMs: age },
    healthy: false,
  }
  // The health file must be the running process's: a gateway that never started its plugin leaves the last one's.
  s.healthy = s.service.running && h?.pid === gateway.pid && !('error' in s.profile) && needed && connected && age !== null && age < STALE_MS
  if (o.json) { io.out(JSON.stringify(s, null, 2)); return s.healthy ? 0 : 1 }

  io.out(`service    ${s.service.running ? `running (pid ${s.service.pid})`
    : gateway.loaded ? 'loaded, not running — launchd restarts it; if it keeps exiting, see the log and dsh gateway restart'
    : s.service.installed ? 'stopped — dsh gateway start' : 'not installed — install.sh'}`)
  if ('error' in s.profile) io.out(`profile    ${s.profile.error}`)
  else {
    io.out(`profile    ${s.profile.name} (${tilde(io, s.profile.path)})`)
    io.out(`platforms  ${s.profile.platforms.join(', ')}`)
    io.out(`channels   ${describeChannels(s.profile.channels)}`)
    io.out(`people     ${describeUsers(s.profile.allowedUsers)}`)
  }
  const found = (where: Where) => (where === 'store' ? 'set (DeepSeek Harness app)' : where === 'dotenv' ? `set (${tilde(io, p.env)})` : 'missing')
  io.out(`tokens     ${'error' in loaded ? 'unknown — the profile could not be read' : platformKeys.map((k) => `${k} ${found(credentials[k])}`).join(', ') || 'none needed'}`)
  if (h !== null && s.service.running && h.pid !== gateway.pid) io.out(`           the health file is from pid ${h.pid ?? '?'}, not the running ${gateway.pid}: its plugin has not started`)
  io.out(`model key  ${modelKeys.map((k) => `${k} ${credentials[k] === null ? `not in the DeepSeek Harness app or ${tilde(io, p.env)}` : found(credentials[k])}`).join(', ')}${routed.length === 0 ? ' — DeepSeek\'s own API, the default route; a route in the profile names its own key' : ''}`)
  if (h === null) io.out('health     no health file yet — the gateway has not started')
  else {
    const since = h.connectedAt ? ` since ${new Date(h.connectedAt).toISOString()}` : ''
    const beat = age === null ? '' : `, heartbeat ${Math.round(age / 1000)}s ago${age >= STALE_MS ? ' (stale)' : ''}`
    io.out(`health     ${h.connected === true ? `connected${since}` : 'not connected'}${beat}${h.lastError ? ` — last error: ${h.lastError}` : ''}`)
  }
  return s.healthy ? 0 : 1
}

// ── MCP servers ───────────────────────────────────────────────────────────────
//
// A server is a row of the harness's own MCP client in the profile (docs/setup.md, MCP servers). What makes one
// by hand go wrong is what this writes for you: the program by its absolute path, since launchd's PATH finds no
// npx; a credential in ~/.dsh/.env, which the harness loads into its environment at start, read by the row with
// !!js process.env.NAME — the app's store is not in that environment, and the agent home's .env is refused; and
// askTools, without which the server's tools pass every gate the adapter has.

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
// The harness's own pattern, without `__` or an `_` at either end: one server's mcp__a__ prefix would otherwise cover
// another's tools (mcp__a__b__…, mcp__a___…).
const SERVER_NAME = /^(?!_)(?!.*__)(?!.*_$)[A-Za-z0-9_-]{1,32}$/
const ENV_NAME = /^(?!__)[A-Za-z_][A-Za-z0-9_]*$/
/** A name that holds a credential, by its words: GITHUB_TOKEN, DB_PASSWORD, api_key — not KEYBOARD_LAYOUT. */
const SECRET_NAME = /(^|[_-])(KEY|APIKEY|TOKEN|SECRET|PASS|PASSWORD|PASSWD|AUTH|CREDENTIALS?|PRIVATE|COOKIE|SESSION|PAT)([_-]|$)/i
/** A server flag that takes a credential as its value: `--token abc`, `--api-key=abc`. */
const SECRET_FLAG = /^--?(token|api-?key|key|secret|password|passwd|access-token|auth-token|bearer)$/i
/** A value that is a credential by its shape. */
const looksSecret = (value: string) => TOKEN_SHAPED.test(value) || findSecrets(value).length > 0
/** A value left as the placeholder it was copied from: `…`, `...`, `<token>`. */
const PLACEHOLDER = /^(…|\.\.\.|<[^>]*>)$|…/
const CONTROL = /[\u0000-\u001f\u007f]/
/** A tool name after its server's prefix, as askTools takes it: a trailing * names every tool that starts with it. */
const TOOL_PATTERN = /^[A-Za-z0-9_-]*\*?$/
/** What a row this command wrote starts with, so `mcp remove` takes out only those. */
const MCP_MARK = (name: string) => `# Added by \`dsh gateway mcp add ${name}\`; \`dsh gateway mcp remove ${name}\` takes it out.`
/**
 * Names the harness refuses from a .env file, and refuses to start with (dsh-app-boot's isBootstrapOnly; the
 * proxy names alone are allowed in ~/.dsh/.env). A credential under one of them cannot go there.
 */
const BOOTSTRAP_ONLY = new Set(['PATH', 'HOME', 'USERPROFILE', 'SHELL', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'LD_PRELOAD',
  'LD_LIBRARY_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'PERL5OPT', 'PERL5LIB', 'PYTHONSTARTUP', 'PYTHONPATH',
  'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'PYTHONHOME', 'GIT_SSH', 'GIT_SSH_COMMAND',
  'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT', 'EDITOR', 'VISUAL', 'PAGER', 'BROWSER', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_SEARCH_BASE_URL', 'SSL_CERT_FILE',
  'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_TLS_REJECT_UNAUTHORIZED'])
const bootstrapOnly = (name: string) => BOOTSTRAP_ONLY.has(name.toUpperCase()) || /^(DSH_|XDG_|DYLD_|BASH_FUNC_)/i.test(name)

/** One MCP client row of the profile, wherever it is: as this command writes it, or by hand. */
export interface McpRow { id: string; serverName: string | null; transport: string | null; target: string | null; reads: string[]; start: number; end: number; ours: boolean }

/** The profile's MCP client rows. `start`/`end` are the row's lines; for one of ours, its whole block, mark included. */
export function mcpRows(text: string): McpRow[] {
  const lines = text.split('\n')
  const rows: McpRow[] = []
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)- id:\s*['"]?([^'"\s#]+)['"]?\s*(#.*)?$/.exec(lines[i])
    if (head === null) continue
    let end = i + 1
    while (end < lines.length && (blankOrComment(lines[end]) || indentOf(lines[end]).length > head[1].length)) end++
    while (end > i + 1 && blankOrComment(lines[end - 1])) end--
    const body = lines.slice(i + 1, end)
    const field = (key: string) => {
      for (const line of body) {
        const m = new RegExp(`^\\s+${key}:\\s*(.*?)\\s*(#.*)?$`).exec(line)
        if (m !== null) { const v = scalar(m[1]); return failed(v) ? m[1] : v }
      }
      return null
    }
    if (field('name') !== MCP_CLIENT) continue
    const reads = [...new Set(body.join('\n').match(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g) ?? [])].map((r) => r.slice('process.env.'.length))
    // Ours: the mark, its insert, and this row alone in it — what follows is the next top-level row, or nothing.
    const next = lines.slice(end).find((line) => !blankOrComment(line))
    const ours = head[1] === '    ' && lines[i - 1] === '- insert:' && lines[i - 2] === MCP_MARK(String(field('serverName'))) && (next === undefined || /^[^\s#]/.test(next))
    rows.push({ id: head[2], serverName: field('serverName'), transport: field('transport'), target: field('command') ?? field('url'), reads, start: ours ? i - 2 : i, end, ours })
  }
  return rows
}

/** A program on PATH (or a path), as an absolute path; null when there is none that runs. */
function executable(io: GatewayIO, name: string): string | null {
  const runs = (path: string) => { try { const st = statSync(path); return st.isFile() && (st.mode & 0o111) !== 0 } catch { return false } }
  if (name.includes('/')) { const path = resolve(name); return runs(path) ? path : null }
  for (const dir of (io.env.PATH ?? '').split(':')) if (dir.startsWith('/') && runs(join(dir, name))) return join(dir, name)
  return null
}

/** The askTools entries a server's --ask, or its default (every tool), names. */
function askedTools(name: string, o: Options): string[] | { error: string } {
  if (o.noAsk) return []
  if (o.ask.length === 0) return [`mcp__${name}__*`]
  const tools = o.ask.map((tool) => tool.startsWith(`mcp__${name}__`) ? tool.slice(`mcp__${name}__`.length) : tool)
  const bad = tools.find((tool) => tool === '' || !TOOL_PATTERN.test(tool))
  if (bad !== undefined) return { error: `--ask ${JSON.stringify(bad)}: a tool's name, letters, digits, - and _, or the start of one followed by * (a tool with other characters in its name is renamed by the harness: name it with *)` }
  return tools.map((tool) => `mcp__${name}__${tool}`)
}

/** A credential as ~/.dsh/.env holds it, read back the same by the harness's parser; null when it cannot be. */
function envEncoded(value: string): string | null {
  if (CONTROL.test(value)) return null
  if (!/[#"`\\$\s]/.test(value) && !/^'/.test(value)) return value
  // Single quotes are read as they are; double quotes expand \n, so they are used only without a backslash or a ".
  if (!value.includes("'")) return `'${value}'`
  return value.includes('"') || value.includes('\\') ? null : `"${value}"`
}

/** The deepbot row's askTools, read as setup reads its lists; [] when it has none. */
function askToolsOf(text: string): string[] | { error: string } {
  const lines = text.split('\n')
  const row = deepbotRow(lines)
  if ('error' in row) return row
  const field = readList(lines, row, 'askTools')
  if (failed(field)) return field
  return field === null ? [] : field.values
}

/** The text without the deepbot row's askTools line (or list). */
function dropAskTools(text: string): string | { error: string } {
  const lines = text.split('\n')
  const row = deepbotRow(lines)
  if ('error' in row) return row
  const field = readList(lines, row, 'askTools')
  if (failed(field)) return field
  return field === null ? text : [...lines.slice(0, field.line), ...lines.slice(field.end)].join('\n')
}

async function mcp(io: GatewayIO, p: Paths, o: Options): Promise<number> {
  const [sub, name] = o.positional
  if (sub !== 'add' && sub !== 'list' && sub !== 'remove') { io.err(`mcp: add, list or remove\n\n${GATEWAY_USAGE}`); return 2 }
  if (sub === 'list' ? name !== undefined : name === undefined) { io.err(sub === 'list' ? 'mcp list: takes no name' : `mcp ${sub}: which server? a name of letters, digits, - and _`); return 2 }
  if (sub !== 'add' && (o.command !== null || o.env.length > 0 || o.url !== undefined || o.bearer !== undefined || o.ask.length > 0 || o.noAsk)) { io.err(`mcp ${sub}: takes only --profile${sub === 'remove' ? ' and --no-restart' : ''}`); return 2 }
  const profile = loadProfile(io, p, o.profile)
  if ('error' in profile) { io.err(profile.error); return profile.code }
  const rows = mcpRows(profile.text)
  const asks = askToolsOf(profile.text)
  const envText = readText(p.env)
  // Listing does not need askTools read: an entry this cannot parse shows as unknown.
  if (sub === 'list') return mcpList(io, p, profile, rows, failed(asks) ? null : asks, envText)
  if (failed(asks)) { io.err(`${tilde(io, profile.path)}: ${asks.error}. Edit the deepbot row by hand.`); return 1 }
  if (!SERVER_NAME.test(name)) { io.err(`mcp ${sub}: ${name} is not a server name: letters, digits, - and _ (no __), up to 32 (its tools are mcp__<name>__<tool>)`); return 2 }
  if (sub === 'remove') return mcpRemove(io, p, o, profile, rows, asks, name)

  // ── add: every answer is gathered and checked before anything is written.
  const nothing = 'Nothing was written.'
  const taken = rows.find((r) => r.serverName === name || r.id === `mcp-${name}`)
  if (taken !== undefined) { io.err(`${name} is already in profile ${profile.name} (line ${taken.start + 1}): dsh gateway mcp remove ${name} first${taken.ours ? '' : ', or edit that row by hand'}. ${nothing}`); return 2 }
  if ((o.command === null || o.command.length === 0) === (o.url === undefined)) { io.err(`mcp add: the server's command after --, or --url for a hosted one (one of the two)\n\n${GATEWAY_USAGE}`); return 2 }
  if (o.url !== undefined && o.env.length > 0) { io.err('--env is for a local server, which runs with an environment; a hosted one takes its credential as --bearer NAME'); return 2 }
  if (o.url === undefined && o.bearer !== undefined) { io.err('--bearer is for a hosted server (--url); a local one takes its credential as --env NAME'); return 2 }
  // A credential is never an argument: arguments show in `ps` and in shell history, and the profile is no credential file.
  const asArgument = (where: string) => `${where} looks like a credential: give it by name, --env NAME (or --bearer NAME), its value from the environment or asked for at a terminal — never as an argument. ${nothing}`
  if (o.url !== undefined) {
    let url: URL | null = null
    try { url = new URL(o.url) } catch { /* refused below */ }
    if (url === null || !/^https?:$/.test(url.protocol) || CONTROL.test(o.url) || /['"\s]/.test(o.url)) { io.err('--url: an http(s) address'); return 2 }
    if (url.username !== '' || url.password !== '' || [...url.searchParams.keys()].some((k) => SECRET_NAME.test(k)) || looksSecret(o.url)) { io.err(asArgument('the URL')); return 2 }
  } else {
    const args = o.command.slice(1)
    if (o.command.some((a) => CONTROL.test(a))) { io.err(`mcp add: an argument with a line break or a control character. ${nothing}`); return 2 }
    // `--token abc`, `--api-key=abc`, a URL with a password in it, or a value shaped like a token anywhere.
    const withPassword = (a: string) => { try { const u = new URL(a); return u.password !== '' } catch { return false } }
    const flagged = args.findIndex((a, i) => looksSecret(a) || withPassword(a) || SECRET_FLAG.test(a.split('=')[0]) && a.includes('=') || (i > 0 && SECRET_FLAG.test(args[i - 1])))
    if (flagged !== -1) { io.err(asArgument(`the server's argument ${flagged + 1}`)); return 2 }
  }
  const settings: Array<[string, string]> = []
  const secrets: string[] = []
  for (const entry of o.env) {
    const [key, ...rest] = entry.split('=')
    if (!ENV_NAME.test(key)) { io.err(`--env: ${key} is not a variable name`); return 2 }
    if (rest.length === 0) { secrets.push(key); continue }
    const value = rest.join('=')
    if (SECRET_NAME.test(key) || looksSecret(value)) { io.err(asArgument(`--env ${key}=…`)); return 2 }
    if (CONTROL.test(value)) { io.err(`--env ${key}: a value with a line break or a control character. ${nothing}`); return 2 }
    settings.push([key, value])
  }
  if (o.bearer !== undefined) {
    if (!ENV_NAME.test(o.bearer)) { io.err(`--bearer: the name of the variable that holds it (got ${o.bearer.includes('=') ? `${o.bearer.split('=')[0]}=…` : JSON.stringify(o.bearer)}); its value comes from the environment, never as an argument. ${nothing}`); return 2 }
    secrets.push(o.bearer)
  }
  const names = [...settings.map(([k]) => k), ...secrets]
  const twice = names.find((k, i) => names.indexOf(k) !== i)
  if (twice !== undefined) { io.err(`${twice} is given twice. ${nothing}`); return 2 }
  for (const key of secrets) if (bootstrapOnly(key)) { io.err(`${key} is a name the harness takes only from the environment it is started in, and refuses in ~/.dsh/.env — it would not start. Use another name. ${nothing}`); return 2 }
  if (o.noAsk && o.ask.length > 0) { io.err(`--ask and --no-ask together: one or the other. ${nothing}`); return 2 }
  const ask = askedTools(name, o)
  if (failed(ask)) { io.err(`${ask.error}. ${nothing}`); return 2 }
  let program: string | null = null
  if (o.url === undefined) {
    program = executable(io, o.command[0])
    if (program === null) { io.err(`${o.command[0]}: not found${o.command[0].includes('/') ? ', or not a program' : ' on PATH'}. Give its absolute path. ${nothing}`); return 2 }
  }

  // Credentials: from the environment, or kept where they are, or asked for at a terminal. One the bot or its model
  // route reads is not replaced from here: that is `dsh gateway setup`'s, or the app's.
  const store = storeEntries(readText(p.store))
  const own = new Set([...ORDER.flatMap(tokenKeys), 'DEEPSEEK_API_KEY', ...routeKeys(profile.text)])
  const values: TokenAnswer[] = []
  for (const key of secrets) {
    const given = io.env[key]?.trim()
    const held = envValue(envText, key)
    const inStore = store.has(key) ? `The DeepSeek Harness app holds a ${key} (${tilde(io, p.store)}), but a server reads the gateway's environment, which ${tilde(io, p.env)} fills and the app's store does not: it is needed there too. The store is not changed.` : ''
    if (given) {
      if (given === held) { io.out(`${key}: already in ${tilde(io, p.env)}, kept`); continue }
      // One the bot or its model route reads, written here, could change how the harness reaches its model.
      if (own.has(key)) { io.err(`${key} is the bot's own: it is not written from here${held !== undefined ? ', and the one there is kept' : ''}. ${held !== undefined ? 'Unset it in this shell to use the one there.' : `Put it where the bot's setup does (dsh gateway setup, or the DeepSeek Harness app).`} ${nothing}`); return 2 }
      values.push({ key, value: given, from: held === undefined ? 'from the environment' : 'from the environment, in place of the one there' })
      continue
    }
    if (held !== undefined) { io.out(`${key}: already in ${tilde(io, p.env)}, kept`); continue }
    if (own.has(key)) { io.err(`${key} is the bot's own: it is not written from here. Put it where the bot's setup does (dsh gateway setup, or the DeepSeek Harness app). ${nothing}`); return 2 }
    if (io.ask === undefined) { io.err(`missing: ${key}. Run this at a terminal, where it is asked for and not shown, or give it in the environment: ${key}=… dsh gateway mcp add ${name} …${inStore ? ` ${inStore}` : ''} ${nothing}`); return 2 }
    if (inStore) io.out(inStore)
    const asked = await io.ask(`${key} for ${name} (not shown, saved to ${tilde(io, p.env)}): `, true)
    if (asked === null) return 130
    if (!asked.trim()) { io.err(`missing: ${key}. ${nothing}`); return 2 }
    values.push({ key, value: asked.trim(), from: 'entered' })
  }
  for (const v of values) {
    if (PLACEHOLDER.test(v.value)) { io.err(`${v.key}: "${v.value}" is the placeholder, not the credential. ${nothing}`); return 2 }
    if (envEncoded(v.value) === null) { io.err(`${v.key}: a value with a line break, a control character, or a ' beside characters that need quoting cannot be put in ${tilde(io, p.env)} as it is. ${nothing}`); return 2 }
  }

  // The row, at the end of the profile in an insert of its own; and what it asks for.
  const lines = [MCP_MARK(name), '- insert:', `    - id: mcp-${name}`, `      name: '${MCP_CLIENT}'`, '      config:', `        serverName: ${quoted(name)}`]
  const fromEnv = (key: string) => `!!js "process.env.${key} ?? ''"`
  if (program !== null) {
    lines.push('        transport: stdio', `        command: ${quoted(program)}`)
    if (o.command.length > 1) lines.push(`        args: [${o.command.slice(1).map(quoted).join(', ')}]`)
    // The program's own directory first: npx runs node, uvx runs python, from beside it.
    const path = [...new Set([dirname(program), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(':')
    lines.push('        env:', `          PATH: ${quoted(settings.find(([k]) => k === 'PATH')?.[1] ?? path)}`)
    for (const [key, value] of settings) if (key !== 'PATH') lines.push(`          ${key}: ${quoted(value)}`)
    for (const key of secrets) lines.push(`          ${key}: ${fromEnv(key)}`)
  } else {
    lines.push('        transport: streamable-http', `        url: ${quoted(o.url)}`)
    if (o.bearer !== undefined) lines.push('        headers:', `          Authorization: !!js "'Bearer ' + (process.env.${o.bearer} ?? '')"`)
  }
  const nextAsks = [...asks, ...ask.filter((t) => !asks.includes(t))]
  const withAsks = nextAsks.length === asks.length ? profile.text : writeProfile(profile.text, { askTools: nextAsks })
  if (typeof withAsks !== 'string') { io.err(`${tilde(io, profile.path)}: ${withAsks.error}. ${nothing}`); return 1 }
  // One blank line, then the block: what `mcp remove` takes out again.
  const text = `${withAsks}${withAsks.endsWith('\n') ? '' : '\n'}\n${lines.join('\n')}\n`
  let env = envText
  for (const v of values) env = envSet(env, v.key, envEncoded(v.value))
  if (env !== envText) writeFile(p.env, env, 0o600, true)
  writeFile(profile.path, text, 0o644)

  for (const v of values) io.out(`${v.key}: saved to ${tilde(io, p.env)} (${v.from})`)
  io.out(`profile ${profile.name}: MCP server ${name} — ${program !== null ? [program, ...o.command.slice(1)].join(' ') : o.url}`)
  io.out(`  its tools: mcp__${name}__<tool>`)
  io.out(ask.length === 0 ? '  asked for: none — its tools run without a question (--no-ask)' : `  asked for: ${ask.join(', ')} — each call, in the conversation; --ask narrows it to the tools that act`)
  if (o.url !== undefined) io.out('  note: a server that wants a browser sign-in (OAuth) is out of reach: the harness sends fixed headers')
  io.out(`  note: a server is trusted code, outside the sandbox: ${DOCS}#mcp-servers-tools-from-other-programs`)
  return applyChange(io, p, o, profile.lists.platform)
}

function mcpList(io: GatewayIO, p: Paths, profile: Loaded, rows: McpRow[], asks: string[] | null, envText: string): number {
  if (rows.length === 0) { io.out(`profile ${profile.name}: no MCP servers — dsh gateway mcp add <name> -- <command>`); return 0 }
  const held = storeRefs(readText(p.store))
  io.out(`profile ${profile.name}:`)
  for (const r of rows) {
    const name = r.serverName ?? '?'
    const asked = asks?.filter((t) => t.startsWith(`mcp__${name}__`)) ?? null
    io.out(`  ${name}  ${r.transport ?? '?'}  ${r.target ?? ''}${r.ours ? '' : '  (written by hand)'}`)
    io.out(`    asked for: ${asked === null ? '? (the deepbot row\'s askTools could not be read)' : asked.length === 0 ? 'none' : asked.join(', ')}`)
    for (const key of r.reads) {
      const set = envValue(envText, key) !== undefined
      io.out(`    ${key}: ${set ? `set (${tilde(io, p.env)})` : held.includes(key) ? `missing — only in the DeepSeek Harness app, which a server does not read: put it in ${tilde(io, p.env)}` : 'missing'}`)
    }
  }
  return 0
}

async function mcpRemove(io: GatewayIO, p: Paths, o: Options, profile: Loaded, rows: McpRow[], asks: string[], name: string): Promise<number> {
  const row = rows.find((r) => r.serverName === name)
  if (row === undefined) { io.out(`${name} is not in profile ${profile.name}; nothing changed`); return 0 }
  if (!row.ours) { io.err(`${name} (line ${row.start + 1} of ${tilde(io, profile.path)}) was not added by dsh gateway mcp add: take it out by hand. Nothing was written.`); return 1 }
  const lines = profile.text.split('\n')
  // The block, and the one blank line add put before it; nothing else in the file changes.
  const from = row.start > 0 && lines[row.start - 1] === '' ? row.start - 1 : row.start
  const kept = [...lines.slice(0, from), ...lines.slice(row.end)].join('\n')
  const nextAsks = asks.filter((t) => !t.startsWith(`mcp__${name}__`))
  // Emptied, the line goes: none is the default, and the profile is then the one before the add.
  const text = nextAsks.length === asks.length ? kept : nextAsks.length === 0 ? dropAskTools(kept) : writeProfile(kept, { askTools: nextAsks })
  if (typeof text !== 'string') { io.err(`${tilde(io, profile.path)}: ${text.error}. Nothing was written.`); return 1 }
  writeFile(profile.path, text, 0o644)
  io.out(`profile ${profile.name}: MCP server ${name} taken out${nextAsks.length === asks.length ? '' : ', and its askTools entries'}`)
  if (row.reads.length > 0) io.out(`  its credentials stay where they are: ${row.reads.join(', ')}`)
  return applyChange(io, p, o, profile.lists.platform)
}

async function pair(io: GatewayIO, p: Paths, o: Options): Promise<number> {
  const file = pairingFile(join(p.dsh, 'slack-state'))
  const sub = o.positional[0] ?? 'list'
  const now = typeof io.now === 'function' ? io.now() : Date.now()
  const clean = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, '')
  if (sub === 'list') {
    if (o.positional.length > 1) { io.err(`pair list: unexpected ${o.positional.slice(1).join(' ')}`); return 2 }
    const entries = listPairing(file, now)
    if (entries.length === 0) { io.out('no pending pairing requests'); return 0 }
    for (const e of entries) {
      const mins = Math.max(1, Math.ceil((e.expiresAt - now) / 60_000))
      io.out(`  ${clean(e.code)}  ${clean(e.platform).padEnd(10)} user=${clean(e.user)}  channel=${clean(e.channel)}  (expires in ${mins}m)`)
    }
    return 0
  }
  if (sub === 'reject') {
    const code = o.positional[1]
    if (!code) { io.err('pair reject: give the 6-character code'); return 2 }
    const norm = code.trim().toUpperCase()
    if (!PAIRING_CODE_RE.test(norm)) { io.err('pair reject: invalid pairing code format (expected 6 alphanumeric chars)'); return 2 }
    const res = rejectPairing(file, norm, now)
    if ('reason' in res) { io.err(`pair reject: ${res.reason}`); return 1 }
    io.out(`rejected pairing code ${clean(res.entry.code)} (${clean(res.entry.platform)} user ${clean(res.entry.user)})`)
    return 0
  }
  if (sub === 'approve') {
    const code = o.positional[1]
    if (!code) { io.err('pair approve: give the 6-character code'); return 2 }
    const norm = code.trim().toUpperCase()
    if (!PAIRING_CODE_RE.test(norm)) { io.err('pair approve: invalid pairing code format (expected 6 alphanumeric chars)'); return 2 }
    const profile = loadProfile(io, p, o.profile)
    if ('error' in profile) { io.err(profile.error); return profile.code }
    // Peek first so a profile write error never consumes a valid code.
    const match = listPairing(file, now).find((e) => e.code === norm)
    if (match === undefined) { io.err(`pair approve: pairing code ${norm} not found or expired`); return 1 }
    const parsedUser = parseIds(match.user, false)
    if (!isValidPairingUser(match.user) || 'error' in parsedUser || parsedUser.length !== 1) {
      io.err('pair approve: refused invalid user id in pairing request')
      return 1
    }
    const nextUsers = mergeIds(profile.lists.allowedUsers, parsedUser)
    const text = writeProfile(profile.text, { allowedUsers: nextUsers })
    if (typeof text !== 'string') { io.err(`${tilde(io, profile.path)}: ${text.error}. Nothing was written.`); return 1 }
    writeFile(profile.path, text, 0o644)
    const consumed = approvePairing(file, norm, now)
    if ('reason' in consumed) {
      try { writeFile(profile.path, profile.text, 0o644) } catch { /* best-effort rollback */ }
      io.err(`pair approve: ${consumed.reason}`)
      return 1
    }
    io.out(`profile ${profile.name}: approved ${clean(match.user)} (${clean(match.platform)}, code ${clean(match.code)})`)
    return applyChange(io, p, o, profile.lists.platform)
  }
  io.err(`pair: unknown subcommand ${sub} (use list, approve <CODE>, or reject <CODE>)`)
  return 2
}

interface EnvAuditItem {
  key: string
  group: 'platform' | 'model' | 'mcp'
  required: boolean
  source: 'app-store' | 'env-file' | 'process.env' | 'missing'
  daemonVisible: boolean
  shadowed: boolean
  formatOk: boolean | null
  note?: string
}

function readRegularText(path: string): string {
  try {
    const st = statSync(path)
    if (!st.isFile()) return ''
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function envCheck(io: GatewayIO, p: Paths, o: Options): number {
  const sub = o.positional[0] ?? 'check'
  if (sub !== 'check') {
    io.err(`env: unknown subcommand ${sub} (use: dsh gateway env [check] [--profile <name>] [--json])`)
    return 2
  }
  const profile = loadProfile(io, p, o.profile)
  if ('error' in profile) { io.err(profile.error); return profile.code }

  const platOs = io.platform ?? process.platform
  const warnings: string[] = []
  const envLstat = (() => { try { return lstatSync(p.env, { throwIfNoEntry: false }) } catch { return undefined } })()
  if (envLstat?.isSymbolicLink() === true) {
    warnings.push(`${tilde(io, p.env)} is a symlink`)
  } else if (envLstat !== undefined && !envLstat.isFile()) {
    warnings.push(`${tilde(io, p.env)} is not a regular file`)
  } else if (platOs !== 'win32' && envLstat !== undefined) {
    const mode = envLstat.mode & 0o777
    if ((mode & 0o077) !== 0) {
      warnings.push(`${tilde(io, p.env)} is mode ${mode.toString(8)} (should be 600 — chmod 600 ${tilde(io, p.env)})`)
    }
  }

  const envText = readRegularText(p.env)
  const storeMap = storeEntries(readRegularText(p.store))

  const items: EnvAuditItem[] = []
  const seenKeys = new Set<string>()
  const inspectKey = (key: string, group: EnvAuditItem['group'], required: boolean, shape?: RegExp, expect?: string) => {
    const dedupeKey = `${group}:${key}`
    if (seenKeys.has(dedupeKey)) return
    seenKeys.add(dedupeKey)

    const fromProc = typeof io.env[key] === 'string' && io.env[key].trim() !== '' ? io.env[key].trim() : null
    const storeValRaw = storeMap.get(key)
    const fromStore = typeof storeValRaw === 'string' && storeValRaw.trim() !== '' ? storeValRaw.trim() : null
    const fileValRaw = envValue(envText, key)
    const fromFile = typeof fileValRaw === 'string' && fileValRaw.trim() !== '' ? fileValRaw.trim() : null

    const notes: string[] = []
    let source: EnvAuditItem['source']
    let daemonVisible: boolean
    let shadowed = false
    let activeVal: string | null = null

    if (group === 'mcp') {
      // MCP server rows only read process.env populated from ~/.dsh/.env — never ~/.dsh/.credentials.yaml.
      if (fromFile !== null) {
        source = 'env-file'
        daemonVisible = true
        activeVal = fromFile
      } else if (fromProc !== null) {
        source = 'process.env'
        daemonVisible = false
        activeVal = fromProc
        notes.push(`only in current shell; supervised gateway service will not see it — save to ${tilde(io, p.env)}`)
      } else {
        source = 'missing'
        daemonVisible = false
        if (fromStore !== null) {
          notes.push(`only in ${tilde(io, p.store)}, which MCP servers do not read — put it in ${tilde(io, p.env)}`)
        }
      }
    } else {
      if (fromStore !== null) {
        source = 'app-store'
        daemonVisible = true
        activeVal = fromStore
        if (fromFile !== null) {
          shadowed = true
          notes.push(`present in ${tilde(io, p.env)} but shadowed by ${tilde(io, p.store)}`)
        }
      } else if (fromFile !== null) {
        source = 'env-file'
        daemonVisible = true
        activeVal = fromFile
      } else if (fromProc !== null) {
        source = 'process.env'
        daemonVisible = false
        activeVal = fromProc
        notes.push(`only in current shell; supervised gateway service will not see it — save to ${tilde(io, p.env)}`)
      } else {
        source = 'missing'
        daemonVisible = false
      }
    }

    let formatOk: boolean | null = null
    if (shape !== undefined && activeVal !== null) {
      formatOk = shape.test(activeVal)
      if (!formatOk) notes.unshift(`unexpected format (expected ${expect ?? 'valid token'})`)
    }
    const note = notes.length > 0 ? notes.join('; ') : undefined
    items.push({ key, group, required, source, daemonVisible, shadowed, formatOk, ...(note !== undefined ? { note } : {}) })
  }

  for (const plat of profile.lists.platform) {
    if (!isPlatform(plat)) continue
    for (const tok of PLATFORMS[plat].tokens) {
      inspectKey(tok.key, 'platform', true, tok.shape, tok.expect)
    }
  }
  const routed = routeKeys(profile.text)
  for (const key of routed.length > 0 ? routed : ['DEEPSEEK_API_KEY']) {
    inspectKey(key, 'model', false)
  }
  for (const row of mcpRows(profile.text)) {
    for (const key of row.reads) {
      inspectKey(key, 'mcp', true)
    }
  }

  const ok = items.every((item) => (!item.required || item.daemonVisible) && item.formatOk !== false)
  if (o.json) {
    io.out(JSON.stringify({ ok, profile: profile.name, envFile: tilde(io, p.env), warnings, credentials: items }, null, 2))
    return ok ? 0 : 1
  }
  io.out(`profile ${profile.name} — credential audit (values are never printed):`)
  for (const item of items) {
    const srcLabel = item.source === 'app-store' ? 'app store (~/.dsh/.credentials.yaml)'
      : item.source === 'env-file' ? tilde(io, p.env)
      : item.source
    const icon = (!item.daemonVisible && item.required) || item.formatOk === false
      ? '✕'
      : !item.daemonVisible || item.shadowed
        ? '⚠'
        : '✓'
    const detail = item.note ? ` — ${item.note}` : ''
    io.out(`  ${icon}  ${item.key.padEnd(22)} [${item.group}] ${srcLabel}${detail}`)
  }
  for (const w of warnings) io.out(`  ⚠  ${w}`)
  return ok ? 0 : 1
}

/** `dsh gateway <argv>`: the exit status. */
export async function gateway(argv: string[], io: GatewayIO): Promise<number> {
  const [command, ...rest] = argv
  // Alone, or asking for help, it is a question about the commands: the answer is them, and nothing failed.
  if (command === undefined || ((command === '-h' || command === '--help') && rest.length === 0)) { io.out(GATEWAY_USAGE); return 0 }
  if (!GATEWAY_COMMANDS.has(command)) { io.err(`unknown command ${command}\n\n${GATEWAY_USAGE}`); return 2 }
  const o = parseOptions(command, rest)
  if ('error' in o) { io.err(`${o.error}\n\n${GATEWAY_USAGE}`); return 2 }
  if (o.help) { io.out(GATEWAY_USAGE); return 0 }
  if (command === 'manifest') {
    if (o.positional.length !== 1 || o.positional[0] !== 'slack') { io.err('manifest: only slack has one (dsh gateway manifest slack)'); return 2 }
    io.out(JSON.stringify(slackManifest(), null, 2))
    return 0
  }
  if (o.positional.length > (command === 'mcp' || command === 'pair' ? 2 : command === 'setup' || command === 'remove' || command === 'env' ? 1 : 0)) { io.err(`${command}: unexpected ${o.positional.join(' ')}\n\n${GATEWAY_USAGE}`); return 2 }
  // The services, the probe and the runner read ~/.dsh; tokens and profiles anywhere else would not be read.
  if (io.env.DSH_HOME && resolve(io.env.DSH_HOME) !== join(io.home, '.dsh')) {
    io.err(`DSH_HOME=${io.env.DSH_HOME} is not supported: the services read ${join(io.home, '.dsh')}`)
    return 2
  }
  const p = paths(io)
  switch (command) {
    case 'setup': return setup(io, p, o)
    case 'remove': return remove(io, p, o)
    case 'status': return status(io, p, o)
    case 'doctor': return runDoctor(io, { fix: o.fix, json: o.json, profile: profileName(io, p, o.profile) }).code
    case 'logs': {
      const sources = [o.watch && 'watch', o.recall && 'recall', o.health && 'health'].filter(Boolean) as Array<'watch' | 'recall' | 'health'>
      if (sources.length > 1) { io.err('logs: choose only one of --watch, --recall, or --health'); return 2 }
      const source = sources[0] ?? 'gateway'
      if (o.lines !== undefined && !/^[1-9]\d*$/.test(o.lines)) { io.err('logs: -n/--lines must be a positive integer'); return 2 }
      const lines = o.lines !== undefined ? Number(o.lines) : 60
      return readGatewayLogs(io, { source, lines, errorsOnly: o.errors })
    }
    case 'pair': return pair(io, p, o)
    case 'env': return envCheck(io, p, o)
    case 'mcp': return mcp(io, p, o)
    case 'stop': return stop(io, p)
  }
  // start and restart wait for a connection only where a messenger is served; an unreadable profile counts as one.
  const loaded = loadProfile(io, p, undefined)
  const messengers = 'error' in loaded ? 1 : messengersOf(loaded.lists.platform).length
  if (command === 'restart' && service(io, GATEWAY_LABEL).loaded) {
    let drainSeconds = 0
    if (o.drain !== undefined) {
      const parsed = Number(o.drain)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 600) { io.err(`restart: --drain must be seconds between 0 and 600 (got ${o.drain})`); return 2 }
      drainSeconds = parsed
    }
    return restartGateway(io, p, messengers, drainSeconds)
  }
  return start(io, p, messengers)
}

// ── The guided setup ──────────────────────────────────────────────────────────
//
// `dsh gateway setup` at a terminal: a menu of the messengers with where each one stands, then each step
// chosen with ↑↓ and Enter. The browser opens where a token is made, each token is checked as it is pasted
// and asked again when it is wrong, and one restart is offered at the end. Without a terminal the
// same setup takes its answers from the environment and the flags (above).

/** A line of a menu: what it says, and a dimmer note beside it. */
export interface Choice { label: string; hint?: string }

/** Ctrl+C anywhere in the guided setup: what was saved stays saved, and nothing more happens. */
class Quit extends Error {}

const ink = {
  bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[22m`,
  ok: (s: string) => `\x1b[32m✓\x1b[39m ${s}`,
  warn: (s: string) => `\x1b[33m⚠\x1b[39m ${s}`,
  fail: (s: string) => `\x1b[31m✗\x1b[39m ${s}`,
}

const TITLE: Record<Platform, string> = { slack: '💬 Slack', telegram: '✈️  Telegram', discord: '🎮 Discord', local: '🖥️  Terminal (dsh)' }
const ORDER: Platform[] = ['slack', 'telegram', 'discord', 'local']
const STATE_HINT = { 'set up': '✅ set up', 'tokens missing': '⚠️  tokens missing', 'not set up': '⬜ not set up' }
/** Add reactions (the progress marks), view channels, send messages, attach files, read message history, send messages in threads. */
const DISCORD_PERMISSIONS = 64 + 1024 + 2048 + 32768 + 65536 + 2 ** 38
/** GATEWAY_MESSAGE_CONTENT and its _LIMITED form, in an application's flags. */
const DISCORD_MESSAGE_CONTENT = (1 << 18) | (1 << 19)

type Guided = { saved: boolean; tips: string[] }
const BACK: Guided = { saved: false, tips: [] }

const say = (io: GatewayIO, text: string) => io.out(`   ${text}`)
const plain = (platform: Platform) => TITLE[platform].replace(/^\S+\s+/, '')

async function pick(io: GatewayIO, title: string, options: Choice[], initial = 0): Promise<number | 'back'> {
  const r = await io.choose(title, options, initial)
  if (r === 'quit') throw new Quit()
  return r
}

async function line(io: GatewayIO, question: string, secret = false): Promise<string> {
  const r = await io.ask(question, secret)
  if (r === null) throw new Quit()
  return r.trim()
}

function heading(io: GatewayIO, platform: Platform, step: string): void {
  io.out('')
  io.out(`${ink.bold(`◆ ${TITLE[platform]}`)}  ${ink.dim(step)}`)
}

/** Open a link, or say where it is when no browser could be opened. */
function browse(io: GatewayIO, url: string, opened: string): void {
  if (io.openUrl?.(url)) say(io, ink.ok(opened))
  else { say(io, ink.warn('no browser could be opened — open this link:')); say(io, url) }
}

function tokenSpec(platform: Platform, key: string): TokenSpec {
  return PLATFORMS[platform].tokens.find((t) => t.key === key)
}

/**
 * A token, asked until one works: its shape, then the platform. Three wrong ones go back to the menu, and so
 * do Enter or Esc alone. A platform that cannot be reached is not a wrong token: try again, or save it unchecked.
 */
async function askToken<T extends { ok: true; who: string }>(io: GatewayIO, t: TokenSpec, check: (value: string) => Promise<T | { ok: false; reason: string; unreachable?: boolean }>): Promise<{ value: string; result: T | null } | null> {
  for (let wrong = 0; wrong < 3;) {
    const value = await line(io, `   🔑 ${t.label} (${t.expect}):`, true)
    if (value === '') return null
    if (!t.shape.test(value)) { say(io, ink.fail(`that is not a ${t.label} (${t.expect}) — paste it again, or Enter to go back`)); wrong++; continue }
    const r = await check(value)
    if (r.ok === true) { say(io, ink.ok(r.who)); return { value, result: r } }
    if (r.unreachable) {
      say(io, ink.warn(r.reason))
      const c = await pick(io, '   It could not be checked:', [{ label: '🔁 Try again' }, { label: '💾 Save it unchecked' }])
      if (c === 'back') return null
      if (c === 1) return { value, result: null }
      continue
    }
    say(io, ink.fail(`${r.reason} — paste it again, or Enter to go back`))
    wrong++
  }
  say(io, ink.warn('three tokens refused — back to the menu'))
  return null
}

type Obtained<T> = { value: string; result: T | null; held: 'store' | 'dotenv' | null }

/**
 * A platform's token: the one the DeepSeek Harness app holds, used as it is; the one saved in ~/.dsh/.env,
 * if the person keeps it; else a new one, asked for after `intro` (the step that makes one). A held or
 * saved token is still checked, in memory, for who the bot is; a saved one the platform refuses is asked
 * again. Null when the person went back.
 */
async function obtain<T extends { ok: true; who: string }>(io: GatewayIO, p: Paths, platform: Platform, key: string, check: (value: string) => Promise<T | { ok: false; reason: string; unreachable?: boolean }>, intro: () => Promise<boolean>): Promise<Obtained<T> | null> {
  const t = tokenSpec(platform, key)
  const stored = storeEntries(readText(p.store)).get(key)
  if (stored !== undefined) {
    const r = await check(stored)
    // It cannot be replaced from here; a refused one would only show at the restart, as "not connected".
    if (r.ok === false && !r.unreachable) { say(io, ink.fail(`the ${t.label} in the DeepSeek Harness app: ${r.reason} — change it in the app`)); return null }
    say(io, ink.ok(`the ${t.label} is in the DeepSeek Harness app — used as it is${r.ok === true ? `: ${r.who}` : ''}`))
    return { value: stored, result: r.ok === true ? r : null, held: 'store' }
  }
  const saved = envValue(readText(p.env), key)
  if (saved !== undefined) {
    const c = await pick(io, `   The ${t.label}:`, [{ label: '✅ Use the saved one', hint: tilde(io, p.env) }, { label: '🔑 Paste a new one' }])
    if (c === 'back') return null
    if (c === 0) {
      const r = await check(saved)
      if (r.ok === true) { say(io, ink.ok(r.who)); return { value: saved, result: r, held: 'dotenv' } }
      if (r.unreachable) { say(io, ink.warn(`${r.reason} — used unchecked`)); return { value: saved, result: null, held: 'dotenv' } }
      say(io, ink.fail(`the saved one: ${r.reason} — paste a new one`))
    }
  }
  if (!(await intro())) return null
  const got = await askToken(io, t, check)
  return got === null ? null : { ...got, held: null }
}

/** What was answered for who may talk to it: ids that replace the list or are added to it, or undefined to keep it. */
type People = { ids: string[]; replace: boolean } | undefined

async function whoMayTalk(io: GatewayIO, profile: Loaded, platform: Platform, owner?: { id: string; username: string } | null): Promise<People | 'back'> {
  // On a switch the people listed were the old messenger's: their ids mean nothing here, so start afresh.
  const listed = messengersBesides(profile, platform).length > 0 ? [] : profile.lists.allowedUsers
  const askIds = async (question: string): Promise<string[] | null> => {
    for (;;) {
      const answer = await line(io, question)
      if (answer === '') return null
      const ids = parseIds(answer, false)
      if (ids !== null) return ids
      say(io, ink.fail('ids are letters, digits, - and _, with spaces between them'))
    }
  }
  const anyone = platform === 'slack' ? '👥 Everyone in the workspace' : '👥 Anyone who finds the bot'
  const anyoneHint = platform === 'slack' ? undefined : `⚠️  anyone on ${plain(platform)} could run it`
  for (;;) {
    const options: Array<Choice & { kind: 'keep' | 'add' | 'me' | 'anyone' | 'some' }> = []
    if (listed.length > 0) {
      options.push({ kind: 'keep', label: `✅ Keep the ${listed.length} listed` }, { kind: 'add', label: '➕ Add people', hint: 'their user ids' })
      if (platform !== 'slack') options.push({ kind: 'me', label: '🙋 Only me', hint: owner ? `@${owner.username}, instead of the list` : 'instead of the list' })
      options.push({ kind: 'anyone', label: anyone, hint: anyoneHint })
    } else {
      if (platform !== 'slack') options.push({ kind: 'me', label: '🙋 Only me', hint: owner ? `@${owner.username}` : 'recommended' })
      options.push({ kind: 'anyone', label: anyone, hint: anyoneHint }, { kind: 'some', label: '✍️  Certain people', hint: 'their user ids' })
    }
    const c = await pick(io, '   Who may talk to it?', options)
    if (c === 'back') return 'back'
    const kind = options[c].kind
    if (kind === 'keep') return undefined
    if (kind === 'anyone') return { ids: [], replace: true }
    if (kind === 'me' && owner) return { ids: [owner.id], replace: true }
    say(io, ink.dim(`${PLATFORMS[platform].whoami}`))
    const ids = await askIds(kind === 'me' ? '   🙋 Your user id:' : '   ✍️  User ids, spaces between:')
    if (ids !== null) return { ids, replace: kind !== 'add' }
  }
}

/** The messengers a profile serves other than this one: the one a switch to it would replace. */
const messengersBesides = (profile: Loaded, platform: Platform) => (platform === 'local' ? [] : messengersOf(profile.lists.platform).filter((name) => name !== platform))

function save(io: GatewayIO, p: Paths, profile: Loaded, platform: Platform, tokens: TokenAnswer[], people: People, tips: string[]): Guided {
  const written = commitPlatform(p, profile, platform, tokens, undefined, people?.ids, people?.replace === true)
  if (failed(written)) { say(io, ink.fail(`${tilde(io, profile.path)}: ${written.error} — nothing was written; edit the deepbot row by hand`)); return BACK }
  say(io, written.changed ? ink.ok(`${plain(platform)} saved${tokens.length > 0 ? ` — its tokens in ${tilde(io, p.env)}` : ''}`) : ink.dim(`${plain(platform)}: nothing to change`))
  for (const old of written.replaced) say(io, ink.ok(`${plain(old as Platform)} switched off — its tokens stay where they are`))
  if (written.channelsReset) say(io, ink.ok(`it answers in every ${plain(platform)} channel it is in — the channel list was ${written.replaced.map((n) => plain(n as Platform)).join(', ')}'s`))
  if (people === undefined && written.next.allowedUsers.length > 0 && platform !== 'local' && written.replaced.length > 0) say(io, ink.warn(`no one on ${plain(platform)} is answered until their id is listed`))
  return { saved: written.changed, tips }
}

function removeGuided(io: GatewayIO, profile: Loaded, platform: Platform): Guided {
  const rest = profile.lists.platform.filter((name) => name !== platform)
  if (rest.length === 0) { say(io, ink.fail('it is the only platform the bot has — set up another first')); return BACK }
  const text = writeProfile(profile.text, { platform: rest })
  if (typeof text !== 'string') { say(io, ink.fail(`${text.error} — nothing was written`)); return BACK }
  writeFile(profile.path, text, 0o644)
  say(io, ink.ok(`${plain(platform)} removed — its tokens stay where they are`))
  return { saved: true, tips: [] }
}

/** The token to write: a new one only — a held or saved one stays where it is. */
const newTokens = (got: { value: string; held: string | null }, key: string): TokenAnswer[] => (got.held === null ? [{ key, value: got.value, from: 'entered' }] : [])

async function guideSlack(io: GatewayIO, p: Paths, profile: Loaded): Promise<Guided> {
  let made = false
  // The app is made once, before the first token that is not already there.
  const create = async (): Promise<boolean> => {
    if (made) return true
    made = true
    const c = await pick(io, '   The Slack app:', [{ label: '🌐 Create it in the browser', hint: 'everything filled in' }, { label: '⏭  I already have one' }])
    if (c === 'back') return false
    if (c === 0) browse(io, `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest()))}`, 'opened — pick your workspace, then Next → Create')
    return true
  }
  heading(io, 'slack', '1/2  the bot token')
  const bot = await obtain(io, p, 'slack', 'SLACK_BOT_TOKEN', (v) => verifyToken(io.fetch, 'SLACK_BOT_TOKEN', v), async () => {
    if (!(await create())) return false
    say(io, ink.dim('Install App → Install to Workspace → Allow, then copy the Bot User OAuth Token'))
    return true
  })
  if (bot === null) return BACK
  const botApp = bot.result?.app
  heading(io, 'slack', '2/2  the app-level token')
  const app = await obtain(io, p, 'slack', 'SLACK_APP_TOKEN', async (v) => {
    const r = await verifyToken(io.fetch, 'SLACK_APP_TOKEN', v)
    const id = appOfAppToken(v)
    if (r.ok === true && botApp !== undefined && id !== undefined && id !== botApp) return { ok: false as const, reason: `this token is from Slack app ${id} and the bot token from ${botApp}: both must come from one app` }
    return r
  }, async () => {
    if (!(await create())) return false
    say(io, ink.dim('Basic Information → App-Level Tokens → Generate Token and Scopes → add connections:write → Generate'))
    return true
  })
  if (app === null) return BACK
  const people = await whoMayTalk(io, profile, 'slack')
  if (people === 'back') return BACK
  const name = bot.result?.name ?? 'deepseek-bot'
  return save(io, p, profile, 'slack', [...newTokens(bot, 'SLACK_BOT_TOKEN'), ...newTokens(app, 'SLACK_APP_TOKEN')], people, [`💬 In Slack: /invite @${name} into a channel and mention it — or message it directly`])
}

async function guideTelegram(io: GatewayIO, p: Paths, profile: Loaded): Promise<Guided> {
  heading(io, 'telegram', '1/2  the bot')
  const bot = await obtain(io, p, 'telegram', 'TELEGRAM_BOT_TOKEN', (v) => verifyToken(io.fetch, 'TELEGRAM_BOT_TOKEN', v), async () => {
    say(io, ink.dim('In Telegram: @BotFather → /newbot → pick a name, and it replies with the token'))
    const c = await pick(io, '   @BotFather:', [{ label: '🌐 Open @BotFather' }, { label: '⏭  I have the token' }])
    if (c === 'back') return false
    if (c === 0) browse(io, 'https://t.me/BotFather', 'opened @BotFather')
    return true
  })
  if (bot === null) return BACK
  heading(io, 'telegram', '2/2  who may talk to it')
  const people = await whoMayTalk(io, profile, 'telegram')
  if (people === 'back') return BACK
  const name = bot.result?.name ? `@${bot.result.name}` : 'your bot'
  return save(io, p, profile, 'telegram', newTokens(bot, 'TELEGRAM_BOT_TOKEN'), people, [`✈️  In Telegram: message ${name}`])
}

async function guideDiscord(io: GatewayIO, p: Paths, profile: Loaded): Promise<Guided> {
  heading(io, 'discord', '1/3  the bot')
  const bot = await obtain(io, p, 'discord', 'DISCORD_BOT_TOKEN', (v) => discordApp(io.fetch, v), async () => {
    say(io, ink.dim('New Application → Bot → Reset Token and copy it; on the same page turn on Message Content Intent'))
    const c = await pick(io, '   The Discord app:', [{ label: '🌐 Open the Developer Portal' }, { label: '⏭  I have the token' }])
    if (c === 'back') return false
    if (c === 0) browse(io, 'https://discord.com/developers/applications', 'opened the Developer Portal')
    return true
  })
  if (bot === null) return BACK
  let app = bot.result
  // Without the Message Content intent Discord hands the bot every message with its text taken out.
  while (app !== null && (app.flags & DISCORD_MESSAGE_CONTENT) === 0) {
    say(io, ink.warn('Message Content Intent is off — Discord would hand the bot every message with its text removed'))
    say(io, ink.dim(`turn it on: https://discord.com/developers/applications/${app.id}/bot`))
    const c = await pick(io, '   Then:', [{ label: '🔁 It is on — check again' }, { label: '⏭  Go on without it' }])
    if (c !== 0) break
    const again = await discordApp(io.fetch, bot.value)
    if (again.ok === true) app = again
  }
  heading(io, 'discord', '2/3  invite it to a server')
  if (app === null) say(io, ink.warn('the application could not be read, so there is no invite link — make one under OAuth2 → URL Generator'))
  else {
    const url = `https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot&permissions=${DISCORD_PERMISSIONS}`
    const c = await pick(io, '   📨 The invite link:', [{ label: '🌐 Open it', hint: 'pick a server, then Authorize' }, { label: '⏭  Later' }])
    if (c === 0) browse(io, url, 'opened — pick a server, then Authorize')
    else say(io, url)
  }
  heading(io, 'discord', '3/3  who may talk to it')
  const people = await whoMayTalk(io, profile, 'discord', app?.owner)
  if (people === 'back') return BACK
  return save(io, p, profile, 'discord', newTokens(bot, 'DISCORD_BOT_TOKEN'), people, [`🎮 In Discord: mention @${app?.name ?? 'the bot'} in a channel it can see, or message it`])
}

async function guide(io: GatewayIO, p: Paths, profile: Loaded, platform: Platform): Promise<Guided> {
  if (platform === 'local') {
    if (!profile.lists.platform.includes('local')) return save(io, p, profile, 'local', [], undefined, ['🖥️  In a terminal: dsh'])
    const c = await pick(io, '   🖥️  The terminal (dsh) is on:', [{ label: '✅ Keep it on' }, { label: '🗑️  Turn it off' }])
    return c === 1 ? removeGuided(io, profile, 'local') : BACK
  }
  // One messenger at a time: another one there is replaced, once the person says so.
  const others = messengersBesides(profile, platform)
  if (others.length > 0) {
    const from = others.map((name) => plain(name as Platform)).join(', ')
    const c = await pick(io, `   The bot is on ${from}. One messenger at a time:`, [{ label: `🔀 Switch to ${plain(platform)}`, hint: `${from} stops answering; its tokens stay` }, { label: '↩️  Back' }])
    if (c !== 0) return BACK
  }
  if (stateOf(p, profile, platform) === 'set up') {
    const c = await pick(io, `   ${plain(platform)} is set up:`, [{ label: '✅ Keep it' }, { label: '🔁 Set it up again' }, { label: '🗑️  Remove it from the bot', hint: 'its tokens stay' }])
    if (c === 'back') return BACK
    // Keeping it after choosing to switch still switches: the other messenger goes.
    if (c === 0) return others.length > 0 ? save(io, p, profile, platform, [], undefined, []) : BACK
    if (c === 2) return removeGuided(io, profile, platform)
  }
  if (platform === 'slack') return guideSlack(io, p, profile)
  if (platform === 'telegram') return guideTelegram(io, p, profile)
  return guideDiscord(io, p, profile)
}

function stateOf(p: Paths, profile: Loaded, platform: Platform): keyof typeof STATE_HINT {
  if (!profile.lists.platform.includes(platform)) return 'not set up'
  const held = storeRefs(readText(p.store))
  const envText = readText(p.env)
  return tokenKeys(platform).every((key) => whereIs(key, held, envText) !== null) ? 'set up' : 'tokens missing'
}

async function wizard(io: GatewayIO, p: Paths, o: Options, only: Platform | undefined): Promise<number> {
  try {
    return await guided(io, p, o, only)
  } catch (e) {
    if (!(e instanceof Quit)) throw e
    io.out('')
    io.out(ink.dim('quit — what was saved stays saved'))
    return 130
  }
}

async function guided(io: GatewayIO, p: Paths, o: Options, only: Platform | undefined): Promise<number> {
  io.out('')
  io.out(ink.bold('🐋 deepseek-bot · messenger setup'))
  io.out(ink.dim('   ↑↓ move · Enter choose · Esc back · Ctrl+C quit'))
  const gateway = service(io, GATEWAY_LABEL)
  const health = readHealth(p)
  say(io, gateway.loaded && gateway.pid !== null ? ink.ok(`gateway running (pid ${gateway.pid})${health?.connected === true ? ' · connected' : ''}`)
    : existsSync(p.plist) ? ink.warn('gateway installed, not running') : ink.warn('gateway service not installed — install.sh sets it up'))
  let saved = false
  const tips: string[] = []
  for (let first = true; ; first = false) {
    const profile = loadProfile(io, p, o.profile)
    if ('error' in profile) { io.err(profile.error); return profile.code }
    let platform: Platform
    if (only !== undefined) {
      if (!first) break
      platform = only
    } else {
      const rows: Choice[] = ORDER.map((name) => ({
        label: TITLE[name],
        hint: name === 'local' ? (profile.lists.platform.includes('local') ? '✅ on' : '⬜ off') : STATE_HINT[stateOf(p, profile, name)],
      }))
      rows.push({ label: '✔  Done' })
      // Nothing set up yet: start on the first messenger. Otherwise on Done, so Enter leaves.
      const anySet = ORDER.some((name) => name !== 'local' && stateOf(p, profile, name) === 'set up')
      io.out('')
      const r = await pick(io, ink.bold('◆ Which messenger?'), rows, saved || anySet ? rows.length - 1 : 0)
      if (r === 'back' || r === rows.length - 1) break
      platform = ORDER[r]
    }
    const outcome = await guide(io, p, profile, platform)
    if (outcome.saved) { saved = true; tips.push(...outcome.tips) }
  }
  if (!saved) { say(io, ink.dim('nothing changed')); return 0 }
  return applyGuided(io, p, o, tips)
}

async function applyGuided(io: GatewayIO, p: Paths, o: Options, tips: string[]): Promise<number> {
  const profile = loadProfile(io, p, o.profile)
  const messengers = 'error' in profile ? 1 : messengersOf(profile.lists.platform).length
  io.out('')
  io.out(ink.bold('◆ Apply'))
  let code = 0
  if (!existsSync(p.plist)) {
    // Saved all the same: it is read when the service is installed and starts.
    say(io, ink.warn('the gateway service is not installed: run install.sh, then dsh gateway start'))
  } else {
    const loaded = service(io, GATEWAY_LABEL).loaded
    const r = await pick(io, '   The gateway reads this when it starts:', loaded
      ? [{ label: '🔄 Restart it now' }, { label: '⏭  Later', hint: 'dsh gateway restart' }]
      : [{ label: '▶️  Start it now' }, { label: '⏭  Later', hint: 'dsh gateway start' }])
    if (r === 0) code = loaded ? await restartGateway(io, p, messengers) : await start(io, p, messengers)
  }
  if (code === 0) {
    io.out('')
    io.out(`🎉 ${ink.bold('Done.')}`)
    for (const tip of tips) say(io, tip)
  }
  return code
}

// ── The process's own IO ──────────────────────────────────────────────────────

/**
 * Keys, one at a time, out of what a terminal sends: an escape sequence whole even when it arrives over
 * two reads (ssh, a loaded machine), several keys apart when they arrive in one, a character whole when
 * its bytes are split. A lone Esc is told from the start of a sequence by waiting 50 ms for the rest.
 */
export function keyReader(onKey: (key: string) => void): (chunk: Buffer | string) => void {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = () => { timer = null; const key = pending; pending = ''; if (key !== '') onKey(key) }
  const drain = () => {
    while (pending !== '') {
      if (pending[0] === '\x1b') {
        const seq = /^\x1b[[O][0-9;?<>=]*[\x40-\x7e]/.exec(pending)
        if (seq !== null) { pending = pending.slice(seq[0].length); onKey(seq[0]); continue }
        if (/^\x1b([[O][0-9;?<>=]*)?$/.test(pending)) { timer = setTimeout(flush, 50); return }
        pending = pending.slice(1)
        onKey('\x1b')
        continue
      }
      const ch = String.fromCodePoint(pending.codePointAt(0))
      pending = pending.slice(ch.length)
      onKey(ch)
    }
  }
  return (chunk) => {
    if (timer !== null) { clearTimeout(timer); timer = null }
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    drain()
  }
}

/**
 * The terminal for the whole guided setup: raw mode and one reader from the first question to the end.
 * Each prompt took raw mode on and off before, and what was typed between two of them — an Enter while
 * a token was checked — was echoed, buffered and handed to the next one as its answer. Now a key with no
 * prompt open is dropped, and Ctrl+C then quits.
 *
 *   choose: ↑↓ (or j/k) move, Enter or Space chooses, a digit chooses its line, Esc ← or q goes back,
 *           Ctrl+C quits. Cleared when done, leaving one line that says what was chosen.
 *   ask:    a line; a secret shows a * per character. Esc is '' (back), Ctrl+C or Ctrl+D is null.
 */
export function terminalSession(input: NodeJS.ReadStream, output: NodeJS.WriteStream, onInterrupt?: () => void) {
  let handler: ((key: string) => void) | null = null
  let started = false
  const read = keyReader((key) => {
    if (handler !== null) handler(key)
    else if (key === '\x03') onInterrupt?.()
  })
  const start = () => {
    if (started) return
    started = true
    input.setRawMode(true)
    input.resume()
    input.on('data', read)
  }
  const close = () => {
    if (!started) return
    started = false
    handler = null
    input.off('data', read)
    input.setRawMode(false)
    input.pause()
    output.write('\x1b[?25h\x1b[?7h')
  }

  const choose = (title: string, options: Choice[], initial: number) => new Promise<number | 'back' | 'quit'>((done) => {
    let at = Math.min(Math.max(initial, 0), options.length - 1)
    let drawn = 0
    // The hints in one column, whatever the labels' widths (an emoji takes two cells).
    const column = Math.max(...options.map((o) => stringWidth(o.label)))
    const draw = () => {
      if (drawn > 0) output.write(`\x1b[${drawn}F`)
      const rows = [title, ...options.map((o, i) => {
        const padded = o.hint ? o.label + ' '.repeat(column - stringWidth(o.label)) : o.label
        const label = i === at ? `\x1b[36m❯\x1b[39m \x1b[1m${padded}\x1b[22m` : `  ${padded}`
        return `   ${label}${o.hint ? `  \x1b[2m${o.hint}\x1b[22m` : ''}`
      })]
      output.write(`${rows.map((row) => `\x1b[2K${row}`).join('\n')}\n`)
      drawn = rows.length
    }
    const finish = (value: number | 'back' | 'quit') => {
      handler = null
      output.write(`\x1b[${drawn}F\x1b[J`)
      if (typeof value === 'number') output.write(`${title} \x1b[2m›\x1b[22m ${options[value].label}\n`)
      output.write('\x1b[?25h\x1b[?7h')
      done(value)
    }
    handler = (key) => {
      if (key === '\x1b[A' || key === '\x1bOA' || key === 'k') at = (at + options.length - 1) % options.length
      else if (key === '\x1b[B' || key === '\x1bOB' || key === 'j') at = (at + 1) % options.length
      else if (key === '\r' || key === '\n' || key === ' ') return finish(at)
      else if (/^[1-9]$/.test(key) && Number(key) <= options.length) return finish(Number(key) - 1)
      else if (key === '\x1b' || key === '\x1b[D' || key === '\x1bOD' || key === 'q') return finish('back')
      else if (key === '\x03') return finish('quit')
      else return
      draw()
    }
    // The cursor hidden, and lines not wrapped: a wrapped row would throw the redraw's count off.
    output.write('\x1b[?25l\x1b[?7l')
    draw()
    start()
  })

  const ask = (question: string, secret: boolean) => new Promise<string | null>((done) => {
    output.write(`${question} `)
    let answer = ''
    const finish = (value: string | null) => {
      handler = null
      output.write('\n')
      done(value)
    }
    handler = (key) => {
      if (key === '\r' || key === '\n') return finish(answer)
      if (key === '\x03' || key === '\x04') return finish(null)
      if (key === '\x1b') return finish('')
      if (key === '\x7f' || key === '\b') {
        if (answer !== '') { answer = Array.from(answer).slice(0, -1).join(''); output.write('\b \b') }
        return
      }
      if (key.startsWith('\x1b') || key < ' ') return
      answer += key
      output.write(secret ? '*' : key)
    }
    start()
  })

  return { ask, choose, close }
}

export function processIO(): GatewayIO {
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true
  const quit = () => {
    terminal?.close()
    process.stdout.write('\n\x1b[2mquit — what was saved stays saved\x1b[22m\n')
    process.exit(130)
  }
  const terminal = tty ? terminalSession(process.stdin, process.stdout, quit) : null
  // However the process ends, the terminal is given back as it was — killed too.
  if (terminal !== null) {
    process.once('exit', terminal.close)
    for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.once(signal, () => { terminal.close(); process.exit(128 + (signal === 'SIGTERM' ? 15 : 1)) })
  }
  return {
    home: homedir(),
    env: process.env,
    uid: process.getuid(),
    run: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8' })
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr || (r.error?.message ?? '') }
    },
    fetch: (url, init) => fetch(url, init),
    ask: terminal?.ask,
    choose: terminal?.choose,
    openUrl: (url) => process.platform === 'darwin' && spawnSync('/usr/bin/open', [url], { stdio: 'ignore' }).status === 0,
    out: (text) => { process.stdout.write(`${text}\n`) },
    err: (text) => { process.stderr.write(`${text}\n`) },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  }
}
