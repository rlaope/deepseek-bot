/**
 * v0.12 Slack & Discord presentation, emoji/reactions, skill/tool output, and interactive approval UX checks:
 *   - Slack `toSlackMarkdown`: closing fences >= opening length, headings with bold, ***bold italic***,
 *     balanced parens in URLs + &amp; escaping + formatted link labels, nested bullet indentation, HR preservation, ANSI stripping
 *   - Slack `parseEvent`: decodes `&amp;`/`&lt;`/`&gt;` and strips `<@BOT|label>` mentions
 *   - `tablesAsLists`: single-line ```` ```cmd``` ```` no longer disables subsequent tables; nested longer fences
 *   - `numberedParts`: fence pullback crossing into a longer outer fence stays within `limit`
 *   - `reactionIn` & `classifyAnswer`: spaces, case-insensitivity, shortcodes (`+1`, `thumbsup`, `:rocket:`),
 *     multi/trailing `[react:...]` lines, expanded 19-emoji list, Discord arbitrary Unicode emoji support
 *   - `stripAnsi`, `skillNameFromTool`, `humanizeToolName` (`SKILL.md` → `skill: <name>`, internal/MCP tool labels)
 *   - Slack streaming: buffers line-1 `[react:...]`/`[quiet]` without leaking, targeted `<(?=[!@#])` escaping across batches
 *     without corrupting `Array<T>`/`<=`, compact inline tool pills + `✗` on failed tool.result, permanent `msg_too_long` stop
 *   - Discord `post()`: ANSI stripping, `####`–`######` heading downgrade outside code, `replyTo` `message_reference`,
 *     `PATCH` button clearing (`components: []`), unencoded `:` for custom guild emojis
 *   - Core approvals & first-turn progress: code-wrapped destructive commands & askTools args, `withoutHome()` + `stripAnsi()`,
 *     `messages.ts` bold `**allow**`/`**허용**`/`**允许**`, unmentioned `allow`/`deny` bypass for pending approvals on
 *     Discord/mention-mode channels, in-place button clearing on allow/deny/timeout/cancel, first-turn `liveKeyOf` progress
 *
 * Run: node test/v12-messaging-ux.test.ts
 */
import './dist-fresh.ts'
import './scratch-dsh-home.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import { classifyAnswer, humanizeToolName, isSingleUnicodeEmoji, reactionIn, REACTIONS, skillNameFromTool, stripAnsi } from '../dist/shared/markers.js'
import { planTurnDelivery } from '../dist/core/answer.js'
import { evaluateAskTool, evaluateDestructiveCommand } from '../dist/core/policy.js'
import { messages } from '../dist/messages.js'
import { tablesAsLists } from '../dist/transports/tables.js'
import { numberedParts } from '../dist/transports/parts.js'
import { createSlackTransport } from '../dist/transports/slack.js'
import { createDiscordTransport } from '../dist/transports/discord.js'
import { createFakeTransport } from './fake-transport.ts'

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'deepbot-v12-'))

// 1. Emoji/reaction parsing, shortcodes, multi/trailing tokens, Discord arbitrary Unicode, ANSI strip, skill/tool naming.
{
  check('reactionIn handles space after colon and uppercase [REACT: 👍]',
    reactionIn('[REACT: 👍]')?.emoji === '👍' && reactionIn('[react: 👍]')?.emoji === '👍')
  check('reactionIn resolves common shortcodes (+1, -1, :-1:, thumbsup, :rocket:, :sparkles:)',
    reactionIn('[react:+1]')?.emoji === '👍'
    && reactionIn('[react:-1]')?.emoji === '👎'
    && reactionIn('[react::-1:]')?.emoji === '👎'
    && reactionIn('[react:thumbsup]')?.emoji === '👍'
    && reactionIn('[react::rocket:]')?.emoji === '🚀'
    && reactionIn('[react:sparkles]')?.emoji === '✨')
  check('reactionIn strips multiple consecutive leading [react:...] lines cleanly',
    JSON.stringify(reactionIn('[react:👍]\n[react:🎉]\nDone!')) === JSON.stringify({ emoji: '👍', rest: 'Done!' }))
  check('reactionIn extracts trailing standalone [react:...] line without leaking brackets',
    JSON.stringify(reactionIn('Looks good!\n[react:🚀]')) === JSON.stringify({ emoji: '🚀', rest: 'Looks good!' }))
  check('reactionIn preserves trailing backtick examples and unclosed code fences',
    reactionIn('To react, send:\n`[react:👍]`') === null
    && reactionIn('```\n[react:👍]') === null)
  check('reactionIn still rejects inline prose and multi-word non-aliases',
    reactionIn('see [react:👍]') === null && reactionIn('[react:foo bar]') === null && reactionIn('[react:]') === null)

  // Discord arbitrary Unicode emoji (including flags & keycaps, rejecting invalid stacked modifiers)
  check('isSingleUnicodeEmoji accepts flags, keycaps, and bare heart while rejecting stacked modifiers/ZWJ spam',
    isSingleUnicodeEmoji('🇰🇷') && isSingleUnicodeEmoji('🇺🇸') && isSingleUnicodeEmoji('1️⃣') && isSingleUnicodeEmoji('❤')
    && !isSingleUnicodeEmoji('👍🏻🏼🏽') && !isSingleUnicodeEmoji('👍\u200D🔥\u200D🚀'))
  const dcCustom = classifyAnswer('[react:🦄]', { quietTurn: false, reactions: REACTIONS, anyUnicode: true })
  check('classifyAnswer accepts arbitrary single Unicode emoji when anyUnicode=true (Discord)',
    dcCustom.kind === 'react' && dcCustom.reaction === '🦄', JSON.stringify(dcCustom))
  const slStrict = classifyAnswer('[react:🦄]', { quietTurn: false, reactions: REACTIONS, anyUnicode: false })
  check('classifyAnswer falls back to text for unmapped emoji when anyUnicode=false (Slack)',
    slStrict.kind === 'text' && slStrict.text === '🦄' && slStrict.reaction === null, JSON.stringify(slStrict))

  // ANSI stripping (including colon SGR) & bare CR progress overwrite cleanup without eating trailing \r content
  check('stripAnsi removes CSI/colon-SGR/OSC escapes, keeps trailing CR content, and cleans inline CR overwrites',
    stripAnsi('\x1b[38:2::255:0:0mERR\x1b[0m\nloading 10%\rloading 100%\nKeep\r\n\x1b]0;title\x07ok') === 'ERR\nloading 100%\nKeep\nok'
    && stripAnsi('Important line\r') === 'Important line',
    JSON.stringify([stripAnsi('\x1b[38:2::255:0:0mERR\x1b[0m\nloading 10%\rloading 100%\nKeep\r\n\x1b]0;title\x07ok'), stripAnsi('Important line\r')]))

  // Skill reading & humanized tool labels
  check('skillNameFromTool detects SKILL.md reads (including relative title) and rejects traversal names',
    skillNameFromTool('read', { path: '/Users/dev/.dsh/skills/deploy-check/SKILL.md' }) === 'deploy-check'
    && skillNameFromTool('read_file', undefined, 'Read skills/my_skill/SKILL.md') === 'my_skill'
    && skillNameFromTool('skill', { name: 'incident-ops' }) === 'incident-ops'
    && skillNameFromTool('read', { path: '/a/skills/../SKILL.md' }) === null)
  check('humanizeToolName formats skill reads, built-in tools, and MCP tools concisely',
    humanizeToolName('read', { file_path: '/tmp/skills/release/SKILL.md' }) === 'skill: release'
    && humanizeToolName('str_replace_editor') === 'edit'
    && humanizeToolName('web_fetch') === 'fetch'
    && humanizeToolName('mcp__github__list_issues') === 'github:list_issues')

  // messages.ts uses standard Markdown bold (**allow** / **허용** / **允许**), never italic single-*
  check('messages.ts approval prompts use **bold** across en, ko, zh',
    messages('en').approvalHowButtons.includes('**allow**') && messages('en').approvalHowWords.includes('**deny**')
    && messages('ko').approvalHowButtons.includes('**허용**') && messages('ko').approvalHowWords.includes('**거부**')
    && messages('zh').approvalHowButtons.includes('**允许**') && messages('zh').approvalHowWords.includes('**拒绝**'))
}

// 2. tablesAsLists single-line ```cmd``` fence bug & numberedParts longer-outer-fence pullback safety.
{
  const md = 'Run ```npm install``` first.\n\n| Name | Value |\n|---|---|\n| alpha | 1 |'
  const out = tablesAsLists(md)
  check('tablesAsLists still converts tables after single-line ```cmd```',
    out === 'Run ```npm install``` first.\n\n- **alpha** — 1', JSON.stringify(out))

  const nestedFence = '````md\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n```\n````\n| c | d |\n|---|---|\n| 3 | 4 |'
  const nestedOut = tablesAsLists(nestedFence)
  check('tablesAsLists respects 4-backtick outer fences and converts table after closing fence',
    nestedOut.includes('| 1 | 2 |') && nestedOut.endsWith('- **3** — 4'), JSON.stringify(nestedOut))

  // Adjacent 4-backtick and 3-backtick fences near chunk boundary stay <= limit with balanced fences in every part.
  const tricky = '````\n' + 'a'.repeat(50) + '\n````\n```\n' + 'b'.repeat(40) + '\n```'
  const parts = numberedParts(tricky, 73)
  check('numberedParts stays <= limit with balanced fences across adjacent 4-backtick and 3-backtick blocks',
    parts.length >= 2 && parts.every((p) => p.length <= 73) && parts.every((p) => (p.match(/^`{3,}/gm) ?? []).length % 2 === 0),
    JSON.stringify({ lens: parts.map((p) => p.length) }))
}

// 3. Slack formatting, entity decoding, block button clearing, and streaming hardening.
{
  const calls: Array<{ method: string; body: any }> = []
  const realFetch = globalThis.fetch
  let failAppendWith: string | null = null
  globalThis.fetch = (async (url: any, init: any) => {
    const method = String(url).split('/').pop() ?? ''
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    calls.push({ method, body })
    if (method === 'auth.test') {
      return { ok: true, status: 200, json: async () => ({ ok: true, user: 'bot', user_id: 'U_BOT', team_id: 'T_TEAM', url: 'https://ws.slack.com/' }), text: async () => '' } as any
    }
    if (method === 'chat.appendStream' && failAppendWith !== null) {
      return { ok: true, status: 200, json: async () => ({ ok: false, error: failAppendWith }), text: async () => '' } as any
    }
    return {
      ok: true, status: 200,
      json: async () => ({ ok: true, ts: method === 'chat.update' ? body.ts : `ts-${calls.length}`, channel: body.channel ?? 'C1' }),
      text: async () => '',
    } as any
  }) as typeof fetch

  try {
    const logs: string[] = []
    const t = createSlackTransport({
      cfg: { platform: 'slack', stateDir: dir, targetChannels: ['*'], slackTokenRef: 'SLACK_BOT_TOKEN', chunkChars: 4000, streamFlushMs: 5, streamIdleMs: 5000 },
      log: (...p: unknown[]) => logs.push(p.join(' ')),
      sessionCwd: async () => dir,
      credential: async () => 'xoxb-test',
      onHealth: () => {},
    })
    await t.authenticate()
    await t.identity()

    const render = async (md: string) => {
      const before = calls.length
      await t.post({ channel: 'C1', threadTs: '1.0' }, md)
      return calls.slice(before).find((c) => c.method === 'chat.postMessage')?.body?.text ?? ''
    }

    check('Slack toSlackMarkdown fixes ## **Bold**, ## Status: **OK**, ## ***Heading***, and ## [**Bold Link**](url)',
      await render('## **Bold Heading**\n## Status: **OK**\n## ***Italic Bold***\n## [**Bold Link**](https://example.com)')
      === '*Bold Heading*\n*Status: OK*\n*_Italic Bold_*\n*<https://example.com|Bold Link>*',
      JSON.stringify(await render('## **Bold Heading**\n## Status: **OK**\n## ***Italic Bold***\n## [**Bold Link**](https://example.com)')))
    check('Slack toSlackMarkdown renders ***bold italic*** in prose and link labels without collapsing to __',
      await render('***bold italic*** and [***link***](https://example.com)')
      === '*_bold italic_* and <https://example.com|*_link_*>',
      JSON.stringify(await render('***bold italic*** and [***link***](https://example.com)')))
    check('Slack toSlackMarkdown preserves URL parentheses, escapes & in URL, and formats bold link labels',
      await render('[**TypeScript**](https://en.wikipedia.org/wiki/TypeScript_(language)?a=1&b=2)')
      === '<https://en.wikipedia.org/wiki/TypeScript_(language)?a=1&amp;b=2|*TypeScript*>',
      JSON.stringify(await render('[**TypeScript**](https://en.wikipedia.org/wiki/TypeScript_(language)?a=1&b=2)')))
    check('Slack toSlackMarkdown preserves nested bullet indent and leaves * * * HR intact',
      await render('- Parent\n  - Child\n* * *') === '• Parent\n  • Child\n* * *',
      JSON.stringify(await render('- Parent\n  - Child\n* * *')))
    check('Slack toSlackMarkdown protects code blocks with longer closing fence (``` ... ````)',
      (await render('```\n# comment\n- item\n````')).includes('# comment\n- item'),
      JSON.stringify(await render('```\n# comment\n- item\n````')))
    check('Slack toSlackMarkdown strips ANSI escape sequences',
      await render('\x1b[32mgreen\x1b[0m') === 'green')

    // chat.update with buttons: [] clears blocks in-place; long approval body still keeps buttons
    const beforeUpd = calls.length
    await t.post({ channel: 'C1', threadTs: '1.0' }, 'Approved', { replace: 'ts-99', buttons: [] })
    const updCall = calls.slice(beforeUpd).find((c) => c.method === 'chat.update')
    check('Slack chat.update with buttons: [] sends blocks: [] to remove old buttons',
      Array.isArray(updCall?.body?.blocks) && updCall.body.blocks.length === 0, JSON.stringify(updCall?.body))

    const beforeLongBtn = calls.length
    const longApprovalBody = `${'A'.repeat(2950)}\nTAIL_ARG=secret_visible`
    await t.post({ channel: 'C1', threadTs: '1.0' }, longApprovalBody, { buttons: [{ id: 'approval:allow:k#11111111', label: 'Allow', style: 'primary' }] })
    const longBtnCall = calls.slice(beforeLongBtn).find((c) => c.method === 'chat.postMessage')
    const sectionBlocks = (longBtnCall?.body?.blocks ?? []).filter((b: any) => b.type === 'section')
    const allSectionText = sectionBlocks.map((b: any) => b.text.text).join('')
    check('Slack long approval body (>2900 chars) splits across section blocks showing all arguments whole + buttons',
      sectionBlocks.length >= 2 && sectionBlocks.every((b: any) => b.text.text.length <= 2900)
      && allSectionText.includes('TAIL_ARG=secret_visible')
      && (longBtnCall?.body?.blocks ?? []).at(-1)?.type === 'actions',
      JSON.stringify({ sections: sectionBlocks.length, tail: allSectionText.includes('TAIL_ARG=secret_visible') }))

    // Streaming: suppresses line-1 [react:👍], keeps `Array<T>` uncorrupted, groups tool pills + skill + error ✗ (callId-matched)
    const at = { channel: 'C1', threadTs: '2.0', user: 'U_REQ' } as any
    const beforeStream = calls.length
    t.stream!(at, { kind: 'text', text: '[react:' })
    t.stream!(at, { kind: 'text', text: '👍]\nArray<T> and a<=b and <!channel>' })
    await sleep(30)
    t.stream!(at, { kind: 'tool', callId: 'c1', name: 'read', title: '/Users/dev/.dsh/skills/deploy/SKILL.md' })
    t.stream!(at, { kind: 'tool', callId: 'c2', name: 'str_replace_editor', title: 'app.ts' })
    t.stream!(at, { kind: 'tool.result', callId: 'c1', ok: false, text: 'earlier tool fail ignored for c2 pill' })
    t.stream!(at, { kind: 'tool.result', callId: 'c2', ok: false, text: 'fail' })
    t.stream!(at, { kind: 'tool.result', callId: 'c2', ok: false, text: 'dup fail ignored' })
    await sleep(30)
    await t.post({ channel: 'C1', threadTs: '2.0' }, 'Final answer', { answer: true })
    await sleep(20)
    const streamTexts = calls.slice(beforeStream)
      .filter((c) => c.method === 'chat.startStream' || c.method === 'chat.appendStream')
      .map((c) => String(c.body?.markdown_text ?? '')).join('')
    check('Slack stream suppresses line-1 [react:👍] and keeps Array<T>/<= uncorrupted while defusing <!channel>',
      !streamTexts.includes('[react:') && streamTexts.includes('Array<T> and a<=b') && streamTexts.includes('<\u200b!channel>'),
      JSON.stringify(streamTexts))
    check('Slack stream groups skill & humanized tool pills inline and marks only matching failed tool once with ✗',
      streamTexts.includes('`▸ skill: deploy` · `▸ edit` ✗') && !streamTexts.includes('✗ ✗') && !streamTexts.includes('/Users/dev'),
      JSON.stringify(streamTexts))

    // Streaming: pre-tool `[react:👍]` (without newline) is flushed & suppressed before tool pill, never leaked after pill!
    const atLead = { channel: 'C1', threadTs: '2.5', user: 'U_REQ' } as any
    const beforeLead = calls.length
    t.stream!(atLead, { kind: 'text', text: '[react:👍]' })
    t.stream!(atLead, { kind: 'tool', callId: 'c9', name: 'bash' })
    t.stream!(atLead, { kind: 'text', text: 'Done.' })
    await sleep(30)
    await t.post({ channel: 'C1', threadTs: '2.5' }, 'Done.', { answer: true })
    await sleep(20)
    const leadStream = calls.slice(beforeLead)
      .filter((c) => c.method === 'chat.startStream' || c.method === 'chat.appendStream')
      .map((c) => String(c.body?.markdown_text ?? '')).join('')
    check('Slack stream suppresses pre-tool [react:👍] cleanly without leaking it after the tool pill',
      !leadStream.includes('[react:') && leadStream.includes('`▸ bash`') && leadStream.includes('Done.'),
      JSON.stringify(leadStream))

    // Streaming: MAX_STREAM_PENDING cap drops tail without middle-splicing `<` onto `!channel>`
    const atCap = { channel: 'C1', threadTs: '2.6', user: 'U_REQ' } as any
    const beforeCap = calls.length
    t.stream!(atCap, { kind: 'text', text: `${'x'.repeat(63978)}< b and x ` })
    t.stream!(atCap, { kind: 'text', text: '!channel> hello world' })
    await sleep(40)
    await t.post({ channel: 'C1', threadTs: '2.6' }, 'Final', { answer: true })
    await sleep(20)
    const capStream = calls.slice(beforeCap)
      .filter((c) => c.method === 'chat.startStream' || c.method === 'chat.appendStream')
      .map((c) => String(c.body?.markdown_text ?? '')).join('')
    check('Slack stream MAX_STREAM_PENDING cap never middle-splices an unescaped <!channel> ping',
      !capStream.includes('<!channel>'), `len=${capStream.length}`)

    // Permanent appendStream error `msg_too_long` stops retrying (s.dead = true)
    const at2 = { channel: 'C1', threadTs: '3.0', user: 'U_REQ' } as any
    failAppendWith = 'msg_too_long'
    const beforeDead = calls.length
    t.stream!(at2, { kind: 'text', text: 'first' })
    await sleep(25)
    t.stream!(at2, { kind: 'text', text: 'second' })
    await sleep(25)
    t.stream!(at2, { kind: 'text', text: 'third' })
    await sleep(25)
    const appends = calls.slice(beforeDead).filter((c) => c.method === 'chat.appendStream')
    check('Slack stream stops retrying after permanent msg_too_long error',
      appends.length === 1, `appendCalls=${appends.length}`)
    failAppendWith = null

    await t.close()
  } finally {
    globalThis.fetch = realFetch
  }
}

// 4. Discord formatting (ANSI, H4-H6 downgrade, replyTo, PATCH components: [], arbitrary Unicode & custom emoji reaction).
{
  const restCalls: Array<{ method: string; url: string; body: any }> = []
  const dc = createDiscordTransport({
    cfg: { platform: 'discord', stateDir: dir, targetChannels: ['*'] },
    log: () => {},
    sessionCwd: async () => dir,
    credential: async () => 'Bot.fake',
    onHealth: () => {},
    fetchImpl: (async (url: any, init: any) => {
      const method = String(init?.method ?? 'GET')
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      restCalls.push({ method, url: String(url), body })
      if (String(url).endsWith('/users/@me')) {
        return { ok: true, status: 200, json: async () => ({ id: 'B_DC', username: 'dcbot' }), text: async () => '' } as any
      }
      return { ok: true, status: 200, json: async () => ({ id: `m-${restCalls.length}` }), text: async () => '' } as any
    }) as typeof fetch,
  })
  await dc.identity()

  await dc.post({ channel: 'C_DC', threadTs: null }, '\x1b[33m#### Deep `**code**` Heading\x1b[0m\n```\n#### Stay Code\n```', { replyTo: 'orig-42' })
  const postCall = restCalls.find((c) => c.method === 'POST' && c.url.endsWith('/channels/C_DC/messages'))
  check('Discord post strips ANSI, downgrades #### preserving inline code, and attaches message_reference without pinging',
    postCall?.body?.content === '**Deep `**code**` Heading**\n```\n#### Stay Code\n```'
    && postCall?.body?.message_reference?.message_id === 'orig-42'
    && postCall?.body?.allowed_mentions?.replied_user === false,
    JSON.stringify(postCall?.body))

  // Multi-chunk approval returns buttonTs of chunk 2, and boundary-overflow PATCH still clears components: [] on chunk 0!
  const multiPosted = await dc.post({ channel: 'C_DC', threadTs: null }, 'X'.repeat(2100), {
    buttons: [{ id: 'approval:allow:C_DC#12345678', label: 'Allow', style: 'primary' }],
  })
  check('Discord multi-chunk post with buttons reports buttonTs of the button-bearing last chunk',
    multiPosted !== null && typeof multiPosted.buttonTs === 'string' && multiPosted.buttonTs !== multiPosted.ts,
    JSON.stringify(multiPosted))

  const beforeOverflowPatch = restCalls.length
  await dc.post({ channel: 'C_DC', threadTs: null }, 'Y'.repeat(2050), { replace: 'm-1', buttons: [] })
  const overflowPatch = restCalls.slice(beforeOverflowPatch).find((c) => c.method === 'PATCH' && c.url.endsWith('/channels/C_DC/messages/m-1'))
  check('Discord PATCH with buttons: [] sends components: [] on chunk 0 even when settled text wraps into 2 chunks',
    Array.isArray(overflowPatch?.body?.components) && overflowPatch.body.components.length === 0,
    JSON.stringify(overflowPatch?.body))

  // Arbitrary Unicode emoji (🦄) accepted on Discord!
  dc.react!({ channel: 'C_DC', threadTs: null }, 'm-99', '🦄')
  await sleep(30)
  check('Discord react() accepts arbitrary single Unicode emoji outside the 19-emoji prompt list',
    restCalls.some((c) => c.method === 'PUT' && c.url.includes(`/reactions/${encodeURIComponent('🦄')}/@me`)),
    JSON.stringify(restCalls.filter((c) => c.method === 'PUT').map((c) => c.url)))
  check('Discord transport advertises anyUnicodeReactions=true', dc.anyUnicodeReactions === true)
}

// 5. Core policy code-wrapping + approval unmentioned bypass + in-place button clearing + first-turn progress.
{
  const askDestr = evaluateDestructiveCommand(
    { name: 'bash', arguments: { command: 'rm -rf build/*_tmp*' } },
    { approvalPatterns: ['rm -rf'], approvalTools: ['bash'], callConversation: () => 'C1', log: () => {} },
  )
  check('evaluateDestructiveCommand wraps command in code span so * and _ globs stay intact',
    askDestr?.kind === 'ask' && askDestr.reason.includes('`rm -rf build/*_tmp*`'), JSON.stringify(askDestr))

  const askTool = evaluateAskTool(
    { name: 'mcp__ops__deploy', arguments: { env: 'prod', tag: '*v1*' } },
    { askTools: ['mcp__ops__*'], callConversation: () => 'C1', log: () => {} },
  )
  check('evaluateAskTool wraps arguments in a fenced code block',
    askTool?.kind === 'ask' && askTool.reason.includes('```\n') && askTool.reason.includes('`mcp__ops__deploy`'),
    JSON.stringify(askTool))

  // Boot core with fake transport (supportsButtons: true, replyMode: 'mention', threadTs: null — Discord guild shape!)
  const fake = createFakeTransport({ supportsButtons: true, typing: true, reactions: [...REACTIONS] })
  const stateDir = mkdtempSync(join(dir, 'core-state-'))
  const home = mkdtempSync(join(dir, 'core-home-'))
  const listeners: Record<string, Array<(...a: any[]) => any>> = {}
  const disposers: Array<() => unknown> = []
  let releaseTurn: (() => void) | null = null
  const turnGate = new Promise<void>((r) => { releaseTurn = r })
  let turnStartedResolve: (() => void) | null = null
  const turnStarted = new Promise<void>((r) => { turnStartedResolve = r })

  let createdSid = ''
  const stubs: Record<string, unknown> = {
    agents: {
      create: async (opts: any) => {
        const sid = opts?.sessionId ?? 'first-turn-sid'
        createdSid = sid
        const events: any[] = []
        let followed = false
        return {
          agent: {
            session: { header: { id: sid }, get seq() { return events.length }, eventAt: (i: number) => events[i] },
            followup: () => {
              followed = true
              turnStartedResolve?.()
              events.push(
                { type: 'turn/start' },
                { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'all done' }] } } },
                { type: 'turn/end', data: { reason: { kind: 'completed' } } },
              )
            },
            whenIdle: async () => { if (followed) await turnGate },
            cancel: () => { releaseTurn?.() },
          },
          dispose: async () => {},
        }
      },
      resume: async () => { throw new Error('unexpected resume') },
    },
    sessions: { flush: async () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
    agentPresets: { resolve: async (id: string) => ({ id }), acquireScope: () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }), mount: async () => {} },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }), set: () => {}, defaultPreset: 'standard' },
    fs: { resolve: async () => home, processPath: (p: string) => p },
  }
  const ctx: any = {
    get: (name: string) => stubs[name],
    effect: (fn: () => unknown) => { const r = fn(); if (typeof r === 'function') disposers.push(r as () => unknown); return r },
    on: (name: string, fn: (...a: any[]) => any) => { (listeners[name] ??= []).push(fn); return () => {} },
    logger: { info: () => {} },
  }
  ctx.root = ctx

  apply(ctx, {
    platform: 'slack', targetChannels: ['*'], replyMode: 'mention',
    stateDir, autoIndex: false, progressAfterMs: 1, progressUpdateMs: 1,
    approvalRequireSameUser: true, transportFactory: () => fake,
  } as any)
  await sleep(40)

  // Start first turn in a Discord-shaped channel (threadTs: null, replyMode: 'mention')
  fake.deliver(fake.message({ target: { channel: 'C_GUILD', threadTs: null }, ts: 'm1', text: 'deploy now', user: 'U_ASKER', addressed: true }))
  await turnStarted
  await sleep(20)

  // Emit a first-turn tool/call (reading SKILL.md) BEFORE state.sessions has been persisted!
  for (const fn of listeners['session/event'] ?? []) {
    fn({ header: { id: createdSid } }, {
      type: 'tool/call',
      data: { name: 'read', arguments: { file_path: join(homedir(), '.dsh/skills/prod-deploy/SKILL.md') } },
    })
  }
  await sleep(30)
  check('first-turn tool/call updates progress via liveKeyOf fallback and displays skill: prod-deploy',
    fake.posted.some((p) => p.text.includes('skill: prod-deploy')),
    JSON.stringify(fake.posted.map((p) => p.text)))

  // Raise an approval with an OS home path & ANSI escapes in reason
  const approvalPromise = listeners['approval/request'][0]({
    agent: { session: { header: { id: createdSid } } },
    reason: `\x1b[31mread outside\x1b[0m: ${join(homedir(), 'secret.txt')}`,
  })
  await sleep(30)
  const askedPost = fake.posted.find((p) => p.buttons && p.buttons.length === 2)
  check('approval prompt strips ANSI and OS home path before posting (POSIX + Windows)',
    askedPost !== undefined && !askedPost.text.includes('\x1b[') && !askedPost.text.includes(homedir()) && askedPost.text.includes(join('~', 'secret.txt')),
    JSON.stringify(askedPost?.text))

  // Unmentioned chatter from another user must NOT approve or start a turn
  fake.deliver(fake.message({ target: { channel: 'C_GUILD', threadTs: null }, ts: 'm2', text: 'allow', user: 'U_OTHER', addressed: false }))
  await sleep(30)
  const stillPending = await Promise.race([approvalPromise, sleep(40).then(() => 'pending')])
  check('unmentioned allow from non-requester does not resolve approval', stillPending === 'pending', String(stillPending))

  // Unmentioned `allow` from U_ASKER in threadTs: null / replyMode: mention DOES resolve approval AND clears buttons in-place!
  fake.deliver(fake.message({ target: { channel: 'C_GUILD', threadTs: null }, ts: 'm3', text: 'allow', user: 'U_ASKER', addressed: false }))
  const decision = await approvalPromise
  await sleep(30)
  const clearedPost = fake.posted.find((p) => p.replace !== null && Array.isArray(p.buttons) && p.buttons.length === 0)
  check('unmentioned allow from requester resolves approval in guild/mention-mode channel and clears buttons in-place',
    decision === 'allowed-once' && clearedPost !== undefined,
    JSON.stringify({ decision, cleared: clearedPost }))

  releaseTurn?.()
  await sleep(40)
  for (const fn of disposers) { try { fn() } catch { /* ignore */ } }
}

try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows EBUSY */ }
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
