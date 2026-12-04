/**
 * The companion's motion, as numbers: where she looks, how the look is shared between eyes, head and
 * chest, when she blinks, and which expression is on. No drawing and no DOM here, so a suite can run it.
 *
 * Angles are degrees. Yaw is positive toward the viewer's right, pitch positive upward, and (0, 0) is
 * straight at the viewer. A look is taken up eyes first, then head, then chest: each later part turns
 * less and slower, and the eyes give back what the head has taken, so the line of sight stays on target.
 */
import type { Phase } from '../presence.ts'

export interface Angles { yaw: number; pitch: number }
export interface Turn3 { yaw: number; pitch: number; roll: number }

export interface Face {
  /** 0 closed, 1 as at rest, a little over 1 wide. Blinks are already in. */
  eyeOpenL: number
  eyeOpenR: number
  /** The lower lid raised, as in a smile. */
  eyeSmile: number
  /** Her own left and right, -1..1. */
  browRaiseL: number
  browRaiseR: number
  /** -1 inner ends down (focused), +1 inner ends up (worried). */
  browTilt: number
  mouthSmile: number
  /** One corner raised: the confident half smile. */
  mouthSmirk: number
  mouthPress: number
  /** Only a real voice opens the mouth. Nothing drives it yet, so it stays 0. */
  mouthOpen: number
  /** How bright the eye's highlight is. */
  sparkle: number
  /** Where the irises sit, -1..1 of their travel. */
  eyeYaw: number
  eyePitch: number
}

export interface Pose {
  chest: Turn3
  head: Turn3
  face: Face
  /** -1..1 */
  breath: number
  /** How far hair trails the head, to add to its rest pose. */
  hair: Turn3
  ribbon: { yaw: number; roll: number }
  /** Where she means to look, and where the eyes point by now. */
  target: Angles
  sight: Angles
}

export interface RigInput {
  /** Seconds since the last update. */
  dt: number
  phase: Phase
  /** `completed` of the presence state: a change plays the completion gesture. */
  completed: number
  /** The pointer from the face's centre, in CSS pixels (x right, y down); null when it is outside the window. */
  pointer: { dx: number; dy: number } | null
  /** Where the phase's own interest is on screen (the input box, the reply being written), same terms. */
  focus: { dx: number; dy: number } | null
  /** The head's radius on screen in CSS pixels: what makes the mapping follow window size and zoom. */
  scale: number
  tracking: boolean
  reduced: boolean
}

/**
 * The rest pose: turned a touch toward the app's body, which is to the left of the side panel. The art is
 * drawn facing the viewer, and at rest (and with the pointer on her face) she is the drawing itself.
 */
export const REST: Angles = { yaw: -2, pitch: 0 }
export const LIMITS = {
  look: { yaw: 34, pitch: 20 },
  eyes: { yaw: 22, pitch: 13 },
  head: { yaw: 15, pitch: 10, roll: 7 },
  chest: { yaw: 5, pitch: 2 },
  hair: 7,
}

/** Pointer movement smaller than this, in CSS pixels, is a trembling hand and is ignored. */
export const DEAD_ZONE_PX = 6
const REACTION_S = 0.09
const IDLE_HOLD_S = 4
const LEAVE_HOLD_S = 0.9
/** The look is mapped as if the pointer were on a pane this many head radii in front of her. */
const PANE_DEPTH = 3.2

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const softLimit = (v: number, max: number) => max * Math.tanh(v / max)
const smoothstep = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t) }
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const deg = (rad: number) => (rad * 180) / Math.PI

/** A value that eases to its target without overshoot (critically damped). */
export class Damped {
  value: number
  private velocity = 0
  constructor(value = 0) { this.value = value }
  step(target: number, smoothTime: number, dt: number): number {
    const omega = 2 / Math.max(1e-4, smoothTime)
    const x = omega * dt
    const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x)
    const change = this.value - target
    const temp = (this.velocity + omega * change) * dt
    this.velocity = (this.velocity - omega * temp) * exp
    this.value = target + (change + temp) * exp
    return this.value
  }
}

/** Something hanging that follows late and settles after one small swing: hair, a ribbon. */
export class Trailing {
  value = 0
  private velocity = 0
  private readonly stiffness: number
  private readonly damping: number
  constructor(stiffness: number, damping: number) { this.stiffness = stiffness; this.damping = damping }
  step(target: number, dt: number): number {
    // Fixed small steps: a long frame must not blow the spring up.
    let left = dt
    while (left > 0) {
      const h = Math.min(left, 1 / 120)
      this.velocity += (this.stiffness * (target - this.value) - this.damping * this.velocity) * h
      this.value += this.velocity * h
      left -= h
    }
    return this.value
  }
}

/** Where on the face a pointer offset looks, before any limit. Inside the face it is the viewer: eye contact. */
export function lookAt(dx: number, dy: number, scale: number): Angles {
  const depth = Math.max(1, scale) * PANE_DEPTH
  const near = smoothstep(scale, scale * 2.1, Math.hypot(dx, dy))
  return { yaw: deg(Math.atan2(dx, depth)) * near, pitch: deg(Math.atan2(-dy, depth)) * near }
}

type Preset = Partial<Record<'eyeOpen' | 'eyeSmile' | 'browRaiseL' | 'browRaiseR' | 'browTilt' | 'mouthSmile' | 'mouthSmirk' | 'mouthPress' | 'sparkle', number>>

/** The expressions, each as what it adds to the resting face. They are weighted and summed, so any two can be mixed. */
export const EXPRESSIONS = {
  smile: { mouthSmile: 0.55, eyeSmile: 0.45, browRaiseL: 0.15, browRaiseR: 0.15, sparkle: 0.8 },
  curious: { browRaiseL: 0.55, browRaiseR: 0.2, eyeOpen: 0.08, mouthSmile: 0.05, sparkle: 0.25 },
  focused: { browTilt: -0.4, eyeOpen: -0.1, mouthPress: 0.85, mouthSmile: -0.15 },
  confident: { mouthSmirk: 0.9, mouthSmile: 0.25, browRaiseL: 0.45, browTilt: -0.15, eyeSmile: 0.25, sparkle: 0.7 },
  troubled: { browTilt: 0.8, browRaiseL: -0.1, browRaiseR: -0.1, mouthSmile: -0.5, eyeOpen: -0.06 },
} satisfies Record<string, Preset>
export type ExpressionName = keyof typeof EXPRESSIONS
const EXPRESSION_NAMES = Object.keys(EXPRESSIONS) as ExpressionName[]

const RESTING: Required<Preset> = { eyeOpen: 1, eyeSmile: 0, browRaiseL: 0, browRaiseR: 0, browTilt: 0, mouthSmile: 0.22, mouthSmirk: 0, mouthPress: 0, sparkle: 0.35 }

/** How much of the pointer each phase lets through: she stays with her work while she works. */
const POINTER_SHARE: Record<Phase, number> = { connecting: 0.6, offline: 0.5, idle: 1, composing: 0.35, thinking: 0.45, responding: 0.4, done: 0.8, trouble: 0.6 }

const THINK_CYCLE_S = 7.5
const THINK_AWAY_S = 2.6
const BLINK = { close: 0.07, hold: 0.035, open: 0.13, gap: 0.12 }

export class Rig {
  private readonly rng: () => number
  private time = 0
  private phase: Phase = 'connecting'
  private phaseTime = 0
  private completed: number | null = null

  // pointer attention
  private accepted: { dx: number; dy: number } | null = null
  private lastMoveAt = -Infinity
  private leftAt: number | null = null
  private engaged = false
  private contactTime = 0
  private readonly pointerWeight = new Damped(0)
  private readonly delayed: Array<{ at: number; yaw: number; pitch: number }> = []
  private lastLook: Angles = { yaw: 0, pitch: 0 }

  // the chain
  private readonly eyeYaw = new Damped(0)
  private readonly eyePitch = new Damped(0)
  private readonly headYaw = new Damped(0)
  private readonly headPitch = new Damped(0)
  private readonly headRoll = new Damped(0)
  private readonly chestYaw = new Damped(0)
  private readonly chestPitch = new Damped(0)
  private interest = 0

  // gesture
  private nodAt: number | null = null
  private confident = false

  // life
  private nextBlinkAt: number
  private blinkAt: number | null = null
  private blinkTwice = false
  private breathPhase = 0
  private readonly weights: Record<ExpressionName, Damped>
  private readonly hairYaw = new Trailing(90, 11)
  private readonly hairPitch = new Trailing(90, 11)
  private readonly hairRoll = new Trailing(90, 11)
  private readonly ribbonYaw = new Trailing(60, 8)
  private readonly ribbonRoll = new Trailing(60, 8)

  private last: Pose | null = null

  constructor(rng: () => number = Math.random) {
    this.rng = rng
    this.nextBlinkAt = 1.2 + rng() * 2
    this.weights = Object.fromEntries(EXPRESSION_NAMES.map((n) => [n, new Damped(0)])) as Record<ExpressionName, Damped>
  }

  update(input: RigInput): Pose {
    const dt = clamp(input.dt, 0, 0.1)
    if (dt === 0 && this.last !== null) return this.last
    this.time += dt
    const t = this.time
    const calm = input.reduced ? 0.35 : 1

    if (input.phase !== this.phase) { this.phase = input.phase; this.phaseTime = 0 } else this.phaseTime += dt
    // The first value is where the count stood when she was mounted, not a turn that just ended.
    if (this.completed === null) this.completed = input.completed
    else if (input.completed !== this.completed) {
      this.completed = input.completed
      // The nod belongs to the moment a turn is shown as done: not to one that ended while another runs on,
      // nor to those that ended while she was hidden.
      if (input.phase === 'done') { this.nodAt = t; this.confident = this.rng() < 0.3 }
    }

    const look = this.attend(input, dt, t)
    const nod = this.nod(t, input.reduced)

    // Chest and head take their share, each slower than the one before; the eyes take what is left.
    const from = { yaw: look.yaw - REST.yaw, pitch: look.pitch - REST.pitch }
    const chestYaw = this.chestYaw.step(clamp(from.yaw * 0.14 * calm, -LIMITS.chest.yaw, LIMITS.chest.yaw), 0.85, dt)
    const chestPitch = this.chestPitch.step(clamp(from.pitch * 0.08 * calm, -LIMITS.chest.pitch, LIMITS.chest.pitch), 0.85, dt)
    // While the head is busy with a gesture, the look pulls on it less.
    const headShare = (1 - 0.7 * nod.weight) * calm
    const headYaw = this.headYaw.step(clamp(from.yaw * 0.46 * headShare, -LIMITS.head.yaw, LIMITS.head.yaw), 0.36, dt)
    const sway = this.phase === 'responding' && !input.reduced ? 1.4 * Math.sin(this.phaseTime * 2 * Math.PI * 0.45) : 0
    const settle = this.phase === 'trouble' ? -3 : this.phase === 'offline' ? -2 : 0
    const headPitch = this.headPitch.step(clamp(from.pitch * 0.5 * headShare + (sway + settle) * calm, -LIMITS.head.pitch, LIMITS.head.pitch), 0.36, dt)
    // A look to the side brings a little tilt with it; and the head is never quite still: a slow drift of
    // its own, which the eyes do not follow (it is the head settling, not a new look).
    const lean = -0.22 * this.headYaw.value
    const drift = input.reduced ? 0.3 : 1
    const headRoll = this.headRoll.step(clamp((this.tilt(dt) + lean) * calm + drift * (0.45 * Math.sin(t * 0.41) + 0.3 * Math.sin(t * 0.97 + 1.3)), -LIMITS.head.roll, LIMITS.head.roll), 0.5, dt)

    const eyeYaw = this.eyeYaw.step(clamp(look.yaw - REST.yaw - headYaw - chestYaw, -LIMITS.eyes.yaw, LIMITS.eyes.yaw), input.reduced ? 0.12 : 0.065, dt)
    // The eyes stay on what she looks at through a nod, as far as they reach.
    const eyePitch = this.eyePitch.step(clamp(look.pitch - REST.pitch - headPitch - nod.pitch - chestPitch, -LIMITS.eyes.pitch, LIMITS.eyes.pitch), input.reduced ? 0.12 : 0.065, dt)

    const bob = drift * (0.3 * Math.sin(t * 0.53 + 0.4) + 0.15 * Math.sin(t * 1.21))
    const sway2 = drift * 0.25 * Math.sin(t * 0.29 + 2.1)
    const head: Turn3 = { yaw: clamp(headYaw + sway2, -LIMITS.head.yaw, LIMITS.head.yaw), pitch: clamp(headPitch + nod.pitch + bob, -LIMITS.head.pitch - 9, LIMITS.head.pitch), roll: headRoll }
    const chest: Turn3 = { yaw: chestYaw, pitch: chestPitch, roll: 0 }

    // Hair hangs: it trails a turn of the head and stays nearer upright than the head does.
    const trail = input.reduced ? 0 : 1
    const whole = { yaw: head.yaw + chest.yaw, pitch: head.pitch + chest.pitch, roll: head.roll }
    const hair: Turn3 = {
      yaw: clamp((this.hairYaw.step(whole.yaw, dt) - whole.yaw) * trail, -LIMITS.hair, LIMITS.hair),
      pitch: clamp((this.hairPitch.step(whole.pitch, dt) - whole.pitch - whole.pitch * 0.35) * trail, -LIMITS.hair, LIMITS.hair),
      roll: clamp((this.hairRoll.step(whole.roll, dt) - whole.roll - whole.roll * 0.5) * trail, -LIMITS.hair, LIMITS.hair),
    }
    const ribbon = {
      yaw: clamp((this.ribbonYaw.step(chest.yaw + head.yaw * 0.3, dt) - chest.yaw - head.yaw * 0.3) * trail, -LIMITS.hair, LIMITS.hair),
      roll: clamp((this.ribbonRoll.step(head.roll * 0.4, dt) - head.roll * 0.4) * trail, -LIMITS.hair, LIMITS.hair),
    }

    this.breathPhase += dt * 2 * Math.PI * (0.21 + 0.02 * Math.sin(t * 0.13))
    const breath = Math.sin(this.breathPhase) * (input.reduced ? 0.5 : 1)

    const face = this.express(dt, t, eyeYaw / LIMITS.eyes.yaw, eyePitch / LIMITS.eyes.pitch)
    const pose: Pose = {
      chest, head, face, breath, hair, ribbon,
      target: look,
      sight: { yaw: REST.yaw + chestYaw + headYaw + eyeYaw, pitch: REST.pitch + chestPitch + head.pitch + eyePitch },
    }
    this.last = pose
    return pose
  }

  /** Where she means to look this frame: the phase's own interest, and the pointer as far as the phase lets it in. */
  private attend(input: RigInput, dt: number, t: number): Angles {
    const scale = Math.max(1, input.scale)
    const own = this.interestOf(input, scale)

    let pointerLook: Angles = this.lastLook
    if (input.tracking && input.pointer !== null) {
      this.leftAt = null
      const p = input.pointer
      if (this.accepted === null || Math.hypot(p.dx - this.accepted.dx, p.dy - this.accepted.dy) > DEAD_ZONE_PX) {
        // Interest arriving after a rest: the head tips a little, once.
        if (!this.engaged) this.interest = 1
        this.accepted = { dx: p.dx, dy: p.dy }
        this.lastMoveAt = t
      }
      this.engaged = t - this.lastMoveAt < IDLE_HOLD_S
    } else if (input.tracking && this.accepted !== null) {
      // Gone from the window: the look is held for a moment, then let go.
      if (this.leftAt === null) this.leftAt = t
      this.engaged = this.engaged && t - this.leftAt < LEAVE_HOLD_S
    } else {
      this.engaged = false
      this.accepted = null
    }

    if (this.accepted !== null) {
      const inContact = Math.hypot(this.accepted.dx, this.accepted.dy) < scale * 1.25
      this.contactTime = inContact && this.engaged ? this.contactTime + dt : 0
      const raw = lookAt(this.accepted.dx, this.accepted.dy, scale)
      // Eye contact is met, then eased: a stare that never breaks reads as fixed, not friendly.
      const eased = this.contactTime % 4.6 > 2.6 ? { yaw: 4, pitch: -2 } : { yaw: 0, pitch: 0 }
      pointerLook = { yaw: softLimit(raw.yaw, LIMITS.look.yaw) + eased.yaw, pitch: softLimit(raw.pitch, LIMITS.look.pitch) + eased.pitch }
    }

    // A reaction takes a moment: what is followed is where the pointer was a little while ago.
    this.delayed.push({ at: t, yaw: pointerLook.yaw, pitch: pointerLook.pitch })
    while (this.delayed.length > 1 && this.delayed[1].at <= t - REACTION_S) this.delayed.shift()
    const reacted = { yaw: this.delayed[0].yaw, pitch: this.delayed[0].pitch }
    this.lastLook = pointerLook

    const weight = this.pointerWeight.step(this.engaged ? 1 : 0, this.engaged ? 0.12 : 0.45, dt)
    const share = clamp(weight, 0, 1) * POINTER_SHARE[this.phase] * (this.thinkingAway() ? 0.25 : 1)
    return { yaw: lerp(own.yaw, reacted.yaw, share), pitch: lerp(own.pitch, reacted.pitch, share) }
  }

  private thinkingAway(): boolean {
    return this.phase === 'thinking' && this.phaseTime % THINK_CYCLE_S < THINK_AWAY_S
  }

  /** What the phase itself looks at, with no pointer. */
  private interestOf(input: RigInput, scale: number): Angles {
    const toward = (share: number): Angles => {
      if (input.focus === null) return REST
      const a = lookAt(input.focus.dx, input.focus.dy, scale)
      return { yaw: lerp(REST.yaw, softLimit(a.yaw, LIMITS.look.yaw), share), pitch: lerp(REST.pitch, softLimit(a.pitch, LIMITS.look.pitch), share) }
    }
    switch (this.phase) {
      case 'composing': return toward(0.55)
      case 'responding': return toward(0.6)
      case 'thinking': {
        if (!this.thinkingAway()) return toward(0.3)
        // Aside and up for a moment, a different side each time, and the same size however long the turn takes.
        const side = Math.floor(this.phaseTime / THINK_CYCLE_S) % 2 === 0 ? 1 : -1
        return { yaw: side > 0 ? 13 : -19, pitch: 9 }
      }
      default: return REST
    }
  }

  private tilt(dt: number): number {
    this.interest = Math.max(0, this.interest - dt / 1.5)
    const curious = 2.5 * this.interest * this.interest
    switch (this.phase) {
      case 'composing': return 3.5
      case 'thinking': return this.thinkingAway() ? 2.5 : 0
      case 'trouble': return -4.5
      case 'offline': return -3
      case 'done': return this.confident ? 2 : 0
      default: return curious
    }
  }

  /** The completion nod: down, back with a small overshoot, still within a second. */
  private nod(t: number, reduced: boolean): { pitch: number; weight: number } {
    if (this.nodAt === null) return { pitch: 0, weight: 0 }
    const at = t - this.nodAt
    if (at >= 1) { this.nodAt = null; return { pitch: 0, weight: 0 } }
    if (reduced) return { pitch: 0, weight: 0 }
    // Eased in and out: down, a small rise past where it started, settled; from wherever the head already is.
    const down = at < 0.62 ? Math.sin((Math.PI * at) / 0.62) ** 2 : 0
    const back = at >= 0.62 ? 0.14 * Math.sin((Math.PI * (at - 0.62)) / 0.38) ** 2 : 0
    return { pitch: -11 * down + 11 * back, weight: at < 0.5 ? 1 : 2 * (1 - at) }
  }

  private express(dt: number, t: number, eyeYaw: number, eyePitch: number): Face {
    const want: Record<ExpressionName, number> = { smile: 0, curious: 0, focused: 0, confident: 0, troubled: 0 }
    switch (this.phase) {
      case 'composing': want.curious = 0.6; break
      case 'thinking': want.focused = 1; break
      case 'responding': want.smile = 0.35; break
      case 'done': if (this.confident) want.confident = 1; else want.smile = 1; break
      case 'trouble': want.troubled = 1; break
      case 'offline': want.troubled = 0.6; break
      default: want.curious = 0.5 * this.interest
    }
    const f = { ...RESTING }
    for (const name of EXPRESSION_NAMES) {
      const w = this.weights[name].step(want[name], 0.22, dt)
      const preset: Preset = EXPRESSIONS[name]
      for (const key of Object.keys(preset) as Array<keyof Preset>) f[key] += (preset[key] ?? 0) * w
    }
    const lid = 1 - this.blink(t)
    return {
      eyeOpenL: clamp(f.eyeOpen, 0, 1.2) * lid,
      eyeOpenR: clamp(f.eyeOpen, 0, 1.2) * lid,
      eyeSmile: clamp(f.eyeSmile, 0, 1),
      browRaiseL: clamp(f.browRaiseL, -1, 1),
      browRaiseR: clamp(f.browRaiseR, -1, 1),
      browTilt: clamp(f.browTilt, -1, 1),
      mouthSmile: clamp(f.mouthSmile, -1, 1),
      mouthSmirk: clamp(f.mouthSmirk, 0, 1),
      mouthPress: clamp(f.mouthPress, 0, 1),
      mouthOpen: 0,
      sparkle: clamp(f.sparkle, 0, 1),
      eyeYaw: clamp(eyeYaw, -1, 1),
      eyePitch: clamp(eyePitch, -1, 1),
    }
  }

  /** How closed the lids are, 0..1. Blinks come at uneven times, and now and then twice. */
  private blink(t: number): number {
    if (this.blinkAt === null && t >= this.nextBlinkAt) {
      this.blinkAt = t
      this.blinkTwice = this.rng() < 0.12
    }
    if (this.blinkAt === null) return 0
    const one = BLINK.close + BLINK.hold + BLINK.open
    let at = t - this.blinkAt
    const whole = this.blinkTwice ? one * 2 + BLINK.gap : one
    if (at >= whole) {
      this.blinkAt = null
      this.nextBlinkAt = t + 2.4 + this.rng() * 2.2 + (this.rng() < 0.25 ? this.rng() * 3 : 0)
      return 0
    }
    if (this.blinkTwice && at >= one) { at -= one + BLINK.gap; if (at < 0) return 0 }
    // Down quickly and gathering speed; up a little slower, easing into the open eye.
    if (at < BLINK.close) return (at / BLINK.close) ** 1.6
    if (at < BLINK.close + BLINK.hold) return 1
    return (1 - (at - BLINK.close - BLINK.hold) / BLINK.open) ** 2
  }
}
