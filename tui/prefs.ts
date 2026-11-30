/**
 * Persisted TUI visual preferences (`~/.dsh/tui-prefs.json`): theme preset and compact density mode.
 *
 * Kept tiny and atomic so preferences survive across `dsh` sessions without ever blocking startup
 * or crashing on an unreadable file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isThemeName, type ThemeName } from './render/style.js'

export interface TuiPrefs {
  theme?: ThemeName
  compact?: boolean
}

export function prefsFile(env: Record<string, string | undefined> = process.env): string {
  const configured = env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh')
  const home = configured === '~' ? homedir() : configured.startsWith('~/') || configured.startsWith('~\\') ? join(homedir(), configured.slice(2)) : configured
  return join(home, 'tui-prefs.json')
}

export function loadTuiPrefs(file: string, env: Record<string, string | undefined> = process.env): TuiPrefs {
  const out: TuiPrefs = {}
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof raw?.theme === 'string' && isThemeName(raw.theme)) out.theme = raw.theme
      if (typeof raw?.compact === 'boolean') out.compact = raw.compact
    } catch { /* unreadable prefs file starts from defaults */ }
  }
  const envTheme = (env.DEEPBOT_TUI_THEME ?? '').trim().toLowerCase()
  if (envTheme !== '' && isThemeName(envTheme)) out.theme = envTheme
  return out
}

export function saveTuiPrefs(file: string, prefs: TuiPrefs): void {
  try {
    const dir = dirname(file)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    writeFileSync(tmp, `${JSON.stringify(prefs, null, 2)}\n`, { mode: 0o600 })
    try {
      renameSync(tmp, file)
    } catch (e) {
      try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
      throw e
    }
  } catch { /* best effort preference persistence */ }
}
