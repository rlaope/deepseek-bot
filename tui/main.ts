#!/usr/bin/env node
/**
 * dsh: the bot in a terminal.
 *
 *   dsh [--name <gateway>] [--socket <path>] [--tenant <name>] [--resume <conversation>]
 *   dsh gateway <command>  connect a messenger and run the service (service/gateway.ts)
 *   dsh <anything else>   handed to the DeepSeek Harness CLI, whose name this shares
 *
 * Connects to a running gateway whose deepbot row serves `platform: 'local'` (alone or in a list
 * with Slack). The conversation, its memory and its session live in that gateway; this process is
 * only the screen, so quitting loses nothing and `--resume` picks the conversation up again.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { App } from './app.js'
import { Connection, discover, lookup, tooLarge } from './client.js'
import { bind, commandInfo, createCommands, harnessCli, parseArgs, resumeHint, route, usage, type Commands } from './cli.js'
import type { ClientFrame } from './protocol.js'
import { t } from './strings.js'
import { fileFinder, gitBranch } from './files.js'
import { appendHistory, draftsFile, historyFile, loadDraft, loadHistory, saveDraft } from './history.js'
import { loadTuiPrefs, prefsFile, saveTuiPrefs } from './prefs.js'
import { parseEditorCommand } from './transcript-tools.js'
import { processIO, restoreOnExit } from './render/terminal.js'
import { gateway, processIO as gatewayIO } from '../service/gateway.js'
import { update, processIO as updateIO } from '../service/update.js'

/** `dsh <harness arguments>`: run the harness CLI with them, and leave with its status. */
function forward(argv: string[]): never {
  const bin = process.env.DSH_BIN || harnessCli()
  if (!existsSync(bin)) { process.stderr.write(t().noHarness(bin)); process.exit(127) }
  // A DSH_BIN that is this command would call itself forever.
  if (realpathSync(bin) === realpathSync(process.argv[1])) { process.stderr.write(t().selfHarness); process.exit(127) }
  // A script entry (Windows' npm install, where the .cmd shim needs a shell) runs under this node, no shell.
  const run = /\.[cm]?js$/i.test(bin) ? spawnSync(process.execPath, [bin, ...argv], { stdio: 'inherit' }) : spawnSync(bin, argv, { stdio: 'inherit' })
  if (run.error) { process.stderr.write(`dsh: ${run.error.message}\n`); process.exit(127) }
  process.exit(run.signal ? 128 + (constants.signals[run.signal] ?? 0) : (run.status ?? 1))
}

/** This checkout's version, from its package.json two levels above the build (dist/tui/main.js); none if unreadable. */
function ownVersion(): string {
  try { return String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '') } catch { return '' }
}

function main(): void {
  const argv = process.argv.slice(2)
  const where = route(argv)
  if (where === 'harness') forward(argv)
  if (where === 'update') process.exit(update(argv.slice(1), updateIO()))
  if (where === 'gateway') {
    gateway(argv.slice(1), gatewayIO()).then(
      (code) => process.exit(code),
      (e) => { process.stderr.write(`dsh gateway: ${(e as Error)?.message ?? e}\n`); process.exit(1) },
    )
    return
  }
  const parsed = parseArgs(argv)
  if ('error' in parsed) { process.stderr.write(`${parsed.error}\n\n${usage()}`); process.exit(2) }
  if (parsed.help) { process.stdout.write(usage()); return }
  if (!process.stdin.isTTY || !process.stdout.isTTY) { process.stderr.write(t().needsTty); process.exit(2) }

  let socketPath: string | (() => string | null) | undefined = parsed.socket
  if (socketPath === undefined) {
    const found = discover(parsed.name)
    if ('error' in found) { process.stderr.write(`dsh: ${found.error}\n`); process.exit(2) }
    socketPath = lookup(found.name, found.socket)
  }

  let connection: Connection | null = null
  let commands: Commands | null = null
  const findFiles = fileFinder()
  const history = historyFile(process.env)
  const drafts = draftsFile(process.env)
  const prefsPath = prefsFile(process.env)
  const initialPrefs = loadTuiPrefs(prefsPath, process.env)
  const app = new App({
    version: ownVersion(),
    initialTheme: initialPrefs.theme,
    initialCompact: initialPrefs.compact,
    initialBell: initialPrefs.bell,
    onPrefsChange: (next) => saveTuiPrefs(prefsPath, next),
    intercept: (text) => commands?.intercept(text) ?? false,
    commands: () => commandInfo(app.status.workspace, { includeGlobal: connection?.tenant === undefined }),
    files: (query) => findFiles(app.status.workspace, query),
    remember: (text) => appendHistory(history, text),
    loadDraft: (session) => loadDraft(drafts, session),
    saveDraft: (session, text) => saveDraft(drafts, session, text),
    openEditor: (initial) => {
      const cmdRaw = (process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi')).trim()
      const parts = parseEditorCommand(cmdRaw)
      if (parts.length === 0) return { error: 'no $VISUAL or $EDITOR configured' }
      const editDir = mkdtempSync(join(tmpdir(), 'dsh-edit-'))
      const tmp = join(editDir, 'prompt.md')
      try {
        writeFileSync(tmp, initial, { flag: 'wx', mode: 0o600 })
        app.terminal.restore()
        const run = spawnSync(parts[0], [...parts.slice(1), tmp], { stdio: 'inherit' })
        app.terminal.invalidate()
        app.terminal.start()
        if (run.error) return { error: run.error.message }
        if (run.signal) return { error: `${parts[0]} terminated by ${run.signal}` }
        if (run.status !== null && run.status !== 0) return { error: `${parts[0]} exited with status ${run.status}` }
        return readFileSync(tmp, 'utf8').replace(/\r\n?/g, '\n').replace(/\n$/, '')
      } catch (e: any) {
        app.terminal.invalidate()
        app.terminal.start()
        return { error: String(e?.message ?? e) }
      } finally {
        try { rmSync(editDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    },
    openFile: (filePath) => {
      const cmdRaw = (process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi')).trim()
      const parts = parseEditorCommand(cmdRaw)
      if (parts.length === 0) return { error: 'no $VISUAL or $EDITOR configured' }
      try {
        app.terminal.restore()
        const run = spawnSync(parts[0], [...parts.slice(1), filePath], { stdio: 'inherit' })
        app.terminal.invalidate()
        app.terminal.start()
        if (run.error) return { error: run.error.message }
        if (run.signal) return { error: `${parts[0]} terminated by ${run.signal}` }
        if (run.status !== null && run.status !== 0) return { error: `${parts[0]} exited with status ${run.status}` }
        return { ok: true }
      } catch (e: any) {
        app.terminal.invalidate()
        app.terminal.start()
        return { error: String(e?.message ?? e) }
      }
    },
    stepEffort: () => commands?.stepEffort(),
    branchOf: gitBranch,
    // ctrl+z: stopped as a shell stops a job, and drawn again when it continues. The whole process group, as vim
    // does, so a wrapper it runs under (pnpm exec, npx) stops too and the shell gets its prompt back. No job
    // control on Windows.
    // When dsh leads its own session (tmux new-window dsh, ssh -t host dsh) its group is orphaned and the stop is
    // discarded: kill returns at once. A stop of this process happens before kill returns, so one that came back in
    // under 50 ms did not happen.
    suspend: process.platform === 'win32' ? undefined : (resumed) => {
      process.once('SIGCONT', resumed)
      const at = Date.now()
      process.kill(0, 'SIGTSTP')
      if (Date.now() - at >= 50) return true
      process.off('SIGCONT', resumed)
      return false
    },
    io: processIO(process.stdin, process.stdout),
    env: process.env,
    platform: process.platform,
    backend: {
      send(text, id, attachments) {
        const frame: ClientFrame = {
          type: 'message',
          text,
          ...(id !== undefined ? { id } : {}),
          ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
        }
        const sent = connection?.send(frame) === true
        if (!sent) app.notice(tooLarge(frame) ?? t().notSent, 'error')
        return sent
      },
      cancel() { connection?.send({ type: 'cancel' }) },
      withdraw(ids) { return connection?.send({ type: 'withdraw', ids }) === true },
      action(id) {
        const sent = connection?.send({ type: 'action', id }) === true
        if (!sent) app.notice(t().notSent, 'error')
        return sent
      },
      view(kind, id, owner) { connection?.send({ type: 'view', kind, ...(id !== undefined ? { id } : {}), ...(owner !== undefined ? { owner } : {}) }) },
      agentSend(id, text) {
        const frame: ClientFrame = { type: 'agent.send', id, text }
        const sent = connection?.send(frame) === true
        if (!sent) app.notice(tooLarge(frame) ?? t().notSent, 'error')
        return sent
      },
      agentInterrupt(id) { connection?.send({ type: 'agent.interrupt', id }) },
      jobKill(id, owner) { connection?.send({ type: 'job.kill', id, owner }) },
      // Too large or disconnected: return false so the question stays open rather than logging an unsent answer.
      answer(id, answers) {
        const frame: ClientFrame = { type: 'answer', id, answers }
        if (connection?.send(frame) === true) return true
        const big = tooLarge(frame)
        app.notice(big ?? t().answerNotSent, 'error')
        return false
      },
    },
    onExit(code) {
      connection?.close()
      const resume = connection?.hasBeenReady && app.hasConversationActivity ? connection.conversation : null
      if (resume) process.stdout.write(resumeHint(resume, connection?.title || undefined))
      process.exit(code)
    },
  })
  connection = new Connection({
    socketPath,
    conversation: parsed.resume,
    tenant: parsed.tenant,
    resume: parsed.resume !== undefined,
    onFrame: (frame) => bind(app, frame, commands ?? undefined),
    onRollback: (message) => commands?.rolledBack(message),
    onState: (state, detail) => {
      if (state === 'connecting') app.setStatus({ connected: false, link: detail === undefined ? t().connecting : `${t().connecting} · ${detail}` })
      else if (state === 'disconnected') app.setStatus({ connected: false, link: t().disconnected(detail) })
    },
  })
  commands = createCommands(app, connection, { resumeOnStart: parsed.resume !== undefined })
  app.editor.load(loadHistory(history))
  restoreOnExit(app.terminal)
  app.start()
  connection.start()
}

main()
