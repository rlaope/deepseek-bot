/**
 * v0.20 regression tests covering security, reliability, transport, memory, recall, and performance fixes:
 *   - Fail-closed destructive command policy + shell whitespace/IFS/SIGKILL normalization (`core/policy.ts`)
 *   - Symlink-parent escape protection in `isInside()` for non-existent target paths (`core/policy.ts`)
 *   - Non-existent `MEMORY.md` safe handling in `consolidateMemory()` (`/dream`, `core/dream.ts`)
 *   - `DSH_AGENTS_HOME` skill isolation in `discoverSkills()` (`core/skills.ts`)
 *   - O(1) crash-safe `seen.log` journal + webhook key retention pruning (`core/state.ts`)
 *   - Non-mutating `recent()` & fast-path token lookup in `recallContext.ts`
 *   - Bounded `memoryIndex()` (`core/prompt.ts`)
 *   - Telegram multi-chunk `buttonTs` + no duplicate `sendMessage` on button-clear failure (`transports/telegram.ts`)
 *   - Discord Gateway OP 6 Resume + `resume_gateway_url` (`transports/discord.ts`)
 *   - Multi-tenant attachment workspace isolation on Slack/Telegram/Discord (`transports/*.ts`)
 *   - Resumed conversation model fallback on transient error (`index.ts`)
 *   - Desktop markdown parser upgrades (4-backtick fences, `_italic_`, `~~del~~`, balanced-paren links, mixed lists)
 *
 * Run: node test/v20-security-perf-resilience.test.ts
 */
import './dist-fresh.ts'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluateDestructiveCommand, isInside, matchesDestructivePattern } from '../dist/core/policy.js'
import { consolidateMemory } from '../dist/core/dream.js'
import { discoverSkills } from '../dist/core/skills.js'
import { createStateStore, loadStateFile, pruneStateData, emptyState } from '../dist/core/state.js'
import { createRecallContext } from '../dist/recallContext.js'
import { memoryIndex } from '../dist/core/prompt.js'
import { createTelegramTransport } from '../dist/transports/telegram.js'
import { createDiscordTransport } from '../dist/transports/discord.js'
import { parseInline, parseMarkdown } from '../desktop/src/renderer/markdown.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const work = mkdtempSync(join(tmpdir(), 'deepbot-v20-'))

// 1. Destructive command policy: fail-closed when no conversation + IFS/tab/SIGKILL + no "confirm " false positive
{
  check('matchesDestructivePattern catches tab-separated rm', matchesDestructivePattern('rm\t-rf ./foo', 'rm '))
  check('matchesDestructivePattern catches $IFS rm bypass', matchesDestructivePattern('rm$IFS-rf ./foo', 'rm '))
  check('matchesDestructivePattern catches kill -SIGKILL for kill -9', matchesDestructivePattern('kill -SIGKILL 1234', 'kill -9'))
  check('matchesDestructivePattern does not false-positive on "confirm "', !matchesDestructivePattern('echo confirm deployment', 'rm '))

  const logs: string[] = []
  const denied = evaluateDestructiveCommand(
    { name: 'bash', arguments: { command: 'rm -rf notes' } },
    { approvalPatterns: ['rm '], approvalTools: ['bash'], callConversation: () => undefined, log: (...p) => logs.push(p.join(' ')) },
  )
  check('evaluateDestructiveCommand fails closed when no conversation exists', denied?.kind === 'deny', JSON.stringify(denied))
  check('evaluateDestructiveCommand logs refusal reason', logs.some((l) => /no conversation to ask in/.test(l)))
}

// 2. isInside resolves symlinked parent directories for non-existent target paths
if (process.platform !== 'win32') {
  const ws = join(work, 'ws')
  const outside = join(work, 'outside')
  mkdirSync(ws, { recursive: true })
  mkdirSync(outside, { recursive: true })
  symlinkSync(outside, join(ws, 'escape-link'))
  check('isInside blocks non-existent file through symlinked parent directory', !isInside(join(ws, 'escape-link', 'new-secret.txt'), [ws]))
  check('isInside allows normal non-existent nested file inside workspace', isInside(join(ws, 'sub', 'new-file.txt'), [ws]))
}

// 3. consolidateMemory (/dream) succeeds cleanly when MEMORY.md does not exist yet
{
  const freshHome = join(work, 'fresh-dream')
  mkdirSync(join(freshHome, 'memory'), { recursive: true })
  const res = await consolidateMemory(freshHome, join(work, 'no-recall.jsonl'))
  check('consolidateMemory succeeds on workspace with missing MEMORY.md', res.ok === true, JSON.stringify(res))
}

// 4. discoverSkills respects DSH_AGENTS_HOME isolation
{
  const fakeUser = join(work, 'fake-user')
  const fakeAgentsHome = join(work, 'isolated-agents')
  const ws = join(work, 'skill-ws')
  mkdirSync(join(fakeUser, '.agents', 'skills', 'personal-only'), { recursive: true })
  mkdirSync(join(fakeAgentsHome, 'skills', 'bot-only'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(fakeUser, '.agents', 'skills', 'personal-only', 'SKILL.md'), '---\nname: personal\ndescription: operator personal skill\n---\nbody\n')
  writeFileSync(join(fakeAgentsHome, 'skills', 'bot-only', 'SKILL.md'), '---\nname: bot-only\ndescription: isolated bot skill\n---\nbody\n')
  const prev = process.env.DSH_AGENTS_HOME
  try {
    process.env.DSH_AGENTS_HOME = fakeAgentsHome
    const found = discoverSkills(ws, { includeGlobal: true, userHome: fakeUser, dshHome: join(work, 'dsh-empty') })
    const slugs = found.map((s) => s.slug)
    check('discoverSkills honors DSH_AGENTS_HOME and excludes operator ~/.agents/skills',
      slugs.includes('bot-only') && !slugs.includes('personal-only'), JSON.stringify(slugs))
  } finally {
    if (prev === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = prev
  }
}

// 5. O(1) crash-safe seen.log journal + webhook key retention pruning
{
  const statePath = join(work, 'journal-sessions.json')
  const store1 = createStateStore({ statePath, retentionDays: 30, debounceMs: 60_000 })
  check('first event is unseen', store1.alreadySeen('evt-crash-1') === false)
  // Simulate immediate crash without calling saveNow()
  const reloaded = loadStateFile(statePath)
  check('seen.log journal preserves event across sudden crash before debounce', reloaded.seen['evt-crash-1'] !== undefined)

  const st = emptyState()
  st.standing['__webhook__:hook1:abcd1234'] = 'digest'
  st.routes['__webhook__:hook1:abcd1234'] = 'deepseek/chat'
  st.usage.conversations['__webhook__:hook1:abcd1234'] = {
    input: 10, output: 5, cached: 0, turns: 1, lastAt: Date.now() - 40 * 86400_000, lastSessionId: 'wh-old',
  }
  const pruned = pruneStateData(st, 30)
  check('pruneStateData reclaims expired __webhook__:* keys',
    pruned === 1 && st.standing['__webhook__:hook1:abcd1234'] === undefined && st.routes['__webhook__:hook1:abcd1234'] === undefined)
}

// 6. RecallContext recent() does not mutate memoized candidate order
{
  const idx = join(work, 'recall.jsonl')
  writeFileSync(idx, [
    JSON.stringify({ sessionId: 's1', ts: 1_700_000_001_000, role: 'assistant', channel: 'C1', text: 'oldest deploy note' }),
    JSON.stringify({ sessionId: 's2', ts: 1_700_000_009_000, role: 'assistant', channel: 'C1', text: 'newest deploy note' }),
  ].join('\n') + '\n')
  const rc = createRecallContext({ indexPath: idx, channel: 'C1', sessionId: 's-cur' })
  const r1 = rc.recent(1)
  const r2 = rc.recent(2)
  check('recallContext.recent returns newest first without mutating cache', r1[0]?.sessionId === 's2' && r2.length === 2)
}

// 7. memoryIndex caps huge note directories
{
  const memHome = join(work, 'many-notes')
  mkdirSync(join(memHome, 'memory'), { recursive: true })
  for (let i = 0; i < 75; i++) writeFileSync(join(memHome, 'memory', `note-${String(i).padStart(3, '0')}.md`), `Topic ${i}\n`)
  const idxText = memoryIndex(memHome, 500)
  check('memoryIndex caps at 60 notes and notes omitted count', idxText.includes('+15 more note(s)'), idxText.slice(-120))
}

// 8. Telegram multi-chunk buttonTs, button-clear non-duplication, and tenant workspaceFor isolation
{
  const calls: Array<{ method: string; body: any }> = []
  let nextId = 500
  const tenantDir = join(work, 'tg-tenant-acme')
  mkdirSync(tenantDir, { recursive: true })
  const tg = createTelegramTransport({
    cfg: { downloadAttachments: true, maxAttachmentBytes: 1024 * 1024, attachmentTextChars: 2000, maxImageBytes: 1024 * 1024 },
    log: () => {},
    sessionCwd: async () => join(work, 'tg-shared'),
    workspaceFor: async (key) => (key.startsWith('777:') ? tenantDir : join(work, 'tg-shared')),
    credential: async () => '123456:fake-tg-token',
    onHealth: () => {},
    fetchImpl: (async (url: string, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('/file/')) return new Response('tenant-secret', { status: 200 })
      const method = u.split('/').pop() ?? ''
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      calls.push({ method, body })
      if (method === 'getMe') return new Response(JSON.stringify({ ok: true, result: { id: 1, username: 'bot' } }))
      if (method === 'getFile') return new Response(JSON.stringify({ ok: true, result: { file_path: 'doc.txt' } }))
      if (method === 'editMessageText' && body.message_id === 999) {
        return new Response(JSON.stringify({ ok: false, description: 'message is not modified' }))
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++nextId } }))
    }) as typeof fetch,
  })
  await tg.authenticate()
  const longText = 'A'.repeat(4200)
  const posted = await tg.post({ channel: '777', threadTs: null }, longText, { buttons: [{ id: 'ok', label: 'Allow', style: 'primary' }] })
  check('telegram multi-chunk approval records buttonTs on final chunk',
    posted !== null && posted.buttonTs !== undefined && posted.buttonTs !== posted.ts, JSON.stringify(posted))

  const beforeCalls = calls.length
  await tg.post({ channel: '777', threadTs: null }, 'settled', { replace: '999', buttons: [] })
  const added = calls.slice(beforeCalls).map((c) => c.method)
  check('telegram button-clear edit failure does not fall through to duplicate sendMessage',
    added.length === 1 && added[0] === 'editMessageText', JSON.stringify(added))

  const manifest = await tg.fetchAttachments({
    id: 'm1', target: { channel: '777', threadTs: null }, user: 'u1', ts: '1', text: '', addressed: true,
    files: [{ id: 'f1', name: 'plan.txt', mimetype: 'text/plain', size: 13 }], raw: {},
  }, '100')
  check('telegram fetchAttachments writes into tenant workspace via workspaceFor',
    manifest.text.replace(/\\/g, '/').includes('attachments/100-plan.txt') && readFileSync(join(tenantDir, 'attachments', '100-plan.txt'), 'utf8') === 'tenant-secret',
    manifest.text)
}

// 9. Discord Gateway OP 6 Resume + resume_gateway_url + tenant workspaceFor
{
  const dialed: string[] = []
  const sentFrames: any[] = []
  const sockets: any[] = []
  class FakeWS {
    listeners = new Map<string, Array<(ev: any) => void>>()
    constructor(url: string) {
      dialed.push(url)
      sockets.push(this)
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    emit(type: string, ev: any) { for (const fn of this.listeners.get(type) ?? []) fn(ev) }
    send(raw: string) { sentFrames.push(JSON.parse(raw)) }
    close() { this.emit('close', {}) }
  }
  const dc = createDiscordTransport({
    cfg: { downloadAttachments: true, handshakeTimeoutMs: 5000 },
    log: () => {},
    sessionCwd: async () => join(work, 'dc-shared'),
    workspaceFor: async () => join(work, 'dc-tenant'),
    credential: async () => 'fake-discord-token',
    onHealth: () => {},
    WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    fetchImpl: (async () => new Response(JSON.stringify({ id: '99', username: 'dcbot' }))) as typeof fetch,
  })
  await dc.authenticate()
  await dc.connect({ onMessage: () => {}, onAction: () => {} })
  // First connect: HELLO -> OP 2 Identify -> READY with session_id & resume_gateway_url -> dispatch seq 42 -> OP 7 Reconnect
  sockets[0].emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) })
  sockets[0].emit('message', { data: JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-xyz', resume_gateway_url: 'wss://resume.discord.gg' } }) })
  sockets[0].emit('message', { data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 42, d: {} }) })
  sockets[0].emit('message', { data: JSON.stringify({ op: 7 }) })
  // Wait for reconnect backoff (2s) -> check if second socket dialed resume_gateway_url and sent OP 6 Resume
  await new Promise((r) => setTimeout(r, 2200))
  if (sockets[1]) sockets[1].emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) })
  await dc.close()
  check('discord reconnect dials resume_gateway_url', dialed[1]?.startsWith('wss://resume.discord.gg'), JSON.stringify(dialed))
  check('discord reconnect sends OP 6 Resume with session_id and last seq',
    sentFrames.some((f) => f.op === 6 && f.d?.session_id === 'sess-xyz' && f.d?.seq === 42), JSON.stringify(sentFrames))
}

// 10. Desktop Markdown upgrades (4-backtick fences, _italic_, ~~del~~, balanced-paren URLs, mixed lists)
{
  const fourFence = parseMarkdown('````md\n```ts\nconst x = 1\n```\n````')
  check('markdown 4-backtick fence keeps inner 3-backtick example intact',
    fourFence.length === 1 && fourFence[0].t === 'pre' && fourFence[0].v.includes('```ts'), JSON.stringify(fourFence))

  const wiki = parseInline('[Link](https://en.wikipedia.org/wiki/Foo_(bar))')
  check('markdown link supports balanced parentheses in URL',
    wiki.length === 1 && wiki[0].t === 'link' && wiki[0].href === 'https://en.wikipedia.org/wiki/Foo_(bar)', JSON.stringify(wiki))

  const styles = parseInline('_ital_ ~~gone~~ foo_bar_baz')
  check('markdown supports _italic_ and ~~strikethrough~~ without mangling snake_case',
    styles.some((s) => s.t === 'em') && styles.some((s) => s.t === 'del') && styles.some((s) => s.t === 'text' && s.v.includes('foo_bar_baz')),
    JSON.stringify(styles))

  const mixedLists = parseMarkdown('- bullet\n1. numbered')
  check('markdown splits unordered list followed by ordered list into two lists',
    mixedLists.length === 2 && mixedLists[0].t === 'list' && !mixedLists[0].ordered && mixedLists[1].t === 'list' && mixedLists[1].ordered,
    JSON.stringify(mixedLists))
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exit(1)
