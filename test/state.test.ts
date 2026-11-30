/**
 * Unit checks for Phase 1 extracted core modules:
 *   - atomic state persistence, pruning, and dedupe (`core/state.ts`)
 *   - harness API contract checker (`core/harness.ts`)
 *   - shared neutral markers (`shared/markers.ts`)
 *   - per-platform health diagnosis (`service/health-check.ts`)
 *   - stale sandbox temp directory pruning (`service/rotate-logs.sh`)
 *
 * Run: node test/state.test.ts
 */
import './dist-fresh.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWriteFileSync, createStateStore, loadStateFile } from '../dist/core/state.js'
import { checkHarnessContract, userMessage } from '../dist/core/harness.js'
import { classifyAnswer, OWN_MARKER, REACTIONS } from '../dist/shared/markers.js'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-state-'))

// 1. Atomic writes replace the file cleanly and leave no temporary files behind.
{
  const target = join(dir, 'nested', 'sessions.json')
  atomicWriteFileSync(target, '{"ok":1}')
  atomicWriteFileSync(target, '{"ok":2}')
  const entries = readdirSync(join(dir, 'nested'))
  check('atomicWriteFileSync writes final content', readFileSync(target, 'utf8') === '{"ok":2}')
  check('atomicWriteFileSync leaves no temp files behind', entries.length === 1 && entries[0] === 'sessions.json', JSON.stringify(entries))
}

// 2. State store loads, deduplicates, preserves restartLost, and prunes stale entries.
{
  const statePath = join(dir, 'store.json')
  writeFileSync(statePath, JSON.stringify({
    sessions: { 'C1:old': 's-old', 'C1:new': 's-new', 'C_DEAD:1': 's-dead' },
    touched: { 'C1:old': Date.now() - 40 * 86400_000, 'C1:new': Date.now(), 'C_DEAD:1': Date.now() - 40 * 86400_000 },
    watchAlertSeen: { 'C1:old': 100, 'C1:new': 200 },
    platformOf: { C1: 'slack', C_DEAD: 'discord' },
    seen: { staleEvt: Date.now() - 48 * 3600_000, freshEvt: Date.now() },
    inflight: { 'C1:lost': { channel: 'C1', threadTs: 'lost', since: Date.now() - 1000 } },
    backgroundJobs: { 's-bg': { key: 'C1:bg', target: { channel: 'C1', threadTs: 'bg' }, labels: ['npm test'], since: Date.now() - 1000 } },
  }))
  const store = createStateStore({ statePath, retentionDays: 30 })
  check('loadStateFile shifts inflight into restartLost', store.state.restartLost?.['C1:lost'] !== undefined && Object.keys(store.state.inflight ?? {}).length === 0)
  check('loadStateFile shifts backgroundJobs into restartLostJobs', store.state.restartLostJobs?.['s-bg']?.labels?.[0] === 'npm test')
  check('alreadySeen recognizes existing id', store.alreadySeen('freshEvt') === true)
  check('alreadySeen records new id and persists atomically', store.alreadySeen('brandNew') === false && store.alreadySeen('brandNew') === true)
  store.saveNow()
  const reloaded = loadStateFile(statePath)
  check('prune removes conversations older than retentionDays', reloaded.sessions['C1:old'] === undefined && reloaded.sessions['C1:new'] === 's-new')
  check('prune removes stale watchAlertSeen and orphaned platformOf',
    reloaded.watchAlertSeen?.['C1:old'] === undefined && reloaded.watchAlertSeen?.['C1:new'] === 200
      && reloaded.platformOf?.C_DEAD === undefined && reloaded.platformOf?.C1 === 'slack',
    JSON.stringify({ watch: reloaded.watchAlertSeen, plat: reloaded.platformOf }))
  check('prune drops seen entries older than 24h', reloaded.seen.staleEvt === undefined && reloaded.seen.brandNew !== undefined)

  // Corrupt state file is backed up before starting fresh.
  const corruptPath = join(dir, 'corrupt-sessions.json')
  writeFileSync(corruptPath, '{not valid json')
  const warnLogs: string[] = []
  const recovered = loadStateFile(corruptPath, (...p) => warnLogs.push(p.join(' ')))
  const backups = readdirSync(dir).filter((f) => f.startsWith('corrupt-sessions.json.corrupt-'))
  check('corrupt state file backs up and logs warning', Object.keys(recovered.sessions).length === 0 && backups.length === 1 && warnLogs.length === 1)
}

// 3. Harness contract checker surfaces missing methods without throwing.
{
  const logs: string[] = []
  const ok = checkHarnessContract({
    get: (name: string) => ({
      agents: { create: () => {}, resume: () => {} },
      sessions: { flush: () => {} },
      agentDefaultModel: { currentSelection: () => {} },
      credentials: { resolve: () => {} },
    })[name],
  }, (...p) => logs.push(p.join(' ')))
  check('checkHarnessContract passes when required services exist', ok.ok && ok.missing.length === 0 && logs.length === 0)

  const bad = checkHarnessContract({
    get: (name: string) => (name === 'agents' ? { create: () => {} } : undefined),
  }, (...p) => logs.push(p.join(' ')))
  check('checkHarnessContract reports missing services and methods', !bad.ok && bad.missing.includes('agents.resume') && bad.missing.includes('sessions') && logs.length === 1, bad.missing.join(', '))

  const msg = userMessage('hello')
  check('userMessage creates frozen identified user message', Object.isFrozen(msg) && msg.role === 'user' && typeof msg.id === 'string' && msg.id.length > 0)
}

// 4. Shared markers classify answers identically outside index.ts.
{
  check('shared OWN_MARKER matches expected literal', OWN_MARKER === '[your earlier message]')
  check('classifyAnswer detects quiet answer', classifyAnswer('[quiet]', { quietTurn: false, reactions: REACTIONS }).kind === 'quiet')
  check('classifyAnswer detects reaction-only answer', classifyAnswer('[react:👍]', { quietTurn: false, reactions: REACTIONS }).kind === 'react')
}

// 5. Health probe diagnoses degraded multi-platform state cleanly.
{
  const PROBE = fileURLToPath(new URL('../dist/service/health-check.js', import.meta.url))
  const healthFile = join(dir, 'health.json')
  writeFileSync(healthFile, JSON.stringify({
    connected: true,
    connectedAt: Date.now(),
    updatedAt: Date.now(),
    platforms: {
      slack: { connected: true, connectedAt: Date.now(), disconnectedAt: null, lastError: null },
      discord: { connected: false, connectedAt: null, disconnectedAt: Date.now(), lastError: 'invalid token' },
    },
  }))
  let statusOut = ''
  let exitCode = 0
  try {
    statusOut = execFileSync(process.execPath, [PROBE, '--status', '--no-rotate'], {
      encoding: 'utf8',
      env: { ...process.env, DEEPBOT_HEALTH_FILE: healthFile },
    })
  } catch (e: any) {
    exitCode = e.status ?? 1
    statusOut = String(e.stdout ?? '')
  }
  check('health probe flags degraded platform even when another is connected', exitCode === 1 && /degraded/.test(statusOut) && /discord down/.test(statusOut), statusOut.trim())
}

// 6. rotate-logs.sh prunes stale deepbot-cmd-* temp directories on POSIX.
if (process.platform !== 'win32') {
  const ROTATE = fileURLToPath(new URL('../service/rotate-logs.sh', import.meta.url))
  const logDir = join(dir, 'logs')
  const tmpRoot = join(dir, 'tmp-root')
  mkdirSync(logDir, { recursive: true })
  mkdirSync(join(tmpRoot, 'deepbot-cmd-stale'), { recursive: true })
  mkdirSync(join(tmpRoot, 'deepbot-cmd-fresh'), { recursive: true })
  mkdirSync(join(tmpRoot, 'unrelated-dir'), { recursive: true })
  const oldTime = new Date(Date.now() - 10 * 86400_000)
  utimesSync(join(tmpRoot, 'deepbot-cmd-stale'), oldTime, oldTime)
  utimesSync(join(tmpRoot, 'unrelated-dir'), oldTime, oldTime)
  const out = execFileSync('/bin/bash', [ROTATE, '--dir', logDir, '--prune-tmp-days', '7', '--tmp-root', tmpRoot], { encoding: 'utf8' })
  check('rotate-logs prunes stale deepbot-cmd-* dir', !existsSync(join(tmpRoot, 'deepbot-cmd-stale')), out.trim())
  check('rotate-logs keeps fresh deepbot-cmd-* dir and unrelated dirs', existsSync(join(tmpRoot, 'deepbot-cmd-fresh')) && existsSync(join(tmpRoot, 'unrelated-dir')))
}

rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
