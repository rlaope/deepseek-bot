/**
 * The companion drawn as a layered 2D puppet: one illustration cut into layers by `art/prepare.py`, moved by
 * a fragment shader. Every pixel asks "which point of the picture lands here?" and walks the moves back:
 * breath and chest, the bow, then the head (tilt around the neck, turn as depth parallax), the ahoge and
 * the fin ears, then hair sway, then the face's own parts (lids, irises, brows, mouth).
 *
 * The numbers come from `Pose` (rig.ts); the landmarks from `avatar/rig.json`, measured from the art.
 */
import rig from '../avatar/rig.json'
import type { Pose } from './rig.ts'

export const ART = rig
const LAYERS = ['body', 'iris', 'brows', 'closed', 'happy', 'eyes', 'sway'] as const
const FILES: Record<(typeof LAYERS)[number], string> = {
  body: 'body.webp', iris: 'iris.webp', brows: 'brows.webp', closed: 'closed.webp', happy: 'happy.webp', eyes: 'eyes.png', sway: 'sway.png',
}
/** Layers whose channels are data, not colour: uploaded as they are. */
const DATA = new Set(['eyes', 'sway'])

/** How far each move goes, in pixels of the art, per degree or per unit of the pose. */
const MOVE = {
  yaw: 1.8,
  pitch: 1.2,
  /** The flat picture takes only part of a 3D head's tilt before it looks bent. */
  roll: 0.7,
  breath: 1.2,
  chest: 1.6,
  hairFollow: 0.9,
  hairSwing: 1.6,
  bow: 1.2,
  brow: 14,
  browTilt: 12,
  mouthCurve: 20,
  mouthSmirk: 9,
  ahoge: 1.8,
  ear: 1.6,
}

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D tBody, tIris, tBrows, tClosed, tHappy, tEyes, tSway;
uniform vec2 uSize;
uniform vec4 uView;       // the art's top-left in device pixels (from the canvas top), its scale, the canvas height
uniform float uLod, uAA;
uniform vec2 uFace;
uniform float uFaceR, uChin, uShoulders;
uniform vec2 uPivot;
uniform vec2 uTurn;
uniform vec2 uHeadCentre, uHeadRadii;
uniform float uBackTurn;
uniform float uRoll, uBreath, uChest;
uniform vec2 uHair;
uniform vec4 uEyeBox[2];
uniform vec2 uIrisShift;
uniform float uLid[2], uClosedMix[2], uLowTravel[2], uLash[2];
uniform vec3 uLidSkin[2];
uniform float uLow, uHappy, uSparkle;
uniform vec4 uBrow[2];    // centre, half width, inner side (+1 right, -1 left)
uniform vec2 uBrowMove[2];// raise and inner-end lift, in pixels
uniform vec4 uMouth;      // centre, half width, unused
uniform vec3 uMouthMove;  // curve, one-sided corner, press
uniform vec4 uAhogeBox, uBowBox;
uniform vec4 uEarBox[2];
uniform vec2 uAhogeRoot, uBowRoot;
uniform vec2 uEarRoot[2];
uniform float uAhoge, uBow;
uniform float uEar[2];
out vec4 outColor;

vec4 tex(sampler2D s, vec2 p) { return textureLod(s, p / uSize, uLod); }
vec4 over(vec4 under, vec4 top) { return top + under * (1.0 - top.a); }

float inBox(vec2 p, vec4 b, float feather) {
  b += vec4(feather, feather, -feather, -feather);
  vec2 lo = smoothstep(b.xy - feather, b.xy + feather, p);
  vec2 hi = 1.0 - smoothstep(b.zw - feather, b.zw + feather, p);
  return lo.x * lo.y * hi.x * hi.y;
}

// A part that hangs from a point and swings around it: still at the point, the whole swing at its far end.
vec2 swing(vec2 p, vec4 box, vec2 root, float angle) {
  float reach = 0.7 * length(box.zw - box.xy);
  float w = inBox(p, box, 40.0) * smoothstep(8.0, reach, length(p - root));
  float a = -angle * w;
  vec2 d = p - root;
  float c = cos(a), s = sin(a);
  return root + vec2(c * d.x - s * d.y, s * d.x + c * d.y);
}

float hairness(vec4 c) {
  vec3 rgb = c.rgb / max(c.a, 1e-3);
  return smoothstep(0.06, 0.16, rgb.b - rgb.r);
}

vec4 eyeContent(vec2 p) {
  vec4 c = tex(tBody, p);
  float open = tex(tEyes, p).r;
  if (open > 0.0) {
    vec4 ir = tex(tIris, p - uIrisShift);
    ir.rgb *= 1.0 + 0.1 * (uSparkle - 0.35);
    c = c * (1.0 - ir.a * open) + ir * open;
  }
  return c;
}

vec4 eyeAt(vec2 p, int i) {
  vec4 e = tex(tEyes, p);
  float up = (e.g - 0.5) * 128.0;   // below the upper lid line: positive
  float lo = (e.b - 0.5) * 128.0;   // above the lower lid line: positive
  // The upper lid: its lash band slides down over the eye; the skin above it stretches.
  float drop = tex(tSway, p).b * 128.0 * uLid[i];
  vec2 s = p - vec2(0.0, drop * smoothstep(-uLash[i] - 30.0, -uLash[i], up));
  float lid = 1.0 - smoothstep(-uAA, uAA, (tex(tEyes, s).g - 0.5) * 128.0);
  // The lower lid rises, as in a smile.
  float rise = uLowTravel[i] * uLow;
  vec2 sl = p + vec2(0.0, rise * smoothstep(-40.0, -10.0, lo));
  float low = 1.0 - smoothstep(-uAA, uAA, (tex(tEyes, sl).b - 0.5) * 128.0);
  vec4 c = eyeContent(p);
  c = mix(c, tex(tBody, sl), low);
  // Hair hanging in front of the lid stays where it is: what slides is skin and lashes.
  vec4 lidC = tex(tBody, s);
  lidC.rgb = mix(lidC.rgb, uLidSkin[i] * lidC.a, hairness(lidC));
  c = mix(c, lidC, lid);
  vec4 here = tex(tBody, p);
  c = mix(c, here, hairness(here) * (1.0 - e.r));
  return over(c, tex(tClosed, p) * uClosedMix[i]);
}

vec2 mouthWarp(vec2 p) {
  vec2 d = p - uMouth.xy;
  float t = d.x / uMouth.z;
  float fx = 1.0 - smoothstep(1.0, 1.8, abs(t));
  float fy = 1.0 - smoothstep(12.0, 28.0, abs(d.y));
  float w = fx * fy;
  if (w <= 0.0) return p;
  float tc = min(t * t, 1.0);
  float dy = -uMouthMove.x * tc - uMouthMove.y * smoothstep(0.0, 1.0, t);
  float sx = 1.0 + 0.22 * uMouthMove.z;
  return vec2(uMouth.x + d.x * mix(1.0, sx, w), p.y - dy * w);
}

vec4 browsAt(vec2 p) {
  vec4 c = vec4(0.0);
  for (int i = 0; i < 2; i++) {
    vec2 d = p - uBrow[i].xy;
    if (abs(d.x) > uBrow[i].z + 30.0 || abs(d.y) > 40.0) continue;
    float t = clamp(d.x / uBrow[i].z, -1.3, 1.3) * uBrow[i].w;
    float dy = -uBrowMove[i].x - uBrowMove[i].y * t;
    c = over(c, tex(tBrows, p - vec2(0.0, dy)));
  }
  return c;
}

vec4 faceAt(vec2 p) {
  vec2 pm = mouthWarp(p);
  vec4 c;
  if (all(greaterThanEqual(p, uEyeBox[0].xy)) && all(lessThan(p, uEyeBox[0].zw))) c = eyeAt(p, 0);
  else if (all(greaterThanEqual(p, uEyeBox[1].xy)) && all(lessThan(p, uEyeBox[1].zw))) c = eyeAt(p, 1);
  else c = tex(tBody, pm);
  if (uHappy > 0.0) c = mix(c, over(c, tex(tHappy, pm)), uHappy);
  return over(c, browsAt(p));
}

void main() {
  vec2 frag = vec2(gl_FragCoord.x, uView.w - gl_FragCoord.y);
  vec2 q = (frag - uView.xy) / uView.z;

  // Breath: the upper body rises a little and the head rides along; the bottom of the frame stays.
  vec2 p = q + vec2(0.0, uBreath * (1.0 - smoothstep(uShoulders, uSize.y * 1.2, q.y)));
  // The chest turns a little: its middle moves most.
  float torso = smoothstep(uChin, uShoulders, p.y) * (1.0 - smoothstep(uFaceR * 0.5, uFaceR * 2.6, abs(p.x - uFace.x)));
  p.x -= uChest * torso;
  // The bow at the collar swings from its knot.
  p = swing(p, uBowBox, uBowRoot, uBow);

  // The head: everything above the chin, fading out down the neck to the shoulders.
  float head = 1.0 - smoothstep(uChin - 0.05 * uFaceR, uShoulders + 0.1 * uFaceR, p.y);
  float ang = uRoll * head;
  vec2 d = p - uPivot;
  float cs = cos(ang), sn = sin(ang);
  p = uPivot + vec2(cs * d.x + sn * d.y, -sn * d.x + cs * d.y);
  // The turn, as one head: all of it shifts a little; on top of that a dome over the front (face and fringe
  // alike, flat across the eyes so they keep their shapes) shifts most, and the far cheek takes up the
  // difference. The sides and the back (side hair, ears) lag a little the other way.
  vec2 rel = (p - uHeadCentre) / uHeadRadii;
  float front = 1.0 - smoothstep(0.42, 1.0, length(rel));
  p.x -= head * (uTurn.x * (0.35 + 0.65 * front) - uBackTurn * (1.0 - front));
  // A nod moves the whole head about the neck, the face a little more than the skull's outline.
  p.y -= head * uTurn.y * (0.55 + 0.45 * front);
  // On the head: the ahoge and the fin ears trail its moves.
  p = swing(p, uAhogeBox, uAhogeRoot, uAhoge);
  p = swing(p, uEarBox[0], uEarRoot[0], uEar[0]);
  p = swing(p, uEarBox[1], uEarRoot[1], uEar[1]);

  // The long hair trails.
  p -= uHair * tex(tSway, p).r;

  if (any(lessThan(p, vec2(0.0))) || any(greaterThanEqual(p, uSize))) { outColor = vec4(0.0); return; }
  vec2 f = (p - uFace) / uFaceR;
  outColor = dot(f, f) < 2.6 ? faceAt(p) : tex(tBody, p);
  // The frame cuts her at the waist: the hair and the dress fade out there instead of ending in a line.
  outColor *= 1.0 - smoothstep(uSize.y * 0.9, uSize.y, q.y);
}`

export interface Viewport {
  /** Canvas size in device pixels. */
  width: number
  height: number
}

export interface Puppet {
  /** False until every layer has loaded. */
  ready(): boolean
  draw(pose: Pose, view: Viewport): void
  dispose(): void
}

const smoothstep = (a: number, b: number, v: number) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t) }
const rad = (deg: number) => (deg * Math.PI) / 180
/**
 * How far the lid itself slides before the closed-eye picture takes over. Further than this the stretched
 * skin above the lid starts to drag the lashes' flicks; in a blink the take-over lasts a frame or two.
 */
const LID_SLIDE = 0.5
const clampDeg = (v: number, max: number) => Math.max(-max, Math.min(max, v))

/** Where the art sits in a box of this size: whole, centred across, standing on the bottom edge. */
export function fit(width: number, height: number): { x: number; y: number; scale: number } {
  const [w, h] = ART.size
  const scale = Math.min(width / w, height / h)
  return { x: (width - w * scale) / 2, y: height - h * scale, scale }
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`shader: ${gl.getShaderInfoLog(shader)}`)
  return shader
}

/** Starts loading the layers; `onFail` is called once if any of them cannot be loaded. */
export function createPuppet(gl: WebGL2RenderingContext, base: string, onFail: (reason: string) => void): Puppet {
  const program = gl.createProgram()!
  const shaders = [compile(gl, gl.VERTEX_SHADER, VERTEX), compile(gl, gl.FRAGMENT_SHADER, FRAGMENT)]
  for (const shader of shaders) gl.attachShader(program, shader)
  gl.linkProgram(program)
  // Linked, the program keeps what it needs: the shaders themselves are not kept.
  for (const shader of shaders) { gl.detachShader(program, shader); gl.deleteShader(shader) }
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`shader: ${gl.getProgramInfoLog(program)}`)
  const vao = gl.createVertexArray()
  const uniforms = new Map<string, WebGLUniformLocation | null>()
  const u = (name: string) => {
    if (!uniforms.has(name)) uniforms.set(name, gl.getUniformLocation(program, name))
    return uniforms.get(name)!
  }

  const textures: WebGLTexture[] = []
  let loaded = 0
  let failed = false
  let disposed = false
  LAYERS.forEach((name, unit) => {
    const texture = gl.createTexture()!
    textures.push(texture)
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => {
      if (disposed || failed || gl.isContextLost()) return
      try { upload() } catch (e) {
        failed = true
        onFail(`her pictures could not be used: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const upload = () => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      const data = DATA.has(name)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !data)
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, data ? gl.NONE : gl.BROWSER_DEFAULT_WEBGL)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image)
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      loaded++
    }
    image.onerror = () => {
      if (failed || disposed) return
      failed = true
      onFail('her pictures did not load')
    }
    image.src = `${base}/${FILES[name]}`
  })

  gl.useProgram(program)
  LAYERS.forEach((name, unit) => gl.uniform1i(u(`t${name[0].toUpperCase()}${name.slice(1)}`), unit))
  const [w, h] = ART.size
  gl.uniform2f(u('uSize'), w, h)
  gl.uniform2f(u('uFace'), ART.face.centre[0], ART.face.centre[1])
  gl.uniform1f(u('uFaceR'), ART.face.radius)
  gl.uniform1f(u('uChin'), ART.face.chin)
  gl.uniform1f(u('uShoulders'), ART.shoulders)
  gl.uniform2f(u('uPivot'), ART.neck[0], ART.neck[1])
  // The skull: centred a little above the middle of the face, reaching out to the side hair and up to the headband.
  gl.uniform2f(u('uHeadCentre'), ART.face.centre[0], ART.face.centre[1] - 0.25 * ART.face.radius)
  gl.uniform2f(u('uHeadRadii'), 1.75 * ART.face.radius, 2.1 * ART.face.radius)
  ART.eyes.forEach((eye, i) => {
    gl.uniform4f(u(`uEyeBox[${i}]`), eye.box[0], eye.box[1], eye.box[2], eye.box[3])
    gl.uniform1f(u(`uLowTravel[${i}]`), 0.42 * (eye.open[3] - eye.open[1]))
    gl.uniform1f(u(`uLash[${i}]`), eye.lash)
    gl.uniform3f(u(`uLidSkin[${i}]`), eye.skin[0], eye.skin[1], eye.skin[2])
  })
  ART.brows.forEach((brow, i) => {
    // The inner end of each brow is the one nearer the middle of the face.
    gl.uniform4f(u(`uBrow[${i}]`), brow.centre[0], brow.centre[1], brow.halfWidth, brow.centre[0] < ART.face.centre[0] ? 1 : -1)
  })
  const box = (name: string, b: number[]) => gl.uniform4f(u(name), b[0], b[1], b[2], b[3])
  box('uAhogeBox', ART.ahoge.box)
  gl.uniform2f(u('uAhogeRoot'), ART.ahoge.root[0], ART.ahoge.root[1])
  box('uBowBox', ART.bow.box)
  gl.uniform2f(u('uBowRoot'), ART.bow.root[0], ART.bow.root[1])
  ART.ears.forEach((ear, i) => {
    box(`uEarBox[${i}]`, ear.box)
    gl.uniform2f(u(`uEarRoot[${i}]`), ear.root[0], ear.root[1])
  })
  const mouthHalf = (ART.mouth.right[0] - ART.mouth.left[0]) / 2
  gl.uniform4f(u('uMouth'), ART.mouth.centre[0], ART.mouth.centre[1], mouthHalf, 0)
  const slide = [Math.min(...ART.eyes.map((e) => e.slide[0])), Math.min(...ART.eyes.map((e) => e.slide[1]))]

  return {
    ready: () => loaded === LAYERS.length && !failed,
    draw(pose, view) {
      gl.viewport(0, 0, view.width, view.height)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      if (loaded !== LAYERS.length || failed) return
      gl.useProgram(program)
      gl.bindVertexArray(vao)
      LAYERS.forEach((_, unit) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, textures[unit]) })

      const at = fit(view.width, view.height)
      gl.uniform4f(u('uView'), at.x, at.y, at.scale, view.height)
      // Drawn smaller than the art: a little sharper than the plain mip level, which would soften the face.
      gl.uniform1f(u('uLod'), Math.max(0, Math.log2(1 / at.scale) - 0.4))
      gl.uniform1f(u('uAA'), Math.max(0.7, 0.6 / at.scale))

      const { head, chest, face, hair, ribbon } = pose
      const turnX = (head.yaw + 0.5 * chest.yaw) * MOVE.yaw
      gl.uniform2f(u('uTurn'), turnX, -(head.pitch + 0.5 * chest.pitch) * MOVE.pitch)
      // The back of the head trails the turn a little, the other way: the hair there swings late.
      gl.uniform1f(u('uBackTurn'), 0.2 * turnX - MOVE.yaw * 0.5 * hair.yaw)
      // A positive roll tips the top of the head toward the viewer's left: counterclockwise on screen.
      gl.uniform1f(u('uRoll'), -rad(head.roll) * MOVE.roll)
      gl.uniform1f(u('uBreath'), pose.breath * MOVE.breath)
      gl.uniform1f(u('uChest'), chest.yaw * MOVE.chest)
      // The tips follow the head late (hair.yaw is how far they trail it) and swing with the tilt.
      const whole = head.yaw + chest.yaw
      gl.uniform2f(u('uHair'), MOVE.hairFollow * (whole + hair.yaw) + MOVE.hairSwing * hair.roll, -0.5 * hair.pitch)
      gl.uniform1f(u('uBow'), rad(clampDeg(MOVE.bow * (ribbon.roll + 0.6 * ribbon.yaw), 8)))
      // The ahoge bobs and sways with what the hair trails; the fin ears flap together, mirrored.
      gl.uniform1f(u('uAhoge'), rad(clampDeg(MOVE.ahoge * (hair.roll + 0.8 * hair.yaw - 0.9 * hair.pitch), 12)))
      const flap = rad(clampDeg(MOVE.ear * (hair.pitch + 0.4 * hair.roll), 10))
      gl.uniform1f(u('uEar[0]'), flap)
      gl.uniform1f(u('uEar[1]'), -flap)

      gl.uniform2f(u('uIrisShift'), face.eyeYaw * slide[0], -face.eyePitch * slide[1])
      gl.uniform1f(u('uSparkle'), face.sparkle)
      // The full smile closes the eyes into happy arcs: the lids come down first, then the arcs replace the
      // closed eyes within a frame or two (a slow blend of two pictures would show both). A half smile (the
      // raised corner) only squints.
      const glad = face.eyeSmile * (1 - face.mouthSmirk)
      const shut = ART.happy ? smoothstep(0.2, 0.28, glad) : 0
      const happy = ART.happy ? smoothstep(0.29, 0.31, glad) : 0
      gl.uniform1f(u('uHappy'), happy)
      gl.uniform1f(u('uLow'), face.eyeSmile * (1 - shut))
      // Eye 0 is on the viewer's left: her right eye.
      ;[face.eyeOpenR, face.eyeOpenL].forEach((open, i) => {
        const closing = Math.max(1 - Math.pow(Math.min(Math.max(open, 0), 1), 1.5), shut)
        // The lid slides part of the way: a held half-lid (focused, troubled) is the lid, and a blink is
        // finished by the closed-eye picture.
        gl.uniform1f(u(`uLid[${i}]`), Math.min(closing, LID_SLIDE))
        gl.uniform1f(u(`uClosedMix[${i}]`), smoothstep(LID_SLIDE - 0.04, LID_SLIDE + 0.06, closing))
      })
      ;[face.browRaiseR, face.browRaiseL].forEach((raise, i) => {
        gl.uniform2f(u(`uBrowMove[${i}]`), raise * MOVE.brow, face.browTilt * MOVE.browTilt)
      })
      gl.uniform3f(u('uMouthMove'), (face.mouthSmile - 0.22) * MOVE.mouthCurve * (1 - happy), face.mouthSmirk * MOVE.mouthSmirk, face.mouthPress)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
    dispose() {
      disposed = true
      for (const t of textures) gl.deleteTexture(t)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(program)
    },
  }
}
