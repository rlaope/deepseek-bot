/**
 * The command line and the frame-to-screen mapping of the terminal (`dsh`), apart from the entry point so
 * the tests can import them without starting a terminal.
 */
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'
import type { App } from './app.js'
import { expandDshHome, NAME, type ClientFrame, type ConversationItem, type InlineAttachment, type ModelChoice, type ModelItem, type ServerFrame } from './protocol.js'
import { interviewPrompt } from './interview.js'
import { expandPromptTemplate, loadCustomPrompts } from './prompts.js'
import { buildSkillPrompt, clearSkillsCache, createSkillScaffold, discoverSkills, findSkill, formatSkillDetail, isValidSkillSlug } from '../core/skills.js'
import { exportTranscriptHtml, exportTranscriptMarkdown, loadLocalImageAttachment } from './transcript-tools.js'
import type { CommandInfo } from './complete.js'
import type { PickerSpec } from './picker.js'
import { fit, stringWidth } from './render/width.js'
import { currentTheme, isThemeName, THEME_LIST, THEME_NAMES } from './render/style.js'
import { t } from './strings.js'
import { GATEWAY_COMMANDS } from '../service/gateway.js'

export interface Args { name?: string; socket?: string; tenant?: string; resume?: string; help: boolean }

const VALUE_FLAGS = { '--name': 'name', '--socket': 'socket', '--tenant': 'tenant', '--resume': 'resume' } as const

export function parseArgs(argv: string[]): Args | { error: string } {
  const args: Args = { help: false }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    if (raw === '-h' || raw === '--help') { args.help = true; continue }
    const eq = raw.indexOf('=')
    if (eq !== -1) {
      const flag = raw.slice(0, eq)
      const val = raw.slice(eq + 1)
      const key = Object.hasOwn(VALUE_FLAGS, flag) ? VALUE_FLAGS[flag as keyof typeof VALUE_FLAGS] : undefined
      if (key === undefined) return { error: t().unknownOption(raw) }
      if (val === '') return { error: t().needsValue(flag) }
      args[key] = val
      continue
    }
    const value = argv[i + 1]
    const key = Object.hasOwn(VALUE_FLAGS, raw) ? VALUE_FLAGS[raw as keyof typeof VALUE_FLAGS] : undefined
    if (key === undefined) return { error: t().unknownOption(raw) }
    if (value === undefined || value.startsWith('--')) return { error: t().needsValue(raw) }
    args[key] = value
    i++
  }
  return args
}

/** The usage text. */
export function usage(): string {
  return t().usage
}

/** The terminal's own flags; `dsh` with anything else is the harness CLI's command line. */
const OWN = new Set(['-h', '--help', '--name', '--socket', '--tenant', '--resume'])
const isOwnFlag = (arg: string): boolean => {
  if (OWN.has(arg)) return true
  const eq = arg.indexOf('=')
  return eq !== -1 && Object.hasOwn(VALUE_FLAGS, arg.slice(0, eq))
}

/**
 * Whether the harness has a profile of this name: it boots one only where `<home>/profiles/<name>/package.json`
 * is (the profiles it makes on first use are its templates, and gateway is none of them). The home is found as the
 * harness finds it: a blank `DSH_HOME` is unset, a leading `~` is the home directory, and the result is absolute.
 */
export function harnessProfile(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return existsSync(join(resolve(expandDshHome(env)), 'profiles', name, 'package.json'))
}

/**
 * Whether `dsh <argv>` opens the terminal, runs `dsh gateway <command>` or `dsh update`, or is handed to
 * the DeepSeek Harness CLI, whose name it shares. For the harness `dsh gateway` boots a profile named
 * gateway: where one exists, only `gateway` followed by one of its commands is taken here. Where none does,
 * the harness could only fail with its stack trace, so `dsh gateway` alone, its help and a mistyped command
 * are ours too. Likewise `update` only alone or with its help flag (a profile named update is still
 * `dsh --profile update`).
 */
export function route(argv: string[], hasProfile: (name: string) => boolean = harnessProfile): 'tui' | 'gateway' | 'update' | 'harness' {
  if (argv.length === 0 || isOwnFlag(argv[0])) return 'tui'
  if (argv[0] === 'update' && (argv.length === 1 || (argv.length === 2 && (argv[1] === '-h' || argv[1] === '--help')))) return 'update'
  if (argv[0] !== 'gateway') return 'harness'
  return GATEWAY_COMMANDS.has(argv[1]) || !hasProfile('gateway') ? 'gateway' : 'harness'
}

/** The harness CLI inside the app — the same default the gateway's launcher uses. */
export const HARNESS_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'

/**
 * Where the harness CLI is. On Windows there is no app: `npm i -g @deepseek-ai/dsh` puts a dsh.cmd shim
 * in npm's global directory, on PATH, that runs node_modules\@deepseek-ai\dsh\lib\bin.js beside it — so
 * that script is found the same way, wherever the global directory is (a runner's is not %APPDATA%\npm).
 * Only a shim with the harness beside it counts: this project's own dsh.cmd has none.
 */
export function harnessCli(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  if (platform !== 'win32') return HARNESS_CLI
  const entry = (dir: string) => win32.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  // A relative PATH entry is wherever dsh was started, which is not npm's directory. An entry may be quoted
  // ("C:\Program Files\nodejs"), as cmd itself accepts.
  const found = (env.PATH ?? env.Path ?? '').split(';').map((dir) => dir.replace(/^"(.*)"$/, '$1'))
    .find((dir) => win32.isAbsolute(dir) && existsSync(win32.join(dir, 'dsh.cmd')) && existsSync(entry(dir)))
  return entry(found ?? win32.join(env.APPDATA ?? '', 'npm'))
}

/** What is printed on the way out, so the conversation can be picked up again. */
export const resumeHint = (conversation: string, title?: string): string => t().resumeHint(conversation, title)

/** Frames from the gateway, onto the screen. */
export function bind(app: App, frame: ServerFrame, commands?: Commands): void {
  switch (frame.type) {
    case 'sessions':
      commands?.listed(frame.items)
      return
    case 'models':
      commands?.models(frame.items, frame.current)
      return
    case 'model':
      app.setStatus({ model: frame.current.model, effort: frame.current.effort })
      commands?.modelChanged()
      // A shift+tab shows in the status line; a line in the transcript for each would bury the conversation.
      if (frame.cause !== 'effort') app.notice(t().modelNow(`${frame.current.provider}/${frame.current.model}`, frame.current.effort), 'ok')
      else app.effortStepped(frame.current.effort)
      return
    case 'history':
      app.history(frame.items)
      return
    case 'info':
      app.card(frame.title, frame.body, frame.kind ?? 'info')
      return
    case 'panel':
      app.setPanel(frame.agents, frame.jobs)
      app.setStatus({ tokens: frame.usage.tokens, tokensIn: frame.usage.input ?? null, tokensOut: frame.usage.output ?? null, tokensCached: frame.usage.cached ?? null, contextPct: frame.usage.contextPct })
      return
    case 'question':
      app.ask(frame.id, frame.questions)
      return
    case 'question.close':
      app.closeQuestion(frame.id)
      return
    case 'view':
      if (frame.kind === 'agent') app.agentLines(frame.id, frame.lines)
      else app.jobOutput(frame.id, frame.text, frame.append, frame.status)
      return
    case 'ready':
      commands?.ready(frame)
      app.reconnected(frame.busy)
      app.setStatus({ connected: true, workspace: frame.workspace, session: frame.conversation, model: frame.model, effort: frame.effort ?? null })
      app.setAnsweredAtOnce(frame.stop ?? [], frame.instant ?? [])
      return
    case 'typing':
      if (frame.on) app.turnStarted()
      else app.turnEnded()
      return
    case 'withdrawn':
      app.withdrawn(frame.ids, frame.asked ?? [], frame.stop === true)
      return
    case 'post':
      app.message(frame.ts, frame.text, frame.replace, frame.answer)
      if (frame.buttons.length > 0) app.offer(frame.ts, frame.buttons)
      return
    case 'stream':
      if (frame.kind === 'text') app.delta(frame.text)
      else if (frame.kind === 'reset') app.resetAttempt()
      else if (frame.kind === 'thinking') app.thinking(frame.text)
      else if (frame.kind === 'tool.result') app.toolResult(frame.callId, frame.ok, frame.text, frame.lines)
      else if (frame.kind === 'tool') app.toolCall(frame)
      return
    case 'remove':
      app.unpost(frame.ts)
      return
    case 'error': {
      // A gateway older than this terminal refuses a frame it does not know; say why, not its line.
      const unknown = frame.code === 'unknown-frame' || frame.code === 'bad-frame' ? /^unknown frame type (\S+)/.exec(frame.message) : null
      app.notice(unknown !== null ? t().gatewayOlder(unknown[1]) : `gateway: ${frame.message}`, 'error')
      return
    }
  }
}

/** The /commands the terminal handles itself. Anything else — "/Users/me/x" included — is sent as text. */
export const COMMANDS = ['new', 'sessions', 'resume', 'rename', 'pin', 'tenant', 'interview', 'prompts', 'skills', 'memory', 'remember', 'recall', 'forget', 'watches', 'status', 'stats', 'export', 'attach', 'edit', 'theme', 'compact', 'bell', 'copy', 'usage', 'clear', 'help', 'quit', 'exit', 'model'] as const
export type CommandName = (typeof COMMANDS)[number]

const NO_ARG_COMMANDS = new Set<CommandName>(['new', 'prompts', 'watches', 'status', 'stats', 'edit', 'compact', 'usage', 'clear', 'help', 'quit', 'exit'])

export function parseCommand(text: string): { name: CommandName; args: string } | null {
  const trimmed = text.trim()
  // Require horizontal whitespace (space/tab) after a command name so `/tenant\nacme` is sent as prose, not a command.
  const m = /^\/([a-z]+)(?:[ \t]+(.*))?$/is.exec(trimmed)
  if (m === null) return null
  const name = m[1].toLowerCase()
  if (!(COMMANDS as readonly string[]).includes(name)) return null
  const args = (m[2] ?? '').trim()
  // Reject multiline paste or trailing prose on no-arg commands (e.g. "/quit\nnotes" must not quit dsh).
  if (NO_ARG_COMMANDS.has(name as CommandName) && args !== '') return null
  return { name: name as CommandName, args }
}

/** Which commands need an argument. /tenant, /model, /skills and /theme take one they can do without: chosen from the list, they run. */
const TAKES_ARGS: Record<CommandName, boolean> = {
  new: false, sessions: false, resume: true, rename: true, pin: false, tenant: false, interview: true, prompts: false, skills: false,
  memory: false, remember: true, recall: true, forget: true, watches: false, status: false, stats: false, export: false, attach: true, edit: false,
  theme: false, compact: false, bell: false, copy: false,
  usage: false, clear: false, help: false, quit: false, exit: false, model: false,
}

/** What each command takes and does: the source of /help, `/` completion, and `Ctrl+P` Command Palette. */
export function commandInfo(workspace?: string, opts: { includeGlobal?: boolean } = {}): CommandInfo[] {
  const words = t().commands
  const base: CommandInfo[] = COMMANDS.map((name) => {
    const w: { usage?: string; hint: string } = words[name]
    return { name, ...(w.usage !== undefined ? { usage: w.usage } : {}), hint: w.hint, args: TAKES_ARGS[name] }
  })
  if (workspace) {
    for (const s of discoverSkills(workspace, { includeGlobal: opts.includeGlobal ?? true })) {
      base.push({
        name: `s:${s.slug}`,
        usage: '[request]',
        hint: `[skill] ${s.description}`,
        args: false,
      })
    }
    for (const p of loadCustomPrompts(workspace)) {
      base.push({
        name: `p:${p.name}`,
        ...(p.usage !== undefined ? { usage: p.usage } : {}),
        hint: p.hint,
        args: p.usage !== undefined,
      })
    }
  }
  return base
}

const column = (text: string, width: number) => text + ' '.repeat(Math.max(1, width - stringWidth(text)))

const HELP_GROUPS: ReadonlyArray<{ title: string; names: readonly CommandName[] }> = [
  { title: 'Chat & sessions', names: ['new', 'sessions', 'resume', 'rename', 'pin', 'model', 'tenant', 'interview'] },
  { title: 'Memory & skills', names: ['skills', 'prompts', 'memory', 'remember', 'recall', 'forget'] },
  { title: 'Tools & files', names: ['attach', 'edit', 'copy', 'export', 'watches'] },
  { title: 'Display & system', names: ['status', 'stats', 'usage', 'theme', 'compact', 'bell', 'clear', 'help', 'quit'] },
]

/** /help: grouped width-aware command grid (2 columns when room >= 70, single column on narrow screens), then keys. */
export function help(room = 84): string {
  const byName = new Map(commandInfo().map((c) => [c.name, c]))
  const rows: string[] = []
  const formatGroup = (entries: Array<{ label: string; hint: string }>) => {
    if (room >= 70) {
      const colW = Math.floor((room - 1) / 2)
      const maxLabel = Math.min(19, Math.max(14, Math.floor(colW * 0.52)))
      const wide = entries.filter((e) => stringWidth(e.label) > maxLabel)
      const normal = entries.filter((e) => stringWidth(e.label) <= maxLabel)
      const cell = (e: { label: string; hint: string }) => {
        const head = column(e.label, Math.min(maxLabel + 1, Math.max(15, stringWidth(e.label) + 1)))
        const hintRoom = Math.max(6, colW - stringWidth(head))
        return `${head}${fit(e.hint, hintRoom)}`
      }
      const half = Math.ceil(normal.length / 2)
      for (let i = 0; i < half; i++) {
        const left = cell(normal[i])
        const right = normal[i + half] !== undefined ? cell(normal[i + half]) : ''
        rows.push(right !== '' ? `${left}${' '.repeat(Math.max(0, colW - stringWidth(left)))} ${right}` : left)
      }
      for (const e of wide) {
        const hintRoom = Math.max(8, room - stringWidth(e.label) - 2)
        rows.push(fit(`${e.label}  ${fit(e.hint, hintRoom)}`, room))
      }
    } else {
      for (const e of entries) {
        const hintRoom = Math.max(8, room - stringWidth(e.label) - 2)
        rows.push(fit(`${e.label}  ${fit(e.hint, hintRoom)}`, room))
      }
    }
  }
  for (const group of HELP_GROUPS) {
    rows.push(fit(`[${group.title}]`, room))
    const entries = group.names
      .map((n) => byName.get(n))
      .filter((c): c is CommandInfo => c !== undefined)
      .map((c) => ({ label: `/${c.name}${c.usage ? ` ${c.usage}` : ''}`, hint: c.hint }))
    formatGroup(entries)
  }
  return [...rows, '', ...t().helpKeys].join('\n')
}

function ago(ms: number, now: number): string {
  return t().ago(Math.max(0, Math.round((now - ms) / 1000)))
}

/** What the commands need of the connection. */
export interface ConversationLink {
  conversation: string | null
  tenant: string | undefined
  send(frame: ClientFrame): boolean
  switchTo(conversation: string | null, tenant?: string, resume?: boolean): void
}

export interface Commands {
  /** A typed line: true when it was a command (handled here, not sent). */
  intercept(text: string): boolean
  listed(items: ConversationItem[]): void
  /** The models the gateway listed for /model, and what this conversation runs on. */
  models(items: ModelItem[], current: ModelChoice): void
  ready(frame?: Extract<ServerFrame, { type: 'ready' }>): void
  /** A switch was refused: the screen goes back to the conversation that is still current. */
  rolledBack(message: string): void
  /** shift+tab: the conversation's next effort, which the gateway works out. */
  stepEffort(): void
  /** The conversation's model or effort changed: a model picker still open shows what was. */
  modelChanged(): void
}

/**
 * The /commands. `resumeOnStart` asks for the conversation's history once the first ready arrives,
 * which is what --resume does.
 */
export function createCommands(app: App, link: ConversationLink, options: { now?: () => number; resumeOnStart?: boolean } = {}): Commands {
  const now = options.now ?? (() => Date.now())
  let listed: ConversationItem[] = []
  let sessionFilter = ''
  let models: ModelItem[] = []
  /** The model picker this terminal opened last, so a change under it can close it. */
  let modelPicker: PickerSpec | null = null
  let wantHistory = options.resumeOnStart === true
  let lastConversation: string | null = null
  let lastTenant: string | null | undefined = undefined
  let pendingSwitchNotice: string | null = null
  const offline = () => app.notice(t().notConnected, 'error')
  const send = (frame: ClientFrame) => { if (!link.send(frame)) offline() }

  function resume(query: string, tenant: string | undefined): void {
    const clean = query.trim()
    if (clean === '' || clean.length > 80 || /[\x00-\x1f\x7f-\x9f]/.test(clean)) {
      app.notice(t().resumeUsage, 'error')
      return
    }
    // Defer clearing the screen until the gateway confirms the new conversation on `ready`,
    // so a refused switch (`rolledBack`) never destroys an active turn's UI.
    pendingSwitchNotice = null
    link.switchTo(clean, tenant, true)
    // Asked for on ready: sent now it would reach the old conversation, and a refusal would show it twice.
    wantHistory = true
  }

  return {
    intercept(text) {
      // Direct skill invocation: `/s:<slug> [request]` or `/skill <slug> [request]` (multiline requests allowed).
      const trimmedInput = text.trim()
      const shortSkill = /^\/s:(\S*)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?$/i.exec(trimmedInput)
      const longSkill = shortSkill === null
        ? /^\/skill(?:(?:[ \t]+(\S+)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?)|\r?\n[\s\S]*)?$/i.exec(trimmedInput)
        : null
      if (shortSkill !== null || longSkill !== null) {
        const rawSlug = ((shortSkill !== null ? shortSkill[1] : longSkill![1]) ?? '').trim().toLowerCase()
        const rawArgs = (shortSkill !== null ? (shortSkill[2] ?? shortSkill[3] ?? '') : (longSkill![2] ?? longSkill![3] ?? '')).trim()
        if (rawSlug === '') {
          app.notice(t().skillUsage, 'error')
          return true
        }
        if (!isValidSkillSlug(rawSlug)) {
          app.notice(t().unknownSkill(rawSlug.slice(0, 48)), 'error')
          return true
        }
        if (app.status.workspace === '') {
          app.notice(t().notConnected, 'error')
          app.editor.set(text)
          app.terminal.requestRender(true)
          return true
        }
        const skill = findSkill(app.status.workspace, rawSlug, { includeGlobal: link.tenant === undefined })
        if (skill === null) {
          app.notice(t().unknownSkill(rawSlug), 'error')
          return true
        }
        const built = buildSkillPrompt(skill, rawArgs)
        if ('error' in built) {
          app.notice(built.error, 'error')
          return true
        }
        const firstLineArg = rawArgs.split(/\r?\n/, 1)[0].trim()
        const display = firstLineArg !== ''
          ? `/s:${skill.slug} ${firstLineArg}${rawArgs.includes('\n') ? ' …' : ''}`
          : `/s:${skill.slug}`
        if (!app.sendAs(display, built.prompt)) {
          app.editor.set(text)
          app.terminal.requestRender(true)
        }
        return true
      }
      // Custom workspace slash prompts: `/p:<slug> [args]`
      const customMatch = /^\/p:([a-z0-9][a-z0-9_-]{0,47})(?:\s+(.*))?$/is.exec(text.trim())
      if (customMatch !== null) {
        const slug = customMatch[1].toLowerCase()
        const rawArgs = (customMatch[2] ?? '').trim()
        if (app.status.workspace === '') {
          app.notice(t().notConnected, 'error')
          app.editor.set(text)
          app.terminal.requestRender(true)
          return true
        }
        const found = loadCustomPrompts(app.status.workspace, { fresh: true }).find((p) => p.name === slug)
        if (found === undefined) {
          app.notice(t().unknownCustomPrompt(slug), 'error')
          return true
        }
        const expanded = expandPromptTemplate(found.body, rawArgs)
        const display = rawArgs !== '' ? `/p:${slug} ${rawArgs}` : `/p:${slug}`
        if (!app.sendAs(display, expanded)) {
          app.editor.set(text)
          app.terminal.requestRender(true)
        }
        return true
      }
      const command = parseCommand(text)
      if (command === null) return false
      const { name, args } = command
      switch (name) {
        case 'new':
          wantHistory = false
          pendingSwitchNotice = `${t().newConversation}${link.tenant !== undefined ? ` · tenant ${link.tenant}` : ''}`
          link.switchTo(null, link.tenant)
          break
        case 'tenant':
          // A conversation's workspace is fixed when it starts (a session resumes in the directory it
          // was created in), so changing tenant means a new conversation there.
          wantHistory = false
          pendingSwitchNotice = args === '' ? `${t().newConversation} · ${t().defaultWorkspace}` : `${t().newConversation} · tenant ${args}`
          link.switchTo(null, args === '' ? undefined : args)
          break
        case 'sessions':
          sessionFilter = args
          if (!link.send({ type: 'sessions', ...(args !== '' ? { query: args } : {}) })) { sessionFilter = ''; offline() }
          break
        case 'resume': {
          if (args === '') {
            sessionFilter = ''
            if (!link.send({ type: 'sessions' })) offline()
            break
          }
          // List indices are 1..50; leave 4+ digit numeric strings for server-side UUID-prefix resolution.
          if (/^\d{1,3}$/.test(args)) {
            if (listed.length === 0) { app.notice(t().resumeListFirst, 'error'); break }
            const n = Number(args)
            if (!Number.isInteger(n) || n < 1 || n > listed.length) {
              app.notice(t().resumeOutOfRange(n, listed.length), 'error')
              break
            }
            const item = listed[n - 1]
            resume(item.conversation, item.tenant ?? undefined)
            break
          }
          const exact = listed.find((i) => i.conversation === args)
          resume(exact?.conversation ?? args, exact?.tenant ?? undefined)
          break
        }
        case 'rename':
          if (args === '') { app.notice(t().renameUsage, 'error'); break }
          if (!link.send({ type: 'rename', title: args })) { offline(); app.editor.set(text); app.terminal.requestRender(true) }
          break
        case 'pin': {
          const val = args.toLowerCase()
          if (val === '') { send({ type: 'pin' }); break }
          if (val === 'on' || val === 'true') { send({ type: 'pin', pinned: true }); break }
          if (val === 'off' || val === 'false') { send({ type: 'pin', pinned: false }); break }
          app.notice(t().pinUsage, 'error')
          break
        }
        case 'model': {
          // /model lists; /model <n|provider/model> [effort] switches this conversation; /model default goes back.
          if (args === '') { if (!link.send({ type: 'models' })) offline(); break }
          const [which, effort] = args.split(/\s+/, 2)
          if (which === 'default') { if (!link.send({ type: 'model', provider: null })) offline(); break }
          const n = Number(which)
          let choice: { provider: string; model: string } | null = null
          if (Number.isInteger(n)) {
            if (models.length === 0) { app.notice(t().modelListFirst, 'error'); break }
            const item = n >= 1 && n <= models.length ? models[n - 1] : undefined
            if (item === undefined) { app.notice(t().modelUsage, 'error'); break }
            choice = { provider: item.provider, model: item.id }
          } else {
            // provider/model: a model id may hold a slash of its own (deepseek/deepseek-v4.1-…), a provider does not.
            const slash = which.indexOf('/')
            if (slash <= 0 || slash === which.length - 1) { app.notice(t().modelUsage, 'error'); break }
            choice = { provider: which.slice(0, slash), model: which.slice(slash + 1) }
          }
          if (!link.send({ type: 'model', ...choice, effort: effort ?? null })) offline()
          break
        }
        case 'interview':
          if (args === '') { app.notice(t().interviewUsage, 'error'); break }
          if (app.sendAs(`${t().interview}: ${args}`, interviewPrompt(args))) {
            app.startInterview(args)
          } else {
            app.editor.set(text)
            app.terminal.requestRender(true)
          }
          break
        case 'prompts': {
          if (app.status.workspace === '') { app.notice(t().notConnected, 'error'); break }
          const items = loadCustomPrompts(app.status.workspace, { fresh: true })
          if (items.length === 0) { app.notice(t().noCustomPrompts, 'info'); break }
          app.openPicker({
            title: t().pickPrompt,
            modal: true,
            rows: items.map((p) => ({
              label: `/p:${p.name}${p.usage ? ` ${p.usage}` : ''}`,
              detail: p.hint,
            })),
            onPick: (i) => {
              const p = items[i]
              if (p === undefined) return
              if (p.usage !== undefined) {
                if (app.editor.text !== '') app.editor.recordUndo(app.editor.text)
                app.editor.set(`/p:${p.name} `)
                app.terminal.requestRender(true)
              } else {
                app.sendAs(`/p:${p.name}`, p.body)
              }
            },
          })
          break
        }
        case 'skills': {
          if (app.status.workspace === '') { app.notice(t().notConnected, 'error'); break }
          const newMatch = /^new(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/i.exec(args)
          if (newMatch !== null) {
            const slug = (newMatch[1] ?? '').trim()
            if (slug === '') { app.notice(t().skillNewUsage, 'error'); break }
            const created = createSkillScaffold(app.status.workspace, slug, (newMatch[2] ?? '').trim())
            if ('error' in created) app.notice(created.error, 'error')
            else app.notice(t().skillCreated(created.slug, created.relPath), 'ok')
            break
          }
          const showMatch = /^show(?:\s+(.*))?$/i.exec(args)
          if (showMatch !== null) {
            const slug = (showMatch[1] ?? '').trim()
            if (slug === '' || /\s/.test(slug)) { app.notice(t().skillShowUsage, 'error'); break }
            const skill = findSkill(app.status.workspace, slug, { includeGlobal: link.tenant === undefined })
            if (skill === null) { app.notice(t().unknownSkill(slug), 'error'); break }
            const detail = formatSkillDetail(skill, { markdown: false })
            if ('error' in detail) app.notice(detail.error, 'error')
            else app.card(`skill · /s:${skill.slug}`, detail.text, 'info')
            break
          }
          const editMatch = /^edit(?:\s+(.*))?$/i.exec(args)
          if (editMatch !== null) {
            const slug = (editMatch[1] ?? '').trim()
            if (slug === '' || /\s/.test(slug)) { app.notice(t().skillEditUsage, 'error'); break }
            if (!isValidSkillSlug(slug)) { app.notice(t().unknownSkill(slug), 'error'); break }
            const skill = findSkill(app.status.workspace, slug, { includeGlobal: link.tenant === undefined })
            if (skill === null) { app.notice(t().unknownSkill(slug), 'error'); break }
            if (skill.source !== 'workspace') { app.notice(t().skillEditGlobalRefused(skill.slug), 'error'); break }
            const rel = relative(app.status.workspace, skill.path).replace(/\\/g, '/')
            if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
              app.notice(t().editorFailed(`refusing path outside workspace`), 'error')
              break
            }
            app.openWorkspaceFile(rel, '', false)
            clearSkillsCache()
            break
          }
          const items = discoverSkills(app.status.workspace, { includeGlobal: link.tenant === undefined, fresh: true })
          if (items.length === 0) { app.notice(t().noSkills, 'info'); break }
          app.openPicker({
            title: t().pickSkill,
            modal: true,
            ...(args !== '' ? { initialQuery: args } : {}),
            rows: items.map((s) => ({
              label: `/s:${s.slug}`,
              detail: `${s.source === 'global' ? '[global] ' : ''}${s.inputHint !== undefined ? '[input] ' : ''}${s.description}`,
              ...(s.triggers !== undefined && s.triggers.length > 0 ? { keywords: s.triggers.join(' ') } : {}),
            })),
            onPick: (i) => {
              const s = items[i]
              if (s === undefined) return
              // Input-taking skills (e.g. meeting-notes, deep-research) prefill `/s:<slug> ` so you
              // can paste notes or type your topic and press Enter; zero-arg skills run on one click.
              if (s.inputHint !== undefined) {
                if (app.editor.text !== '') app.editor.recordUndo(app.editor.text)
                app.editor.set(`/s:${s.slug} `)
                app.notice(t().skillPrefillHint(s.slug, s.inputHint), 'info')
                app.terminal.requestRender(true)
                return
              }
              const built = buildSkillPrompt(s, '')
              if ('error' in built) {
                app.notice(built.error, 'error')
              } else if (!app.sendAs(`/s:${s.slug}`, built.prompt)) {
                app.editor.set(`/s:${s.slug}`)
                app.terminal.requestRender(true)
              }
            },
          })
          break
        }
        case 'memory': {
          const parts = args.toLowerCase().split(/\s+/).filter(Boolean)
          if (parts[0] === 'compact') {
            send({ type: 'memory', action: 'compact' })
          } else if (parts[0] === 'dream') {
            send({ type: 'memory', action: 'dream' })
          } else if (parts[0] === 'log' || parts[0] === 'history') {
            send({ type: 'memory', action: 'log' })
          } else if (parts[0] === 'edit') {
            const targetMap: Record<string, [string, string]> = {
              memory: ['MEMORY.md', '# Memory'],
              soul: ['SOUL.md', '# Soul'],
              user: ['USER.md', '# User'],
              agents: ['AGENTS.md', '# Agents'],
            }
            const key = parts[1] ?? 'memory'
            const entry = parts.length <= 2 && Object.hasOwn(targetMap, key) ? targetMap[key] : undefined
            if (entry === undefined) {
              app.notice(t().memoryEditUsage, 'error')
            } else if (app.openWorkspaceFile(entry[0], entry[1])) {
              send({ type: 'memory' })
            }
          } else {
            send({ type: 'memory' })
          }
          break
        }
        case 'remember':
          if (args.length < 2) { app.notice(t().rememberUsage, 'error'); break }
          if (!link.send({ type: 'remember', fact: args })) { offline(); app.editor.set(text); app.terminal.requestRender(true) }
          break
        case 'recall':
          if (args === '') { app.notice(t().recallUsage, 'error'); break }
          if (!link.send({ type: 'recall', query: args })) { offline(); app.editor.set(text); app.terminal.requestRender(true) }
          break
        case 'forget':
          if (args.length < 2) { app.notice(t().forgetUsage, 'error'); break }
          if (!link.send({ type: 'forget', query: args })) { offline(); app.editor.set(text); app.terminal.requestRender(true) }
          break
        case 'watches':
          send({ type: 'watches' })
          break
        case 'status':
          send({ type: 'status' })
          break
        case 'stats':
          send({ type: 'stats' })
          break
        case 'export': {
          const leadHtml = /^--html(?:=(.+)|\s+(.*))?$/is.exec(args)
          const trailHtml = leadHtml === null ? /^(.*?)\s+--html$/is.exec(args) : null
          const isHtml = leadHtml !== null || trailHtml !== null
          const targetArg = leadHtml !== null
            ? (leadHtml[1] ?? leadHtml[2] ?? '').trim()
            : trailHtml !== null
              ? trailHtml[1].trim()
              : args
          if (!isHtml && /^--/.test(targetArg)) {
            app.notice(t().exportFailed(`unknown flag ${targetArg.split(/\s+/)[0]} (use /export [--html] [file])`), 'error')
            break
          }
          const exported = isHtml
            ? exportTranscriptHtml(app.exportMarkdown(), app.status.workspace, link.conversation ?? app.status.session, targetArg)
            : exportTranscriptMarkdown(app.exportMarkdown(), app.status.workspace, link.conversation ?? app.status.session, targetArg)
          if ('error' in exported) app.notice(t().exportFailed(exported.error), 'error')
          else app.notice(t().exportedTo(exported.path, exported.lines), 'ok')
          break
        }
        case 'attach': {
          if (args === '') { app.notice(t().attachUsage, 'error'); break }
          // Support quoted path ("my image.png" caption) or unquoted first token (img.png caption).
          const qm = /^"([^"]+)"(?:\s+(.*))?$/s.exec(args) ?? /^'([^']+)'(?:\s+(.*))?$/s.exec(args) ?? /^(\S+)(?:\s+(.*))?$/s.exec(args)
          const rawPath = qm?.[1] ?? args
          const caption = (qm?.[2] ?? '').trim()
          const loaded = loadLocalImageAttachment(rawPath, app.status.workspace)
          if ('error' in loaded) { app.notice(t().attachFailed(loaded.error), 'error'); break }
          const textToSend = caption !== '' ? caption : `(attached image: ${loaded.attachment.name})`
          if (!app.sendAs(`[image: ${loaded.attachment.name}] ${caption}`.trim(), textToSend, [loaded.attachment])) {
            app.editor.set(text)
            app.terminal.requestRender(true)
          }
          break
        }
        case 'edit':
          app.openExternalEditor()
          break
        case 'theme': {
          const wanted = args.trim().toLowerCase()
          if (wanted === '') {
            const active = currentTheme()
            app.openPicker({
              title: t().pickTheme,
              modal: true,
              rows: THEME_LIST.map((item) => ({
                label: item.label,
                detail: item.description,
                current: item.id === active,
              })),
              onPick: (i) => {
                const chosen = THEME_LIST[i]
                if (chosen !== undefined) app.setTheme(chosen.id)
              },
            })
            break
          }
          if (!isThemeName(wanted)) {
            app.notice(t().unknownTheme(args, THEME_NAMES.join(', ')), 'error')
            break
          }
          app.setTheme(wanted)
          break
        }
        case 'compact':
          app.toggleCompact()
          break
        case 'bell': {
          const v = args.toLowerCase()
          if (v !== '' && v !== 'on' && v !== 'off') { app.notice(t().bellUsage, 'error'); break }
          app.toggleBell(v === 'on' ? true : v === 'off' ? false : undefined)
          break
        }
        case 'copy': {
          const parts = args.toLowerCase().split(/\s+/).filter(Boolean)
          if (parts[0] === 'code') {
            if (parts.length > 2 || (parts[1] !== undefined && !/^[1-9]\d*$/.test(parts[1]))) {
              app.notice(t().copyCodeUsage, 'error')
              break
            }
            const idx = parts[1] !== undefined ? Number(parts[1]) : undefined
            app.copyLastCode(idx)
          } else {
            app.copyLastAnswer()
          }
          break
        }
        case 'usage':
          if (!link.send({ type: 'usage' })) offline()
          break
        case 'clear':
          app.clear(true)
          break
        case 'help':
          app.card('help', help(Math.max(24, Math.min(app.columns - 2, 92) - 4)), 'info')
          break
        case 'quit':
        case 'exit':
          app.stop(0)
          break
      }
      return true
    },
    listed(items) {
      listed = items
      const initialQuery = sessionFilter
      sessionFilter = ''
      if (items.length === 0) { app.notice(t().noSessions, 'info'); return }
      app.openPicker({
        title: t().pickSession,
        modal: true,
        ...(initialQuery !== '' ? { initialQuery } : {}),
        rows: items.map((item) => {
          const base = item.title === '' ? t().untitled : item.title
          return {
            label: item.pinned ? `★ ${base}` : base,
            detail: t().sessionDetail(ago(item.lastAt, now()), t().turns(item.turns), item.tenant, item.conversation),
            current: item.conversation === link.conversation,
          }
        }),
        onPick: (i) => { const item = items[i]; if (item !== undefined) resume(item.conversation, item.tenant ?? undefined) },
      })
    },
    models(items, current) {
      models = items
      app.setStatus({ model: current.model, effort: current.effort })
      modelPicker = {
        title: t().pickModel,
        modal: true,
        rows: [
          ...items.map((item) => {
            const on = item.provider === current.provider && item.id === current.model
            return {
              label: `${item.provider}/${item.id}`,
              ...(item.name !== item.id ? { detail: item.name } : {}),
              ...(on ? { current: true, efforts: current.efforts, effort: current.effort } : item.efforts !== undefined ? { efforts: item.efforts } : {}),
            }
          }),
          { label: t().modelDefault.label, detail: t().modelDefault.detail },
        ],
        onPick: (i, effort) => {
          const item = items[i]
          send(item === undefined ? { type: 'model', provider: null } : { type: 'model', provider: item.provider, model: item.id, effort })
        },
      }
      app.openPicker(modelPicker)
    },
    modelChanged() {
      // What it shows is no longer so; ↵ on it would send the old effort and undo the change.
      if (modelPicker !== null) app.closePicker(modelPicker)
    },
    stepEffort() {
      send({ type: 'effort', step: 1 })
    },
    ready(frame) {
      sessionFilter = ''
      const conv = frame?.conversation ?? link.conversation
      const changed = lastConversation !== null && conv !== null && conv !== lastConversation
      if (changed) app.clear(false)
      if (pendingSwitchNotice !== null) {
        app.notice(pendingSwitchNotice, 'info')
        pendingSwitchNotice = null
      }
      const tenant = frame?.tenant ?? null
      if (tenant !== null && (conv !== lastConversation || tenant !== lastTenant)) {
        app.notice(t().tenantTalking(tenant), 'info')
      }
      // Only fetch history on initial connect (`lastConversation === null`) or when switching to a
      // different conversation; re-selecting the current one must not stack duplicate history blocks.
      const needHistory = wantHistory && (lastConversation === null || changed)
      if (wantHistory && !needHistory) wantHistory = false
      if (conv !== null) lastConversation = conv
      lastTenant = tenant
      if (needHistory && link.send({ type: 'history' })) wantHistory = false
    },
    rolledBack(message) {
      sessionFilter = ''
      pendingSwitchNotice = null
      wantHistory = false
      app.notice(t().couldNotSwitch(message), 'error')
    },
  }
}
