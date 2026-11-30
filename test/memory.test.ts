/**
 * Phase 3 checks:
 *   - Recall index (mtime, size) caching and cache invalidation
 *   - Language-aware trigger word precision ("against" vs "again", "배포 전에" vs "전에")
 *   - Recall tombstones (`forgetMemory`) and direct `search()`
 *   - Dated note retention (`pruneExpiredNotes`) and `inspectMemory`
 *   - Chat-level `forget` command and `restartLostJobs` notification in core
 *   - `[quiet]`, `[SILENT]`, `NO_REPLY` filtering in `recall/deepbot-recall.ts`
 *
 * Run: node test/memory.test.ts
 */
import './dist-fresh.ts'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { clearRecallCache, createRecallContext, recallIndexPath, recallTombstonePath } from '../dist/recallContext.js'
import { forgetMemory, inspectMemory, pruneExpiredNotes } from '../dist/core/memory.js'
import { createFakeTransport } from './fake-transport.ts'
import { bootAround } from './core-around.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'deepbot-memory-'))

// 1. Trigger word precision avoids false positives on substrings.
{
  const indexPath = join(dir, 'trig.jsonl')
  writeFileSync(indexPath, JSON.stringify({ ts: 1_700_000_000, role: 'user', sessionId: 's1', text: 'deploy window is 15 minutes' }) + '\n')
  const rc = createRecallContext({ indexPath })
  check('trigger: "against" does not falsely trigger "again"', rc.triggered('we tested this against production') === false)
  check('trigger: "last_error" and "before-hook" do not falsely trigger ASCII triggers', rc.triggered('check last_error in before-hook') === false)
  check('trigger: "again" as a whole word triggers', rc.triggered('can we check that again?') === true)
  check('trigger: "배포 전에" does not falsely trigger "전에"', rc.triggered('배포 전에 테스트 돌려줘') === false)
  check('trigger: mixed "배포 전에 ... 얼마 전에 ..." still triggers', rc.triggered('배포 전에 얼마 전에 말한 설정도 확인해줘') === true)
  check('trigger: "전에" at start or with past pronoun triggers', rc.triggered('전에 정한 규칙 뭐였지?') === true && rc.triggered('그 전에 얘기했던 거') === true)
  check('trigger: "지난주에" still triggers', rc.triggered('지난주에 배포 어떻게 했지?') === true)
}

// 2. Recall cache invalidates on update, supports search(), and honors tombstones.
{
  clearRecallCache()
  const indexPath = join(dir, 'cache-recall.jsonl')
  writeFileSync(indexPath, [
    JSON.stringify({ ts: 1_700_000_000, role: 'user', sessionId: 's1', channel: 'C1', text: 'secret project codename falcon-9' }),
    JSON.stringify({ ts: 1_700_000_100, role: 'user', sessionId: 's2', channel: 'C1', text: 'deploy window is Thursday' }),
  ].join('\n') + '\n')
  const rc = createRecallContext({ indexPath, channel: 'C1' })
  check('search returns ranked hits', rc.search('falcon-9').length === 1 && rc.search('falcon-9')[0].text.includes('falcon-9'))
  const home = join(dir, 'agent-home')
  mkdirSync(join(home, 'memory'), { recursive: true })
  writeFileSync(join(home, 'USER.md'), '# User\n- 2026-01-01 codename falcon-9 is private\n- 2026-01-02 prefers concise replies\n')
  writeFileSync(join(home, 'MEMORY.md'), '# Memory\n- 2026-01-01 falcon-9 launched\n')
  writeFileSync(join(home, 'memory', 'ops.md'), '# Ops\n- 2026-01-01 falcon-9 runbook\n- 2026-01-02 regular backup\n')

  const forgot = forgetMemory(home, indexPath, 'falcon-9', { channel: 'C1' })
  check('forgetMemory removes matching lines across USER/MEMORY/memory/*.md', forgot.linesRemoved === 3 && forgot.filesTouched.length === 3 && forgot.recallMasked === true, JSON.stringify(forgot))
  check('forgetMemory preserves headings and unrelated lines', readFileSync(join(home, 'USER.md'), 'utf8').includes('# User') && readFileSync(join(home, 'USER.md'), 'utf8').includes('prefers concise replies'))
  check('tombstone excludes forgotten passages from recall search and recent', rc.search('falcon-9').length === 0 && rc.recent(10).every((r) => !String(r.text).includes('falcon-9')))
  check('tombstone file created beside recall index', readFileSync(recallTombstonePath(indexPath), 'utf8').includes('falcon-9'))

  // Symlink safety: a symlink inside memory/ pointing outside must not be overwritten.
  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside-secret.md')
    writeFileSync(outside, 'keep-me falcon-9\n')
    symlinkSync(outside, join(home, 'memory', 'linked.md'))
    forgetMemory(home, indexPath, 'falcon-9', { channel: 'C1' })
    check('forgetMemory refuses symlink target outside agent home', readFileSync(outside, 'utf8') === 'keep-me falcon-9\n')
    const report = inspectMemory(home)
    check('inspectMemory ignores symlinks pointing outside agent home', report.notes.every((n) => n.name !== join('memory', 'linked.md') || !n.exists))
  }
}

// 3. pruneExpiredNotes removes old dated lines only, and inspectMemory reports budgets.
{
  const home = join(dir, 'retention-home')
  mkdirSync(join(home, 'memory'), { recursive: true })
  writeFileSync(join(home, 'SOUL.md'), '# Bot\nHello')
  writeFileSync(join(home, 'MEMORY.md'), '# Memory\n- 2020-01-01 ancient fact\n- 2020-01-01 created, updated 2026-11-29 refreshed fact\n- 2026-11-29 recent fact\n- undated evergreen fact\n')
  const now = Date.parse('2026-11-30T00:00:00Z')
  const pruned = pruneExpiredNotes(home, 30, { now })
  const after = readFileSync(join(home, 'MEMORY.md'), 'utf8')
  check('pruneExpiredNotes removes expired dated line and keeps refreshed, recent, and undated lines',
    pruned.linesRemoved === 1 && !after.includes('ancient fact') && after.includes('refreshed fact') && after.includes('recent fact') && after.includes('undated evergreen fact'),
    after.trim())
  const report = inspectMemory(home, { maxPersonaChars: 5 })
  const soul = report.core.find((c) => c.name === 'SOUL.md')
  check('inspectMemory computes budget overflow accurately', soul !== undefined && soul.exists && soul.overflow > 0, JSON.stringify(soul))
}

// 4. deepbot-recall.ts skips [quiet], [SILENT], and NO_REPLY assistant messages.
{
  const dshHome = join(dir, 'dsh-home')
  const agentHome = join(dir, 'idx-agent')
  mkdirSync(agentHome, { recursive: true })
  const sessDir = join(dshHome, 'sessions', 'bucket1', 'sess-quiet-1')
  mkdirSync(sessDir, { recursive: true })
  const events = [
    { type: 'session', id: 'sess-quiet-1', cwd: agentHome, createdAt: 1700000000000 },
    { type: 'user/message', seq: 1, time: 1700000001000, data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '[this conversation]\nchannel=C1 thread=t1\n\n[user message]\nquiet test message' }] } } },
    { type: 'assistant/message', seq: 2, time: 1700000002000, data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: '[quiet]' }] } } },
    { type: 'assistant/message', seq: 3, time: 1700000003000, data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: '[SILENT]' }] } } },
    { type: 'assistant/message', seq: 4, time: 1700000004000, data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'NO_REPLY' }] } } },
    { type: 'assistant/message', seq: 5, time: 1700000005000, data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: 'real visible answer' }] } } },
  ]
  const compressed = zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'))
  writeFileSync(join(sessDir, 'session.v4.jsonl.zstd'), compressed)
  const INDEXER = fileURLToPath(new URL('../dist/recall/deepbot-recall.js', import.meta.url))
  const outIndex = join(dir, 'out-recall.jsonl')
  execFileSync(process.execPath, [INDEXER, 'index', '--out', outIndex, '--quiet'], {
    env: { ...process.env, DSH_HOME: dshHome, DEEPBOT_HOME: agentHome },
  })
  const indexed = readFileSync(outIndex, 'utf8')
  check('indexer filters [quiet], [SILENT], NO_REPLY and keeps real answers',
    indexed.includes('real visible answer') && !indexed.includes('[quiet]') && !indexed.includes('[SILENT]') && !indexed.includes('NO_REPLY'),
    indexed.trim().split('\n').length + ' rows')
}

// 5. Core: chat-level `forget` command and `restartLostJobs` recovery.
{
  const home = mkdtempSync(join(tmpdir(), 'p3-core-'))
  writeFileSync(join(home, 'MEMORY.md'), '# Memory\n- 2026-01-01 secret-token-alpha\n')
  const stateDir = join(home, 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify({
    sessions: { 'C1:t1': 's-bg' },
    backgroundJobs: { 's-bg': { key: 'C1:t1', target: { channel: 'C1', threadTs: 't1' }, labels: ['long-build'], since: Date.now() - 1000 } },
  }))
  const fake = createFakeTransport()
  const core = bootAround(fake, home, { language: 'en', stateDir })
  await new Promise((r) => setTimeout(r, 150))
  check('restartLostJobs notifies conversation about stopped background job',
    fake.posted.some((p) => p.target.channel === 'C1' && p.text.includes('long-build')),
    JSON.stringify(fake.posted.map((p) => p.text)))

  fake.deliver(fake.message({ target: { channel: 'C1', threadTs: 't2' }, text: 'forget secret-token-alpha' }))
  await new Promise((r) => setTimeout(r, 150))
  check('chat forget command removes note line without starting a model turn',
    core.texts().length === 0
      && !readFileSync(join(home, 'MEMORY.md'), 'utf8').includes('secret-token-alpha')
      && fake.posted.some((p) => /Forgot it: removed 1 matching note line/.test(p.text)),
    `turns=${core.texts().length} posted=${JSON.stringify(fake.posted.map((p) => p.text))}`)

  // Ordinary English/Korean sentences starting with forget/잊어 must NOT be hijacked.
  fake.deliver(fake.message({ target: { channel: 'C1', threadTs: 't3' }, text: 'Forget what I said earlier, deploy v2' }))
  await new Promise((r) => setTimeout(r, 200))
  check('chat forget does not hijack ordinary conversational sentences', core.texts().length === 1 && core.texts()[0].includes('deploy v2'), `turns=${core.texts().length}`)

  core.done()
  rmSync(home, { recursive: true, force: true })
}

rmSync(dir, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
