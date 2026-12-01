/**
 * Regression suite for v0.16:
 * - Model fallback chain with cooldown tracking (`core/fallback.ts` + `index.ts`)
 * - 1-hop memory graph link following (`see memory/*.md`, `[[note]]`), entity + recency
 *   boosting in `searchNotes()`, and channel-scoped `memoryTimeline()` (`core/memory.ts`)
 * - Chat `/recall <query>` & `/memory log` + TUI `/memory log` (`core/commands.ts`, `index.ts`)
 * - `dsh gateway doctor` v0.14–v0.16 diagnostics (`service/ops.ts`)
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as deepbot } from '../dist/index.js'
import { createFallbackTracker, isFallbackableFailure, parseFallbackModels } from '../dist/core/fallback.js'
import { appendDailyNote, localDateStamp, memoryTimeline, searchNotes } from '../dist/core/memory.js'
import { parseChatCommand } from '../dist/core/commands.js'
import { clearRecallCache, recallIndexPath } from '../dist/recallContext.js'
import { runDoctor } from '../dist/service/ops.js'
import { createFakeTransport } from './fake-transport.ts'

let passed = 0
let failed = 0
function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await sleep(10)
  }
  return pred()
}

const tempRoot = mkdtempSync(join(tmpdir(), 'deepbot-v16-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = join(tempRoot, 'dsh-home')

try {
  // ── 1. Model fallback chain & cooldown tracker ──
  {
    const good = parseFallbackModels([
      { provider: 'backup', model: 'm-fast', effort: 'low' },
      { provider: 'backup', model: 'm-fast' }, // duplicate deduped
      { provider: 'third', model: 'm-std' },
    ])
    check('parseFallbackModels accepts valid array and deduplicates identical routes',
      good.ok && good.models.length === 2 && good.models[0].effort === 'low', JSON.stringify(good))

    const badEffort = parseFallbackModels([{ provider: 'p', model: 'm', effort: 'ultra' }])
    const badShape = parseFallbackModels('not-an-array')
    const tooMany = parseFallbackModels(Array.from({ length: 9 }, (_, i) => ({ provider: 'p', model: `m${i}` })))
    check('parseFallbackModels rejects invalid effort, non-array, and >8 entries',
      !badEffort.ok && !badShape.ok && !tooMany.ok,
      JSON.stringify({ badEffort, badShape, tooMany }))

    check('isFallbackableFailure accepts transient 429/quota/503/network errors and rejects 400/cancel/completed/bare numbers',
      isFallbackableFailure({ kind: 'error', failure: { code: 'rate_limit', status: 429 } })
      && isFallbackableFailure({ kind: 'error', failure: { message: 'insufficient_quota for project' } })
      && isFallbackableFailure({ kind: 'error', failure: { status: 503, message: 'service_unavailable' } })
      && isFallbackableFailure('fetch failed: ECONNRESET')
      && !isFallbackableFailure({ kind: 'cancelled', cause: 'user' })
      && !isFallbackableFailure({ kind: 'completed' })
      && !isFallbackableFailure({ kind: 'error', failure: { status: 400, message: 'upstream validation failed' } })
      && !isFallbackableFailure({ kind: 'error', failure: { message: 'max_tokens 500 exceeds limit' } })
      && !isFallbackableFailure({ kind: 'error', failure: { code: 'invalid_request', status: 400 } })
      && !isFallbackableFailure({ kind: 'error', failure: { code: 'context_length_exceeded' } }))

    const tracker = createFallbackTracker({ cooldownMs: 1000 })
    const primary = { provider: 'deepseek', model: 'deepseek-chat' }
    const backup = { provider: 'backup', model: 'fast-1' }
    const t0 = 10_000
    check('orderCandidates starts with primary before any failure',
      tracker.orderCandidates(primary, [backup], t0)[0].provider === 'deepseek')

    tracker.markFailed(primary, t0)
    const duringCooldown = tracker.orderCandidates(primary, [backup], t0 + 200)
    check('orderCandidates puts non-cooling fallback first while primary cools down',
      duringCooldown[0].provider === 'backup' && duringCooldown[1].provider === 'deepseek' && tracker.activeCooldowns(t0 + 200).length === 1)

    const afterExpiry = tracker.orderCandidates(primary, [backup], t0 + 1500)
    check('orderCandidates restores primary first once cooldown expires',
      afterExpiry[0].provider === 'deepseek' && tracker.activeCooldowns(t0 + 1500).length === 0)

    tracker.markFailed(primary, t0 + 2000)
    tracker.markSucceeded(primary)
    check('markSucceeded immediately clears cooldown', !tracker.isCoolingDown(primary, t0 + 2000))
  }

  // ── 2. Memory graph 1-hop link following, entity + recency boost, and memoryTimeline ──
  {
    const home = join(tempRoot, 'graph-home')
    mkdirSync(join(home, 'memory'), { recursive: true })
    const now = new Date(2026, 10, 28, 12, 0, 0).getTime()

    writeFileSync(join(home, 'MEMORY.md'), [
      '# Memory',
      '- 2024-01-10 cache: Redis uses single-node setup',
      '- 2026-11-26 cache: Redis uses clustered setup',
      '- 2026-11-20 fixed issue #777 in auth_token_cache retry loop',
      '- 2026-11-20 see [[ops-runbook]] for incident pager steps',
      '',
      '## Topics',
      '- 2026-11-20 deploy: see memory/topic-deploy.md (2 items)',
    ].join('\n') + '\n')

    writeFileSync(join(home, 'memory', 'topic-deploy.md'), [
      '---',
      'tags: [deploy]',
      '---',
      '# Topic: deploy',
      '- 2026-11-18 keep canary rollout at five percent for twenty minutes',
      '- 2026-11-19 run database migrations before traffic shift',
    ].join('\n') + '\n')

    writeFileSync(join(home, 'memory', 'ops-runbook.md'), [
      '# Ops Runbook',
      '- page on-call engineer if p99 exceeds 500ms for five minutes',
    ].join('\n') + '\n')

    // Daily notes in two channels + superseded archive
    appendDailyNote(home, 'public channel noted canary latency looks good', { channel: 'C_PUB', now })
    appendDailyNote(home, 'private DM secret rotation key planned', { channel: 'D_PRIV', now })
    writeFileSync(join(home, 'memory', 'archive-superseded.md'), [
      '# Superseded Facts',
      '- [superseded 2026-11-20] 2026-11-01 db: staging uses PostgreSQL 14 (ch:C_PUB)',
      '- [superseded 2026-11-25] 2026-11-10 dm: private draft note (ch:D_PRIV)',
    ].join('\n') + '\n')

    // Pure-entity search in notes
    const entHits = searchNotes(home, '#777', { now })
    check('searchNotes supports pure-entity queries (#777)',
      entHits.length > 0 && entHits[0].line.includes('#777'), JSON.stringify(entHits))

    // Recency tie-breaker
    const recHits = searchNotes(home, 'Redis setup', { now })
    check('searchNotes ranks newer dated fact above older fact with equal keyword overlap',
      recHits.length >= 2 && recHits[0].line.includes('clustered'), JSON.stringify(recHits))

    // 1-hop link following on `see memory/topic-deploy.md`
    const deployHits = searchNotes(home, 'deploy', { limit: 6, now })
    check('searchNotes follows 1-hop see memory/topic-deploy.md link and surfaces linked topic facts',
      deployHits.some((h) => h.linked === true && h.line.includes('canary rollout')),
      JSON.stringify(deployHits))

    // 1-hop link following on `[[ops-runbook]]`
    const wikiHits = searchNotes(home, 'incident pager', { limit: 6, now })
    check('searchNotes follows 1-hop [[ops-runbook]] wiki-link',
      wikiHits.some((h) => h.linked === true && h.line.includes('p99 exceeds 500ms')),
      JSON.stringify(wikiHits))

    // Channel isolation on daily notes AND MEMORY.md provenance + case-insensitive archive-superseded block
    writeFileSync(join(home, 'MEMORY.md'), [
      '# Memory',
      '- 2026-11-26 private DM credential rotation plan (ch:D_PRIV)',
      '- 2026-11-26 audit: see memory/Archive-Superseded.md and [[Archive-Superseded]]',
    ].join('\n') + '\n')
    const pubHits = searchNotes(home, 'secret rotation', { channel: 'C_PUB', now })
    const privHits = searchNotes(home, 'secret rotation', { channel: 'D_PRIV', now })
    const pubMemDmLeak = searchNotes(home, 'credential rotation', { channel: 'C_PUB', now })
    const archiveCaseLeak = searchNotes(home, 'audit', { limit: 6, channel: 'C_PUB', now })
    check('searchNotes enforces channel isolation across daily notes & MEMORY.md and blocks mixed-case archive-superseded links',
      pubHits.length === 0
      && privHits.length === 2
      && pubMemDmLeak.length === 0
      && !archiveCaseLeak.some((h) => h.line.includes('PostgreSQL 14') || h.line.includes('private draft note')),
      JSON.stringify({ pub: pubHits.length, priv: privHits.length, pubMemDmLeak, archiveCaseLeak }))

    // Symlink safety on 1-hop linked note
    const outsideSecret = join(tempRoot, 'outside-link.md')
    writeFileSync(outsideSecret, '- leaked outside secret fact\n')
    let symlinkOk = false
    try { symlinkSync(outsideSecret, join(home, 'memory', 'evil-link.md')); symlinkOk = true } catch { /* Windows unprivileged */ }
    if (symlinkOk) {
      writeFileSync(join(home, 'MEMORY.md'), readMemoryWithLink(home, '- 2026-11-20 evil: see memory/evil-link.md\n'))
      const evilHits = searchNotes(home, 'evil', { limit: 6, now })
      check('searchNotes refuses symlinked 1-hop linked notes pointing outside workspace',
        !evilHits.some((h) => h.line.includes('leaked outside secret')), JSON.stringify(evilHits))
    }

    // memoryTimeline channel filtering
    const pubTl = memoryTimeline(home, { channel: 'C_PUB' })
    check('memoryTimeline returns channel-scoped daily notes & superseded facts without DM leaks',
      pubTl.text.includes('canary latency looks good')
      && pubTl.text.includes('PostgreSQL 14')
      && !pubTl.text.includes('private DM secret')
      && !pubTl.text.includes('private draft note'),
      pubTl.text)
  }

  // ── 3. Chat command parser additions ──
  {
    check('parseChatCommand parses /recall, /memory log, and /memory history',
      parseChatCommand('/recall #777')?.kind === 'recall'
      && (parseChatCommand('/recall #777') as any)?.arg === '#777'
      && (parseChatCommand('/memory log') as any)?.sub === 'log'
      && (parseChatCommand('/memory history') as any)?.sub === 'log'
      && parseChatCommand('/memory unknown') === null)
  }

  // ── 4. Live adapter integration: model fallback chain, tenant isolation, /recall & /memory log ──
  {
    const stateDir = join(tempRoot, 'live-state')
    const home = join(tempRoot, 'live-home')
    const tenantRoot = join(home, 'tenants')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(home, 'memory'), { recursive: true })
    mkdirSync(join(tenantRoot, 'acme'), { recursive: true })

    writeFileSync(join(home, 'MEMORY.md'), '# Memory\n- 2026-11-20 deploy: see memory/topic-deploy.md (1 items)\n')
    writeFileSync(join(home, 'memory', 'topic-deploy.md'), '---\ntags: [deploy]\n---\n# Topic: deploy\n- 2026-11-20 blue-green switch requires green health check\n')
    appendDailyNote(home, 'public release train locked for Thursday', { channel: 'C_ALLOWED' })
    appendDailyNote(home, 'dm-only personal reminder secret', { channel: 'D_PRIV' })

    const idxPath = recallIndexPath(home)
    mkdirSync(join(idxPath, '..'), { recursive: true })
    writeFileSync(idxPath, [
      JSON.stringify({ sessionId: 's-pub', ts: Date.now() - 60_000, role: 'user', channel: 'C_ALLOWED', text: 'Remember blue-green checklist for C_ALLOWED' }),
      JSON.stringify({ sessionId: 's-dm', ts: Date.now() - 30_000, role: 'user', channel: 'D_PRIV', text: 'Remember blue-green secret in D_PRIV' }),
    ].join('\n') + '\n')
    clearRecallCache()

    // Config validation check
    let badCfg = ''
    try {
      deepbot({ effect: () => {}, get: () => undefined, on: () => () => {} } as any, {
        targetChannels: ['C_ALLOWED'],
        stateDir,
        fallbackModels: [{ provider: '', model: 'x' }],
        fallbackCooldownMs: -5,
      })
    } catch (e) { badCfg = String((e as Error)?.message ?? e) }
    check('config validation rejects invalid fallbackModels and fallbackCooldownMs',
      badCfg.includes('fallbackModels') && badCfg.includes('fallbackCooldownMs'), badCfg)

    const fake = createFakeTransport()
    let connected = false
    const origConnect = fake.connect.bind(fake)
    fake.connect = async (h) => { await origConnect(h); connected = true }
    const cleanups: Array<() => void> = []
    const attempts: Array<{ provider: string; model: string; prompt: string }> = []
    let failMode: '429' | '400' | 'none' = '429'

    const ctx = {
      effect(fn: () => (() => void) | void) { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
      on() { return () => {} },
      get(name: string) {
        if (name === 'fs') return { resolve: async () => home, processPath: (p: string) => p }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'agents') {
          const makeAgent = (id: string, cwd: string, provider: string, model: string) => {
            const events: any[] = []
            return {
              agent: {
                id,
                session: {
                  header: { id, cwd },
                  get seq() { return events.length },
                  eventAt: (i: number) => events[i],
                },
                whenIdle: async () => {},
                followup: (msg: any) => {
                  const text = (msg.content ?? []).map((b: any) => b.text ?? '').join('')
                  attempts.push({ provider, model, prompt: text })
                  events.push({ type: 'turn/start' })
                  if (provider === 'deepseek' && failMode === '429') {
                    events.push({ type: 'turn/end', data: { reason: { kind: 'error', failure: { code: 'rate_limit', status: 429, message: 'Too Many Requests' } } } })
                  } else {
                    events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `answered-by:${provider}/${model}` }] } } })
                    events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
                  }
                },
                abort: () => {},
              },
              dispose: async () => {},
            }
          }
          return {
            create: async (opts: any) => makeAgent(opts.sessionId ?? 'sess-1', opts.meta?.cwd ?? home, opts.agentOptions?.provider, opts.agentOptions?.model),
            resume: async (opts: any) => makeAgent(opts.resumeSessionId, home, opts.agentOptions?.provider, opts.agentOptions?.model),
          }
        }
        return undefined
      },
    }

    deepbot(ctx as any, {
      transportFactory: () => fake,
      targetChannels: ['C_ALLOWED', 'C_TENANT'],
      stateDir,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      tenantIsolation: true,
      tenantRoot,
      tenantChannels: { C_TENANT: 'acme' },
      tenantPolicies: { acme: { model: { provider: 'deepseek', model: 'deepseek-chat' } } },
      fallbackModels: [{ provider: 'backup', model: 'backup-chat', effort: 'low' }],
      fallbackCooldownMs: 60_000,
    })
    await waitUntil(() => connected, 1500)

    // 4a. Transient 429 fails over from primary to backup seamlessly
    fake.deliver(fake.message({ eventId: 'fb-1', target: { channel: 'C_ALLOWED', threadTs: 't-fb' }, ts: '1.1', text: 'hello failover' }))
    await waitUntil(() => fake.posted.some((p) => p.text.includes('answered-by:backup/backup-chat')), 1500)
    check('transient 429 fails over transparently from primary to configured fallback model',
      attempts.length === 2
      && attempts[0].provider === 'deepseek'
      && attempts[1].provider === 'backup',
      JSON.stringify(attempts.map((a) => `${a.provider}/${a.model}`)))

    // 4b. During cooldown, next turn goes straight to backup without retrying failing primary
    const beforeCooldownTurn = attempts.length
    fake.deliver(fake.message({ eventId: 'fb-2', target: { channel: 'C_ALLOWED', threadTs: 't-fb2' }, ts: '1.2', text: 'second turn while cooling' }))
    await waitUntil(() => attempts.length > beforeCooldownTurn && fake.posted.filter((p) => p.text.includes('answered-by:backup/backup-chat')).length >= 2, 1500)
    check('primary cooldown routes subsequent turn directly to fallback without hitting failed primary',
      attempts.length === beforeCooldownTurn + 1 && attempts[beforeCooldownTurn].provider === 'backup',
      JSON.stringify(attempts.slice(beforeCooldownTurn).map((a) => `${a.provider}/${a.model}`)))

    // 4c. /status displays fallback count and active cooldowns
    const postsBeforeStatus = fake.posted.length
    fake.deliver(fake.message({ eventId: 'st-1', target: { channel: 'C_ALLOWED', threadTs: 't-fb' }, ts: '1.3', text: '/status' }))
    await waitUntil(() => fake.posted.length > postsBeforeStatus, 1500)
    const statusText = fake.posted[postsBeforeStatus]?.text ?? ''
    check('/status reports fallback count and cooling status',
      statusText.includes('fallbacks: 1 (1 cooling)'), statusText)

    // 4d. Tenant with explicit pinned model does NOT fail over to global fallbackModels,
    //     and tenant /status hides global fallback state & cooldowns.
    const beforeTenant = attempts.length
    fake.deliver(fake.message({ eventId: 'ten-1', target: { channel: 'C_TENANT', threadTs: 't-ten' }, ts: '1.4', text: 'tenant turn' }))
    await waitUntil(() => attempts.length > beforeTenant && fake.posted.length > postsBeforeStatus + 1, 1500)
    await sleep(60)
    check('tenant with pinned model policy does not leak turns to global fallbackModels',
      attempts.slice(beforeTenant).every((a) => a.provider === 'deepseek'),
      JSON.stringify(attempts.slice(beforeTenant).map((a) => `${a.provider}/${a.model}`)))

    const postsBeforeTenStatus = fake.posted.length
    fake.deliver(fake.message({ eventId: 'ten-st', target: { channel: 'C_TENANT', threadTs: 't-ten' }, ts: '1.45', text: '/status' }))
    await waitUntil(() => fake.posted.length > postsBeforeTenStatus, 1500)
    const tenStatusText = fake.posted[postsBeforeTenStatus]?.text ?? ''
    check('tenant /status hides global fallback count and cooldown state',
      !tenStatusText.includes('fallbacks:') && !tenStatusText.includes('cooling'), tenStatusText)

    // 4e. Chat /recall & /memory log without spending model turns or leaking DM data
    const attemptsBeforeCmds = attempts.length
    const postsBeforeRecall = fake.posted.length
    fake.deliver(fake.message({ eventId: 'rec-1', target: { channel: 'C_ALLOWED', threadTs: 't-cmd' }, ts: '1.5', text: '/recall deploy' }))
    fake.deliver(fake.message({ eventId: 'log-1', target: { channel: 'C_ALLOWED', threadTs: 't-cmd' }, ts: '1.6', text: '/memory log' }))
    await waitUntil(() => fake.posted.length >= postsBeforeRecall + 2, 1500)
    const recallReply = fake.posted.slice(postsBeforeRecall).find((p) => p.text.includes('blue-green'))?.text ?? ''
    const logReply = fake.posted.slice(postsBeforeRecall).find((p) => p.text.includes('Memory log'))?.text ?? ''
    check('chat /recall surfaces 1-hop linked topic notes and channel-scoped recall without DM leaks or model turns',
      attempts.length === attemptsBeforeCmds
      && recallReply.includes('blue-green switch requires green health check')
      && recallReply.includes('_(linked)_')
      && !recallReply.includes('secret in D_PRIV'),
      recallReply)
    check('chat /memory log returns channel-scoped daily notes without DM leaks or model turns',
      attempts.length === attemptsBeforeCmds
      && logReply.includes('public release train locked for Thursday')
      && !logReply.includes('dm-only personal reminder'),
      logReply)

    for (const c of cleanups) c()
  }

  // ── 4f. Guard rails: 400 non-fallback & no retry after partial tool execution (toolsUsed.length > 0) ──
  {
    const stateDir2 = join(tempRoot, 'live-state-guard')
    const home2 = join(tempRoot, 'live-home-guard')
    mkdirSync(stateDir2, { recursive: true })
    mkdirSync(home2, { recursive: true })
    const fake2 = createFakeTransport()
    let connected2 = false
    const origConnect2 = fake2.connect.bind(fake2)
    fake2.connect = async (h) => { await origConnect2(h); connected2 = true }
    const cleanups2: Array<() => void> = []
    const guardAttempts: string[] = []
    let mode: '400' | 'tool-then-429' = '400'

    const ctx2 = {
      effect(fn: () => (() => void) | void) { const c = fn(); if (typeof c === 'function') cleanups2.push(c) },
      on() { return () => {} },
      get(name: string) {
        if (name === 'fs') return { resolve: async () => home2, processPath: (p: string) => p }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'agents') {
          const makeAgent = (id: string, cwd: string, provider: string, model: string) => {
            const events: any[] = []
            return {
              agent: {
                id,
                session: { header: { id, cwd }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
                whenIdle: async () => {},
                followup: () => {
                  guardAttempts.push(`${provider}/${model}`)
                  events.push({ type: 'turn/start' })
                  if (mode === '400') {
                    events.push({ type: 'turn/end', data: { reason: { kind: 'error', failure: { status: 400, code: 'invalid_request', message: 'Bad Request' } } } })
                  } else {
                    events.push({ type: 'tool/call', data: { name: 'bash' } })
                    events.push({ type: 'turn/end', data: { reason: { kind: 'error', failure: { status: 429, code: 'rate_limit', message: 'Too Many Requests' } } } })
                  }
                },
                abort: () => {},
              },
              dispose: async () => {},
            }
          }
          return {
            create: async (opts: any) => makeAgent(opts.sessionId ?? 's-g', opts.meta?.cwd ?? home2, opts.agentOptions?.provider, opts.agentOptions?.model),
            resume: async (opts: any) => makeAgent(opts.resumeSessionId, home2, opts.agentOptions?.provider, opts.agentOptions?.model),
          }
        }
        return undefined
      },
    }

    deepbot(ctx2 as any, {
      transportFactory: () => fake2,
      targetChannels: ['C_ALLOWED'],
      stateDir: stateDir2,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      fallbackModels: [{ provider: 'backup', model: 'backup-chat' }],
      fallbackCooldownMs: 60_000,
    })
    await waitUntil(() => connected2, 1500)

    mode = '400'
    fake2.deliver(fake2.message({ eventId: 'g-400', target: { channel: 'C_ALLOWED', threadTs: 'tg1' }, ts: '2.1', text: 'bad req' }))
    await waitUntil(() => fake2.posted.length >= 1, 1500)
    await sleep(40)
    check('non-fallbackable 400 error does not retry on fallback model',
      guardAttempts.length === 1 && guardAttempts[0] === 'deepseek/deepseek-chat', JSON.stringify(guardAttempts))

    mode = 'tool-then-429'
    const postsBeforeTool = fake2.posted.length
    const attemptsBeforeTool = guardAttempts.length
    fake2.deliver(fake2.message({ eventId: 'g-tool', target: { channel: 'C_ALLOWED', threadTs: 'tg2' }, ts: '2.2', text: 'run side effect' }))
    await waitUntil(() => fake2.posted.length > postsBeforeTool, 1500)
    await sleep(40)
    check('transient 429 after tool side effects (toolsUsed > 0) does not re-execute prompt on fallback model',
      guardAttempts.length === attemptsBeforeTool + 1 && guardAttempts[attemptsBeforeTool] === 'deepseek/deepseek-chat',
      JSON.stringify(guardAttempts.slice(attemptsBeforeTool)))

    for (const c of cleanups2) c()
  }

  // ── 5. dsh gateway doctor v0.14–v0.16 diagnostics ──
  {
    const docRoot = join(tempRoot, 'doctor')
    const dshHome = join(docRoot, '.dsh')
    const agentHome = join(docRoot, 'agent')
    mkdirSync(join(dshHome, 'profiles', 'agent'), { recursive: true })
    mkdirSync(join(dshHome, 'recall'), { recursive: true })
    mkdirSync(join(agentHome, 'memory'), { recursive: true })
    writeFileSync(join(agentHome, 'MEMORY.md'), '# Memory\n- 2026-11-20 clean fact\n')
    writeFileSync(join(agentHome, 'memory', '2026-11-01.md'), '# Daily\n- old note needing dream\n')
    writeFileSync(join(dshHome, 'recall', 'parse-cache.v1.json'), JSON.stringify({ version: 1, entries: { a: {}, b: {} } }))
    writeFileSync(join(dshHome, '.env'), 'DEEPSEEK_API_KEY=sk-fake-123\n')
    writeFileSync(join(dshHome, 'profiles', 'agent', 'cordis.patch.yml'), [
      '- id: other-plugin',
      '  config:',
      '    homeChannel: C_OTHER_PLUGIN',
      '- id: deepbot',
      '  config:',
      '    platform: local',
      '    targetChannels: ["*"]',
      '    homeChannel: null',
      '    heartbeatIntervalMs: 300000',
      '    webhookPort: 19600',
    ].join('\n') + '\n')

    const res = runDoctor({
      home: docRoot,
      uid: 501,
      env: { DSH_HOME: dshHome },
      platform: 'win32',
      nodeVersion: 'v22.20.0',
      now: () => new Date(2026, 10, 28, 12, 0, 0).getTime(),
      out: () => {},
      err: () => {},
      run: () => ({ status: 0, stdout: '', stderr: '' }),
    }, { agentHome, profile: 'agent', json: true })
    const recallCheck = res.report.checks.find((c) => c.name === 'recall')
    const dailyCheck = res.report.checks.find((c) => c.name === 'daily-notes')
    const uxCheck = res.report.checks.find((c) => c.name === 'gateway-ux')
    check('doctor reports parse-cache count, stale daily notes warning, and deepbot-row-scoped homeChannel:null/webhookSecret warnings',
      Boolean(recallCheck?.summary.includes('parse cache: 2 session(s)'))
      && dailyCheck?.level === 'warn' && dailyCheck.summary.includes('/dream')
      && uxCheck?.level === 'warn' && uxCheck.summary.includes('homeChannel') && uxCheck.summary.includes('DEEPBOT_WEBHOOK_SECRET'),
      JSON.stringify({ recallCheck, dailyCheck, uxCheck }))
  }
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}

function readMemoryWithLink(home: string, extraLine: string): string {
  return `# Memory\n${extraLine}`
}

console.log(`\n${passed}/${passed + failed} checks passed`)
if (failed > 0) process.exit(1)
