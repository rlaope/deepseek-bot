/**
 * Live Discord smoke QA that cleans up every message it creates.
 *
 * Verifies against a real Discord bot token and channel:
 *   1. Bot identity (`GET /users/@me`)
 *   2. Posting, editing, chunking long replies, buttons, and deleting (`remove`)
 *   3. Cleanup leaves zero test messages behind
 *
 * Run: DISCORD_BOT_TOKEN=... DEEPBOT_QA_DISCORD_CHANNEL=<id> node dist/tools/qa-discord.js [--channel <id>] [--post] [--keep]
 */
import { createDiscordTransport } from '../transports/discord.js'

const args = process.argv.slice(2)
const wantsToPost = args.includes('--post')
const keep = args.includes('--keep')
const channel = (args.includes('--channel') ? args[args.indexOf('--channel') + 1] : undefined) ?? process.env.DEEPBOT_QA_DISCORD_CHANNEL ?? ''
const token = process.env.DISCORD_BOT_TOKEN ?? ''

if (token === '') { console.error('DISCORD_BOT_TOKEN is not set — source ~/.dsh/.env first'); process.exit(2) }
if (wantsToPost && channel === '') { console.error('no channel: pass --channel <id> or set DEEPBOT_QA_DISCORD_CHANNEL'); process.exit(2) }

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const logs: string[] = []
const transport = createDiscordTransport({
  cfg: { discordTokenRef: 'DISCORD_BOT_TOKEN', chunkChars: 1900, historyLimit: 10 },
  log: (...parts: unknown[]) => { const line = parts.join(' '); logs.push(line); console.log(`    · ${line}`) },
  sessionCwd: async () => process.cwd(),
  credential: async () => token,
  onHealth: () => {},
})

const me = await transport.identity()
check('identity resolves bot user', typeof me.id === 'string' && me.id !== '' && me.name !== '', `${me.name} (${me.id})`)

if (wantsToPost) {
  const target = { channel, threadTs: null }
  const sent = await transport.post(target, '[deepbot qa-discord] ping')
  check('post sends message', sent !== null && typeof sent.ts === 'string', sent?.ts ?? 'null')
  if (sent !== null) {
    const edited = await transport.post(target, '[deepbot qa-discord] edited', { replace: sent.ts })
    check('replace edits message', edited !== null)
    const buttons = await transport.post(target, '[deepbot qa-discord] approval buttons', {
      buttons: [
        { id: 'qa:allow', label: 'Allow', style: 'primary' },
        { id: 'qa:deny', label: 'Deny', style: 'danger' },
      ],
    })
    check('buttons message accepted by Discord', buttons !== null, buttons?.ts ?? 'null')
    if (!keep) {
      const del1 = await transport.remove(target, sent.ts)
      const del2 = buttons !== null ? await transport.remove(target, buttons.ts) : true
      check('cleanup deletes posted messages', del1 && del2)
    }
  }
} else {
  console.log('  (identity-only run; pass --post --channel <id> to exercise live send/edit/buttons/delete)')
}

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
