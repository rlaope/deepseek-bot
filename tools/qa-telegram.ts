/**
 * Live Telegram smoke QA that cleans up every message it creates.
 *
 * Verifies against a real Telegram bot token and chat:
 *   1. Bot identity (`getMe`)
 *   2. Posting Markdown/HTML, inline keyboard buttons, editing, and deleting (`remove`)
 *   3. Cleanup removes every message sent during the run
 *
 * Run: TELEGRAM_BOT_TOKEN=... DEEPBOT_QA_TELEGRAM_CHAT=<id> node dist/tools/qa-telegram.js [--chat <id>] [--post] [--keep]
 */
import { createTelegramTransport } from '../transports/telegram.js'

const args = process.argv.slice(2)
const wantsToPost = args.includes('--post')
const keep = args.includes('--keep')
const chat = (args.includes('--chat') ? args[args.indexOf('--chat') + 1] : undefined) ?? process.env.DEEPBOT_QA_TELEGRAM_CHAT ?? ''
const token = process.env.TELEGRAM_BOT_TOKEN ?? ''

if (token === '') { console.error('TELEGRAM_BOT_TOKEN is not set — source ~/.dsh/.env first'); process.exit(2) }
if (wantsToPost && chat === '') { console.error('no chat: pass --chat <id> or set DEEPBOT_QA_TELEGRAM_CHAT'); process.exit(2) }

const results: Array<{ name: string; ok: boolean }> = []
function check(name: string, ok: boolean, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const transport = createTelegramTransport({
  cfg: { telegramTokenRef: 'TELEGRAM_BOT_TOKEN', chunkChars: 3900 },
  log: (...parts: unknown[]) => console.log(`    · ${parts.join(' ')}`),
  sessionCwd: async () => process.cwd(),
  credential: async () => token,
  onHealth: () => {},
})

const me = await transport.identity()
check('identity resolves Telegram bot', typeof me.id === 'string' && me.id !== '' && me.name !== '', `@${me.name} (${me.id})`)

if (wantsToPost) {
  const target = { channel: chat, threadTs: null }
  const sent = await transport.post(target, '**[deepbot qa-telegram]** `markdown` _check_')
  check('post renders Markdown and sends', sent !== null && typeof sent.ts === 'string', sent?.ts ?? 'null')
  if (sent !== null) {
    const edited = await transport.post(target, '**[deepbot qa-telegram]** edited', { replace: sent.ts })
    check('replace edits message', edited !== null)
    const buttons = await transport.post(target, '[deepbot qa-telegram] inline buttons', {
      buttons: [
        { id: 'qa:allow', label: 'Allow', style: 'primary' },
        { id: 'qa:deny', label: 'Deny', style: 'danger' },
      ],
    })
    check('inline keyboard message accepted by Telegram', buttons !== null, buttons?.ts ?? 'null')
    if (!keep) {
      const del1 = await transport.remove(target, sent.ts)
      const del2 = buttons !== null ? await transport.remove(target, buttons.ts) : true
      check('cleanup deletes posted messages', del1 && del2)
    }
  }
} else {
  console.log('  (identity-only run; pass --post --chat <id> to exercise live send/edit/buttons/delete)')
}

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length ? 0 : 1)
