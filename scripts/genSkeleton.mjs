// Models, animates and renders anycut's skeleton: resources/effects/skeleton-pull.png, used by the
// Skeleton pull-down animation. It walks in from the left, turns to the viewer, reaches up, takes
// hold of the picture's top edge and drags it down.
//
// Our own model: bones are tapered rods, balls and egg shapes in 3D, drawn front to back into a depth
// buffer and lit from the upper left. The sockets of the skull are hollows cut out of it.
// One unit is the picture's height, y runs down. Sheet size, frame rate and the pull's timing must
// match src/shared/fx/skeletonPull.ts.
//
//   node scripts/genSkeleton.mjs   (a few seconds; pass a frame number to render only that one, big)
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const [W, H, COLS, FIRST, LAST] = [400, 512, 10, 6, 44]
const PULL_START = 21
const PULL_END = 44
const PULL_POWER = 2.15
const only = process.argv[2] ? Number(process.argv[2]) : null
const SS = only === null ? 2 : 3 // samples per pixel side

const clamp01 = (v) => Math.min(1, Math.max(0, v))
const mix = (a, b, t) => a + (b - a) * t
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
/** Value at frame f from [frame, value] pairs, eased between them. */
const keyed = (f, keys) => {
  if (f <= keys[0][0]) return keys[0][1]
  for (let i = 1; i < keys.length; i++) {
    if (f <= keys[i][0]) {
      const t = smooth(keys[i - 1][0], keys[i][0], f)
      const [a, b] = [keys[i - 1][1], keys[i][1]]
      return Array.isArray(a) ? a.map((v, k) => mix(v, b[k], t)) : mix(a, b, t)
    }
  }
  return keys[keys.length - 1][1]
}

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len = (a) => Math.sqrt(dot(a, a))
const unit = (a) => mul(a, 1 / (len(a) || 1))
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
/** Between two points; z points at the viewer. */
const lerp = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]

/** Collects shapes in the body's own space and places them in the picture. */
class Model {
  constructor(yaw, lean, origin) {
    this.shapes = []
    this.hollows = []
    this.origin = origin
    const [c, s, cl, sl] = [Math.cos(yaw), Math.sin(yaw), Math.cos(lean), Math.sin(lean)]
    // Lean forward (about x), then turn (about y). The body faces +z; turned 90° it faces right.
    this.turn = (p) => {
      const [y, z] = [p[1] * cl + p[2] * sl, -p[1] * sl + p[2] * cl]
      return [p[0] * c + z * s, y, -p[0] * s + z * c]
    }
    this.place = (p) => add(this.turn(sub(p, [0, 0, 0])), origin)
  }
  rod(a, b, ra, rb = ra, tone = 1) {
    this.shapes.push({ kind: 'rod', a: this.place(a), b: this.place(b), ra, rb, tone })
  }
  ball(c, r, tone = 1) {
    this.rod(c, c, r, r, tone)
  }
  /** Ellipsoid with half-axes r along the directions `axes` (default: the body's). */
  egg(c, r, tone = 1, axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], hollow = false) {
    const inv = axes.map((x, i) => mul(this.turn(unit(x)), 1 / r[i]))
    ;(hollow ? this.hollows : this.shapes).push({ kind: 'egg', c: this.place(c), inv, reach: Math.max(...r), tone })
  }
  tube(points, r, tone = 1) {
    for (let i = 1; i < points.length; i++) this.rod(points[i - 1], points[i], Array.isArray(r) ? mix(r[0], r[1], (i - 1) / (points.length - 1)) : r, Array.isArray(r) ? mix(r[0], r[1], i / (points.length - 1)) : r, tone)
  }
  /** A long bone: a waisted shaft and knobbly ends. */
  bone(a, b, r, headA = 1.5, headB = 1.5) {
    const m = lerp(a, b, 0.5)
    this.rod(a, m, r * 1.12, r * 0.82)
    this.rod(m, b, r * 0.82, r * 1.12)
    const side = unit(cross(sub(b, a), [0.3, 0.2, 1]))
    for (const [p, q, k] of [[a, b, headA], [b, a, headB]]) {
      const inwards = mul(unit(sub(q, p)), r * 0.5)
      this.ball(add(add(p, inwards), mul(side, r * 0.55)), r * k * 0.8)
      this.ball(add(add(p, inwards), mul(side, -r * 0.55)), r * k * 0.8)
    }
  }
}

/** Middle joint of a limb from a to c with bone lengths l1, l2, bent towards `pole`. */
function bend(a, c, l1, l2, pole) {
  const d = sub(c, a)
  const far = Math.min(len(d), (l1 + l2) * 0.999)
  const dir = unit(d)
  const along = (l1 * l1 - l2 * l2 + far * far) / (2 * far)
  const out = Math.sqrt(Math.max(0, l1 * l1 - along * along))
  const p = unit(sub(pole, mul(dir, dot(pole, dir))))
  return { joint: add(a, add(mul(dir, along), mul(p, out))), end: add(a, mul(dir, far)) }
}

function skull(m, y, nod) {
  // Its own little tilt: shapes are placed around the jaw joint.
  const [c, s] = [Math.cos(nod), Math.sin(nod)]
  const at = (x, dy, z) => [x, y + dy * c + z * s, z * c - dy * s + 0.012]
  const axes = [[1, 0, 0], [0, c, -s], [0, s, c]]
  const egg = (p, r, tone = 1, hollow = false) => m.egg(at(...p), r, tone, axes, hollow)
  egg([0, -0.064, -0.014], [0.0465, 0.049, 0.06]) // brain case
  egg([0, -0.034, -0.03], [0.036, 0.03, 0.036], 0.95) // back of the head
  egg([0, -0.058, 0.016], [0.0435, 0.041, 0.036]) // forehead
  egg([0, -0.034, 0.03], [0.0365, 0.015, 0.0225]) // brow
  egg([0, -0.012, 0.028], [0.0265, 0.026, 0.024]) // face
  egg([0, 0.006, 0.03], [0.0205, 0.012, 0.0205], 0.97) // upper jaw
  for (const x of [-1, 1]) {
    egg([x * 0.027, -0.013, 0.03], [0.0125, 0.0125, 0.016]) // cheekbone
    m.rod(at(x * 0.034, -0.018, 0.024), at(x * 0.043, -0.021, -0.014), 0.0038, 0.0032)
    for (let i = 0; i <= 4; i++) m.rod(at(x * 0.0345, -0.014, -0.012 + i * 0.0045), at(x * 0.029, 0.022 + i * 0.0014, -0.004 + i * 0.0045), 0.005, 0.006, 0.96) // jaw
    for (let i = 0; i <= 2; i++) m.rod(at(x * 0.029, 0.026 - i * 0.004, 0.004), at(x * 0.012, 0.036 - i * 0.004, 0.038), 0.0062, 0.0072, 0.98)
    egg([x * 0.018, -0.022, 0.053], [0.0135, 0.0122, 0.026], 0.1, true) // eye socket
    egg([x * 0.042, -0.012, 0.004], [0.012, 0.017, 0.013], 0.35, true) // temple
  }
  m.rod(at(-0.012, 0.0345, 0.038), at(0.012, 0.0345, 0.038), 0.0085)
  egg([0, -0.004, 0.056], [0.0062, 0.0105, 0.014], 0.08, true) // nose
  for (let i = -4; i <= 4; i++) {
    const [x, z] = [i * 0.0041, 0.0505 - Math.abs(i) ** 1.7 * 0.00095]
    m.rod(at(x, 0.0105, z), at(x, 0.0165, z), 0.0021, 0.0019, 1.12)
    m.rod(at(x, 0.0205, z - 0.001), at(x, 0.0255, z - 0.0025), 0.0018, 0.002, 1.08)
  }
}

/** Curve of one rib, from the spine round to the front. `side` is ±1. */
function rib(m, i, side, spineY) {
  const n = i / 11
  const wide = 0.05 + 0.041 * Math.sin(Math.PI * Math.min(1, 0.16 + n * 0.72)) ** 0.8
  const deep = 0.036 + 0.026 * Math.sin(Math.PI * Math.min(1, 0.12 + n * 0.75))
  const drop = 0.03 + 0.036 * Math.sin((Math.PI * (n + 0.15)) / 1.3)
  const floating = i >= 10
  const reach = floating ? mix(0.62, 0.45, i - 10) : i > 6 ? mix(0.97, 0.84, (i - 7) / 3) : 1
  const points = []
  for (let k = 0; k <= 30; k++) {
    const a = (k / 30) * reach
    const turn = a * Math.PI * 0.93
    points.push([side * (0.007 + wide * Math.sin(turn) ** 0.86 * (a < 0.5 ? 1 : 0.985)), spineY - 0.007 + drop * smooth(0, 0.85, a) - 0.012 * smooth(0.8, 1, a) * (i > 3 ? 1 : 0.2), -0.03 - deep * 0.62 * Math.cos(turn) - 0.012 * Math.sin(turn * 2) + 0.03])
  }
  m.tube(points, [0.0052, 0.0044])
  return points[points.length - 1]
}

function pelvis(m, y) {
  for (const x of [-1, 1]) {
    // The wing: a fan of overlapping rods that flares up and out, with a thick rim.
    const rim = []
    for (let i = 0; i <= 10; i++) {
      const t = i / 10
      const a = mix(-0.35, 2.05, t)
      rim.push([x * (0.03 + 0.047 * Math.sin(Math.min(a + 0.35, 1.75)) + 0.004 * t), y - 0.05 - 0.028 * Math.sin(a * 0.9 + 0.55) + 0.042 * t * t, mix(-0.036, 0.034, t)])
    }
    const socket = [x * 0.05, y + 0.012, 0.006]
    for (let i = 0; i < rim.length; i++) {
      m.rod(rim[i], lerp(rim[i], [x * 0.044, y + 0.004, -0.006 + i * 0.0012], 0.94), 0.0075, 0.0135, 0.96)
      if (i) m.rod(rim[i - 1], rim[i], 0.0066)
    }
    m.ball(socket, 0.0165, 0.94)
    // Pubis and sit bone around the opening below.
    m.tube([[x * 0.043, y + 0.008, 0.014], [x * 0.024, y + 0.012, 0.03], [x * 0.0065, y + 0.02, 0.034]], [0.0085, 0.0075])
    m.tube([[x * 0.0065, y + 0.02, 0.034], [x * 0.013, y + 0.038, 0.02], [x * 0.031, y + 0.052, -0.004], [x * 0.043, y + 0.03, -0.006]], [0.0068, 0.0085])
  }
  m.ball([0, y + 0.021, 0.033], 0.0065, 0.8)
  for (let i = 0; i < 6; i++) m.egg([0, y - 0.034 + i * 0.0125, -0.03 - Math.sin(i / 2.2) * 0.012], [0.025 - i * 0.0037, 0.0085, 0.012], 0.92)
}

function hand(m, wrist, dir, palm, curl, side) {
  // dir: towards the fingertips; palm: the way the palm faces.
  const across = unit(cross(dir, palm))
  const p = (along, off, lift = 0) => add(wrist, add(mul(dir, along), add(mul(across, off), mul(palm, lift))))
  for (const [a, o] of [[0.004, -0.0065], [0.0035, 0.0005], [0.004, 0.0075], [0.011, -0.005], [0.0115, 0.0025], [0.011, 0.0085]]) m.ball(p(a, o), 0.0047, 0.96)
  const walk = (start, spread, lengths, r, bendBy) => {
    let at = start
    let a = 0
    for (let i = 0; i < lengths.length; i++) {
      const d = add(add(mul(dir, Math.cos(a)), mul(palm, Math.sin(a))), mul(across, spread))
      const next = add(at, mul(unit(d), lengths[i]))
      m.rod(at, next, r * (1 - i * 0.1), r * (0.86 - i * 0.1))
      m.ball(next, r * (1.22 - i * 0.12))
      at = next
      a += bendBy * (i === 0 ? 0.7 : 1)
    }
  }
  const sizes = [[0.03, 0.0185, 0.011, 0.009], [0.032, 0.0205, 0.013, 0.0095], [0.03, 0.019, 0.012, 0.009], [0.027, 0.0145, 0.009, 0.008]]
  sizes.forEach((s, i) => walk(p(0.013, (i - 1.5) * 0.0062 * side), (i - 1.5) * 0.2 * side, s, 0.0032, curl * (0.9 + i * 0.08)))
  walk(p(0.006, -0.011 * side, 0.002), -0.95 * side, [0.02, 0.016, 0.012], 0.0036, curl * 0.45)
}

/** The whole skeleton at frame f (30 a second). */
function skeleton(f) {
  const yaw = keyed(f, [[6, 1.36], [15, 1.3], [19, 0.98], [22.5, 0.5], [26, 0]])
  const lean = keyed(f, [[6, 0.13], [16, 0.12], [22, 0.05], [26, 0]])
  const step = f * 0.42 // walking phase
  const walking = 1 - smooth(16, 22, f)
  const edge = f <= PULL_START ? 0 : clamp01((f - PULL_START) / (PULL_END - PULL_START)) ** PULL_POWER
  const effort = smooth(0.02, 0.3, edge)
  const bob = 0.006 * Math.cos(step * 2) * walking + 0.02 * effort
  const HIP = 0.79
  const m = new Model(yaw, lean, [0, HIP + bob, 0])
  // Heights are measured from the hips up.
  pelvis(m, 0)
  const spine = (t) => [0, mix(-0.05, -0.405, t), -0.03 - 0.016 * Math.sin(t * 5.4 - 0.4) + 0.012 * t] // hips → neck
  for (let i = 0; i <= 22; i++) {
    const c = spine(i / 22)
    const r = mix(0.0148, 0.0085, i / 22)
    m.egg(c, [r, 0.0072, r * 0.85], 0.95)
    if (i) m.rod(spine((i - 1) / 22), c, r * 0.72, r * 0.72, 0.7)
    m.rod(add(c, [-r * 1.75, 0.001, -0.009]), add(c, [r * 1.75, 0.001, -0.009]), 0.0034, 0.0034, 0.82)
    m.rod(add(c, [0, 0, -0.006]), add(c, [0, 0.008, -0.024]), 0.0036, 0.0028, 0.85)
  }
  const top = -0.327 // the first rib
  const ends = []
  for (let i = 0; i < 12; i++) for (const side of [-1, 1]) ends.push([i, side, rib(m, i, side, top + i * 0.0168)])
  // Breastbone, and the cartilage that joins the ribs to it.
  const sternum = (t) => [0, mix(top + 0.026, top + 0.142, t), mix(0.026, 0.047, t)]
  for (let i = 0; i <= 8; i++) m.egg(sternum(i / 8), [i < 2 ? 0.0135 - i * 0.002 : 0.0085 + (i > 5 ? 0.001 : 0), 0.0105, 0.0052], 1.04)
  m.rod(sternum(1), add(sternum(1), [0, 0.018, -0.002]), 0.0038, 0.002)
  for (const [i, side, end] of ends) if (i < 10) m.rod(end, add(sternum(Math.min(1, 0.06 + i * 0.125)), [side * 0.006, 0, 0]), 0.0042, 0.0038, 0.86)

  const nod = keyed(f, [[6, 0.14], [18, 0.02], [24, -0.16], [30, -0.1], [38, 0.1]])
  skull(m, -0.418, nod)

  for (const side of [-1, 1]) {
    // The body's own left is on the viewer's right once it faces us.
    const near = side === -1
    const shoulder = [side * 0.104, -0.322 - 0.014 * smooth(19, 25, f), -0.008]
    m.tube([[side * 0.01, top + 0.02, 0.028], [side * 0.045, top + 0.004, 0.026], [side * 0.08, top - 0.006, 0.002], [side * 0.1, shoulder[1] - 0.01, -0.006]], [0.0064, 0.0055]) // collarbone
    // Shoulder blade.
    const blade = [[side * 0.094, shoulder[1] - 0.006, -0.018], [side * 0.043, top + 0.012, -0.05], [side * 0.056, top + 0.105, -0.052]]
    for (let i = 0; i <= 7; i++) m.rod(lerp(blade[0], blade[1], i / 7), lerp(blade[0], blade[2], i / 7), 0.004, 0.004, 0.8)
    m.tube([blade[1], blade[2], blade[0], blade[1]], 0.0052, 0.88)

    // Arms: swinging, then the leading one reaches out, then both up to the picture's edge.
    const swing = Math.sin(step + (near ? 0 : Math.PI)) * walking
    const down = add(shoulder, [side * 0.03, 0.315 - 0.02 * Math.abs(swing), 0.02 + 0.1 * swing])
    const reachOut = add(shoulder, near ? [side * 0.04, 0.29, 0.0] : [side * 0.02, 0.0, 0.285])
    const rise = add(shoulder, [side * 0.075, near ? -0.18 : -0.2, 0.09])
    // Straight up, as high as the top edge: that is in the picture's space, so take the body's height off.
    const hold = [side * 0.17, edge - HIP - bob + 0.05, 0.05]
    const hangs = 1 - smooth(0.3, 0.52, edge)
    if (edge > 0.4) hold[1] = mix(hold[1], shoulder[1] + 0.09, 1 - hangs)
    const wristAt = keyed(f, [[6, down], [15.5, down], [19.5, reachOut], [23, rise], [25.5, hold], [60, hold]].map(([k, v]) => [k, v]))
    const target = f >= 25.5 ? hold : wristAt
    const pole = keyed(f, [[15, [side * 0.35, 0.3, -1]], [20, [side * 0.8, 0.7, -0.4]], [24, [side, 0.25, -0.25]], [60, [side, 0.35, -0.2]]])
    const { joint: elbow, end: wrist } = bend(shoulder, target, 0.172, 0.158, pole)
    m.ball(shoulder, 0.0165)
    m.bone(shoulder, elbow, 0.0088, 1.35, 1.45)
    const forearm = unit(sub(wrist, elbow))
    const apart = unit(cross(forearm, [0, 0.2, 1]))
    m.bone(add(elbow, mul(apart, 0.0068)), add(wrist, mul(apart, 0.0062)), 0.0055, 1.35, 1.6)
    m.bone(add(elbow, mul(apart, -0.0068)), add(wrist, mul(apart, -0.0062)), 0.0052, 1.6, 1.3)
    const up = smooth(20, 25, f)
    const dir = unit(add(mul(forearm, 1 - 0.8 * up), [side * 0.05 * up, -0.9 * up, 0]))
    const palm = unit(add(mul([side * -0.9, 0, 0.35], 1 - up), mul([0, 0, 1], up)))
    const flat = unit(sub(palm, mul(dir, dot(palm, dir))))
    hand(m, wrist, dir, flat, mix(0.24, mix(0.16, 0.62, smooth(0, 0.02, edge)), up), side)

    // Legs run out of the bottom of the picture.
    const stride = Math.sin(step + (near ? Math.PI : 0)) * walking
    const hip = [side * 0.056, 0.012, 0.006]
    const outer = [side * 0.082, 0.026, 0]
    const knee = add(hip, [side * 0.004, 0.33 * Math.cos(stride * 0.42), 0.33 * Math.sin(stride * 0.42 + 0.06 * walking)])
    m.ball(hip, 0.0152)
    m.rod(hip, outer, 0.0088, 0.0108)
    m.ball(outer, 0.0125)
    m.tube([outer, lerp(outer, knee, 0.3), lerp(outer, knee, 0.7), knee], [0.0118, 0.0108])
  }
  return m
}

/** x of the hips in the picture isn't in the sheet: the effect moves the whole cell. */
function render(f, w, h) {
  const m = skeleton(f)
  const [pw, ph] = [w * SS, h * SS]
  const depth = new Float32Array(pw * ph).fill(-1e9)
  const normals = new Float32Array(pw * ph * 3)
  const tones = new Float32Array(pw * ph)
  const toX = (x) => pw / 2 + x * ph
  for (const s of m.shapes) {
    const box = s.kind === 'egg' ? [s.c[0] - s.reach, s.c[0] + s.reach, s.c[1] - s.reach, s.c[1] + s.reach] : [Math.min(s.a[0] - s.ra, s.b[0] - s.rb), Math.max(s.a[0] + s.ra, s.b[0] + s.rb), Math.min(s.a[1] - s.ra, s.b[1] - s.rb), Math.max(s.a[1] + s.ra, s.b[1] + s.rb)]
    const [x0, x1] = [Math.max(0, Math.floor(toX(box[0]))), Math.min(pw - 1, Math.ceil(toX(box[1])))]
    const [y0, y1] = [Math.max(0, Math.floor(box[2] * ph)), Math.min(ph - 1, Math.ceil(box[3] * ph))]
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const p = [(px + 0.5 - pw / 2) / ph, (py + 0.5) / ph, 0]
        let z
        let n
        if (s.kind === 'egg') {
          const hit = eggHit(s, p)
          if (!hit) continue
          z = hit[1]
          const q = sub([p[0], p[1], z], s.c)
          n = unit(s.inv.reduce((sum, v) => add(sum, mul(v, dot(v, q))), [0, 0, 0]))
        } else {
          // Nearest point of the rod's axis as seen from the front, then the round of its surface.
          const d = sub(s.b, s.a)
          const flat = d[0] * d[0] + d[1] * d[1]
          const t = flat > 1e-9 ? clamp01(((p[0] - s.a[0]) * d[0] + (p[1] - s.a[1]) * d[1]) / flat) : d[2] > 0 ? 1 : 0
          const r = mix(s.ra, s.rb, t)
          const c = lerp(s.a, s.b, t)
          const [ex, ey] = [p[0] - c[0], p[1] - c[1]]
          const e2 = ex * ex + ey * ey
          if (e2 > r * r) continue
          const up = Math.sqrt(r * r - e2)
          // Foreshortened rods are thicker towards the viewer.
          const slope = Math.sqrt(1 + (d[2] * d[2]) / Math.max(flat, 1e-9))
          z = c[2] + up * Math.min(slope, 1.08)
          n = unit([ex, ey, up])
        }
        const i = py * pw + px
        if (z <= depth[i]) continue
        depth[i] = z
        normals.set(n, i * 3)
        tones[i] = s.tone
      }
    }
  }
  // Hollows: where the surface lies inside one, look through to its far wall, in shadow.
  for (const s of m.hollows) {
    const [x0, x1] = [Math.max(0, Math.floor(toX(s.c[0] - s.reach))), Math.min(pw - 1, Math.ceil(toX(s.c[0] + s.reach)))]
    const [y0, y1] = [Math.max(0, Math.floor((s.c[1] - s.reach) * ph)), Math.min(ph - 1, Math.ceil((s.c[1] + s.reach) * ph))]
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const i = py * pw + px
        const p = [(px + 0.5 - pw / 2) / ph, (py + 0.5) / ph, 0]
        const hit = eggHit(s, p)
        if (!hit || depth[i] < hit[0] || depth[i] > hit[1]) continue
        const q = sub([p[0], p[1], hit[0]], s.c)
        const n = unit(s.inv.reduce((sum, v) => add(sum, mul(v, -dot(v, q))), [0, 0, 0]))
        const deep = clamp01((depth[i] - hit[0]) / 0.012)
        depth[i] = hit[0]
        normals.set(n, i * 3)
        tones[i] = mix(0.9, s.tone, deep)
      }
    }
  }
  const out = Buffer.alloc(w * h * 4)
  const LIGHT = unit([-0.45, -0.75, 0.75])
  const ring = Array.from({ length: 16 }, (_, k) => [Math.cos(k * 2.4) * (k + 1.5), Math.sin(k * 2.4) * (k + 1.5)])
  const spread = (0.0019 * ph)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0]
      let hits = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const [px, py] = [x * SS + sx, y * SS + sy]
          const i = py * pw + px
          if (depth[i] < -1e8) continue
          hits++
          const n = [normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]]
          // Dark in the gaps: how much nearby surface stands in front of this point.
          let shut = 0
          for (const [ox, oy] of ring) {
            const [qx, qy] = [Math.round(px + ox * spread), Math.round(py + oy * spread)]
            if (qx < 0 || qy < 0 || qx >= pw || qy >= ph) continue
            const ahead = depth[qy * pw + qx] - depth[i]
            if (ahead > 0.003) shut += smooth(0.003, 0.014, ahead) * (1 - 0.5 * smooth(0.05, 0.12, ahead))
          }
          const open = 1 - 0.78 * (shut / ring.length)
          const lit = Math.max(0, dot(n, LIGHT))
          const gloss = Math.max(0, dot(n, unit(add(LIGHT, [0, 0, 1])))) ** 26
          const back = 0.86 + 0.14 * smooth(-0.07, 0.03, depth[i])
          const v = ((0.27 + 0.13 * -n[1] + 0.72 * lit ** 0.9) * open + 0.16 * gloss * open) * tones[i] * back
          // Ivory in the light, a cooler brown in the shade.
          const warm = clamp01(v * 1.2)
          sum[0] += v * mix(0.88, 1.03, warm)
          sum[1] += v * mix(0.8, 0.99, warm)
          sum[2] += v * mix(0.74, 0.91, warm)
        }
      }
      const o = (y * w + x) * 4
      if (hits) for (let k = 0; k < 3; k++) out[o + k] = Math.round(255 * clamp01(sum[k] / hits) ** 0.86)
      out[o + 3] = Math.round((255 * hits) / (SS * SS))
    }
  }
  return out
}

/** Near and far depth of an egg along the line of sight through p, or null. */
function eggHit(s, p) {
  const o = [p[0] - s.c[0], p[1] - s.c[1], 0]
  let [a, b, c] = [0, 0, -1]
  for (const v of s.inv) {
    const q = dot(v, o)
    a += v[2] * v[2]
    b += v[2] * q
    c += q * q
  }
  const disc = b * b - a * c
  if (disc < 0) return null
  const root = Math.sqrt(disc)
  return [s.c[2] + (-b - root) / a, s.c[2] + (-b + root) / a]
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (only !== null) {
  await sharp(render(only, W * 2, H * 2), { raw: { width: W * 2, height: H * 2, channels: 4 } }).flatten({ background: '#333a44' }).png().toFile(`/tmp/skeleton-${only}.png`)
} else {
  const count = LAST - FIRST + 1
  const sheetW = W * COLS
  const sheet = Buffer.alloc(sheetW * H * Math.ceil(count / COLS) * 4)
  for (let k = 0; k < count; k++) {
    const cell = render(FIRST + k, W, H)
    for (let y = 0; y < H; y++) cell.copy(sheet, ((Math.floor(k / COLS) * H + y) * sheetW + (k % COLS) * W) * 4, y * W * 4, (y + 1) * W * 4)
  }
  const info = await sharp(sheet, { raw: { width: sheetW, height: sheet.length / 4 / sheetW, channels: 4 } }).png({ compressionLevel: 9, palette: false }).toFile(path.join(root, 'resources/effects/skeleton-pull.png'))
  console.log(`${info.width}×${info.height}, ${count} frames, ${(info.size / 1e6).toFixed(1)} MB`)
}
