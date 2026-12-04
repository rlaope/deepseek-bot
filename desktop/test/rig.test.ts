/**
 * The companion's motion as numbers: who moves first, what never goes past its range, what a trembling
 * pointer does not cause, and that only an answered turn nods.
 */
import assert from 'node:assert/strict'
import { DEAD_ZONE_PX, LIMITS, REST, Rig, lookAt, type Pose, type RigInput } from '../src/renderer/character/rig.ts'

/** A fixed sequence in place of chance, so a run is the same every time. */
function seeded(seed = 7): () => number {
  let x = seed
  return () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648 }
}
const base: RigInput = { dt: 1 / 60, phase: 'idle', completed: 0, pointer: null, focus: null, scale: 70, tracking: true, reduced: false }
function steps(rig: Rig, seconds: number, input: Partial<RigInput>, each?: (pose: Pose, t: number) => void): Pose {
  let pose = rig.update({ ...base, ...input })
  for (let i = 1; i < Math.round(seconds * 60); i++) { pose = rig.update({ ...base, ...input }); each?.(pose, i / 60) }
  return pose
}
const near = (a: number, b: number, by: number, what: string) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} is not within ${by} of ${b}`)

// at rest she looks where the rest pose says, with the eyes centred
{
  const p = steps(new Rig(seeded()), 2, {})
  near(p.sight.yaw, REST.yaw, 0.5, 'rest yaw')
  near(p.face.eyeYaw, 0, 0.05, 'eyes centred at rest')
}

// eyes, then head, then chest: early in a look the eyes have gone furthest and the chest least
{
  const rig = new Rig(seeded())
  steps(rig, 1, {})
  const far = { dx: -500, dy: 0 }
  const early = steps(rig, 0.22, { pointer: far })
  const eyes = Math.abs(early.face.eyeYaw)
  const head = Math.abs(early.head.yaw) / LIMITS.head.yaw
  const chest = Math.abs(early.chest.yaw) / LIMITS.chest.yaw
  assert.ok(eyes > head && head > chest, `order at 0.22s: eyes ${eyes.toFixed(2)}, head ${head.toFixed(2)}, chest ${chest.toFixed(2)}`)
  // and nothing has moved in the first moment: a reaction takes time
  const rig2 = new Rig(seeded())
  steps(rig2, 1, {})
  const before = rig2.update({ ...base }).face.eyeYaw
  near(steps(rig2, 0.05, { pointer: far }).face.eyeYaw, before, 0.02, 'no movement inside the reaction time')
}

// however far the pointer goes, every part stays inside its range, and the eyes never show only white
{
  const rig = new Rig(seeded())
  for (const pointer of [{ dx: -5000, dy: -5000 }, { dx: 5000, dy: 5000 }, { dx: 5000, dy: -5000 }, { dx: -5000, dy: 5000 }]) {
    steps(rig, 3, { pointer }, (p) => {
      assert.ok(Math.abs(p.face.eyeYaw) <= 1 && Math.abs(p.face.eyePitch) <= 1, 'iris inside the eye')
      assert.ok(Math.abs(p.head.yaw) <= LIMITS.head.yaw + 1e-6 && Math.abs(p.head.roll) <= LIMITS.head.roll + 1e-6, 'neck inside its range')
      assert.ok(Math.abs(p.chest.yaw) <= LIMITS.chest.yaw + 1e-6, 'chest inside its range')
      assert.ok(Math.abs(p.hair.yaw) <= LIMITS.hair && Math.abs(p.hair.roll) <= LIMITS.hair, 'hair inside its range')
    })
  }
}

// a trembling pointer moves nothing; a real move does
{
  const rig = new Rig(seeded())
  const at = { dx: -120, dy: 40 }
  const still = steps(rig, 2, { pointer: at })
  let worst = 0
  for (let n = 0; n < 60; n++) {
    const jitter = { dx: at.dx + (n % 2 === 0 ? 1 : -1) * (DEAD_ZONE_PX - 2), dy: at.dy + ((n % 3) - 1) * 2 }
    const p = rig.update({ ...base, pointer: jitter })
    worst = Math.max(worst, Math.abs(p.target.yaw - still.target.yaw), Math.abs(p.target.pitch - still.target.pitch))
  }
  assert.ok(worst < 1e-6, `a tremble inside the dead zone changes the look by ${worst}`)
  // the control: the same rig does follow a move that is larger than the dead zone
  const moved = steps(rig, 1, { pointer: { dx: at.dx + DEAD_ZONE_PX * 4, dy: at.dy } })
  assert.ok(Math.abs(moved.target.yaw - still.target.yaw) > 1, 'a real move is followed')
}

// no jump between frames: the eyes ease, even when the pointer leaps across the window
{
  const rig = new Rig(seeded())
  steps(rig, 2, { pointer: { dx: -600, dy: 0 } })
  let last = rig.update({ ...base, pointer: { dx: -600, dy: 0 } })
  let biggest = 0
  steps(rig, 1.5, { pointer: { dx: 80, dy: 300 } }, (p) => { biggest = Math.max(biggest, Math.abs(p.sight.yaw - last.sight.yaw)); last = p })
  assert.ok(biggest < 9, `largest change of sight in one frame: ${biggest.toFixed(1)} degrees`)
}

// the pointer on her face is eye contact, both irises together (they are one number: they cannot cross)
{
  const p = steps(new Rig(seeded()), 2, { pointer: { dx: 5, dy: -3 } })
  near(p.sight.yaw, 0, 1, 'eye contact yaw')
  near(p.sight.pitch, 0, 1, 'eye contact pitch')
  const centre = lookAt(0, 0, 70)
  assert.ok(centre.yaw === 0 && centre.pitch === 0)
}

// the pointer stops, or leaves: the look is held for a moment, then goes back to rest
{
  const rig = new Rig(seeded())
  const there = steps(rig, 2, { pointer: { dx: 400, dy: 0 } })
  assert.ok(there.sight.yaw > 15)
  const held = steps(rig, 0.5, { pointer: null })
  assert.ok(held.target.yaw > 15, 'held just after leaving')
  near(steps(rig, 4, { pointer: null }).sight.yaw, REST.yaw, 1, 'back to rest after leaving')
  const rig2 = new Rig(seeded())
  steps(rig2, 2, { pointer: { dx: 400, dy: 0 } })
  near(steps(rig2, 7, { pointer: { dx: 400, dy: 0 } }).sight.yaw, REST.yaw, 1, 'back to rest when the pointer has stopped')
}

// tracking off: the pointer is nothing to her
{
  near(steps(new Rig(seeded()), 2, { pointer: { dx: 500, dy: 200 }, tracking: false }).sight.yaw, REST.yaw, 0.5, 'tracking off')
}

// only an answered turn nods; a turn that only ended does not
{
  const rig = new Rig(seeded())
  steps(rig, 1, {})
  let lowest = 0
  steps(rig, 1.2, { phase: 'idle' }, (p) => { lowest = Math.min(lowest, p.head.pitch) })
  assert.ok(lowest > -1, `no nod when nothing completed (lowest pitch ${lowest.toFixed(1)})`)
  steps(rig, 1.2, { phase: 'done', completed: 1 }, (p) => { lowest = Math.min(lowest, p.head.pitch) })
  assert.ok(lowest < -4, `a nod when a turn completed (lowest pitch ${lowest.toFixed(1)})`)
  // a turn that ended while another runs on does not nod
  let during = 0
  const busy = new Rig(seeded())
  steps(busy, 1, { phase: 'thinking' })
  steps(busy, 1.2, { phase: 'thinking', completed: 1 }, (p) => { during = Math.min(during, p.head.pitch) })
  assert.ok(during > -1, `no nod while another turn runs (lowest pitch ${during.toFixed(1)})`)
  const after = steps(rig, 2, { phase: 'idle', completed: 1 })
  near(after.head.pitch, 0, 0.5, 'still again after the nod')
  // the count she is mounted with is not a completion
  const late = new Rig(seeded())
  let dip = 0
  steps(late, 1.2, { completed: 5 }, (p) => { dip = Math.min(dip, p.head.pitch) })
  assert.ok(dip > -1, 'no nod for turns that ended before she was there')
}

// long work does not grow: the tenth cycle of thinking moves no more than the first
{
  const rig = new Rig(seeded())
  const span = (from: number) => { let max = 0; steps(rig, from, { phase: 'thinking' }, (p) => { max = Math.max(max, Math.abs(p.head.yaw), Math.abs(p.head.pitch)) }); return max }
  const first = span(15)
  steps(rig, 120, { phase: 'thinking' })
  const later = span(15)
  assert.ok(later <= first + 0.01, `thinking after two minutes moves ${later.toFixed(2)}, at first ${first.toFixed(2)}`)
  assert.ok(first > 2, 'and she does look aside while thinking')
}

// expressions: thinking closes the mouth, trouble lowers the brows' outer ends, and no phase opens the mouth
{
  const face = (phase: RigInput['phase']) => steps(new Rig(seeded()), 2, { phase }).face
  assert.ok(face('thinking').mouthPress > 0.6)
  assert.ok(face('trouble').browTilt > 0.5 && face('trouble').mouthSmile < 0)
  assert.ok(face('done').mouthSmile > face('idle').mouthSmile)
  for (const phase of ['connecting', 'offline', 'idle', 'composing', 'thinking', 'responding', 'done', 'trouble'] as const) assert.equal(face(phase).mouthOpen, 0, `${phase}: the mouth only opens for a voice`)
}

// she blinks, at uneven times, and the eyes open again
{
  const rig = new Rig(seeded())
  const closedAt: number[] = []
  let was = false
  steps(rig, 60, {}, (p, t) => { const closed = p.face.eyeOpenL < 0.2; if (closed && !was) closedAt.push(t); was = closed })
  assert.ok(closedAt.length >= 8 && closedAt.length <= 30, `${closedAt.length} blinks in a minute`)
  const gaps = closedAt.slice(1).map((t, i) => t - closedAt[i])
  assert.ok(Math.max(...gaps) - Math.min(...gaps) > 1, 'blinks are not evenly spaced')
  assert.ok(gaps.some((g) => g < 0.6), 'now and then twice')
}

// a blink closes quickly and opens a little slower, with the lids really shut in between
{
  const rig = new Rig(seeded())
  let prev = 1
  let closing = 0
  let opening = 0
  let shut = false
  steps(rig, 30, {}, (p) => {
    const o = p.face.eyeOpenL
    if (o < 0.02) shut = true
    if (o < prev && o < 0.95) closing++
    if (o > prev && o < 0.95) opening++
    prev = o
  })
  assert.ok(shut, 'the lids close all the way')
  assert.ok(closing < opening, `frames closing ${closing}, opening ${opening}`)
}

// idle is never still: the head drifts and tilts a little on its own, and the look stays where it was
{
  const rig = new Rig(seeded())
  steps(rig, 2, {})
  let lo = Infinity, hi = -Infinity, far = 0
  steps(rig, 12, {}, (p) => { lo = Math.min(lo, p.head.roll); hi = Math.max(hi, p.head.roll); far = Math.max(far, Math.abs(p.sight.yaw - REST.yaw)) })
  assert.ok(hi - lo > 1, `head tilt moves by ${(hi - lo).toFixed(2)} degrees at rest`)
  assert.ok(far < 1, `the look strays ${far.toFixed(2)} degrees at rest`)
}

// the nod starts and ends gently: no jump in the head from one frame to the next
{
  const rig = new Rig(seeded())
  steps(rig, 1, { pointer: { dx: -300, dy: 0 } })
  let last = rig.update({ ...base, pointer: { dx: -300, dy: 0 } }).head.pitch
  let step = 0
  let first = -1
  steps(rig, 1.3, { phase: 'done', completed: 1, pointer: { dx: -300, dy: 0 } }, (p) => {
    const d = Math.abs(p.head.pitch - last)
    if (first < 0) first = d
    step = Math.max(step, d)
    last = p.head.pitch
  })
  assert.ok(first < 0.3, `the nod's first frame moves ${first.toFixed(2)} degrees`)
  assert.ok(step < 1.2, `the largest change in one frame is ${step.toFixed(2)} degrees`)
}

// less motion: the head hardly turns, the eyes still find the pointer, and there is no nod
{
  const rig = new Rig(seeded())
  const p = steps(rig, 3, { pointer: { dx: -500, dy: 0 }, reduced: true })
  assert.ok(Math.abs(p.head.yaw) < 6 && Math.abs(p.face.eyeYaw) > 0.5)
  let lowest = 0
  steps(rig, 1.2, { phase: 'done', completed: 1, reduced: true }, (q) => { lowest = Math.min(lowest, q.head.pitch) })
  assert.ok(lowest > -1.5, 'no nod with less motion')
}

// a frame that took too long, or none at all, breaks nothing
{
  const rig = new Rig(seeded())
  for (const dt of [0, 5, 0.0001, 60, 0]) {
    const p = rig.update({ ...base, dt, pointer: { dx: 300, dy: -200 } })
    for (const v of [p.head.yaw, p.head.pitch, p.head.roll, p.chest.yaw, p.sight.yaw, p.sight.pitch, p.hair.yaw, p.ribbon.roll, p.breath, p.face.eyeOpenL]) assert.ok(Number.isFinite(v))
  }
}

// composing glances toward the input box: the focus point, not the rest pose
{
  const box = { dx: -260, dy: 240 }
  const toward = steps(new Rig(seeded()), 2, { phase: 'composing', focus: box }).target
  const without = steps(new Rig(seeded()), 2, { phase: 'composing' }).target
  near(without.yaw, REST.yaw, 0.01, 'no focus: rest')
  assert.ok(toward.yaw < REST.yaw - 4, `the look goes left toward the box: ${toward.yaw}`)
  assert.ok(toward.pitch < REST.pitch - 4, `and down toward it: ${toward.pitch}`)
}

// how much the pointer counts depends on the phase: fully at idle, about a third while composing
{
  const pointer = { dx: 400, dy: 0 }
  const idle = steps(new Rig(seeded()), 1.5, { pointer }).target.yaw - REST.yaw
  const composing = steps(new Rig(seeded()), 1.5, { phase: 'composing', pointer }).target.yaw - REST.yaw
  assert.ok(idle > 5, `idle follows the pointer: ${idle}`)
  near(composing / idle, 0.35, 0.05, 'composing share of the pointer')
}

// eye contact is met, then eased off after its hold: the look moves a little aside
{
  const rig = new Rig(seeded())
  const onFace = { dx: 4, dy: 4 }
  const met = steps(rig, 2, { pointer: onFace }).target
  near(met.yaw, 0, 0.5, 'eye contact: at the viewer')
  const eased = steps(rig, 1.2, { pointer: onFace }).target
  assert.ok(eased.yaw > 3 && eased.pitch < -1, `after the hold the look is eased off: ${eased.yaw}, ${eased.pitch}`)
}

// breath rises and falls, and the hair and the bow trail a turn of the head, then settle
{
  const rig = new Rig(seeded())
  let low = 1
  let high = -1
  steps(rig, 6, {}, (p) => { low = Math.min(low, p.breath); high = Math.max(high, p.breath) })
  assert.ok(low < -0.9 && high > 0.9, `breath: ${low}..${high}`)
  let hair = 0
  let ribbon = 0
  steps(rig, 1.5, { pointer: { dx: 600, dy: 0 } }, (p) => { hair = Math.max(hair, Math.abs(p.hair.yaw)); ribbon = Math.max(ribbon, Math.abs(p.ribbon.yaw)) })
  assert.ok(hair > 0.5, `hair trails the turn: ${hair}`)
  assert.ok(ribbon > 0.2, `the bow trails the turn: ${ribbon}`)
  const settled = steps(rig, 2, { pointer: { dx: 600, dy: 0 } })
  assert.ok(Math.abs(settled.hair.yaw) < hair / 3, `hair settles: ${settled.hair.yaw}`)
}

// offline: the head settles a little down and tips, compared with idle at the same moment
{
  const mean = (phase: RigInput['phase']) => {
    let pitch = 0
    let roll = 0
    steps(new Rig(seeded()), 4, { phase }, (p, t) => { if (t >= 2) { pitch += p.head.pitch; roll += p.head.roll } })
    return { pitch, roll }
  }
  const idle = mean('idle')
  const offline = mean('offline')
  const frames = 2 * 60
  assert.ok((idle.pitch - offline.pitch) / frames > 1, `offline head lower: ${(idle.pitch - offline.pitch) / frames}`)
  assert.ok((idle.roll - offline.roll) / frames > 1, `offline head tipped: ${(idle.roll - offline.roll) / frames}`)
}

process.stdout.write('rig: ok\n')
