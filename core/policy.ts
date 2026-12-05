/**
 * Tool execution policies: read confinement, `.env` write refusal, fetch bounds,
 * `askTools` argument inspection, and destructive command pattern matching.
 *
 * Pure helpers separated from `index.ts` so every security boundary is inspectable and testable in isolation.
 */
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isIP } from 'node:net'
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { addressKind, isMetadataHost, requestHost } from '../netPolicy.js'

/**
 * The user's credential files and directories, under the home: refused to the file tools here and to the agent's
 * commands by the sandbox runner, whose own list (`credential_files`) is checked against this one by the core suite.
 */
export const CREDENTIAL_FILES = [
  '.ssh', '.aws', '.gnupg', 'Library/Keychains', '.config/gh', '.config/gcloud', '.azure', '.kube', '.netrc', '.git-credentials',
  '.npmrc', '.yarnrc.yml', '.pypirc', '.docker/config.json', '.cargo/credentials.toml', '.cargo/credentials', '.gem/credentials',
  '.bundle/config', '.config/composer/auth.json', '.composer/auth.json', '.m2/settings.xml', '.m2/settings-security.xml',
  '.gradle/gradle.properties', '.pgpass', '.my.cnf', '.s3cfg', '.vault-token', '.terraformrc', '.terraform.d/credentials.tfrc.json',
  '.pulumi/credentials.json', '.oci', '.fly/config.yml', '.config/doctl/config.yaml', '.config/glab-cli', '.config/op',
  '.config/rclone/rclone.conf', '.config/sops/age/keys.txt', '.config/configstore/firebase-tools.json',
  'Library/Application Support/com.vercel.cli/auth.json', 'Library/Preferences/.wrangler/config/default.toml',
  '.cache/huggingface/token', '.cache/huggingface/stored_tokens', '.huggingface/token',
  '.codex/auth.json', '.claude/.credentials.json', '.local/share/opencode/auth.json', '.gemini/oauth_creds.json',
  '.config/github-copilot',
]

/**
 * An allowlist entry as a host, in the form `requestHost` gives, or null when it is not a bare host.
 */
export function allowlistHost(entry: unknown): string | null {
  const bare = String(entry).trim().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '')
  if (bare === '' || /[/\\@?#*\s]/.test(bare) || bare.startsWith('.')) return null
  try {
    return requestHost(new URL(bare.includes(':') ? `http://[${bare}]/` : `http://${bare}/`).hostname)
  } catch {
    return null
  }
}

/** A path's real name, in the letters the volume stores it in; the path as given when it does not exist. */
export function trueName(path: string): string {
  try { return realpathSync.native(path) } catch { return path }
}

/** Where a write to `target` lands on POSIX, following symlinks step by step as the kernel walks it. */
export function landsOn(target: string, base: string): string | null {
  const names = (p: string) => p.slice(parse(p).root.length).split(sep === '\\' ? /[\\/]/ : '/').filter((name) => name !== '')
  let current = parse(target).root || base
  let rest = names(target)
  let links = 0
  while (rest.length > 0) {
    const name = rest.shift() as string
    if (name === '.') continue
    if (name === '..') { current = dirname(current); continue }
    const next = join(current, name)
    let link: string | null = null
    try { if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next) } catch { /* not there yet */ }
    if (link === null) { current = next; continue }
    if (++links > 40) return null
    rest = [...names(link), ...rest]
    if (parse(link).root !== '') current = parse(link).root
  }
  return current
}

/** Where a write to `target` lands on Windows (NTFS `..` normalization, ADS streams, 8.3 short names). */
export function landsOnWindows(target: string, base: string): string | null {
  let path = resolve(base, target)
  let links = 0
  for (;;) {
    const root = parse(path).root
    const names = path.slice(root.length).split(/[\\/]/).map((name) => name.split(':')[0]).filter((name) => name !== '')
    let current = root
    let i = 0
    for (; i < names.length; i++) {
      const next = join(current, names[i])
      let link: string | null = null
      try { if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next) } catch { /* not there yet */ }
      if (link === null) { current = next; continue }
      if (++links > 40) return null
      path = resolve(current, link, ...names.slice(i + 1))
      break
    }
    if (i === names.length) return trueName(current)
  }
}

/** Compute readable roots synchronously for file-tool confinement. */
export function readRootsFor(cfg: Record<string, any>, resolvedCwd: string | null): string[] {
  if (Array.isArray(cfg.readScopeRoots) && cfg.readScopeRoots.length > 0) return cfg.readScopeRoots
  if (resolvedCwd === null) return []
  const roots = [resolvedCwd]
  if (cfg.readScopeAllowTemp === true) roots.push(tmpdir(), '/tmp', '/private/tmp', '/var/folders')
  for (const extra of [
    join(process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh'), 'dsh-runtimes'),
    '/Applications/DeepSeek Harness.app/Contents/Resources',
  ]) {
    if (existsSync(extra)) roots.push(extra)
  }
  return roots
}

/** Fold path casing on case-insensitive volumes (macOS/Windows). */
const foldPath = (p: string): string => (process.platform === 'linux' ? p : p.toLowerCase())

/** Resolve a path's real location even when the target does not exist yet by resolving its closest existing ancestor. */
function resolveRealPath(path: string): { real: string; exists: boolean } {
  const lexical = resolve(path)
  try {
    return { real: realpathSync.native(lexical), exists: true }
  } catch {
    // Walk up until we find an existing ancestor so symlinked parent directories cannot escape containment.
    const tail: string[] = []
    let cur = lexical
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) return { real: lexical, exists: false }
      tail.unshift(basename(cur))
      cur = parent
      try {
        const realAncestor = realpathSync.native(cur)
        return { real: join(realAncestor, ...tail), exists: false }
      } catch { /* keep walking up */ }
    }
  }
}

/** Whether `path` lies under at least one root, resolving symlinks (including parent symlinks on non-existent targets) and volume casing. */
export function isInside(path: string, roots: string[]): boolean {
  const { real } = resolveRealPath(path)
  const under = (candidate: string, base: string) => {
    const c = foldPath(candidate)
    const b = foldPath(base)
    return c === b || c.startsWith(b.endsWith(sep) ? b : b + sep)
  }
  const canonicalRoots = roots.map((root) => resolveRealPath(root).real)
  return canonicalRoots.some((base) => under(real, base))
}

/** Whether a path is a credential location or listed in `DEEPBOT_DENY_READ` (or an ancestor of one). */
export function credentialPath(path: string): boolean {
  const fold = (p: string) => (process.platform === 'linux' ? p : p.toLowerCase())
  const named = [resolve(path)]
  try { named.push(realpathSync(path)) } catch { /* not there: as named */ }
  const home = homedir()
  const places = [
    process.env.DSH_HOME || join(home, '.dsh'),
    join(home, '.dsh'),
    ...CREDENTIAL_FILES.map((p) => join(home, ...p.split('/'))),
    ...String(process.env.DEEPBOT_DENY_READ ?? '').split(delimiter).filter((p) => p !== ''),
  ]
  const bases = places.flatMap((place) => {
    const all = [resolve(place)]
    try { all.push(realpathSync(place)) } catch { /* not there */ }
    return all
  }).map(fold)
  return named.some((p) => {
    const at = fold(p)
    const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)
    return bases.some((base) => within(at, base) || within(base, at)) || /^\.env(\..*)?$/i.test(basename(p))
  })
}

/** Format tool arguments for an approval prompt, shortest first; returns null when too long to show whole. */
export function shownArguments(args: unknown): string | null {
  const entries = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? Object.entries(args as Record<string, unknown>)
    : [['arguments', args]]
  const lines = entries
    .map(([k, v]) => [String(k), typeof v === 'string' ? v : (() => { try { return JSON.stringify(v) ?? String(v) } catch { return String(v) } })()] as const)
    .map(([k, v]) => [k, v.replace(/\r?\n/g, ' ⏎ ')] as const)
    .sort((a, b) => a[1].length - b[1].length)
    .map(([k, v]) => `${k}: ${v.length > 200 ? `${v.slice(0, 200)}… (+${v.length - 200} characters)` : v}`)
  const text = lines.join('\n')
  return text.length > 2500 ? null : text
}

export type PolicyDecision = { kind: string; reason: string } | null

export function evaluateEnvFileWrite(
  exec: any,
  resolvedCwd: string | null,
  log: (...parts: unknown[]) => void,
): PolicyDecision {
  const name = exec?.name ?? exec?.toolName
  const editor = name === 'str_replace_editor' && exec?.arguments?.command !== 'view'
  if (name !== 'write' && name !== 'edit' && !editor) return null
  const target = editor ? exec?.arguments?.path : exec?.arguments?.file_path
  if (typeof target !== 'string' || target === '') return null
  const sessionCwd = exec?.agent?.session?.header?.cwd
  const hasSessionCwd = typeof sessionCwd === 'string' && sessionCwd !== ''
  const envName = (file: string) => /^\.env(\..*)?$/i.test(basename(file))
  if (resolvedCwd === null && !hasSessionCwd) {
    if (envName(target)) {
      log(`write to .env denied (workspace not ready yet): ${name} ${target}`)
      return { kind: 'deny', reason: 'workspace confinement is still initializing; try again in a moment.' }
    }
    return null
  }
  const protectedDirs = [
    ...(resolvedCwd !== null ? [resolve(resolvedCwd)] : []),
    ...(hasSessionCwd ? [resolve(sessionCwd)] : []),
  ]
  const base = hasSessionCwd ? resolve(sessionCwd) : protectedDirs[0]
  const path = resolve(base, target)
  const identity = (dir: string) => { try { const s = statSync(dir); return `${s.dev}:${s.ino}` } catch { return null } }
  const dirMatchers = protectedDirs.map((dir) => {
    const id = identity(dir)
    const real = trueName(dir)
    return (candidate: string) => (id !== null ? identity(candidate) === id : trueName(candidate) === real)
  })
  const isProtected = (dir: string) => dirMatchers.some((match) => match(dir))
  const landed = process.platform === 'win32' ? landsOnWindows(target, trueName(base)) : landsOn(target, trueName(base))
  const onProtected = (file: string) => envName(file) && isProtected(dirname(file))
  if (!onProtected(path) && landed !== null && !onProtected(landed)) return null
  log(`write to the home's .env denied: ${name} ${path}`)
  return { kind: 'deny', reason: 'the .env in this directory is read as credentials, so it cannot be written. Ask the user to change credentials themselves.' }
}

export function evaluateReadScope(
  exec: any,
  opts: {
    cfg: Record<string, any>
    resolvedCwd: string | null
    callConversation: (exec: any) => string | undefined
    tenantOf: (key: string | null) => string | null
    log: (...parts: unknown[]) => void
  },
): PolicyDecision {
  const { cfg, resolvedCwd, callConversation, tenantOf, log } = opts
  if (cfg.readScope !== true) return null
  const name = exec?.name ?? exec?.toolName
  if (!Array.isArray(cfg.readScopeTools) || !cfg.readScopeTools.includes(name)) return null
  const args = exec?.arguments ?? {}
  const rawCandidates: string[] = [args.file_path, args.path, args.dir]
    .filter((value: unknown): value is string => typeof value === 'string' && value !== '')
  if (name === 'glob' && typeof args.pattern === 'string' && isAbsolute(args.pattern)) rawCandidates.push(args.pattern)
  if (rawCandidates.length === 0) return null
  // Fail closed while startup cwd resolution is still pending.
  if (resolvedCwd === null) {
    log(`read scope denied (workspace not ready yet): ${name} ${rawCandidates[0]}`)
    return { kind: 'deny', reason: 'workspace confinement is still initializing; try again in a moment.' }
  }
  const sessionCwd = typeof exec?.agent?.session?.header?.cwd === 'string' && exec.agent.session.header.cwd !== ''
    ? resolve(exec.agent.session.header.cwd)
    : null
  const baseCwd = sessionCwd ?? resolvedCwd
  // Resolve relative tool paths against the session's own cwd rather than the gateway's process.cwd().
  const candidates = rawCandidates.map((c) => (isAbsolute(c) ? c : resolve(baseCwd, c)))
  const sessionKey = callConversation(exec) ?? null
  let tenant = tenantOf(sessionKey)
  const tenantBase = typeof cfg.tenantRoot === 'string' && cfg.tenantRoot !== '' ? resolve(cfg.tenantRoot) : join(resolve(resolvedCwd), 'tenants')
  // Delegated subagents have their own child sessionId (absent from state.sessions/liveOrigins).
  // Under tenantIsolation, derive their tenant root from session.header.cwd (or tenantDefault) so a
  // tenant's subagent can never fall back to the shared agent home and read another tenant's files.
  if (sessionKey === null && cfg.tenantIsolation === true) {
    if (sessionCwd !== null && isInside(sessionCwd, [tenantBase])) {
      let realBase = tenantBase
      try { realBase = realpathSync.native(tenantBase) } catch { /* lexical fallback */ }
      let realSess = sessionCwd
      try { realSess = realpathSync.native(sessionCwd) } catch { /* lexical fallback */ }
      const extractSub = (candidate: string, base: string): string | null => {
        const cFold = foldPath(candidate)
        const bFold = foldPath(base)
        const prefix = bFold.endsWith(sep) ? bFold : bFold + sep
        if (!cFold.startsWith(prefix)) return null
        const sub = candidate.slice(prefix.length).split(/[\\/]/)[0]
        return sub && sub !== '.' && sub !== '..' ? sub : null
      }
      tenant = extractSub(realSess, realBase) ?? extractSub(sessionCwd, tenantBase)
    }
    if (tenant === null && typeof cfg.tenantDefault === 'string' && cfg.tenantDefault !== '') {
      tenant = cfg.tenantDefault
    }
  }
  const roots = tenant !== null
    ? [join(tenantBase, tenant)]
    : readRootsFor(cfg, resolvedCwd)
  if (roots.length === 0) return null
  const writes = name === 'str_replace_editor' && args.command !== 'view'
  // Even when an unmapped session runs in the shared home under tenantIsolation, block reads inside tenantBase.
  if (cfg.tenantIsolation === true && tenant === null) {
    const tenantHit = candidates.find((c) => isInside(c, [tenantBase]))
    if (tenantHit !== undefined) {
      log(`${writes ? 'write' : 'read'} outside the sandbox denied: ${name} ${tenantHit}`)
      return {
        kind: 'deny',
        reason: `reading inside isolated tenant workspaces (${tenantBase}) from a shared session is not allowed.`,
      }
    }
  }
  const outside = candidates.filter((candidate) => !isInside(candidate, roots))
  if (outside.length === 0) return null
  const key = cfg.readOutside === 'ask' && !writes && tenant === null && !outside.some(credentialPath)
    ? callConversation(exec)
    : undefined
  if (key !== undefined) {
    const where = outside.map((path) => {
      const given = resolve(path)
      let real = given
      try { real = realpathSync(path) } catch { /* not there: as named */ }
      return (real === given ? real : `${given} → ${real}`).replace(/\r?\n/g, ' ⏎ ')
    }).join(', ')
    const shown = where.length > 400 ? `${where.slice(0, 400)}… (+${where.length - 400} characters)` : where
    log(`asking for approval: read outside the workspace, ${name} ${outside[0]} in ${key}`)
    return { kind: 'ask', reason: `${name} outside the workspace: ${shown}` }
  }
  log(`${writes ? 'write' : 'read'} outside the sandbox denied: ${name} ${outside[0]}`)
  return {
    kind: 'deny',
    reason: writes
      ? `writing outside the workspace (${roots[0]}) is not allowed. Write the file in the workspace and tell the user where it is.`
      : `reading outside the workspace (${roots[0]}) is not allowed. Ask the user to put the file there, or to paste its contents.`,
  }
}

export function evaluateFetch(
  exec: any,
  opts: { fetchPolicy: boolean; allowedHosts: readonly string[]; log: (...parts: unknown[]) => void },
): PolicyDecision {
  if (opts.fetchPolicy !== true) return null
  const name = exec?.name ?? exec?.toolName
  if (name !== 'web_fetch') return null
  const url = String(exec?.arguments?.url ?? '')
  if (url === '') return null
  let parsed: URL
  try { parsed = new URL(url) } catch {
    opts.log('fetch denied: an address that could not be parsed')
    return { kind: 'deny', reason: `that URL could not be parsed: ${url.slice(0, 120)}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    opts.log(`fetch denied: scheme ${parsed.protocol}`)
    return { kind: 'deny', reason: `only http and https can be fetched, not ${parsed.protocol}` }
  }
  const host = requestHost(parsed.hostname)
  if (isMetadataHost(host) || (isIP(host) !== 0 && addressKind(host) === 'metadata')) {
    opts.log(`fetch denied: metadata address ${host}`)
    return { kind: 'deny', reason: 'that address is the cloud metadata service, which answers with credentials rather than content' }
  }
  if (opts.allowedHosts.length > 0 && !opts.allowedHosts.some((entry) => host === entry || host.endsWith('.' + entry))) {
    opts.log(`fetch denied: ${host} is not in the allowlist`)
    return { kind: 'deny', reason: `${host} is not in the configured fetch allowlist` }
  }
  return null
}

export function evaluateAskTool(
  exec: any,
  opts: { askTools: unknown; callConversation: (exec: any) => string | undefined; log: (...parts: unknown[]) => void },
): PolicyDecision {
  const names = Array.isArray(opts.askTools) ? opts.askTools.filter((n: unknown): n is string => typeof n === 'string' && n !== '') : []
  if (names.length === 0) return null
  const name = String(exec?.name ?? exec?.toolName ?? '')
  if (!names.some((n: string) => (n.endsWith('*') ? name.startsWith(n.slice(0, -1)) : name === n))) return null
  const key = opts.callConversation(exec)
  if (key === undefined) {
    opts.log(`${name} refused: askTools names it, and the turn has no conversation to ask in`)
    return { kind: 'deny', reason: `${name} needs the person's approval (askTools), and there is nobody to ask in this turn` }
  }
  const shown = shownArguments(exec?.arguments ?? {})
  if (shown === null) {
    opts.log(`${name} refused: its arguments are too long to show for approval`)
    return { kind: 'deny', reason: `${name} needs the person's approval (askTools), and its arguments are too long to show whole` }
  }
  opts.log(`asking for approval: ${name} in ${key}`)
  // Wrap arguments in a fenced code block (neutralizing backtick runs) so Markdown never alters what the user approves.
  const fence = '`'.repeat(Math.max(3, ...[...shown.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  return { kind: 'ask', reason: `\`${name.replace(/`/g, '')}\`\n${fence}\n${shown}\n${fence}` }
}

/** Match a destructive command pattern while normalizing shell whitespace/IFS tricks and avoiding mid-word false positives (e.g. "confirm "). */
export function matchesDestructivePattern(command: string, pattern: string): boolean {
  const normCmd = command.replace(/\$\{?IFS\}?/g, ' ').replace(/[\t\r\n]+/g, ' ')
  const normPat = pattern.replace(/[\t\r\n]+/g, ' ')
  // Treat kill -SIGKILL / kill -KILL equivalently to kill -9.
  if (normPat.trim() === 'kill -9' && /(?:^|[;&|(\s])kill\s+(?:-s\s*)?(?:-?9|-?(?:SIG)?KILL)\b/i.test(normCmd)) return true
  const escaped = normPat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+')
  const needsBoundary = /^[A-Za-z0-9_]/.test(normPat)
  const re = new RegExp(`${needsBoundary ? '(?:^|[;&|(\'"`\\s/])' : ''}${escaped}`)
  return re.test(normCmd)
}

export function evaluateDestructiveCommand(
  exec: any,
  opts: { approvalPatterns: unknown; approvalTools: unknown; callConversation: (exec: any) => string | undefined; log: (...parts: unknown[]) => void },
): PolicyDecision {
  const patterns = Array.isArray(opts.approvalPatterns) ? opts.approvalPatterns.filter((p: unknown): p is string => typeof p === 'string' && p !== '') : []
  if (patterns.length === 0) return null
  const name = exec?.name ?? exec?.toolName
  if (!Array.isArray(opts.approvalTools) || !opts.approvalTools.includes(name)) return null
  const command = String(exec?.arguments?.command ?? '')
  if (command === '') return null
  const pattern = patterns.find((p: string) => matchesDestructivePattern(command, p))
  if (pattern === undefined) return null
  const key = opts.callConversation(exec)
  if (key === undefined) {
    // Fail closed: under the unattended profile (approval: never), returning null would allow
    // subagents, heartbeats, and webhooks to run destructive commands without any human approval.
    opts.log(`destructive command "${pattern}" refused: no conversation to ask in`)
    return { kind: 'deny', reason: `destructive command matching "${pattern}" requires approval, and there is no conversation to ask in` }
  }
  opts.log(`asking for approval: "${pattern}" in ${key}`)
  // Code-wrap command so globs (`*`, `_`, `~`) are never eaten by Slack/Discord Markdown formatting.
  const preview = command.slice(0, 160).replace(/\r?\n/g, ' ⏎ ').replace(/`/g, '\'')
  return { kind: 'ask', reason: `destructive command matching "${pattern}": \`${preview}\`` }
}
