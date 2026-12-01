/**
 * Operational diagnostics and log inspection for `dsh gateway doctor` and `dsh gateway logs`.
 *
 * Pure IO-injected helpers with zero new runtime dependencies so every check and `--fix` path is
 * deterministic and unit-testable without launchd/systemd or network access.
 */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, unlinkSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { compactMemory, inspectMemory } from '../core/memory.js'
import { recallIndexPath, recallStats } from '../recallContext.js'
import { resolvesInside } from '../safeWrite.js'
import { createServiceController } from './os-service.js'
import { deepbotRow, readProfile, routeKeys, storeRefs, whereIs } from './profile-yaml.js'

export type CheckLevel = 'ok' | 'warn' | 'fail'

export interface DoctorCheck {
  name: string
  level: CheckLevel
  summary: string
  fixed?: string
}

export interface DoctorReport {
  checks: DoctorCheck[]
  ok: number
  warn: number
  fail: number
  fixed: number
}

export interface OpsIO {
  home: string
  env: Record<string, string | undefined>
  uid: number
  platform?: string
  nodeVersion?: string
  run: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string }
  out: (text: string) => void
  err: (text: string) => void
  now: () => number
  pidAlive?: (pid: number) => boolean
}

const PLATFORM_TOKEN_KEYS: Record<string, string[]> = {
  slack: ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'],
  telegram: ['TELEGRAM_BOT_TOKEN'],
  discord: ['DISCORD_BOT_TOKEN'],
  local: [],
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    // EPERM means the process exists under another owner.
    return e?.code === 'EPERM'
  }
}

function readTextSafe(path: string): string {
  try { return existsSync(path) && lstatSync(path).isFile() ? readFileSync(path, 'utf8') : '' } catch { return '' }
}

function parseNodeVersion(raw: string): { major: number; minor: number } | null {
  const m = /^v?(\d+)\.(\d+)/.exec(raw.trim())
  return m === null ? null : { major: Number(m[1]), minor: Number(m[2]) }
}

function expandHome(raw: string, home: string): string {
  const s = raw.trim()
  if (s === '~') return home
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(home, s.slice(2))
  return resolve(s)
}

/** Find an executable on PATH without spawning `which` (works on minimal Linux containers). */
function findOnPath(name: string, env: Record<string, string | undefined>): string | null {
  const raw = env.PATH ?? env.Path ?? ''
  for (const dir of raw.split(delimiter)) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1')
    if (clean === '') continue
    const candidate = join(clean, name)
    try {
      const st = lstatSync(candidate)
      if (st.isFile() || st.isSymbolicLink()) return candidate
    } catch { /* next */ }
  }
  return null
}

/**
 * Inspect the installation, profile, credentials, service, sockets, sandbox, memory, recall index,
 * and logs. With `fix: true`, performs only safe idempotent repairs (removing stale TUI discovery
 * records for dead PIDs inside `runDir` and compacting duplicate facts in `MEMORY.md`).
 */
export function runDoctor(
  io: OpsIO,
  opts: { fix?: boolean; json?: boolean; profile?: string; agentHome?: string } = {},
): { code: number; report: DoctorReport } {
  const platform = io.platform ?? process.platform
  const dshHome = join(io.home, '.dsh')
  const envFile = join(dshHome, '.env')
  const storeFile = join(dshHome, '.credentials.yaml')
  const profileName = opts.profile ?? io.env.DEEPBOT_PROFILE?.trim() ?? 'agent'
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(profileName)) {
    io.err(`doctor: not a profile name: ${profileName}`)
    return { code: 2, report: { checks: [], ok: 0, warn: 0, fail: 1, fixed: 0 } }
  }
  const profilePath = join(dshHome, 'profiles', profileName, 'cordis.patch.yml')
  const stateDir = join(dshHome, 'slack-state')
  const stateHealth = join(stateDir, 'health.json')
  const legacyHealth = join(dshHome, 'deepbot-health.json')
  const healthFile = existsSync(stateHealth) ? stateHealth : legacyHealth
  const runDir = join(dshHome, 'run', 'deepbot-tui')
  const pidAlive = io.pidAlive ?? defaultPidAlive

  const checks: DoctorCheck[] = []

  // 1. Node.js runtime
  const verStr = io.nodeVersion ?? process.version
  const ver = parseNodeVersion(verStr)
  if (ver !== null && (ver.major > 22 || (ver.major === 22 && ver.minor >= 18))) {
    checks.push({ name: 'node', level: 'ok', summary: `${verStr}` })
  } else {
    checks.push({ name: 'node', level: 'warn', summary: `${verStr} (Node 22.18+ recommended for type-stripped test suites)` })
  }

  // 2. Profile YAML & configured platforms
  let configuredPlatforms: string[] = []
  let workspaceDir = opts.agentHome
    ?? (io.env.DEEPBOT_HOME?.trim() ? expandHome(io.env.DEEPBOT_HOME, io.home) : join(io.home, 'dsh-agent'))
  const profileText = readTextSafe(profilePath)
  if (profileText === '') {
    checks.push({ name: 'profile', level: 'fail', summary: `missing profile (${profileName}): run dsh gateway setup` })
  } else {
    const parsed = readProfile(profileText)
    if ('error' in parsed) {
      checks.push({ name: 'profile', level: 'fail', summary: `${profileName}: ${parsed.error}` })
    } else {
      configuredPlatforms = parsed.platform
      checks.push({
        name: 'profile',
        level: configuredPlatforms.length > 0 ? 'ok' : 'warn',
        summary: `${profileName} · platforms: ${configuredPlatforms.join(', ') || '(none)'} · channels: ${parsed.targetChannels.join(', ') || '(none)'}`,
      })
    }
  }

  // 3. Credentials resolution chain (daemon-visible store / ~/.dsh/.env; never prints values)
  const envText = readTextSafe(envFile)
  const heldStore = storeRefs(readTextSafe(storeFile))
  const missingCreds: string[] = []
  const foundCreds: string[] = []
  for (const p of configuredPlatforms) {
    for (const key of PLATFORM_TOKEN_KEYS[p] ?? []) {
      const where = whereIs(key, heldStore, envText)
      if (where === null) missingCreds.push(key)
      else foundCreds.push(`${key}(${where})`)
    }
  }
  const modelKeys = profileText !== '' ? routeKeys(profileText) : []
  const effectiveModelKeys = modelKeys.length > 0 ? modelKeys : ['DEEPSEEK_API_KEY']
  const missingModelKeys: string[] = []
  for (const key of effectiveModelKeys) {
    const where = whereIs(key, heldStore, envText)
    if (where === null) missingModelKeys.push(key)
    else foundCreds.push(`${key}(${where})`)
  }
  if (configuredPlatforms.length === 0) {
    checks.push({ name: 'credentials', level: 'warn', summary: 'no platforms configured to check' })
  } else if (missingCreds.length > 0) {
    checks.push({ name: 'credentials', level: 'fail', summary: `missing platform token(s): ${missingCreds.join(', ')}` })
  } else if (missingModelKeys.length > 0) {
    checks.push({
      name: 'credentials',
      level: 'warn',
      summary: `${foundCreds.length > 0 ? `${foundCreds.join(', ')} · ` : ''}model key not in store/.env: ${missingModelKeys.join(', ')}`,
    })
  } else {
    checks.push({ name: 'credentials', level: 'ok', summary: foundCreds.join(', ') })
  }

  // 4. Supervised OS service (macOS launchd / Linux systemd; Windows has no built-in daemon controller)
  let svcRunning = false
  let svcPid: number | null = null
  if (platform === 'win32') {
    checks.push({ name: 'service', level: 'ok', summary: 'windows (foreground gateway process)' })
  } else {
    const svc = createServiceController({ uid: io.uid, platform, run: io.run, err: io.err })
    const svcInfo = svc.inspect('gateway')
    const unitExists = existsSync(svc.unitPath(io.home, 'gateway'))
    svcRunning = svcInfo.loaded && svcInfo.pid !== null
    svcPid = svcInfo.pid
    if (svcRunning) {
      checks.push({ name: 'service', level: 'ok', summary: `running (${svc.backend}, pid ${svcInfo.pid})` })
    } else if (unitExists || svcInfo.loaded) {
      checks.push({ name: 'service', level: 'warn', summary: `installed (${svc.backend}) but not running — run dsh gateway start` })
    } else {
      checks.push({ name: 'service', level: 'warn', summary: `not installed (${svc.backend})` })
    }
  }

  // 5. Health file freshness, pid match, & degraded platforms
  const healthRaw = readTextSafe(healthFile)
  if (healthRaw === '') {
    checks.push({ name: 'health', level: svcRunning ? 'warn' : 'ok', summary: svcRunning ? 'no health file written yet' : 'not running (no health file)' })
  } else {
    try {
      const h = JSON.parse(healthRaw)
      const ageMs = typeof h?.updatedAt === 'number' ? Math.max(0, io.now() - h.updatedAt) : Infinity
      const stale = ageMs > 5 * 60_000
      const pidMismatch = svcPid !== null && typeof h?.pid === 'number' && h.pid !== svcPid
      const plats = h?.platforms && typeof h.platforms === 'object' ? Object.entries(h.platforms as Record<string, any>) : []
      const degraded = plats.filter(([, v]) => v?.connected === false).map(([k]) => k)
      if (!svcRunning && platform !== 'win32' && stale) {
        checks.push({ name: 'health', level: 'ok', summary: `service stopped (last heartbeat ${Math.round(ageMs / 1000)}s ago)` })
      } else if (pidMismatch) {
        checks.push({ name: 'health', level: 'warn', summary: `health.json pid (${h.pid}) differs from running service (${svcPid})` })
      } else if (stale) {
        checks.push({ name: 'health', level: 'warn', summary: `stale heartbeat (${Math.round(ageMs / 1000)}s old)` })
      } else if (h?.connected === false || degraded.length > 0) {
        checks.push({ name: 'health', level: 'fail', summary: degraded.length > 0 ? `degraded platform(s): ${degraded.join(', ')}` : `disconnected${h?.lastError ? ` (${String(h.lastError).slice(0, 80)})` : ''}` })
      } else {
        const turns = Number(h?.activeTurns ?? 0)
        checks.push({ name: 'health', level: 'ok', summary: `connected · heartbeat ${Math.round(ageMs / 1000)}s ago${turns > 0 ? ` · ${turns} active turn(s)` : ''}` })
      }
    } catch {
      checks.push({ name: 'health', level: 'warn', summary: `unreadable health file (${healthFile})` })
    }
  }

  // 6. Local TUI discovery sockets (detect & safely remove stale dead-PID records strictly inside runDir)
  if (existsSync(runDir)) {
    let total = 0
    const staleFiles: Array<{ json: string; sock?: string }> = []
    try {
      const realRunDir = realpathSync(runDir)
      for (const name of readdirSync(runDir)) {
        if (!name.endsWith('.json')) continue
        const jsonPath = join(runDir, name)
        try {
          if (!lstatSync(jsonPath).isFile()) continue
        } catch { continue }
        total++
        try {
          const rec = JSON.parse(readFileSync(jsonPath, 'utf8'))
          const pid = Number(rec?.pid ?? 0)
          if (!pidAlive(pid)) {
            let safeSock: string | undefined
            if (typeof rec?.socket === 'string' && rec.socket.trim() !== '') {
              // Strict containment: resolve socket parent dir via realpathSync (handles macOS /var -> /private/var)
              // and require its real parent dir to be exactly realRunDir (no `..`, no sibling prefix, no symlinked parent).
              const resolvedSock = resolve(rec.socket)
              let parentReal = ''
              try { parentReal = realpathSync(dirname(resolvedSock)) } catch { parentReal = '' }
              if (parentReal === realRunDir) {
                try {
                  const st = lstatSync(resolvedSock)
                  if (!st.isSymbolicLink() && !st.isDirectory() && (st.isSocket() || st.isFile())) {
                    safeSock = resolvedSock
                  }
                } catch { /* missing or unreadable socket */ }
              }
            }
            staleFiles.push({ json: jsonPath, sock: safeSock })
          }
        } catch {
          staleFiles.push({ json: jsonPath })
        }
      }
    } catch { /* unreadable runDir */ }
    if (staleFiles.length === 0) {
      checks.push({ name: 'sockets', level: 'ok', summary: total === 0 ? 'none' : `${total} active discovery record(s)` })
    } else if (opts.fix === true) {
      let cleaned = 0
      for (const item of staleFiles) {
        try {
          if (lstatSync(item.json).isFile()) {
            unlinkSync(item.json)
            cleaned++
          }
        } catch { /* ignore */ }
        if (item.sock) {
          try {
            const st = lstatSync(item.sock)
            if (!st.isSymbolicLink() && !st.isDirectory()) unlinkSync(item.sock)
          } catch { /* ignore */ }
        }
      }
      if (cleaned === staleFiles.length) {
        checks.push({ name: 'sockets', level: 'ok', summary: `removed ${cleaned} stale TUI discovery file(s)`, fixed: `removed ${cleaned} stale socket record(s)` })
      } else {
        checks.push({ name: 'sockets', level: 'warn', summary: `removed ${cleaned}/${staleFiles.length} stale TUI discovery file(s)` })
      }
    } else {
      checks.push({ name: 'sockets', level: 'warn', summary: `${staleFiles.length} stale TUI discovery file(s) — run dsh gateway doctor --fix` })
    }
  } else {
    checks.push({ name: 'sockets', level: 'ok', summary: 'none' })
  }

  // 7. Sandbox tool availability
  if (platform === 'darwin') {
    const ok = existsSync('/usr/bin/sandbox-exec')
    checks.push({ name: 'sandbox', level: ok ? 'ok' : 'warn', summary: ok ? 'macOS Seatbelt (/usr/bin/sandbox-exec)' : '/usr/bin/sandbox-exec not found' })
  } else if (platform === 'linux') {
    const found = findOnPath('bwrap', io.env)
    const ok = found !== null
    checks.push({ name: 'sandbox', level: ok ? 'ok' : 'warn', summary: ok ? `Linux bubblewrap (${found})` : 'bwrap not found in PATH' })
  } else {
    checks.push({ name: 'sandbox', level: 'warn', summary: `${platform}: OS sandbox unavailable` })
  }

  // 8. Agent memory budgets, hygiene, and optional `--fix` deduplication
  if (existsSync(workspaceDir)) {
    const insp = inspectMemory(workspaceDir)
    const over = insp.core.filter((f) => f.overflow > 0)
    if (insp.duplicateFacts > 0 && opts.fix === true) {
      const compacted = compactMemory(workspaceDir)
      if (compacted.ok) {
        const after = inspectMemory(workspaceDir)
        const stillOver = after.core.filter((f) => f.overflow > 0)
        checks.push({
          name: 'memory',
          level: stillOver.length > 0 ? 'warn' : 'ok',
          summary: `compacted MEMORY.md (-${compacted.removedDuplicates} dup, -${Math.max(0, compacted.beforeChars - compacted.afterChars)} chars)${stillOver.length > 0 ? ` · over budget: ${stillOver.map((f) => f.name).join(', ')}` : ''}`,
          fixed: `removed ${compacted.removedDuplicates} duplicate fact(s)`,
        })
      } else {
        checks.push({ name: 'memory', level: 'fail', summary: `could not compact MEMORY.md: ${compacted.error ?? 'error'}` })
      }
    } else if (over.length > 0 || insp.duplicateFacts > 0) {
      const notes: string[] = []
      if (over.length > 0) notes.push(`over budget: ${over.map((f) => `${f.name} (+${f.overflow})`).join(', ')}`)
      if (insp.duplicateFacts > 0) notes.push(`${insp.duplicateFacts} duplicate fact(s) (--fix or /memory compact)`)
      checks.push({ name: 'memory', level: 'warn', summary: notes.join(' · ') })
    } else {
      checks.push({ name: 'memory', level: 'ok', summary: `${insp.totalChars} chars across ${insp.core.filter((f) => f.exists).length} core + ${insp.notes.length} topic note(s)` })
    }

    // 9. Recall index & incremental parse cache
    const rStats = recallStats(recallIndexPath(workspaceDir, dshHome))
    let cacheEntries = 0
    const parseCacheFile = join(dshHome, 'recall', 'parse-cache.v1.json')
    if (existsSync(parseCacheFile)) {
      try {
        const st = lstatSync(parseCacheFile)
        if (st.isFile() && st.size <= 16 * 1024 * 1024 && resolvesInside(dshHome, parseCacheFile)) {
          const parsed = JSON.parse(readFileSync(parseCacheFile, 'utf8'))
          if (parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
            cacheEntries = Object.keys(parsed.entries).length
          }
        }
      } catch { /* ignore corrupt cache */ }
    }
    checks.push({
      name: 'recall',
      level: 'ok',
      summary: `${rStats.rows} passage(s)${rStats.tombstones > 0 ? ` · ${rStats.tombstones} tombstone(s)` : ''}${cacheEntries > 0 ? ` · parse cache: ${cacheEntries} session(s)` : ''}`,
    })

    // 9b. Unconsolidated daily notes (> 7 local days old)
    const memDir = join(workspaceDir, 'memory')
    if (existsSync(memDir)) {
      try {
        const stDir = lstatSync(memDir)
        if (stDir.isDirectory() && resolvesInside(workspaceDir, memDir)) {
          const nowDate = new Date(typeof io.now === 'function' ? io.now() : Date.now())
          const cutoffMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 7).getTime()
          let staleDaily = 0
          for (const entry of readdirSync(memDir)) {
            const m = /^(20\d{2})-(\d{2})-(\d{2})\.md$/.exec(entry)
            if (m === null) continue
            const full = join(memDir, entry)
            try {
              const st = lstatSync(full)
              if (!st.isFile() || !resolvesInside(workspaceDir, full)) continue
            } catch { continue }
            const ms = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()
            if (Number.isFinite(ms) && ms < cutoffMs) staleDaily++
          }
          if (staleDaily > 0) {
            checks.push({
              name: 'daily-notes',
              level: 'warn',
              summary: `${staleDaily} daily note(s) older than 7 days — run /dream or /memory dream to consolidate`,
            })
          }
        }
      } catch { /* ignore */ }
    }
  } else {
    checks.push({ name: 'memory', level: 'warn', summary: `agent workspace not found (${workspaceDir})` })
  }

  // 9c. Optional v0.14/v0.15 gateway UX config checks scoped strictly to the `- id: deepbot` row
  if (profileText !== '') {
    const profileLines = profileText.split(/\r?\n/)
    const row = deepbotRow(profileLines)
    if (!('error' in row)) {
      const rowText = profileLines.slice(row.start, row.end + 1).join('\n')
      const readRowScalar = (key: string): string | null => {
        const m = new RegExp(`^\\s*${key}\\s*:\\s*([^#\\r\\n]+)`, 'm').exec(rowText)
        if (m === null) return null
        const val = m[1].trim().replace(/^['"]|['"]$/g, '').trim()
        return val === '' || /^(?:null|~|false|undefined)$/i.test(val) ? null : val
      }
      const hbInterval = Number(readRowScalar('heartbeatIntervalMs') ?? 0)
      const hasHomeChannel = readRowScalar('homeChannel') !== null
      const whPort = Number(readRowScalar('webhookPort') ?? 0)
      const whRef = readRowScalar('webhookSecretRef') ?? 'DEEPBOT_WEBHOOK_SECRET'
      const uxWarns: string[] = []
      const uxOk: string[] = []
      if (Number.isFinite(hbInterval) && hbInterval > 0) {
        if (!hasHomeChannel) uxWarns.push('heartbeatIntervalMs is set without homeChannel')
        else uxOk.push(`heartbeat (${hbInterval}ms)`)
      }
      if (Number.isFinite(whPort) && whPort > 0) {
        if (whereIs(whRef, heldStore, envText) === null) uxWarns.push(`webhookPort=${whPort} missing ${whRef} in store/.env`)
        else uxOk.push(`webhook (127.0.0.1:${whPort})`)
      }
      if (uxWarns.length > 0) {
        checks.push({ name: 'gateway-ux', level: 'warn', summary: uxWarns.join(' · ') })
      } else if (uxOk.length > 0) {
        checks.push({ name: 'gateway-ux', level: 'ok', summary: uxOk.join(' · ') })
      }
    }
  }

  // 10. Log directory disk usage across real deployment log folders (`slack-state/*.log`, `service/logs/*.log`, optional `logs/*.log`)
  const logFolders = [stateDir, join(dshHome, 'service', 'logs'), join(dshHome, 'logs')]
  let logBytes = 0
  let logCount = 0
  for (const folder of logFolders) {
    if (!existsSync(folder)) continue
    try {
      for (const name of readdirSync(folder)) {
        if (!name.endsWith('.log')) continue
        try {
          const st = lstatSync(join(folder, name))
          if (st.isFile()) { logBytes += st.size; logCount++ }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  if (logCount > 0) {
    const mb = Math.round((logBytes / (1024 * 1024)) * 10) / 10
    checks.push({
      name: 'logs',
      level: logBytes > 25 * 1024 * 1024 ? 'warn' : 'ok',
      summary: `${logCount} file(s), ${mb} MB${logBytes > 25 * 1024 * 1024 ? ' — consider running rotate-logs.sh' : ''}`,
    })
  } else {
    checks.push({ name: 'logs', level: 'ok', summary: 'no log files yet' })
  }

  const report: DoctorReport = {
    checks,
    ok: checks.filter((c) => c.level === 'ok').length,
    warn: checks.filter((c) => c.level === 'warn').length,
    fail: checks.filter((c) => c.level === 'fail').length,
    fixed: checks.filter((c) => c.fixed !== undefined).length,
  }

  if (opts.json === true) {
    io.out(JSON.stringify(report, null, 2))
  } else {
    const badge = (l: CheckLevel) => (l === 'ok' ? '✓' : l === 'warn' ? '⚠' : '✗')
    for (const c of checks) {
      io.out(`  ${badge(c.level)}  ${c.name.padEnd(12)} ${c.summary}`)
    }
    io.out(`\ndoctor: ${report.ok} ok · ${report.warn} warning(s) · ${report.fail} error(s)${report.fixed > 0 ? ` · ${report.fixed} fixed` : ''}`)
  }

  return { code: report.fail > 0 ? 1 : 0, report }
}

const ERROR_LINE_RE = /\b(error|err|fail|failed|fatal|exception|unhealthy|refused|crash|timeout|timed out)\b|✗|✕/i
const MAX_TAIL_BYTES = 512 * 1024

/** Read the tail of a log file safely (bounded to 512 KiB, skipping any split leading UTF-8 bytes). */
function readTail(path: string, maxBytes = MAX_TAIL_BYTES): string {
  const st = lstatSync(path)
  if (!st.isFile() || st.size === 0) return ''
  const size = Math.min(st.size, maxBytes)
  const start = st.size - size
  const buf = Buffer.alloc(size)
  const fd = openSync(path, 'r')
  try {
    const n = readSync(fd, buf, 0, size, start)
    let off = 0
    if (start > 0) {
      // Skip UTF-8 continuation bytes if the slice landed mid-character.
      while (off < n && (buf[off] & 0xc0) === 0x80) off++
    }
    const text = buf.subarray(off, n).toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      return nl === -1 ? text : text.slice(nl + 1)
    }
    return text
  } finally {
    closeSync(fd)
  }
}

/**
 * Candidate log file paths matching real deployment layouts (`slack-state/` & `service/logs/`).
 * Never exposes `service/logs/gateway.out.log` directly since its startup line carries the web auth token.
 */
function logCandidates(dshHome: string, source: 'gateway' | 'watch' | 'recall' | 'health'): string[] {
  const stateDir = join(dshHome, 'slack-state')
  const svcLogs = join(dshHome, 'service', 'logs')
  const legacyLogs = join(dshHome, 'logs')
  switch (source) {
    case 'gateway':
      return [join(stateDir, 'deepbot.log'), join(svcLogs, 'gateway.err.log'), join(legacyLogs, 'gateway.log')]
    case 'watch':
      return [join(stateDir, 'watch.out.log'), join(stateDir, 'watch.err.log'), join(legacyLogs, 'watch.log')]
    case 'recall':
      return [join(svcLogs, 'recall-index.out.log'), join(svcLogs, 'recall-index.err.log'), join(legacyLogs, 'recall.log')]
    case 'health':
      return [join(stateDir, 'health-probe.out.log'), join(stateDir, 'health-probe.err.log'), join(legacyLogs, 'health.log')]
  }
}

export function readGatewayLogs(
  io: Pick<OpsIO, 'home' | 'out' | 'err'>,
  opts: { source?: 'gateway' | 'watch' | 'recall' | 'health'; lines?: number; errorsOnly?: boolean } = {},
): number {
  const source = opts.source ?? 'gateway'
  const limit = Math.max(1, Math.min(500, Math.floor(opts.lines ?? 60)))
  const dshHome = join(io.home, '.dsh')
  const candidates = logCandidates(dshHome, source)
  const found = candidates.find((p) => {
    try { return existsSync(p) && lstatSync(p).isFile() } catch { return false }
  })
  if (found === undefined) {
    io.err(`no ${source} log found (checked ${candidates.join(', ')})`)
    return 1
  }
  try {
    const raw = readTail(found)
    let lines = raw.split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (opts.errorsOnly === true) lines = lines.filter((l) => ERROR_LINE_RE.test(l))
    const shown = lines.slice(-limit)
    if (shown.length === 0) {
      io.out(`(${opts.errorsOnly ? 'no matching error lines' : 'log is empty'} in ${found})`)
      return 0
    }
    for (const line of shown) io.out(line)
    return 0
  } catch (e: any) {
    io.err(`could not read ${found}: ${String(e?.message ?? e)}`)
    return 1
  }
}
