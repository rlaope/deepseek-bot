/**
 * Regression suite for v0.19:
 *  1. Skills lifecycle & chaining (`next:` YAML parsing, `followUpSkillButtons`, `formatSkillDetail`,
 *     enriched `createSkillScaffold` with triggers/input/next & commented hints, `clearSkillsCache`,
 *     chat `/skills show <name>`, chat `/skills new` one-click button, and follow-up `next:` buttons
 *     after explicit & auto-matched skill turns).
 *  2. Multilingual TUI skill search (`PickerRow.keywords` matching Korean/English triggers in `Alt+S`
 *     picker without cluttering `detail`), TUI `/skills show <name>` card, and TUI `/skills edit <name>`
 *     workspace `$EDITOR` launch with global-skill refusal & cache invalidation.
 *  3. Background-job / woken-turn reliability fixes (`summarizeTurn` endSeq isolation, woken answer
 *     during `sessions.flush()` delivery, `maxKeptAgents` cap exemption for already-woken finishing
 *     replies, `jobs` service reload re-subscription + sweep, and accurate `busy(key)` during kept
 *     agent waits).
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as deepbot } from '../dist/index.js'
import {
  clearSkillsCache, createSkillScaffold, discoverSkills, findSkill,
  followUpSkillButtons, formatSkillDetail,
} from '../dist/core/skills.js'
import { parseChatCommand } from '../dist/core/commands.js'
import { summarizeTurn } from '../dist/core/harness.js'
import { Picker } from '../dist/tui/picker.js'
import { createCommands } from '../dist/tui/cli.js'
import { App } from '../dist/tui/app.js'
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
async function waitUntil(pred: () => boolean, timeoutMs = 2500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await sleep(10)
  }
  return pred()
}

const tempRoot = mkdtempSync(join(tmpdir(), 'deepbot-v19-'))
const prevDshHome = process.env.DSH_HOME
const prevHome = process.env.HOME
const prevUserProfile = process.env.USERPROFILE
const fakeHome = join(tempRoot, 'isolated-home')
mkdirSync(fakeHome, { recursive: true })
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome
process.env.DSH_HOME = join(tempRoot, 'dsh-home')

try {
  // ── 1. Unit: `next:` frontmatter, `followUpSkillButtons`, `formatSkillDetail`, `createSkillScaffold`, `parseChatCommand` ──
  {
    const ws = join(tempRoot, 'ws-unit')
    const dshHome = join(tempRoot, 'dsh-home')
    mkdirSync(join(ws, '.dsh', 'skills', 'step-one'), { recursive: true })
    mkdirSync(join(ws, '.dsh', 'skills', 'step-two'), { recursive: true })
    mkdirSync(join(ws, '.dsh', 'skills', 'step-three'), { recursive: true })
    mkdirSync(join(dshHome, 'skills', 'host-secret'), { recursive: true })

    writeFileSync(join(ws, '.dsh', 'skills', 'step-one', 'SKILL.md'), [
      '---',
      'name: step-one',
      'description: First workflow step',
      'triggers: [첫 단계, step one]',
      'next: # follow-up chain',
      '  - step-two # valid workspace skill',
      '  - step-one # self-loop must be dropped',
      '  - INVALID SLUG! # invalid slug dropped',
      '  - step-three',
      '  - ghost-skill # uninstalled, filtered by followUpSkillButtons',
      '  - host-secret',
      '---',
      '# Step One',
      'Run the first step cleanly.',
    ].join('\n'))
    writeFileSync(join(ws, '.dsh', 'skills', 'step-two', 'SKILL.md'), '---\nname: step-two\ndescription: Second step\n---\nSecond body.\n')
    writeFileSync(join(ws, '.dsh', 'skills', 'step-three', 'SKILL.md'), '---\nname: step-three\ndescription: Third step\n---\nThird body.\n')
    writeFileSync(join(dshHome, 'skills', 'host-secret', 'SKILL.md'), '---\nname: host-secret\ndescription: Host only\n---\nHost secret body.\n')

    const allSkills = discoverSkills(ws, { includeGlobal: true, fresh: true })
    const wsOnly = discoverSkills(ws, { includeGlobal: false, fresh: true })
    const s1 = allSkills.find((s) => s.slug === 'step-one')!
    check('next: parsed block list filters self-loop and invalid slugs',
      JSON.stringify(s1?.next) === JSON.stringify(['step-two', 'step-three', 'ghost-skill', 'host-secret']),
      JSON.stringify(s1?.next))

    const btnsAll = followUpSkillButtons(s1, allSkills, 3)
    check('followUpSkillButtons resolves installed skills and drops missing',
      JSON.stringify(btnsAll.map((b) => [b.id, b.label])) === JSON.stringify([
        ['skill:step-two', '↪ step-two'],
        ['skill:step-three', '↪ step-three'],
        ['skill:host-secret', '↪ host-secret'],
      ]),
      JSON.stringify(btnsAll))

    const btnsTenant = followUpSkillButtons(s1, wsOnly, 3)
    check('followUpSkillButtons respects tenant scope (omits host global skills)',
      JSON.stringify(btnsTenant.map((b) => b.id)) === JSON.stringify(['skill:step-two', 'skill:step-three']),
      JSON.stringify(btnsTenant))

    const mdDetail = formatSkillDetail(s1, { markdown: true })
    check('formatSkillDetail(markdown) includes metadata & body without leaking host paths',
      mdDetail.ok === true
      && mdDetail.text.includes('**Skill `/s:step-one`** (workspace)')
      && mdDetail.text.includes('첫 단계')
      && mdDetail.text.includes('`/s:step-two`')
      && mdDetail.text.includes('Run the first step cleanly.')
      && !mdDetail.text.includes(ws)
      && !mdDetail.text.includes(tempRoot),
      mdDetail.ok ? mdDetail.text.slice(0, 160) : mdDetail.error)

    const plainDetail = formatSkillDetail(s1, { markdown: false, maxBodyChars: 128 })
    check('formatSkillDetail(plain) renders clean non-markdown output',
      plainDetail.ok === true && plainDetail.text.includes('/s:step-one  [workspace]') && plainDetail.text.includes('triggers:'),
      plainDetail.ok ? plainDetail.text.slice(0, 140) : plainDetail.error)

    // Symlink escape guard on formatSkillDetail (skip only on Windows if symlink creation requires admin)
    const outsideFile = join(tempRoot, 'outside-secret.md')
    writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE_DATA\n')
    const symPath = join(ws, '.dsh', 'skills', 'step-two', 'link.md')
    let symCreated = false
    try { symlinkSync(outsideFile, symPath); symCreated = true } catch { /* windows without privilege */ }
    if (symCreated) {
      const escaped = formatSkillDetail({ ...s1, slug: 'escape', path: symPath, root: ws })
      check('formatSkillDetail refuses symlink escaping root', escaped.ok === false, JSON.stringify(escaped))
    }

    // Enriched createSkillScaffold: default commented frontmatter hints + explicit options
    const createdDefault = createSkillScaffold(ws, 'release-check', 'Pre-release check')
    check('createSkillScaffold default writes commented triggers/input/next hints', createdDefault.ok === true)
    if (createdDefault.ok) {
      const raw = readFileSync(join(ws, createdDefault.relPath), 'utf8')
      check('scaffold default includes commented triggers, input, and next',
        raw.includes('# triggers:') && raw.includes('# input:') && raw.includes('# next:'),
        raw.slice(0, 260))
    }
    const createdRich = createSkillScaffold(ws, 'deploy-audit', 'Audit "deploy" #1', {
      triggers: ['배포 감사', 'review #1', 'c# help'],
      inputHint: 'service "name" #2',
      next: ['step-two', 'deploy-audit', 'bad slug!'],
    })
    check('createSkillScaffold with opts writes structured triggers/input/next', createdRich.ok === true)
    if (createdRich.ok) {
      const loaded = findSkill(ws, 'deploy-audit', { includeGlobal: false })
      check('scaffolded rich skill round-trips quoted # triggers, escaped description/input, and sanitized next',
        loaded?.description === 'Audit "deploy" #1'
        && JSON.stringify(loaded?.triggers) === JSON.stringify(['배포 감사', 'review #1', 'c# help'])
        && loaded?.inputHint === 'service "name" #2'
        && JSON.stringify(loaded?.next) === JSON.stringify(['step-two']),
        JSON.stringify(loaded))
    }

    // Defect #5 & #6: multiline flow list with `# [bracket]` comment and >48-char slug rejection (never silently truncated)
    mkdirSync(join(ws, '.dsh', 'skills', 'edge-yaml'), { recursive: true })
    writeFileSync(join(ws, '.dsh', 'skills', 'edge-yaml', 'SKILL.md'), [
      '---',
      'name: edge-yaml',
      'description: "Edge YAML"',
      'next: [',
      '  step-two, # see [docs] for details',
      `  ${'a'.repeat(49)},`,
      `  ${'b'.repeat(48)}!,`,
      '  step-three',
      ']',
      '---',
      'Body.',
    ].join('\n'))
    const edgeYaml = findSkill(ws, 'edge-yaml', { includeGlobal: false })
    check('next: multiline flow list skips `# [brackets]` comments and rejects >48-char / trailing-invalid slugs',
      JSON.stringify(edgeYaml?.next) === JSON.stringify(['step-two', 'step-three']),
      JSON.stringify(edgeYaml?.next))

    // parseChatCommand for `/skills show`
    check('parseChatCommand parses /skills show <slug>',
      JSON.stringify(parseChatCommand('/skills show daily-brief')) === JSON.stringify({ kind: 'skills', action: 'show', name: 'daily-brief' }))
    check('parseChatCommand parses bare /skills show',
      JSON.stringify(parseChatCommand('/skills show')) === JSON.stringify({ kind: 'skills', action: 'show', name: '' }))
    check('parseChatCommand rejects extra words on /skills show as usage (not search filter)',
      JSON.stringify(parseChatCommand('/skills show daily-brief extra')) === JSON.stringify({ kind: 'skills', action: 'show', name: '' }))
    check('parseChatCommand accepts matching @botname on /skills show',
      JSON.stringify(parseChatCommand('/skills@mybot show daily-brief', 'mybot')) === JSON.stringify({ kind: 'skills', action: 'show', name: 'daily-brief' }))
    check('parseChatCommand ignores other @otherbot on /skills show',
      parseChatCommand('/skills@otherbot show daily-brief', 'mybot') === null)
  }

  // ── 2. Unit: `PickerRow.keywords` multilingual search + TUI `/skills show` & `/skills edit` ──
  {
    const picker = new Picker({
      title: 'skills',
      rows: [
        { label: '/s:daily-brief', detail: 'Morning priorities summary', keywords: '오늘 브리핑 아침 브리핑' },
        { label: '/s:meeting-notes', detail: '[input] Structured meeting notes', keywords: '회의록 미팅 요약' },
      ],
      onPick: () => {},
    })
    picker.type('회의록')
    check('Picker filters by hidden keywords (Korean trigger matches meeting-notes)',
      picker.shown.length === 1 && picker.shown[0] === 1,
      JSON.stringify(picker.shown))
    picker.erase(); picker.erase(); picker.erase()
    picker.type('브리핑')
    check('Picker switches match when filtering another Korean trigger',
      picker.shown.length === 1 && picker.shown[0] === 0,
      JSON.stringify(picker.shown))

    // TUI createCommands integration for `/skills` picker keywords, `/skills show`, and `/skills edit`
    const ws = join(tempRoot, 'ws-tui')
    const dshHome = join(tempRoot, 'dsh-home')
    mkdirSync(join(ws, '.dsh', 'skills', 'daily-brief'), { recursive: true })
    writeFileSync(join(ws, '.dsh', 'skills', 'daily-brief', 'SKILL.md'), [
      '---',
      'name: daily-brief',
      'description: Morning priorities',
      'triggers: [오늘 브리핑, morning brief]',
      'next: [weekly-review]',
      '---',
      '# Daily Brief',
      'Check today priorities.',
    ].join('\n'))

    const editedPaths: string[] = []
    const sentFrames: any[] = []
    const notices: Array<{ text: string; kind: string }> = []
    const cards: Array<{ title: string; body: string }> = []
    const app = new App({
      env: {},
      io: { columns: () => 100, rows: () => 30, write: () => {}, onData: () => () => {}, onResize: () => () => {}, setRaw: () => {} },
      backend: { send: () => true, cancel: () => {}, action: () => true, view: () => {}, answer: () => true },
      onExit: () => {},
      openFile: (filePath: string) => {
        editedPaths.push(filePath)
        // Mutate the file during editor session to verify cache invalidation.
        writeFileSync(filePath, '---\nname: daily-brief\ndescription: Updated description after edit\n---\nEdited body.\n')
        return { ok: true }
      },
    })
    app.status.workspace = ws
    const origNotice = app.notice.bind(app)
    app.notice = (text: string, kind: any = 'info') => { notices.push({ text, kind }); origNotice(text, kind) }
    const origCard = app.card.bind(app)
    app.card = (title: string, body: string, kind: any = 'info') => { cards.push({ title, body }); origCard(title, body, kind) }

    const link = {
      tenant: undefined as string | undefined,
      send: (f: any) => { sentFrames.push(f); return true },
      switchTo: () => {},
      close: () => {},
    } as any
    const cmds = createCommands(app, link)

    // `/skills` picker exposes multilingual triggers via `keywords`
    cmds.intercept('/skills 브리핑')
    check('TUI /skills picker matches Korean trigger via PickerRow.keywords',
      app.picker !== null && app.picker.shown.length === 1 && app.picker.rows[app.picker.shown[0]]?.label === '/s:daily-brief',
      app.picker ? JSON.stringify(app.picker.shown.map((i) => app.picker!.rows[i]?.label)) : 'no picker')
    app.closePicker()

    // `/skills show daily-brief` renders info card
    cmds.intercept('/skills show daily-brief')
    check('TUI /skills show renders skill info card',
      cards.length === 1 && cards[0].title === 'skill · /s:daily-brief' && cards[0].body.includes('오늘 브리핑') && cards[0].body.includes('Check today priorities.'),
      JSON.stringify(cards))

    // `/skills show` without arg or with extra args shows usage error (never falls through to search)
    notices.length = 0
    cmds.intercept('/skills show')
    check('TUI /skills show without slug reports usage error',
      notices.some((n) => n.kind === 'error' && n.text.includes('/skills show <name>')))
    notices.length = 0
    cmds.intercept('/skills show daily-brief extra')
    check('TUI /skills show with extra args reports usage error (not picker search)',
      app.picker === null && notices.some((n) => n.kind === 'error' && n.text.includes('/skills show <name>')))
    notices.length = 0
    cmds.intercept('/skills edit daily-brief extra')
    check('TUI /skills edit with extra args reports usage error (not picker search)',
      app.picker === null && notices.some((n) => n.kind === 'error' && n.text.includes('/skills edit <name>')))

    // `/skills edit host-secret` refuses global skill
    notices.length = 0
    cmds.intercept('/skills edit host-secret')
    check('TUI /skills edit refuses read-only global skill',
      editedPaths.length === 0 && notices.some((n) => n.kind === 'error' && n.text.includes('global')),
      JSON.stringify(notices))

    // `/skills edit daily-brief` opens workspace file in $EDITOR and invalidates discovery cache
    notices.length = 0
    // Prime cache first
    discoverSkills(ws, { includeGlobal: false })
    cmds.intercept('/skills edit daily-brief')
    const afterEdit = discoverSkills(ws, { includeGlobal: false })
    check('TUI /skills edit opens workspace SKILL.md and invalidates cache',
      editedPaths.length === 1
      && editedPaths[0].endsWith(join('.dsh', 'skills', 'daily-brief', 'SKILL.md'))
      && afterEdit.find((s) => s.slug === 'daily-brief')?.description === 'Updated description after edit',
      JSON.stringify({ editedPaths, desc: afterEdit.find((s) => s.slug === 'daily-brief')?.description }))
    app.stop()
    clearSkillsCache()
  }

  // ── 3. Integration: Chat `/skills new` button, `/skills show`, and `next:` follow-up buttons ──
  {
    const stateDir = join(tempRoot, 'chat-state')
    const home = join(tempRoot, 'chat-home')
    const tenantRoot = join(tempRoot, 'chat-tenants')
    const tenantHome = join(tenantRoot, 'acme')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(home, '.dsh', 'skills', 'step-one'), { recursive: true })
    mkdirSync(join(home, '.dsh', 'skills', 'step-two'), { recursive: true })
    mkdirSync(join(tenantHome, '.dsh', 'skills', 'tenant-one'), { recursive: true })
    mkdirSync(join(tenantHome, '.dsh', 'skills', 'tenant-two'), { recursive: true })

    writeFileSync(join(home, '.dsh', 'skills', 'step-one', 'SKILL.md'), [
      '---',
      'name: step-one',
      'description: First step',
      'triggers: [스텝 원 시작]',
      'next: [step-two, missing-next, step-one]',
      '---',
      '# Step One',
      'Do step one.',
    ].join('\n'))
    writeFileSync(join(home, '.dsh', 'skills', 'step-two', 'SKILL.md'), [
      '---',
      'name: step-two',
      'description: Second step',
      '---',
      '# Step Two',
      'Do step two.',
    ].join('\n'))
    writeFileSync(join(tenantHome, '.dsh', 'skills', 'tenant-one', 'SKILL.md'), [
      '---',
      'name: tenant-one',
      'description: Tenant first step',
      'next: [tenant-two, host-secret]',
      '---',
      'Tenant step one.',
    ].join('\n'))
    writeFileSync(join(tenantHome, '.dsh', 'skills', 'tenant-two', 'SKILL.md'), '---\nname: tenant-two\ndescription: Tenant second\n---\nTenant step two.\n')

    const fake = createFakeTransport({ supportsButtons: true, marks: true, reactions: ['👍'] })
    let capturedOnAction: ((a: { id: string; target: { channel: string; threadTs: string | null }; user: string }) => void) | null = null
    let connected = false
    const origConnect = fake.connect.bind(fake)
    fake.connect = async (h) => {
      capturedOnAction = h.onAction ?? null
      await origConnect(h)
      connected = true
    }

    const cleanups: Array<() => void> = []
    const modelPrompts: string[] = []
    let replySeq = 0
    const ctx = {
      effect(fn: () => (() => void) | void) { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
      on() { return () => {} },
      get(name: string) {
        if (name === 'fs') return { resolve: async () => home, processPath: (p: string) => p }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'agents') {
          const makeAgent = (id: string, cwd: string) => {
            const events: any[] = []
            return {
              agent: {
                id,
                session: { header: { id, cwd }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
                whenIdle: async () => {},
                followup: (msg: any) => {
                  const text = Array.isArray(msg?.content)
                    ? msg.content.map((p: any) => p.text ?? '').join('\n')
                    : String(msg?.content ?? '')
                  modelPrompts.push(text)
                  events.push({ type: 'turn/start' })
                  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Reply #${++replySeq}` }] } } })
                  events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
                },
                cancel: () => {},
              },
              dispose: async () => {},
            }
          }
          return {
            create: async (opts: any) => makeAgent(opts.sessionId, opts.agentOptions?.cwd ?? home),
            resume: async (opts: any) => makeAgent(opts.resumeSessionId, opts.agentOptions?.cwd ?? home),
          }
        }
        return undefined
      },
    }

    deepbot(ctx as any, {
      stateDir,
      targetChannels: ['C_HOME', 'C_TENANT'],
      tenantIsolation: true,
      tenantRoot,
      tenantChannels: { C_TENANT: 'acme' },
      workingIndicator: false,
      autoSkills: true,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      transportFactory: () => fake,
    })
    await waitUntil(() => connected)

    // 3a. `/skills new my-flow` attaches one-click `[▶ my-flow]` button, and clicking runs it
    fake.deliver({ eventId: 'e-new', target: { channel: 'C_HOME', threadTs: 't-new' }, ts: '100.1', user: 'U1', text: '/skills new my-flow Quick deploy check', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.some((p) => p.text.includes('Created skill `/s:my-flow`')))
    const createdPost = fake.posted.find((p) => p.text.includes('Created skill `/s:my-flow`'))
    check('chat /skills new attaches one-click run button',
      createdPost?.buttons?.length === 1 && createdPost.buttons[0].id === 'skill:my-flow' && createdPost.buttons[0].label === '▶ my-flow',
      JSON.stringify(createdPost?.buttons))

    capturedOnAction?.({ id: 'skill:my-flow', target: { channel: 'C_HOME', threadTs: 't-new' }, user: 'U1' })
    await waitUntil(() => modelPrompts.some((p) => p.includes('[active skill: my-flow]')))
    check('clicking /skills new one-click button immediately runs the newly created skill',
      modelPrompts.some((p) => p.includes('[active skill: my-flow]')))

    // 3b. `/skills show step-one` displays detail + run button without leaking host paths
    fake.deliver({ eventId: 'e-show', target: { channel: 'C_HOME', threadTs: 't-show' }, ts: '101.1', user: 'U1', text: '/skills show step-one', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.some((p) => p.text.includes('**Skill `/s:step-one`**')))
    const showPost = fake.posted.find((p) => p.text.includes('**Skill `/s:step-one`**'))
    check('chat /skills show posts detail + run button without host path',
      showPost !== undefined
      && showPost.text.includes('Do step one.')
      && !showPost.text.includes(home)
      && showPost.buttons?.[0]?.id === 'skill:step-one',
      JSON.stringify({ buttons: showPost?.buttons, snippet: showPost?.text.slice(0, 120) }))

    // 3c. Explicit `/s:step-one` attaches `next:` follow-up button `[↪ step-two]`, and clicking runs step-two
    const postsBeforeExplicit = fake.posted.length
    fake.deliver({ eventId: 'e-s1', target: { channel: 'C_HOME', threadTs: 't-chain' }, ts: '102.1', user: 'U1', text: '/s:step-one', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.length > postsBeforeExplicit)
    const explicitAnswer = fake.posted[postsBeforeExplicit]
    check('explicit /s:step-one attaches follow-up next: button (excluding missing & self)',
      explicitAnswer?.buttons?.length === 1
      && explicitAnswer.buttons[0].id === 'skill:step-two'
      && explicitAnswer.buttons[0].label === '↪ step-two',
      JSON.stringify(explicitAnswer?.buttons))

    capturedOnAction?.({ id: 'skill:step-two', target: { channel: 'C_HOME', threadTs: 't-chain' }, user: 'U1' })
    await waitUntil(() => modelPrompts.some((p) => p.includes('[active skill: step-two]')))
    check('clicking follow-up next: button runs chained skill in same thread',
      modelPrompts.some((p) => p.includes('[active skill: step-two]')))

    // 3d. Auto-matched natural-language skill ALSO attaches `next:` follow-up button!
    const postsBeforeAuto = fake.posted.length
    fake.deliver({ eventId: 'e-auto', target: { channel: 'C_HOME', threadTs: 't-auto' }, ts: '103.1', user: 'U1', text: '스텝 원 시작해줘', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.length > postsBeforeAuto)
    const autoAnswer = fake.posted[postsBeforeAuto]
    check('auto-matched natural-language skill attaches follow-up next: button on answer',
      autoAnswer?.buttons?.length === 1 && autoAnswer.buttons[0].id === 'skill:step-two',
      JSON.stringify(autoAnswer?.buttons))

    // 3e. Tenant isolation: `/skills show host-secret` refused, and `next: [tenant-two, host-secret]` hides `host-secret`
    fake.deliver({ eventId: 'e-tshow', target: { channel: 'C_TENANT', threadTs: 't-t1' }, ts: '104.1', user: 'U2', text: '/skills show host-secret', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.some((p) => p.target.channel === 'C_TENANT' && p.text.includes('Unknown skill `host-secret`')))
    check('tenant /skills show hides host global skills',
      !fake.posted.some((p) => p.text.includes('Host secret body.')))

    const postsBeforeTenantChain = fake.posted.length
    fake.deliver({ eventId: 'e-tchain', target: { channel: 'C_TENANT', threadTs: 't-t2' }, ts: '105.1', user: 'U2', text: '/s:tenant-one', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.length > postsBeforeTenantChain)
    const tenantAnswer = fake.posted[postsBeforeTenantChain]
    check('tenant follow-up next: buttons never expose host global skills',
      JSON.stringify(tenantAnswer?.buttons?.map((b) => b.id)) === JSON.stringify(['skill:tenant-two']),
      JSON.stringify(tenantAnswer?.buttons))

    for (const fn of cleanups) fn()
  }

  // ── 4. Unit + Integration: Background-job / woken-turn reliability fixes ──
  {
    // 4a. Pure `summarizeTurn(session, firstSeq, endSeq)` isolates from later woken events
    const logEvents = [
      { type: 'turn/start' },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Original turn reply' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      // Woken turn appended during flush:
      { type: 'turn/start' },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Woken job reply' }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ]
    const fakeSession = { get seq() { return logEvents.length }, eventAt: (i: number) => logEvents[i] }
    const bounded = summarizeTurn(fakeSession, 0, 3)
    const unbounded = summarizeTurn(fakeSession, 0)
    check('summarizeTurn(session, firstSeq, endSeq) excludes events appended after endSeq',
      bounded.text === 'Original turn reply' && unbounded.text === 'Woken job reply',
      JSON.stringify({ bounded: bounded.text, unbounded: unbounded.text }))

    // 4b. Live adapter test:
    //  (i) Woken answer arriving during `sessions.flush()` is delivered by deliveryWatcher AND not folded into turn reply.
    //  (ii) At `maxKeptAgents: 1`, an already-woken running agent (jobs=0, status='running') is NOT silently disposed.
    //  (iii) Reloading `jobs` service re-subscribes `watchJobs()` and sweeps finished kept agents.
    //  (iv) Terminal `busy(key)` stays 1 while a kept agent's next turn waits for a woken turn.
    const stateDir = join(tempRoot, 'bg-state')
    const home = join(tempRoot, 'bg-home')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(home, { recursive: true })

    const fake = createFakeTransport({ supportsButtons: false })
    let connected = false
    const origConnect = fake.connect.bind(fake)
    fake.connect = async (h) => { await origConnect(h); connected = true }

    const sessionListeners: Array<(session: any, event: any) => void> = []
    let currentJobRows: Array<{ id: string; kind: string; label: string; owner: string; status: string }> = []
    let currentSubs: Array<(ev: any) => void> = []
    let unsubCalls = 0
    const makeJobsService = () => {
      const subs: Array<(ev: any) => void> = []
      currentSubs = subs
      return {
        list: () => currentJobRows.slice(),
        events: {
          subscribe: (_filter: any, fn: (ev: any) => void) => {
            subs.push(fn)
            return () => {
              unsubCalls++
              const idx = subs.indexOf(fn)
              if (idx >= 0) subs.splice(idx, 1)
            }
          },
        },
        _emit: (ev: any) => { for (const fn of [...subs]) fn(ev) },
      }
    }
    let jobsSvc = makeJobsService()

    let flushHook: ((session: any) => Promise<void>) | null = null
    const disposedIds: string[] = []
    const agentById = new Map<string, any>()
    let nextAgentBehavior: {
      startJob?: string
      wokenDuringFlush?: string
      wokenRunningAtEnd?: { release: () => void; promise: Promise<void>; text: string }
    } = {}

    const cleanups: Array<() => void> = []
    const streamListeners: Array<(payload: any) => void> = []
    const streamedTexts: string[] = []
    ;(fake as any).stream = (_t: any, frame: any) => {
      if (frame?.kind === 'text' && typeof frame.text === 'string') streamedTexts.push(frame.text)
    }
    const ctx = {
      effect(fn: () => (() => void) | void) { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
      on(ev: string, fn: any) {
        if (ev === 'session/event') {
          sessionListeners.push(fn)
          return () => {
            const idx = sessionListeners.indexOf(fn)
            if (idx >= 0) sessionListeners.splice(idx, 1)
          }
        }
        if (ev === 'agent/assistant-stream') {
          streamListeners.push(fn)
          return () => {
            const idx = streamListeners.indexOf(fn)
            if (idx >= 0) streamListeners.splice(idx, 1)
          }
        }
        return () => {}
      },
      get(name: string) {
        if (name === 'fs') return { resolve: async () => home, processPath: (p: string) => p }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        if (name === 'jobs') return jobsSvc
        if (name === 'sessions') {
          return {
            flush: async (session: any) => {
              if (flushHook !== null) await flushHook(session)
            },
          }
        }
        if (name === 'agents') {
          const makeAgent = (id: string) => {
            const events: any[] = []
            let status: 'idle' | 'running' = 'idle'
            let wokenWait: Promise<void> | null = null
            const beh = nextAgentBehavior
            nextAgentBehavior = {}
            const sessionObj = { header: { id, cwd: home }, get seq() { return events.length }, eventAt: (i: number) => events[i] }
            const agent = {
              id,
              session: sessionObj,
              get status() { return status },
              setWoken: (p: Promise<void>) => {
                status = 'running'
                wokenWait = p.then(() => { status = 'idle'; wokenWait = null })
              },
              whenIdle: async () => { if (wokenWait !== null) await wokenWait },
              followup: () => {
                events.push({ type: 'turn/start' })
                const msg = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Main reply for ${id}` }] } } }
                events.push(msg)
                events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
                if (beh.startJob !== undefined) {
                  currentJobRows.push({ id: `job-${id}`, kind: 'bash', label: beh.startJob, owner: id, status: 'running' })
                }
                if (beh.wokenDuringFlush !== undefined) {
                  const wokenText = beh.wokenDuringFlush
                  flushHook = async (s: any) => {
                    flushHook = null
                    // Defect #1 check: woken stream deltas emitted during flush must NOT leak into Turn 1's stream
                    for (const sfn of streamListeners) {
                      sfn({ agent: { id, session: s }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'LEAKED_WOKEN_DELTA' } } })
                    }
                    const wokenMsg = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: wokenText }] } } }
                    events.push({ type: 'turn/start' }, wokenMsg, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
                    for (const fn of sessionListeners) fn(s, wokenMsg)
                  }
                }
                if (beh.wokenRunningAtEnd !== undefined) {
                  const w = beh.wokenRunningAtEnd
                  flushHook = async () => {
                    flushHook = null
                    status = 'running'
                    wokenWait = w.promise.then(() => {
                      const wokenMsg = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: w.text }] } } }
                      events.push(wokenMsg)
                      for (const fn of sessionListeners) fn(sessionObj, wokenMsg)
                      status = 'idle'
                      wokenWait = null
                    })
                  }
                }
              },
              cancel: () => {},
            }
            agentById.set(id, agent)
            return {
              agent,
              dispose: async () => { disposedIds.push(id) },
            }
          }
          return {
            create: async (opts: any) => makeAgent(opts.sessionId),
            resume: async (opts: any) => makeAgent(opts.resumeSessionId),
          }
        }
        return undefined
      },
    }

    deepbot(ctx as any, {
      stateDir,
      targetChannels: ['C_BG1', 'C_BG2'],
      workingIndicator: false,
      maxKeptAgents: 1,
      backgroundKeepMs: 60_000,
      heartbeatMs: 40,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      transportFactory: () => fake,
    })
    await waitUntil(() => connected)

    // (i) Woken answer arriving during `sessions.flush()`
    nextAgentBehavior = { startJob: 'fast-build', wokenDuringFlush: 'Woken during flush!' }
    fake.deliver({ eventId: 'bg-1', target: { channel: 'C_BG1', threadTs: 't1' }, ts: '200.1', user: 'U1', text: 'run build', files: [], addressed: true, raw: {} })
    await waitUntil(() =>
      fake.posted.some((p) => p.text.startsWith('Main reply for '))
      && fake.posted.some((p) => p.text === 'Woken during flush!'))
    check('woken answer arriving during sessions.flush() is delivered and not swallowed or merged',
      fake.posted.some((p) => p.text.startsWith('Main reply for '))
      && fake.posted.some((p) => p.text === 'Woken during flush!'),
      JSON.stringify(fake.posted.map((p) => p.text)))
    check('woken stream deltas during sessions.flush() never leak into original turn stream',
      !streamedTexts.includes('LEAKED_WOKEN_DELTA'),
      JSON.stringify(streamedTexts))

    // Now C_BG1 holds the single `maxKeptAgents: 1` slot because its job `fast-build` is still in `currentJobRows`.
    // (ii) Second conversation C_BG2 finishes its turn with 0 live jobs, ALREADY woken (`status === 'running'`).
    // Under the cap exemption, it must NOT be disposed silently; its woken reply must finish and be delivered!
    let releaseWoken!: () => void
    const wokenPromise = new Promise<void>((r) => { releaseWoken = r })
    nextAgentBehavior = { wokenRunningAtEnd: { release: releaseWoken, promise: wokenPromise, text: 'Capped woken reply survived!' } }
    fake.deliver({ eventId: 'bg-2', target: { channel: 'C_BG2', threadTs: 't2' }, ts: '201.1', user: 'U1', text: 'finish fast job', files: [], addressed: true, raw: {} })
    await waitUntil(() => fake.posted.some((p) => p.target.channel === 'C_BG2' && p.text.startsWith('Main reply for ')))
    // Let keepForJobs + releaseWhenDone attach, then verify it wasn't prematurely disposed
    await sleep(30)
    const c2Session = [...agentById.keys()].find((id) => fake.posted.some((p) => p.target.channel === 'C_BG2' && p.text.includes(id)))!
    check('at maxKeptAgents cap, already-woken running agent is kept to finish its reply (not silently disposed)',
      !disposedIds.includes(c2Session),
      JSON.stringify({ c2Session, disposedIds }))
    releaseWoken()
    await waitUntil(() => fake.posted.some((p) => p.text === 'Capped woken reply survived!') && disposedIds.includes(c2Session))
    check('already-woken agent delivers its reply and disposes immediately once idle',
      fake.posted.some((p) => p.text === 'Capped woken reply survived!') && disposedIds.includes(c2Session))

    // (iii) Reload the `jobs` service while C_BG1 is still kept; clear its job and wait for healthTimer -> watchJobs() sweep!
    const c1Session = [...agentById.keys()].find((id) => fake.posted.some((p) => p.target.channel === 'C_BG1' && p.text.includes(id)))!
    currentJobRows = []
    jobsSvc = makeJobsService()
    await waitUntil(() => unsubCalls >= 1 && currentSubs.length === 1 && disposedIds.includes(c1Session), 2000)
    check('jobs service reload re-subscribes watchJobs() and sweeps kept agents whose jobs already finished',
      unsubCalls >= 1 && currentSubs.length === 1 && disposedIds.includes(c1Session),
      JSON.stringify({ unsubCalls, newSubs: currentSubs.length, disposed: disposedIds.includes(c1Session) }))

    // (iv) Defect #3: Unloading jobs service (`undefined`) clears subscription cleanly
    const prevUnsubs = unsubCalls
    jobsSvc = undefined as any
    await waitUntil(() => unsubCalls > prevUnsubs, 1000)
    check('jobs service unload clears stale subscription cleanly', unsubCalls > prevUnsubs)

    for (const fn of cleanups) fn()
  }

  // ── 5. Terminal `busy(key)` accuracy while a kept agent waits for a woken turn ──
  {
    const stateDir = join(tempRoot, 'busy-state')
    const home = join(tempRoot, 'busy-home')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(home, { recursive: true })

    let busyFn: ((key: string) => number) | null = null
    const fakeBusy = createFakeTransport({ supportsButtons: false })
    let busyConnected = false
    const origBusyConnect = fakeBusy.connect.bind(fakeBusy)
    fakeBusy.connect = async (h) => { await origBusyConnect(h); busyConnected = true }
    const jobRows: any[] = []
    let startWoken: (() => void) | null = null
    let wokenRelease: (() => void) | null = null
    let enteredWokenWait = false
    let quietRelease: (() => void) | null = null
    let quietStarted = false
    const cleanups: Array<() => void> = []

    const ctx = {
      effect(fn: () => (() => void) | void) { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
      on() { return () => {} },
      get(name: string) {
        if (name === 'fs') return { resolve: async () => home, processPath: (p: string) => p }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'jobs') {
          return {
            list: () => jobRows.slice(),
            events: { subscribe: () => () => {} },
          }
        }
        if (name === 'agents') {
          const makeBusyAgent = (id: string) => {
            const events: any[] = []
            let waitP: Promise<void> | null = null
            let calls = 0
            if (startWoken === null) {
              startWoken = () => {
                waitP = new Promise<void>((r) => { wokenRelease = () => { waitP = null; r() } })
              }
            }
            return {
              agent: {
                id,
                session: { header: { id, cwd: home }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
                get status() { return waitP !== null ? 'running' : 'idle' },
                whenIdle: async () => {
                  if (waitP !== null) {
                    if (calls === 1) enteredWokenWait = true
                    await waitP
                  }
                },
                followup: (msg: any) => {
                  const txt = Array.isArray(msg?.content) ? msg.content.map((p: any) => p.text ?? '').join('\n') : String(msg?.content ?? '')
                  if (txt.includes('quiet-chatter')) {
                    quietStarted = true
                    waitP = new Promise<void>((r) => {
                      quietRelease = () => {
                        events.push({ type: 'turn/start' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '[no reply]' }] } } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
                        waitP = null
                        r()
                      }
                    })
                    return
                  }
                  calls++
                  events.push({ type: 'turn/start' })
                  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Turn ${calls}` }] } } })
                  events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
                  if (calls === 1 && txt.includes('start job')) {
                    jobRows.push({ id: 'j1', kind: 'bash', label: 'slow', owner: id, status: 'running' })
                  }
                },
                cancel: () => {},
              },
              dispose: async () => {},
            }
          }
          return {
            create: async (opts: any) => makeBusyAgent(opts.sessionId),
            resume: async (opts: any) => makeBusyAgent(opts.resumeSessionId),
          }
        }
        return undefined
      },
    }

    deepbot(ctx as any, {
      stateDir,
      targetChannels: ['C_BUSY'],
      replyMode: 'thread',
      workingIndicator: true,
      maxKeptAgents: 1,
      backgroundKeepMs: 60_000,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      transportFactory: (host: any) => { busyFn = host.busy; return fakeBusy },
    })
    await waitUntil(() => busyConnected && busyFn !== null)

    // Turn 1 starts a background job and finishes cleanly into keptAgents
    fakeBusy.deliver({ eventId: 'b1', target: { channel: 'C_BUSY', threadTs: 't-busy' }, ts: '300.1', user: 'U1', text: 'start job', files: [], addressed: true, raw: {} })
    await waitUntil(() => fakeBusy.posted.some((p) => p.text === 'Turn 1') && busyFn!('C_BUSY:t-busy') === 0)
    // Now simulate a woken turn starting on the kept agent before Turn 2 arrives
    startWoken!()
    // Turn 2 arrives in the same thread: adopts kept agent, leaves liveOrigins, enters awaitOtherTurn(agent.whenIdle())!
    fakeBusy.deliver({ eventId: 'b2', target: { channel: 'C_BUSY', threadTs: 't-busy' }, ts: '300.2', user: 'U1', text: 'follow up while woken', files: [], addressed: true, raw: {} })
    await waitUntil(() => enteredWokenWait)
    const busyWhileWaiting = busyFn!('C_BUSY:t-busy')
    check('busy(key) stays 1 while a kept agent awaits a woken turn (deterministically outside liveOrigins)',
      busyWhileWaiting === 1,
      String(busyWhileWaiting))
    wokenRelease?.()
    await waitUntil(() => fakeBusy.posted.some((p) => p.text === 'Turn 2'))
    await sleep(20)
    check('busy(key) returns to 0 after turn 2 completes', busyFn!('C_BUSY:t-busy') === 0, String(busyFn!('C_BUSY:t-busy')))

    // Non-vacuous control (Defect #4): touch `t-quiet` with an addressed turn first, then run an active quiet turn
    fakeBusy.deliver({ eventId: 'b-touch', target: { channel: 'C_BUSY', threadTs: 't-quiet' }, ts: '301.0', user: 'U1', text: 'hello bot', files: [], addressed: true, raw: {} })
    await waitUntil(() => fakeBusy.posted.some((p) => p.target.threadTs === 't-quiet'))
    fakeBusy.deliver({ eventId: 'b3', target: { channel: 'C_BUSY', threadTs: 't-quiet' }, ts: '301.1', user: 'U1', text: 'quiet-chatter', files: [], addressed: false, raw: {} })
    await waitUntil(() => quietStarted)
    check('busy(key) stays 0 while an unaddressed quiet turn is actively running in a touched thread',
      quietStarted && busyFn!('C_BUSY:t-quiet') === 0,
      String(busyFn!('C_BUSY:t-quiet')))
    quietRelease?.()
    await sleep(30)
    for (const fn of cleanups) fn()
  }
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
  if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
  try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(`\nv19-skills-lifecycle-and-woken: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
