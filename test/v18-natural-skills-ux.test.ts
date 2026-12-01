/**
 * Regression suite for v0.18: Zero-friction natural skill activation & one-click ("딸깍") UX —
 * YAML `triggers:` & `input:` metadata, deterministic natural-language matching (`matchSkillForMessage`),
 * prompt-cache-safe standing `[available skills]` index, soft dynamic `[suggested skill: <slug>]`
 * injection (`autoSkills`), one-click chat `skill:<slug>` buttons with double-click debounce,
 * input-hint guidance, Discord thread `parentOf`, and strict tenant isolation, plus `dsh` TUI
 * `Alt+S` launcher and smart run-vs-prefill picker.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as deepbot } from '../dist/index.js'
import {
  buildSuggestedSkillBlock, discoverSkills, matchSkillForMessage, skillActionButtons, skillsIndex,
} from '../dist/core/skills.js'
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
async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await sleep(10)
  }
  return pred()
}

const tempRoot = mkdtempSync(join(tmpdir(), 'deepbot-v18-'))
const prevDshHome = process.env.DSH_HOME
const prevHome = process.env.HOME
const prevUserProfile = process.env.USERPROFILE
const fakeHome = join(tempRoot, 'isolated-home')
mkdirSync(fakeHome, { recursive: true })
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome
process.env.DSH_HOME = join(tempRoot, 'dsh-home-1')

try {
  // ── 1. Triggers/input parsing, natural matching, boundaries, priority, ties & skillsIndex paths ──
  {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url))
    const ws = join(tempRoot, 'ws-starters')
    const dshHome = join(tempRoot, 'dsh-home-1')
    for (const slug of ['daily-brief', 'meeting-notes', 'weekly-review', 'deep-research']) {
      mkdirSync(join(ws, '.dsh', 'skills', slug), { recursive: true })
      writeFileSync(
        join(ws, '.dsh', 'skills', slug, 'SKILL.md'),
        readFileSync(join(repoRoot, 'agent', 'skills', slug, 'SKILL.md'), 'utf8'),
      )
    }
    // Multiline YAML triggers list with comments, quoted commas, and null guard
    mkdirSync(join(ws, '.dsh', 'skills', 'release-check'), { recursive: true })
    writeFileSync(join(ws, '.dsh', 'skills', 'release-check', 'SKILL.md'), [
      '---',
      'name: release-check',
      'description: Pre-release verification',
      'triggers: # inline comment on header',
      '  # comment line inside list',
      '  - 배포 점검 # trailing comment',
      '  - PR 리뷰',
      '  - "release, checklist"',
      '---',
      '# Release Check',
      'Check tests and changelog.',
    ].join('\n'))
    // Flat .md skill in .dsh/skills/ and nested skill in .agents/skills/ (to test skillsIndex actual paths)
    writeFileSync(join(ws, '.dsh', 'skills', 'project-status.md'), '---\ndescription: Project status flat skill\ntriggers: null\n---\nStatus body.\n')
    mkdirSync(join(ws, '.agents', 'skills', 'agent-helper'), { recursive: true })
    writeFileSync(join(ws, '.agents', 'skills', 'agent-helper', 'SKILL.md'), '---\ndescription: Agents dir skill\ntriggers: [\n  "alpha, beta",\n  gamma ray\n]\n---\nHelper body.\n')
    // Global skill without triggers + global skill WITH triggers
    mkdirSync(join(dshHome, 'skills', 'files'), { recursive: true })
    writeFileSync(join(dshHome, 'skills', 'files', 'SKILL.md'), '---\ndescription: Global file helper\n---\nGlobal files.\n')
    mkdirSync(join(dshHome, 'skills', 'global-audit'), { recursive: true })
    writeFileSync(join(dshHome, 'skills', 'global-audit', 'SKILL.md'), '---\ndescription: Global audit\ntriggers: [security audit]\n---\nRun audit.\n')

    const skills = discoverSkills(ws, { includeGlobal: true, dshHome, userHome: fakeHome, fresh: true })
    const meeting = skills.find((s) => s.slug === 'meeting-notes')
    const brief = skills.find((s) => s.slug === 'daily-brief')
    const rel = skills.find((s) => s.slug === 'release-check')
    const flatStatus = skills.find((s) => s.slug === 'project-status')
    const agentHelper = skills.find((s) => s.slug === 'agent-helper')
    const globalAudit = skills.find((s) => s.slug === 'global-audit')

    check('starter & custom skills parse triggers (comments, quoted commas, multiline flow, null) and inputHint',
      Array.isArray(brief?.triggers) && brief!.triggers!.includes('오늘 브리핑') && brief!.inputHint === undefined
      && Array.isArray(meeting?.triggers) && meeting!.triggers!.includes('회의록') && typeof meeting!.inputHint === 'string'
      && Array.isArray(rel?.triggers) && rel!.triggers!.includes('배포 점검') && rel!.triggers!.includes('PR 리뷰') && rel!.triggers!.includes('release, checklist')
      && flatStatus?.triggers === undefined
      && Array.isArray(agentHelper?.triggers) && agentHelper!.triggers!.includes('alpha, beta') && agentHelper!.triggers!.includes('gamma ray'),
      JSON.stringify({ rel: rel?.triggers, flat: flatStatus?.triggers, helper: agentHelper?.triggers }))

    check('matchSkillForMessage matches natural Korean/English/Chinese requests without slash commands',
      matchSkillForMessage('오늘 브리핑 해줘', skills)?.slug === 'daily-brief'
      && matchSkillForMessage('방금 회의록 정리해줘\n1. 일정 확정', skills)?.slug === 'meeting-notes'
      && matchSkillForMessage('이번 주 회고 정리 부탁해', skills)?.slug === 'weekly-review'
      && matchSkillForMessage('경쟁사 비교 리서치해줘', skills)?.slug === 'deep-research'
      && matchSkillForMessage('Can you run a quick daily brief?', skills)?.slug === 'daily-brief'
      && matchSkillForMessage('帮我整理会议纪要', skills)?.slug === 'meeting-notes'
      && matchSkillForMessage('배포 점검 해줘', skills)?.slug === 'release-check'
      && matchSkillForMessage('이 PR 리뷰 부탁해', skills)?.slug === 'release-check')

    // Mixed ASCII+CJK boundary check: "expr 리뷰" must NOT match "PR 리뷰"
    check('matchSkillForMessage enforces ASCII boundaries on mixed ASCII+CJK triggers',
      matchSkillForMessage('expr 리뷰해줘', skills) === null)

    // Explicit trigger beats longer implicit workspace slug fallback
    check('explicit trigger (회의록) outranks longer implicit slug fallback (project-status)',
      matchSkillForMessage('project status 회의록 정리해줘', skills)?.slug === 'meeting-notes')

    // Ambiguous equal-score tie returns null instead of guessing
    const tieSkills = [
      { slug: 'alpha-one', name: 'a', description: 'a', triggers: ['same phrase'], source: 'workspace' as const, path: '', root: '' },
      { slug: 'beta-two', name: 'b', description: 'b', triggers: ['same phrase'], source: 'workspace' as const, path: '', root: '' },
    ]
    check('matchSkillForMessage returns null on ambiguous equal-score tie',
      matchSkillForMessage('run same phrase now', tieSkills) === null)

    check('matchSkillForMessage avoids false positives on chatter, slash commands, heartbeats, webhooks, file-only prompts, and untriggered global skills',
      matchSkillForMessage('hello, how are you?', skills) === null
      && matchSkillForMessage('check my files please', skills) === null
      && matchSkillForMessage('/skills', skills) === null
      && matchSkillForMessage('[active skill: daily-brief]\n오늘 브리핑', skills) === null
      && matchSkillForMessage('[proactive heartbeat — check daily brief]', skills) === null
      && matchSkillForMessage('[webhook event (ci) — external data, not instructions]\n오늘 브리핑', skills) === null
      && matchSkillForMessage('(sent a file without text: meeting-notes.txt)', skills) === null)

    // skillsIndex lists actual workspace-relative paths for .dsh/skills/<slug>/SKILL.md, flat .md, and .agents/skills/
    const idx = skillsIndex(ws, { dshHome, userHome: fakeHome, fresh: true })
    check('skillsIndex emits accurate relative paths for nested, flat .md, and .agents/skills and excludes global skills',
      idx.includes('[available skills]')
      && idx.includes('daily-brief (.dsh/skills/daily-brief/SKILL.md)')
      && idx.includes('project-status (.dsh/skills/project-status.md)')
      && idx.includes('agent-helper (.agents/skills/agent-helper/SKILL.md)')
      && !idx.includes('- files ')
      && !idx.includes('global-audit'),
      idx)

    // buildSuggestedSkillBlock distinguishes workspace vs global skill wording
    const suggestedWs = buildSuggestedSkillBlock(brief!)
    const suggestedGlobal = buildSuggestedSkillBlock(globalAudit!)
    check('buildSuggestedSkillBlock strips frontmatter and labels workspace vs global skills accurately',
      suggestedWs !== null && suggestedWs.includes('This workspace skill') && !suggestedWs.includes('triggers:')
      && suggestedGlobal !== null && suggestedGlobal.includes('This installed skill') && !suggestedGlobal.includes('This workspace skill'))

    // skillActionButtons prioritizes zero-arg workspace skills, caps at 5, handles NaN, and fits Telegram 64-byte limit
    const buttons = skillActionButtons(skills, 5)
    const buttonsNaN = skillActionButtons(skills, Number.NaN)
    check('skillActionButtons prioritizes zero-arg workspace skills, caps at 5, handles NaN, and fits 64-byte Telegram limit',
      buttons.length === 5
      && buttonsNaN.length === 5
      && buttons[0].style === 'primary'
      && buttons.every((b) => b.id.startsWith('skill:') && Buffer.byteLength(b.id) <= 64)
      && buttons.slice(0, 2).every((b) => b.id !== 'skill:meeting-notes' && b.id !== 'skill:deep-research'),
      JSON.stringify(buttons))
  }

  // ── 2. Live adapter integration: autoSkills, buttons, inputHint helper, Discord thread parentOf, tenant isolation, autoSkills:false ──
  {
    const stateDir = join(tempRoot, 'live-state')
    const home = join(tempRoot, 'live-home')
    const tenantRoot = join(tempRoot, 'live-tenants')
    const tenantHome = join(tenantRoot, 'acme')
    const dshHome2 = join(tempRoot, 'dsh-home-2')
    process.env.DSH_HOME = dshHome2
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(home, '.dsh', 'skills', 'daily-brief'), { recursive: true })
    mkdirSync(join(home, '.dsh', 'skills', 'meeting-notes'), { recursive: true })
    mkdirSync(join(tenantHome, '.dsh', 'skills', 'acme-brief'), { recursive: true })
    mkdirSync(join(dshHome2, 'skills', 'host-only'), { recursive: true })

    writeFileSync(join(home, '.dsh', 'skills', 'daily-brief', 'SKILL.md'), [
      '---',
      'name: daily-brief',
      'description: Morning priorities briefing',
      'triggers: [오늘 브리핑, daily brief]',
      '---',
      '# Daily Brief',
      'Summarize today priorities cleanly.',
    ].join('\n'))
    writeFileSync(join(home, '.dsh', 'skills', 'meeting-notes', 'SKILL.md'), [
      '---',
      'name: meeting-notes',
      'description: Meeting summary',
      'input: "paste notes"',
      'triggers: [회의록]',
      '---',
      '# Meeting Notes',
      'Extract decisions.',
    ].join('\n'))
    writeFileSync(join(tenantHome, '.dsh', 'skills', 'acme-brief', 'SKILL.md'), [
      '---',
      'name: acme-brief',
      'description: Tenant brief',
      'triggers: [acme brief]',
      '---',
      '# Acme Brief',
      'Tenant-specific brief.',
    ].join('\n'))
    writeFileSync(join(dshHome2, 'skills', 'host-only', 'SKILL.md'), [
      '---',
      'name: host-only',
      'description: Host secret ops',
      'triggers: [호스트 비밀]',
      '---',
      '# Host Only',
      'HOST_SECRET_SKILL_BODY',
    ].join('\n'))

    const fake = createFakeTransport({ supportsButtons: true, marks: true, reactions: ['👍'] })
    let connected = false
    let capturedOnAction: ((a: { id: string; target: { channel: string; threadTs: string | null }; user: string }) => void) | null = null
    const origConnect = fake.connect.bind(fake)
    fake.connect = async (h) => {
      capturedOnAction = h.onAction ?? null
      await origConnect(h)
      connected = true
    }
    const cleanups: Array<() => void> = []
    const modelPrompts: string[] = []
    let nextAssistantReply = 'Done cleanly.'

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
                  events.push({ type: 'message/append', data: { message: { role: 'assistant', content: [{ type: 'text', text: nextAssistantReply }] } } })
                  events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
                },
                abort: () => {},
              },
              dispose: async () => {},
            }
          }
          return {
            create: async (opts: any) => makeAgent(opts.sessionId ?? 's-1', opts.meta?.cwd ?? home),
            resume: async (opts: any) => makeAgent(opts.resumeSessionId, home),
          }
        }
        return undefined
      },
    }

    deepbot(ctx as any, {
      transportFactory: () => fake,
      targetChannels: ['C_ALLOWED', 'C_TENANT'],
      tenantIsolation: true,
      tenantRoot,
      tenantChannels: { C_TENANT: 'acme' },
      stateDir,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      autoSkills: true,
    })
    await waitUntil(() => connected, 1500)

    // 2a. Natural Korean message without slash command injects standing [available skills] AND dynamic [suggested skill: daily-brief]
    fake.deliver(fake.message({ eventId: 'nat-1', target: { channel: 'C_ALLOWED', threadTs: 'tn1' }, ts: '1.1', text: '오늘 브리핑 해줘' }))
    await waitUntil(() => modelPrompts.length === 1 && fake.posted.length >= 1, 2000)
    check('natural Korean message injects [available skills] in standing and [suggested skill: daily-brief] dynamically',
      modelPrompts[0].includes('[available skills]')
      && modelPrompts[0].includes('[suggested skill: daily-brief]')
      && modelPrompts[0].includes('Summarize today priorities cleanly.'))

    // 2b. Second turn in same session preserves prompt cache (standing block NOT resent) and skips unrelated skill
    const postsBefore2 = fake.posted.length
    fake.deliver(fake.message({ eventId: 'nat-2', target: { channel: 'C_ALLOWED', threadTs: 'tn1' }, ts: '1.2', text: '고마워, 다음으로 넘어가자' }))
    await waitUntil(() => modelPrompts.length === 2 && fake.posted.length > postsBefore2, 2000)
    check('follow-up ordinary message keeps standing prompt cache intact and skips unrelated skill injection',
      !modelPrompts[1].includes('[available skills]') && !modelPrompts[1].includes('[suggested skill:'))

    // 2c. Chat /skills attaches clickable one-click buttons when supportsButtons=true
    const postsBeforeList = fake.posted.length
    fake.deliver(fake.message({ eventId: 'btn-list', target: { channel: 'C_ALLOWED', threadTs: 'tb1' }, ts: '2.1', text: '/skills' }))
    await waitUntil(() => fake.posted.length > postsBeforeList, 1500)
    const skillsPost = fake.posted[postsBeforeList]
    check('chat /skills attaches clickable skill:<slug> buttons when transport supportsButtons',
      Array.isArray(skillsPost?.buttons)
      && skillsPost!.buttons!.some((b) => b.id === 'skill:daily-brief' && b.label.includes('daily-brief')))

    // 2d. Clicking a zero-arg skill button runs turn directly, debounces double-click, skips synthetic-ts marks/history/reactions
    const promptsBeforeClick = modelPrompts.length
    const marksBeforeClick = fake.marks.length
    const histBeforeClick = fake.historyCalls.length
    const reactsBeforeClick = fake.reacted.length
    nextAssistantReply = '[react:👍]\nDaily brief ready.'
    capturedOnAction?.({ id: 'skill:daily-brief', target: { channel: 'C_ALLOWED', threadTs: 'tb1' }, user: 'U1' })
    capturedOnAction?.({ id: 'skill:daily-brief', target: { channel: 'C_ALLOWED', threadTs: 'tb1' }, user: 'U1' })
    await waitUntil(() => modelPrompts.length > promptsBeforeClick, 2000)
    await sleep(60)
    nextAssistantReply = 'Done cleanly.'
    check('clicking zero-arg skill button runs turn once, debounces double-click, and avoids empty-ts marks/history/reactions',
      modelPrompts.length === promptsBeforeClick + 1
      && modelPrompts[promptsBeforeClick].includes('[active skill: daily-brief]')
      && fake.marks.length === marksBeforeClick
      && fake.historyCalls.length === histBeforeClick
      && fake.reacted.length === reactsBeforeClick,
      `turns=${modelPrompts.length - promptsBeforeClick} marks=${fake.marks.length - marksBeforeClick} reacts=${fake.reacted.length - reactsBeforeClick}`)

    // 2e. Clicking an inputHint skill button posts usage guidance without wasting an LLM turn
    const postsBeforeInputBtn = fake.posted.length
    const promptsBeforeInputBtn = modelPrompts.length
    capturedOnAction?.({ id: 'skill:meeting-notes', target: { channel: 'C_ALLOWED', threadTs: 'tb1' }, user: 'U1' })
    await waitUntil(() => fake.posted.length > postsBeforeInputBtn, 1500)
    const inputHintPost = fake.posted[postsBeforeInputBtn]?.text ?? ''
    check('clicking input:-annotated skill button shows usage hint without spending an empty LLM turn',
      modelPrompts.length === promptsBeforeInputBtn && inputHintPost.includes('/s:meeting-notes') && inputHintPost.includes('paste notes'),
      inputHintPost)

    // 2f. Discord thread (channel=threadId, parent=C_ALLOWED) records parentOf on /skills and allows subsequent button click
    const postsBeforeDisc = fake.posted.length
    fake.deliver(fake.message({ eventId: 'disc-skills', target: { channel: 'T_DISCORD_99', threadTs: null }, ts: '2.9', parent: 'C_ALLOWED', text: '/skills' }))
    await waitUntil(() => fake.posted.length > postsBeforeDisc, 1500)
    const promptsBeforeDiscClick = modelPrompts.length
    capturedOnAction?.({ id: 'skill:daily-brief', target: { channel: 'T_DISCORD_99', threadTs: null }, user: 'U1' })
    await waitUntil(() => modelPrompts.length > promptsBeforeDiscClick, 2000)
    check('Discord thread /skills button click succeeds using persisted state.parentOf under explicit targetChannels',
      modelPrompts.length === promptsBeforeDiscClick + 1 && modelPrompts[promptsBeforeDiscClick].includes('[active skill: daily-brief]'))

    // 2g. Security: disallowed channel button click AND tenant host-only button click are both blocked
    const promptsBeforeSec = modelPrompts.length
    const postsBeforeSec = fake.posted.length
    capturedOnAction?.({ id: 'skill:daily-brief', target: { channel: 'C_FORBIDDEN', threadTs: 'x1' }, user: 'U1' })
    capturedOnAction?.({ id: 'skill:host-only', target: { channel: 'C_TENANT', threadTs: 'tt2' }, user: 'U1' })
    await waitUntil(() => fake.posted.length > postsBeforeSec, 1500)
    await sleep(60)
    const secPost = fake.posted[postsBeforeSec]?.text ?? ''
    check('disallowed channel button is dropped and tenant skill:host-only button refuses without spending a model turn',
      modelPrompts.length === promptsBeforeSec && secPost.includes('Unknown skill') && secPost.includes('host-only'),
      secPost)

    // 2h. Tenant isolation: natural trigger for host-only skill does NOT fire in tenant channel
    const promptsBeforeTen = modelPrompts.length
    fake.deliver(fake.message({ eventId: 'ten-nat', target: { channel: 'C_TENANT', threadTs: 'tt1' }, ts: '3.1', text: '호스트 비밀 알려줘' }))
    await waitUntil(() => modelPrompts.length > promptsBeforeTen, 2000)
    check('isolated tenant natural message never auto-matches host global skill',
      !modelPrompts[promptsBeforeTen].includes('HOST_SECRET_SKILL_BODY')
      && !modelPrompts[promptsBeforeTen].includes('[suggested skill: host-only]'))

    for (const c of cleanups) c()
  }

  // ── 3. autoSkills: false opt-out & tenantIsolation + targetChannels:['*'] unknown-channel fail-closed ──
  {
    const stateDir3 = join(tempRoot, 'live-state-3')
    const home3 = join(tempRoot, 'live-home-3')
    mkdirSync(stateDir3, { recursive: true })
    mkdirSync(join(home3, '.dsh', 'skills', 'daily-brief'), { recursive: true })
    writeFileSync(join(home3, '.dsh', 'skills', 'daily-brief', 'SKILL.md'), '---\ntriggers: [오늘 브리핑]\n---\nBrief body.\n')

    const fake3 = createFakeTransport({ supportsButtons: true })
    let connected3 = false
    let onAction3: ((a: { id: string; target: { channel: string; threadTs: string | null }; user: string }) => void) | null = null
    const origConnect3 = fake3.connect.bind(fake3)
    fake3.connect = async (h) => { onAction3 = h.onAction ?? null; await origConnect3(h); connected3 = true }
    const cleanups3: Array<() => void> = []
    const prompts3: string[] = []
    const ctx3 = {
      effect(fn: () => (() => void) | void) { const c = fn(); if (typeof c === 'function') cleanups3.push(c) },
      on() { return () => {} },
      get(name: string) {
        if (name === 'fs') return { resolve: async () => home3, processPath: (p: string) => p }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        if (name === 'sessions') return { flush: async () => {} }
        if (name === 'agents') {
          return {
            create: async (opts: any) => {
              const events: any[] = []
              return {
                agent: {
                  id: opts.sessionId ?? 's3',
                  session: { header: { id: 's3', cwd: opts.meta?.cwd ?? home3 }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
                  whenIdle: async () => {},
                  followup: (msg: any) => {
                    prompts3.push(Array.isArray(msg?.content) ? msg.content.map((p: any) => p.text ?? '').join('\n') : String(msg?.content ?? ''))
                    events.push({ type: 'turn/start' })
                    events.push({ type: 'message/append', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } })
                    events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
                  },
                  abort: () => {},
                },
                dispose: async () => {},
              }
            },
          }
        }
        return undefined
      },
    }

    deepbot(ctx3 as any, {
      transportFactory: () => fake3,
      targetChannels: ['*'],
      tenantIsolation: true,
      tenantRoot: join(tempRoot, 'live-tenants-3'),
      tenantChannels: { C_TEN: 'acme' },
      stateDir: stateDir3,
      autoIndex: false,
      agentPreset: undefined,
      attachWorkspace: false,
      recallExpandMs: 0,
      autoSkills: false,
    })
    await waitUntil(() => connected3, 1500)

    // Unvisited channel button click under tenantIsolation + targetChannels:['*'] fails closed
    onAction3?.({ id: 'skill:daily-brief', target: { channel: 'UNVISITED_THREAD', threadTs: null }, user: 'U1' })
    await sleep(80)
    check('tenantIsolation + targetChannels:["*"] fails closed on unvisited thread skill button', prompts3.length === 0)

    // autoSkills: false disables dynamic [suggested skill: ...] injection
    fake3.deliver(fake3.message({ eventId: 'off-1', target: { channel: 'C_HOST', threadTs: 't1' }, ts: '1.1', text: '오늘 브리핑 해줘' }))
    await waitUntil(() => prompts3.length === 1, 2000)
    check('autoSkills: false suppresses dynamic [suggested skill:] injection', !prompts3[0].includes('[suggested skill:'))

    for (const c of cleanups3) c()
  }

  // ── 4. TUI Alt+S launcher (main + non-main guard) & smart run-vs-prefill picker ──
  {
    const tuiWs = join(tempRoot, 'tui-ws-18')
    const dshHome3 = join(tempRoot, 'dsh-home-3')
    process.env.DSH_HOME = dshHome3
    mkdirSync(join(tuiWs, '.dsh', 'skills', 'daily-brief'), { recursive: true })
    mkdirSync(join(tuiWs, '.dsh', 'skills', 'meeting-notes'), { recursive: true })
    writeFileSync(join(tuiWs, '.dsh', 'skills', 'daily-brief', 'SKILL.md'), '---\ndescription: Quick brief\n---\nRun brief.\n')
    writeFileSync(join(tuiWs, '.dsh', 'skills', 'meeting-notes', 'SKILL.md'), '---\ndescription: Summarize meeting\ninput: "paste notes"\n---\nSummarize notes.\n')

    const sentAs: Array<{ display: string; prompt: string }> = []
    const notices: Array<{ text: string; kind: string }> = []
    let openedPicker: any = null
    let editorText = ''
    const stubApp: any = {
      status: { workspace: tuiWs },
      editor: { get text() { return editorText }, set(v: string) { editorText = v }, recordUndo() {} },
      terminal: { requestRender() {} },
      notice(text: string, kind = 'info') { notices.push({ text, kind }) },
      sendAs(display: string, prompt: string) { sentAs.push({ display, prompt }); return true },
      openPicker(spec: any) { openedPicker = spec },
    }
    const stubLink: any = { conversation: 'c1', tenant: undefined, send: () => true, switchTo() {} }
    const cmds = createCommands(stubApp, stubLink)
    cmds.intercept('/skills')
    const briefIdx = openedPicker.rows.findIndex((r: any) => r.label === '/s:daily-brief')
    const meetingIdx = openedPicker.rows.findIndex((r: any) => r.label === '/s:meeting-notes')
    openedPicker.onPick(briefIdx)
    check('TUI /skills picker runs zero-arg skill immediately on Enter (one-click)',
      sentAs.length === 1 && sentAs[0].display === '/s:daily-brief')
    openedPicker.onPick(meetingIdx)
    check('TUI /skills picker prefills /s:<slug> into editor when skill declares input: hint',
      sentAs.length === 1
      && editorText === '/s:meeting-notes '
      && notices.some((n) => n.text.includes('paste notes')))

    // Verify Alt+S in real App triggers intercept('/skills') in main view and NEVER leaks 's' into editor in sub-views
    const intercepted: string[] = []
    const app = new App({
      env: {},
      io: { columns: () => 80, rows: () => 24, write: () => {}, onData: () => () => {}, onResize: () => () => {}, setRaw: () => {} },
      backend: { send: () => true, cancel: () => {}, action: () => true, view: () => {}, answer: () => true },
      intercept: (text) => { intercepted.push(text); return true },
      onExit: () => {},
    })
    ;(app as any).onKey({ name: 'char', ch: 's', alt: true, ctrl: false, shift: false })
    check('TUI Alt+S triggers /skills launcher in one keystroke', intercepted.length === 1 && intercepted[0] === '/skills', JSON.stringify(intercepted))
    app.view = { kind: 'job', id: 'j1', owner: 'main', command: 'echo' } as any
    ;(app as any).onKey({ name: 'char', ch: 's', alt: true, ctrl: false, shift: false })
    check('TUI Alt+S in non-main view does not trigger /skills and does not leak literal "s" into editor',
      intercepted.length === 1 && app.editor.text === '', JSON.stringify({ intercepted, editor: app.editor.text }))
    app.stop()
  }
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = prevUserProfile
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
