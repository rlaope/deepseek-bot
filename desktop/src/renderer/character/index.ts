/**
 * The companion on screen: the puppet, the rig that moves it, and a render loop that stops when there is
 * nothing to see. Everything about the conversation reaches it as a phase and a count (`presence.ts`).
 *
 * It is mounted behind a dynamic import and a try: if it cannot start, the chat goes on without it.
 */
import type { Phase } from '../presence.ts'
import { ART, createPuppet, fit } from './puppet.ts'
import { Rig, type Pose } from './rig.ts'

export interface CompanionPrefs {
  /** Follow the pointer with the eyes. */
  tracking: boolean
  /** Small, slow movement only. */
  reduced: boolean
}

export interface CompanionHandle {
  setPhase(phase: Phase, completed: number): void
  setPrefs(prefs: CompanionPrefs): void
  /** Shown or not: when not, nothing is drawn and nothing is computed. */
  setVisible(visible: boolean): void
  /** The last pose, for a check that reads the motion. */
  pose(): Pose | null
  dispose(): void
}

export interface MountOptions {
  canvas: HTMLCanvasElement
  /** Where on screen the phase's interest lies (client coordinates): the input box, the reply being written. */
  focus(phase: Phase): { x: number; y: number } | null
  /** Called once when drawing can no longer go on. */
  onLost(reason: string): void
}

/** The layers, next to the page (`dist/renderer/avatar`). */
const AVATAR = 'avatar'

export function mountCompanion(options: MountOptions): CompanionHandle {
  const { canvas } = options
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' })
  if (gl === null) throw new Error('WebGL2 is not available')
  let lost = false
  let disposed = false
  const fail = (reason: string) => {
    if (lost || disposed) return
    lost = true
    cancelAnimationFrame(frame)
    frame = 0
    options.onLost(reason)
  }
  const puppet = createPuppet(gl, AVATAR, fail)
  // The canvas takes the art's shape (the stage declares the property, so it is set there).
  ;(canvas.parentElement ?? document.documentElement).style.setProperty('--avatar-aspect', `${ART.size[0]} / ${ART.size[1]}`)
  const rig = new Rig()

  let phase: Phase = 'connecting'
  let completed = 0
  let prefs: CompanionPrefs = { tracking: true, reduced: false }
  let visible = true
  let lastPose: Pose | null = null
  let pointer: { x: number; y: number } | null = null
  let width = 0
  let height = 0
  // Cache canvas viewport geometry so the 60fps animation loop never forces synchronous layout reflows.
  let cachedFace: { x: number; y: number; radius: number } = { x: 0, y: 0, radius: 32 }
  let faceMeasuredAt = 0

  function updateCachedFace(): void {
    const box = canvas.getBoundingClientRect()
    width = Math.max(1, Math.round(box.width))
    height = Math.max(1, Math.round(box.height))
    const at = fit(box.width, box.height)
    cachedFace = {
      x: box.left + at.x + ART.face.centre[0] * at.scale,
      y: box.top + at.y + ART.face.centre[1] * at.scale,
      radius: Math.max(8, ART.face.radius * at.scale),
    }
    faceMeasuredAt = performance.now()
  }

  function resize(): void {
    updateCachedFace()
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, Math.round(width * ratio))
    canvas.height = Math.max(1, Math.round(height * ratio))
  }

  const onMove = (e: PointerEvent) => {
    pointer = { x: e.clientX, y: e.clientY }
    if (performance.now() - faceMeasuredAt > 250 || cachedFace.x === 0) updateCachedFace()
  }
  const onLeave = () => { pointer = null }
  const onOut = (e: MouseEvent) => { if (e.relatedTarget === null) pointer = null }
  window.addEventListener('pointermove', onMove, { passive: true })
  window.addEventListener('blur', onLeave)
  document.addEventListener('mouseout', onOut)
  document.documentElement.addEventListener('pointerleave', onLeave)

  const observer = new ResizeObserver(() => { resize(); wake() })
  observer.observe(canvas)
  // A change of display scale (another monitor, a zoom) changes the pixel ratio without changing the box.
  let ratioQuery: MediaQueryList | null = null
  const onRatio = () => { watchRatio(); resize(); wake() }
  function watchRatio(): void {
    ratioQuery?.removeEventListener('change', onRatio)
    ratioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    ratioQuery.addEventListener('change', onRatio)
  }
  watchRatio()

  const onWinResize = () => { updateCachedFace(); wake() }
  window.addEventListener('resize', onWinResize, { passive: true })

  /** The face on screen at rest, in client coordinates, from the ResizeObserver cache (zero reflow in rAF). */
  function faceOnScreen(): { x: number; y: number; radius: number } {
    return cachedFace
  }

  let frame = 0
  let previous = 0
  let drawnAt = 0
  const shouldRun = () => visible && !lost && !disposed && !document.hidden
  function wake(): void {
    if (frame === 0 && shouldRun()) { previous = 0; frame = requestAnimationFrame(tick) }
  }
  function tick(now: number): void {
    frame = 0
    if (!shouldRun()) return
    frame = requestAnimationFrame(tick)
    // Cap at 60fps when focused (prevents burning 120fps on ProMotion displays), 15fps when unfocused, 30fps in reduced motion.
    const interval = prefs.reduced ? 1000 / 30 : document.hasFocus() ? 1000 / 60 : 1000 / 15
    if (now - drawnAt < interval - 1) return
    const dt = previous === 0 ? 1 / 60 : (now - previous) / 1000
    previous = now
    drawnAt = now

    // A frame that throws would throw again on the next one: it ends her, as a lost context does.
    try {
      const face = faceOnScreen()
      const at = options.focus(phase)
      const pose = rig.update({
        dt,
        phase,
        completed,
        pointer: pointer === null ? null : { dx: pointer.x - face.x, dy: pointer.y - face.y },
        focus: at === null ? null : { dx: at.x - face.x, dy: at.y - face.y },
        scale: face.radius,
        tracking: prefs.tracking,
        reduced: prefs.reduced,
      })
      lastPose = pose
      puppet.draw(pose, { width: canvas.width, height: canvas.height })
    } catch (e) {
      fail(`drawing her failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const onVisibility = () => { if (document.hidden) { cancelAnimationFrame(frame); frame = 0 } else wake() }
  document.addEventListener('visibilitychange', onVisibility)
  // A lost context ends her for this window: the layers would have to be loaded again, and the conversation
  // does not need her to go on.
  const onContextLost = (e: Event) => { e.preventDefault(); fail('the graphics context was lost') }
  const onContextRestored = () => {
    if (disposed) return
    lost = false
    resize()
    wake()
  }
  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)

  resize()
  wake()

  return {
    setPhase(next, count) { phase = next; completed = count },
    setPrefs(next) { prefs = { ...next } },
    setVisible(next) {
      visible = next
      if (!next) { cancelAnimationFrame(frame); frame = 0 } else { resize(); wake() }
    },
    pose: () => lastPose,
    dispose() {
      disposed = true
      cancelAnimationFrame(frame)
      observer.disconnect()
      ratioQuery?.removeEventListener('change', onRatio)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('blur', onLeave)
      window.removeEventListener('resize', onWinResize)
      document.removeEventListener('mouseout', onOut)
      document.documentElement.removeEventListener('pointerleave', onLeave)
      document.removeEventListener('visibilitychange', onVisibility)
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      puppet.dispose()
    },
  }
}
