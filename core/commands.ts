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
  | { kind: 'skills'; query?: string; action?: 'new' | 'show'; name?: string; desc?: string }
  | { kind: 'skill'; name: string; arg: string }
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
  if (!trimmed.startsWith('/')) return null
  // Direct skill invocation allows multiline request text (e.g. `/s:meeting-notes\n<raw transcript>`).
  const shortSkill = /^\/s:([a-z0-9][a-z0-9_-]{0,47})(?:@([a-z0-9_]+))?(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?$/i.exec(trimmed)
  if (shortSkill !== null) {
    const shortBot = shortSkill[2]
    if (shortBot !== undefined && typeof botName === 'string' && botName !== '' && shortBot.toLowerCase() !== botName.toLowerCase()) {
      return null
    }
    return { kind: 'skill', name: shortSkill[1].toLowerCase(), arg: (shortSkill[3] ?? shortSkill[4] ?? '').trim() }
  }
  const longSkill = /^\/skill(?:@([a-z0-9_]+))?(?:[ \t]+(\S+)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?)?$/i.exec(trimmed)
  if (longSkill !== null) {
    const longBot = longSkill[1]
    if (longBot !== undefined && typeof botName === 'string' && botName !== '' && longBot.toLowerCase() !== botName.toLowerCase()) {
      return null
    }
    return {
      kind: 'skill',
      name: (longSkill[2] ?? '').toLowerCase(),
      arg: (longSkill[3] ?? longSkill[4] ?? '').trim(),
    }
  }
  if (trimmed.includes('\n')) return null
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
    case 'skills': {
      if (arg === '') return { kind: 'skills' }
      const newMatch = /^new(?:\s+(\S+)(?:\s+(.*))?)?$/i.exec(arg)
      if (newMatch !== null) {
        return {
          kind: 'skills',
          action: 'new',
          name: (newMatch[1] ?? '').trim().toLowerCase(),
          desc: (newMatch[2] ?? '').trim(),
        }
      }
      const showMatch = /^show(?:\s+(.*))?$/i.exec(arg)
      if (showMatch !== null) {
        const raw = (showMatch[1] ?? '').trim()
        return {
          kind: 'skills',
          action: 'show',
          name: /\s/.test(raw) ? '' : raw.toLowerCase(),
        }
      }
      return { kind: 'skills', query: arg }
    }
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
    '_Session & model_',
    '- `/new` — start a fresh session (flushes durable facts to today\'s log)',
    '- `/model [provider/model | default]` — inspect or switch the model',
    '- `/think [off | minimal | low | medium | high | xhigh | default]` — set reasoning effort',
    '_Memory_',
    '- `/memory [log]` — inspect memory budgets/stats, or audit recent daily & superseded notes',
    '- `/recall <query>` — search notes, linked topic files, and this channel\'s past sessions',
    '- `/compact` — deduplicate repeated facts in `MEMORY.md`',
    '- `/dream` — consolidate daily notes & episodic recall into `MEMORY.md`',
    '_Skills_',
    '- `/skills [query | show <name> | new <name> [desc]]` — browse, inspect, or create skills',
    '- `/s:<name> [request]` (or `/skill <name> [request]`) — run a skill directly',
    '_System_',
    '- `/status` · `/watches` · `/help`',
  ].join('\n')
}
