/**
 * Cross-platform user-service supervision abstraction:
 *   - macOS: `launchd` (`launchctl`)
 *   - Linux: `systemd --user` (`systemctl --user`) + unit/timer rendering helpers
 */
import { join } from 'node:path'

export interface ServiceRunResult {
  status: number | null
  stdout: string
  stderr: string
}

export interface ServiceController {
  backend: 'launchd' | 'systemd'
  unitPath(home: string, role: 'gateway' | 'health'): string
  inspect(role: 'gateway' | 'health'): { loaded: boolean; pid: number | null }
  start(role: 'gateway' | 'health', unitPath: string): boolean
  stop(role: 'gateway' | 'health'): boolean
  restart(role: 'gateway' | 'health', killExisting?: boolean): boolean
}

const LAUNCHD_LABELS = { gateway: 'ai.deepbot.gateway', health: 'ai.deepbot.health' } as const
const SYSTEMD_UNITS = { gateway: 'deepbot-gateway.service', health: 'deepbot-health.timer' } as const

export function createServiceController(opts: {
  platform?: string
  uid: number
  run: (cmd: string, args: string[]) => ServiceRunResult
  err: (text: string) => void
}): ServiceController {
  const isLinux = (opts.platform ?? process.platform) === 'linux'
  if (isLinux) {
    const systemctl = (args: string[]): boolean => {
      const r = opts.run('systemctl', ['--user', ...args])
      if (r.status === 0) return true
      opts.err(`systemctl --user ${args[0]} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`)
      return false
    }
    return {
      backend: 'systemd',
      unitPath: (home, role) => join(home, '.config', 'systemd', 'user', SYSTEMD_UNITS[role]),
      inspect(role) {
        const r = opts.run('systemctl', ['--user', 'show', SYSTEMD_UNITS[role], '--property=ActiveState,MainPID'])
        if (r.status !== 0) return { loaded: false, pid: null }
        const active = /^ActiveState=(active|activating|reloading)/m.test(r.stdout)
        const pidMatch = /^MainPID=(\d+)$/m.exec(r.stdout)
        const pid = pidMatch && Number(pidMatch[1]) > 0 ? Number(pidMatch[1]) : null
        return { loaded: active, pid }
      },
      start: (role) => systemctl(['enable', '--now', SYSTEMD_UNITS[role]]),
      stop: (role) => systemctl(['disable', '--now', SYSTEMD_UNITS[role]]),
      restart: (role) => systemctl(['restart', SYSTEMD_UNITS[role]]),
    }
  }

  const launchctl = (args: string[]): boolean => {
    const r = opts.run('/bin/launchctl', args)
    if (r.status === 0) return true
    opts.err(`launchctl ${args[0]} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`)
    return false
  }
  return {
    backend: 'launchd',
    unitPath: (home, role) => join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABELS[role]}.plist`),
    inspect(role) {
      const r = opts.run('/bin/launchctl', ['print', `gui/${opts.uid}/${LAUNCHD_LABELS[role]}`])
      if (r.status !== 0) return { loaded: false, pid: null }
      const pid = /^\tpid = (\d+)$/m.exec(r.stdout)
      return { loaded: true, pid: pid ? Number(pid[1]) : null }
    },
    start: (_role, unitPath) => launchctl(['bootstrap', `gui/${opts.uid}`, unitPath]),
    stop: (role) => launchctl(['bootout', `gui/${opts.uid}/${LAUNCHD_LABELS[role]}`]),
    restart: (role, killExisting = true) => launchctl(killExisting ? ['kickstart', '-k', `gui/${opts.uid}/${LAUNCHD_LABELS[role]}`] : ['kickstart', `gui/${opts.uid}/${LAUNCHD_LABELS[role]}`]),
  }
}

/** Render a Linux `systemd --user` unit for running the deepseek-bot gateway. */
export function renderSystemdGatewayUnit(opts: {
  runScript: string
  agentHome: string
  profile: string
  port?: number
  dshHome?: string
}): string {
  const envLines = [
    `Environment=DEEPBOT_PROFILE=${opts.profile}`,
    `Environment=DEEPBOT_HOME=${opts.agentHome}`,
    `Environment=DEEPBOT_PORT=${opts.port ?? 19500}`,
    ...(opts.dshHome ? [`Environment=DSH_HOME=${opts.dshHome}`] : []),
  ]
  return [
    '[Unit]',
    'Description=deepseek-bot DeepSeek Harness Gateway',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${opts.agentHome}`,
    ...envLines,
    `ExecStart=/bin/bash ${opts.runScript}`,
    'Restart=always',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

/** Render a Linux `systemd --user` service + timer pair for the health probe. */
export function renderSystemdHealthUnits(opts: {
  nodeBin: string
  healthScript: string
  intervalSeconds?: number
  alertTo?: string
  dshHome?: string
}): { service: string; timer: string } {
  const envLines = [
    ...(opts.alertTo ? [`Environment=DEEPBOT_ALERT_TO=${opts.alertTo}`] : []),
    ...(opts.dshHome ? [`Environment=DSH_HOME=${opts.dshHome}`] : []),
  ]
  const service = [
    '[Unit]',
    'Description=deepseek-bot health probe',
    '',
    '[Service]',
    'Type=oneshot',
    ...envLines,
    `ExecStart=${opts.nodeBin} ${opts.healthScript}`,
    '',
  ].join('\n')
  const timer = [
    '[Unit]',
    'Description=Run deepseek-bot health probe periodically',
    '',
    '[Timer]',
    `OnBootSec=60s`,
    `OnUnitActiveSec=${opts.intervalSeconds ?? 300}s`,
    'Unit=deepbot-health.service',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n')
  return { service, timer }
}
