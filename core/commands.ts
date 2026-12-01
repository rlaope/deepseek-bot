/**
 * Chat slash-command parser for messaging platforms (Slack, Discord, Telegram).
 *
 * Brings key terminal controls (`/new`, `/model`, `/think`, `/status`, `/memory`,
 * `/watches`, `/compact`, `/help`) directly to mobile and desktop chat apps without
 * hijacking ordinary text or unknown `/...` paths.
 */

export type ChatCommand =
  | { kind: 'new' }
  | { kind: 'model'; arg: string }
  | { kind: 'think'; arg: string }
  | { kind: 'status' }
  | { kind: 'memory'; sub?: 'log' }
  | { kind: 'recall'; arg: string }
  | { kind: 'watches' }
  | { kind: 'compact' }
  | { kind: 'dream' }
  | { kind: 'help' }

const THINK_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'default', 'reset'])

/**
 * Parse a standalone chat slash command. Returns `null` for non-commands, multi-line
 * text, commands addressed to another `@botname`, or unrecognized slash names so
 * ordinary messages pass through to the agent.
 */
export function parseChatCommand(text: string, botName?: string | null): ChatCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/') || trimmed.includes('\n')) return null
  // Handle optional Telegram `@botname` suffix (e.g. `/status@mybot`), ignoring commands for other bots.
  const match = /^\/([a-z]+)(?:@([a-z0-9_]+))?(?:\s+(.*))?$/i.exec(trimmed)
  if (match === null) return null
  const addressedBot = match[2]
  if (addressedBot !== undefined && typeof botName === 'string' && botName !== '' && addressedBot.toLowerCase() !== botName.toLowerCase()) {
    return null
  }
  const name = match[1].toLowerCase()
  const arg = (match[3] ?? '').trim()
  switch (name) {
    case 'new':
    case 'reset':
      return arg === '' ? { kind: 'new' } : null
    case 'model':
      return { kind: 'model', arg }
    case 'think':
    case 'reasoning':
      return { kind: 'think', arg: arg.toLowerCase() }
    case 'status':
      return arg === '' ? { kind: 'status' } : null
    case 'memory': {
      const sub = arg.toLowerCase()
      if (sub === '') return { kind: 'memory' }
      if (sub === 'log' || sub === 'history') return { kind: 'memory', sub: 'log' }
      return null
    }
    case 'recall':
      return { kind: 'recall', arg }
    case 'watches':
      return arg === '' ? { kind: 'watches' } : null
    case 'compact':
      return arg === '' ? { kind: 'compact' } : null
    case 'dream':
      return arg === '' ? { kind: 'dream' } : null
    case 'help':
      return arg === '' ? { kind: 'help' } : null
    default:
      return null
  }
}

export function isValidThinkLevel(level: string): boolean {
  return THINK_LEVELS.has(level.toLowerCase())
}

export function formatChatHelp(): string {
  return [
    '**Available commands**',
    '- `/new` — start a fresh session for this conversation',
    '- `/model [provider/model | default]` — inspect or switch the model for this conversation',
    '- `/think [off | minimal | low | medium | high | xhigh | default]` — set reasoning effort',
    '- `/status` — show gateway health, active turns, and current route',
    '- `/memory [log]` — inspect memory budgets/stats, or view recent daily notes & superseded facts',
    '- `/recall <query>` — search pinned notes, linked topic files, and this channel\'s past sessions',
    '- `/compact` — deduplicate repeated facts in `MEMORY.md`',
    '- `/dream` — consolidate daily notes & episodic recall into `MEMORY.md`',
    '- `/watches` — list active watches and alert counts',
    '- `/help` — show this list',
  ].join('\n')
}
