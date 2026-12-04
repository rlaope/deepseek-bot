/**
 * The window, driven for real: Electron is launched against the stand-in gateway and each state the
 * companion shows is reached and read back. Not part of `pnpm test`: it opens a window.
 *
 *   node build.mjs && node test/e2e.ts            (SHOTS=<dir> also saves a picture of each state)
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'deepbot-desktop-'))
const socket = join(work, 'gw.sock')
const shots = process.env.SHOTS
if (shots !== undefined) mkdirSync(shots, { recursive: true })
const script = join(here, 'dist', 'renderer', 'companion.js')

/** What a run leaves behind, put away on every way out: a pass, a failure, a throw, ctrl-c. */
let gateway: ChildProcess | undefined
let running: ElectronApplication | undefined
function cleanup(): void {
  const stop = (child: ChildProcess | undefined) => { if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM') }
  // An application that has already closed has no process to ask for.
  try { stop(running?.process()) } catch { /* closed */ }
  stop(gateway)
  if (existsSync(`${script}.away`)) renameSync(`${script}.away`, script)
  rmSync(work, { recursive: true, force: true })
}
process.on('exit', cleanup)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(130))

let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failed++
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}\n`)
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function startGateway(): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(here, 'test', 'fake-gateway.ts'), socket], { stdio: ['ignore', 'pipe', 'inherit'] })
    child.once('error', reject)
    child.stdout!.once('data', () => resolve(child))
  })
}

async function launch(profile: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    cwd: here,
    args: ['.', `--socket=${socket}`, `--user-data-dir=${profile}`, '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'],
    env: { ...process.env, DEEPBOT_DESKTOP_INACTIVE: '1' } as Record<string, string>,
  })
  running = app
  const page = await app.firstWindow()
  await page.waitForSelector('#link[data-state="connected"]', { timeout: 15_000 })
  // Every phase the panel goes through, in order.
  await page.evaluate(() => {
    const panel = document.getElementById('companion')!
    const seen: string[] = [panel.dataset.phase!]
    new MutationObserver(() => { if (seen[seen.length - 1] !== panel.dataset.phase) seen.push(panel.dataset.phase!) }).observe(panel, { attributes: true, attributeFilter: ['data-phase'] })
    ;(window as unknown as { phases: string[] }).phases = seen
  })
  return { app, page }
}

const phases = (page: Page) => page.evaluate(() => (window as unknown as { phases: string[] }).phases.slice())
const clearPhases = (page: Page) => page.evaluate(() => { const w = window as unknown as { phases: string[] }; w.phases.splice(0, w.phases.length - 1) })
const phase = (page: Page) => page.getAttribute('#companion', 'data-phase')
const pose = (page: Page) => page.evaluate(() => (window as unknown as { DeepbotCompanion?: { current: { pose(): unknown } | null } }).DeepbotCompanion?.current?.pose() ?? null) as Promise<null | {
  head: { yaw: number; pitch: number; roll: number }
  face: { eyeYaw: number; eyePitch: number; mouthOpen: number }
  sight: { yaw: number; pitch: number }
}>
/** A picture of the window, and one of her panel alone when it is showing. */
const shot = async (page: Page, name: string) => {
  if (shots === undefined) return
  await page.screenshot({ path: join(shots, `${name}.png`) })
  if (await page.isVisible('#stage')) await page.locator('#stage').screenshot({ path: join(shots, `${name}-her.png`) })
}
const waitPhase = (page: Page, want: string, timeout = 15_000) => page.waitForSelector(`#companion[data-phase="${want}"]`, { timeout })
async function send(page: Page, text: string): Promise<void> {
  await page.fill('#input', text)
  await page.press('#input', 'Enter')
}
/** The landmarks measured from the art (`art/prepare.py`): where her face and eyes are in the picture. */
const art = JSON.parse(readFileSync(join(here, 'src', 'renderer', 'avatar', 'rig.json'), 'utf8')) as {
  size: [number, number]
  face: { centre: [number, number] }
  eyes: Array<{ open: [number, number, number, number] }>
}
/** Where the picture sits in the canvas box: whole, centred across, standing on the bottom edge. */
async function placed(page: Page): Promise<{ x: number; y: number; scale: number; box: { x: number; y: number; width: number; height: number } }> {
  const box = (await page.locator('#canvas').boundingBox())!
  const scale = Math.min(box.width / art.size[0], box.height / art.size[1])
  return { x: box.x + (box.width - art.size[0] * scale) / 2, y: box.y + box.height - art.size[1] * scale, scale, box }
}
/** Where the face is, from the canvas box and the art's landmarks: the test's own measure, not the app's. */
async function faceAt(page: Page): Promise<{ x: number; y: number; box: { x: number; y: number; width: number; height: number } }> {
  const at = await placed(page)
  return { x: at.x + art.face.centre[0] * at.scale, y: at.y + art.face.centre[1] * at.scale, box: at.box }
}
/**
 * Where her iris is drawn, read from the canvas's own pixels: the centre of the dark blue around her left
 * eye (the viewer's left), below the fringe, in CSS pixels from the opening's middle. A picture, not a pose: it
 * says where she is seen to look. The canvas is read in the frame it was drawn in (it keeps no buffer), so a
 * few frames are tried until one was drawn.
 */
async function irisOnScreen(page: Page): Promise<{ dx: number; dy: number } | null> {
  return page.evaluate(async ([size, open]) => {
    const canvas = document.getElementById('canvas') as HTMLCanvasElement
    const scale = Math.min(canvas.width / size[0], canvas.height / size[1])
    const ox = (canvas.width - size[0] * scale) / 2
    const oy = canvas.height - size[1] * scale
    // The lower two thirds of the opening (the fringe hangs over its top), and wide enough on both sides for
    // the eye to stay inside it while the head turns.
    const top = open[1] + (open[3] - open[1]) / 3
    const side = 0.6 * (open[2] - open[0])
    const x0 = Math.floor(ox + (open[0] - side) * scale), y0 = Math.floor(oy + top * scale)
    const w = Math.ceil((open[2] - open[0] + 2 * side) * scale), h = Math.ceil((open[3] - top) * scale)
    const copy = document.createElement('canvas')
    copy.width = w
    copy.height = h
    const g = copy.getContext('2d', { willReadFrequently: true })!
    for (let tries = 0; tries < 40; tries++) {
      await new Promise((r) => requestAnimationFrame(r))
      g.clearRect(0, 0, w, h)
      g.drawImage(canvas, x0, y0, w, h, 0, 0, w, h)
      const { data } = g.getImageData(0, 0, w, h)
      let sx = 0, n = 0, drawn = 0
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4
        if (data[i + 3] > 200) drawn++
        const [r, gr, b] = [data[i], data[i + 1], data[i + 2]]
        // The iris's dark blue (the hair beside the eye is lighter, the skin and eye white are not blue).
        if (data[i + 3] > 200 && b > 40 && b - r > 0.4 * b && b > gr && r + gr + b < 300) { sx += x; n++ }
      }
      if (drawn > (w * h) / 2 && n > 0) {
        const perCss = canvas.width / canvas.getBoundingClientRect().width
        return { dx: (sx / n - w / 2) / perCss, dy: 0 }
      }
    }
    return null
  }, [art.size, art.eyes[0].open] as const)
}

async function main(): Promise<void> {
  gateway = await startGateway()
  const profile = join(work, 'profile')
  let { app, page } = await launch(profile)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })

  await waitPhase(page, 'idle')
  await sleep(1200)
  check('she is drawn: a pose exists', (await pose(page)) !== null)
  await shot(page, '01-idle')

  // ---- the look follows the pointer, within limits, at any size and zoom
  const face = await faceAt(page)
  await page.mouse.move(face.x - 420, face.y)
  await sleep(1500)
  let p = (await pose(page))!
  check('pointer far left: she looks left', p.sight.yaw < -15, `sight yaw ${p.sight.yaw.toFixed(1)}`)
  check('pointer far left: level', Math.abs(p.sight.pitch) < 8, `sight pitch ${p.sight.pitch.toFixed(1)}`)
  check('the irises stay inside the eye', Math.abs(p.face.eyeYaw) <= 1 && Math.abs(p.face.eyePitch) <= 1)
  check('the neck stays inside its range', Math.abs(p.head.yaw) <= 15.01 && Math.abs(p.head.pitch) <= 19.01 && Math.abs(p.head.roll) <= 7.01)
  await shot(page, '02-look-left')
  // Well below her face, inside the window.
  await page.mouse.move(face.x + 60, Math.min(face.y + 330, (await page.evaluate(() => innerHeight)) - 6))
  await sleep(1500)
  p = (await pose(page))!
  check('pointer below: she looks down', p.sight.pitch < -8, `sight pitch ${p.sight.pitch.toFixed(1)}`)
  await shot(page, '03-look-down')
  await page.mouse.move(face.x, face.y)
  await sleep(1300)
  p = (await pose(page))!
  check('pointer on her face: eye contact', Math.abs(p.sight.yaw) < 6 && Math.abs(p.sight.pitch) < 6, `sight ${p.sight.yaw.toFixed(1)}, ${p.sight.pitch.toFixed(1)}`)
  await shot(page, '04-eye-contact')

  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.setSize(720, 520); w.webContents.setZoomFactor(1.4) })
  await sleep(700)
  const small = await faceAt(page)
  await page.mouse.move(small.x, small.y)
  await sleep(1400)
  p = (await pose(page))!
  check('resized and zoomed: the pointer on her face is still eye contact', Math.abs(p.sight.yaw) < 6 && Math.abs(p.sight.pitch) < 6, `sight ${p.sight.yaw.toFixed(1)}, ${p.sight.pitch.toFixed(1)}`)
  await page.mouse.move(small.x - 300, small.y)
  await sleep(1400)
  p = (await pose(page))!
  check('resized and zoomed: left is still left, and level', p.sight.yaw < -15 && Math.abs(p.sight.pitch) < 8, `sight ${p.sight.yaw.toFixed(1)}, ${p.sight.pitch.toFixed(1)}`)
  await shot(page, '05-small-zoomed')
  // And on screen: the iris she is drawn with sits toward the pointer, left of where it sits for a pointer on the right.
  const seenLeft = await irisOnScreen(page)
  // Right of her, still inside the window (a pointer that leaves the window is let go).
  await page.mouse.move((await page.evaluate(() => innerWidth)) - 3, small.y)
  await sleep(1400)
  const seenRight = await irisOnScreen(page)
  check('resized and zoomed: the drawn iris follows the pointer', seenLeft !== null && seenRight !== null && seenRight.dx - seenLeft.dx > 2,
    `iris at ${seenLeft?.dx.toFixed(1)} px for left, ${seenRight?.dx.toFixed(1)} px for right`)
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.setSize(1040, 700); w.webContents.setZoomFactor(1) })
  await sleep(500)

  // ---- she does not take clicks
  const stage = (await page.locator('#stage').boundingBox())!
  const under = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id ?? '', [stage.x + stage.width / 2, stage.y + stage.height / 2])
  check('the stage takes no pointer events', under !== 'canvas' && under !== 'stage', `element under the stage: ${under}`)

  // ---- a way to start, from the greeting: it goes into the box, and nothing is sent
  const starter = page.locator('.starter').first()
  const idea = (await starter.innerText()).trim()
  await starter.click()
  await sleep(300)
  check('a starter fills the box and sends nothing', (await page.inputValue('#input')) === idea && (await page.locator('#log > *').count()) === 0)
  await page.fill('#input', '')

  // ---- a turn that is answered
  await clearPhases(page)
  await page.fill('#input', 'hel')
  await waitPhase(page, 'composing')
  await shot(page, '06-composing')
  await send(page, 'hello')
  await waitPhase(page, 'thinking')
  await sleep(450)
  await shot(page, '07-thinking')
  await waitPhase(page, 'responding')
  await sleep(500)
  check('no talking mouth while text arrives', (await pose(page))!.face.mouthOpen === 0)
  await shot(page, '08-responding')
  await waitPhase(page, 'done')
  await sleep(350)
  await shot(page, '09-done')
  await waitPhase(page, 'idle')
  let seen = await phases(page)
  check('answered turn: composing, thinking, responding, done, idle', ['composing', 'thinking', 'responding', 'done', 'idle'].every((x, i, all) => seen.indexOf(x) !== -1 && (i === 0 || seen.indexOf(all[i - 1]) < seen.lastIndexOf(x))), seen.join(' > '))
  check('the answer is in the conversation, once', (await page.locator('.msg.bot:not(.note) .md').count()) === 1 && (await page.locator('.msg.bot .md').first().innerText()).includes('short answer'))

  // ---- a turn that fails: said in words, and the completion is not played
  await clearPhases(page)
  await send(page, 'fail please')
  await waitPhase(page, 'trouble')
  await sleep(700)
  seen = await phases(page)
  check('failed turn: no completion shown', !seen.includes('done'), seen.join(' > '))
  check('failed turn: the error is readable in the conversation', (await page.locator('#log').innerText()).includes('The run failed'))
  check('failed turn: the error is readable under her', (await page.locator('#caption').innerText()).includes('The run failed'))
  check('failed turn: its note is marked as a failure, not a plain note', (await page.locator('.msg.note.failed').count()) === 1)
  await shot(page, '10-trouble')
  await waitPhase(page, 'idle')

  // ---- a stop: straight back, no completion, no trouble
  await clearPhases(page)
  await send(page, 'slow one')
  await waitPhase(page, 'thinking')
  await sleep(3200)
  await shot(page, '11-thinking-long')
  await page.click('#stop')
  await waitPhase(page, 'idle')
  await sleep(600)
  seen = await phases(page)
  check('stopped turn: neither completion nor trouble', !seen.includes('done') && !seen.includes('trouble'), seen.join(' > '))
  check('stopped turn: the conversation says it was stopped', (await page.locator('.msg.event').innerText()).includes('Stopped'))

  // ---- two messages at once, a tool, an approval, a question
  await clearPhases(page)
  await send(page, 'hello tool')
  await send(page, 'hello again')
  await page.waitForFunction(() => document.querySelectorAll('.msg.bot:not(.note) .md').length >= 3, undefined, { timeout: 20_000 })
  await waitPhase(page, 'idle')
  check('two turns in a row both answered', (await page.locator('.msg.bot:not(.note) .md').count()) === 3)
  check('the tool call is listed and marked done', (await page.locator('.tool.ok').count()) === 1)
  await send(page, 'approve this')
  await page.waitForSelector('.approval .buttons button.primary')
  await sleep(300)
  check('an approval waiting: her working bubble is not shown', (await phase(page)) === 'thinking' && (await page.locator('.working').count()) === 0)
  await page.click('.buttons button.primary')
  await waitPhase(page, 'done')
  check('an approval button goes on with the turn', (await page.locator('#log').innerText()).includes('Decided.'))
  await waitPhase(page, 'idle')
  await send(page, 'ask me')
  await page.check('.question input[value="That"]')
  check('a question waiting: her working bubble is not shown', (await phase(page)) === 'thinking' && (await page.locator('.working').count()) === 0)
  await shot(page, '12-question')
  await page.click('.question button.primary')
  await waitPhase(page, 'done')
  // Closed by the gateway, it stays as what was answered, with nothing left to fill in or press.
  check('an answered question is closed and shows the answer', (await page.locator('.question:not(.answered)').count()) === 0 &&
    (await page.locator('.question input, .question button').count()) === 0 && (await page.locator('.question.answered .chosen').innerText()) === 'That')
  await waitPhase(page, 'idle')

  // ---- the switches
  await page.click('#follow')
  await page.mouse.move(200, 300)
  await sleep(1500)
  p = (await pose(page))!
  // Her own look is the rest pose: a touch toward the conversation (REST in rig.ts, -2 degrees).
  check('follow off: she keeps her own look', Math.abs(p.sight.yaw - -2) < 2, `sight yaw ${p.sight.yaw.toFixed(1)}`)
  await page.click('#follow')
  await page.click('#calm')
  await page.mouse.move(120, 300)
  await sleep(1500)
  p = (await pose(page))!
  check('less motion: the head turns little', Math.abs(p.head.yaw) < 6, `head yaw ${p.head.yaw.toFixed(1)}`)
  await page.click('#calm')
  await page.click('#hide')
  await sleep(300)
  const before = JSON.stringify(await pose(page))
  await page.mouse.move(400, 200)
  await sleep(700)
  check('hidden: nothing is computed', JSON.stringify(await pose(page)) === before)
  check('hidden: the panel is gone and can be brought back', (await page.isHidden('#companion')) && (await page.isVisible('#show')))
  await shot(page, '13-hidden')
  await send(page, 'hello hidden')
  await page.waitForFunction(() => document.querySelectorAll('.msg.bot:not(.note) .md').length >= 6, undefined, { timeout: 20_000 })
  check('hidden: the conversation goes on', true)
  await page.click('#show')

  // ---- the gateway goes away and comes back
  gateway.kill('SIGTERM')
  await waitPhase(page, 'offline')
  await sleep(600)
  check('offline: said in words above the conversation', await page.isVisible('#banner'))
  await shot(page, '14-offline')
  gateway = await startGateway()
  await page.waitForSelector('#link[data-state="connected"]', { timeout: 20_000 })
  await waitPhase(page, 'idle')
  check('reconnected on its own', true)

  // ---- a conversation that cannot be picked up again
  await page.evaluate(() => localStorage.setItem('deepbot.conversation', 'gone'))
  await app.close()
  ;({ app, page } = await launch(profile))
  await page.waitForFunction(() => document.getElementById('log')!.innerText.includes('could not be picked up'), undefined, { timeout: 10_000 })
  await send(page, 'hello')
  await waitPhase(page, 'done')
  check('a conversation that is gone gives way to a new one', true)

  // ---- sending twice before the first send returns: one message goes, and words typed meanwhile stay
  await waitPhase(page, 'idle')
  await page.fill('#input', 'hello twice')
  await page.evaluate(() => {
    const form = document.getElementById('composer') as HTMLFormElement
    const box = document.getElementById('input') as HTMLTextAreaElement
    form.requestSubmit()
    form.requestSubmit()
    box.value += ' and more'
  })
  await waitPhase(page, 'done')
  const twice = await page.evaluate(() => [...document.querySelectorAll('.msg.user')].filter((n) => n.textContent === 'hello twice').length)
  check('a double send sends once', twice === 1, `${twice} sent`)
  const left = await page.inputValue('#input')
  check('words typed while sending stay in the box', left === 'and more', JSON.stringify(left))
  await page.fill('#input', '')

  // ---- a code block's Copy: the one permission the window is given, and only that one
  await waitPhase(page, 'idle')
  await send(page, 'code please')
  await page.waitForSelector('.msg.bot:not(.live) .code .copy', { timeout: 15_000 })
  // The system clipboard is never read or written here: the page's writeText is replaced by one that records
  // what it is given, so what Copy hands over is checked, not what the clipboard of whoever runs this holds.
  await page.evaluate(() => {
    const w = window as unknown as { copied: string[] }
    w.copied = []
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text: string) => { w.copied.push(text) } })
  })
  const code = await page.textContent('.msg.bot:not(.live) .code pre code')
  await page.click('.msg.bot:not(.live) .code .copy')
  const done = await page.waitForSelector('.msg.bot:not(.live) .code .copy.done', { timeout: 1_000 }).then(() => true, () => false)
  const copied = await page.evaluate(() => (window as unknown as { copied: string[] }).copied)
  check('Copy hands the code block\'s text to the clipboard', code === 'pnpm run build' && copied.length === 1 && copied[0] === code, JSON.stringify({ code, copied }))
  check('Copy says it was copied', done && (await page.textContent('.msg.bot:not(.live) .code .copy')) === 'Copied')
  check('any other permission is still refused', (await page.evaluate(() => Notification.requestPermission())) === 'denied')
  await app.close()

  // ---- she cannot load: the conversation is not affected
  renameSync(script, `${script}.away`)
  try {
    ;({ app, page } = await launch(profile))
    await page.waitForSelector('#unavailable:not([hidden])', { timeout: 10_000 })
    await send(page, 'hello')
    await page.waitForFunction(() => [...document.querySelectorAll('.msg.bot:not(.note) .md')].some((n) => (n as HTMLElement).innerText.includes('short answer')), undefined, { timeout: 20_000 })
    check('without her script the conversation still answers', true)
    await shot(page, '15-no-companion')
    await app.close()
  } finally {
    if (existsSync(`${script}.away`)) renameSync(`${script}.away`, script)
  }

  check('no error was thrown in the window', errors.length === 0, errors.slice(0, 3).join(' | '))
  gateway.kill('SIGTERM')
}

main().then(
  () => { process.stdout.write(failed === 0 ? '\nall passed\n' : `\n${failed} failed\n`); process.exit(failed === 0 ? 0 : 1) },
  (e) => { process.stderr.write(`${e?.stack ?? e}\n`); process.exit(1) },
)
