// Generates anycut's Explosion effect sprite sheet: resources/effects/explosion.png.
//
// Our own procedural fireball, timed like CapCut's "Explosion" (bao-zha) sprite: 72 frames at
// 24 fps (3 s); a burst from the centre that fills the frame by ~0.3 s, peaks around 0.45 s, then
// the centre clears and ring-shaped flames drift outward and burn out, gone by ~2.4 s.
// Rendered with fractal value noise in polar-ish coordinates and a blackbody-like colour ramp,
// premultiplied-free RGBA. Atlas: 9 columns × 8 rows of 256 px frames.
//
//   node scripts/genExplosion.mjs   (needs ffmpeg-static, used to encode the PNG)
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SIZE = 256
const COLS = 9
const ROWS = 8
const FRAMES = 72
const FPS = 24

// ---- 3D value noise ----
function hash(x, y, z) {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0
  h = (h ^ (h >>> 13)) * 1274126177
  h = h ^ (h >>> 16)
  return (h >>> 0) / 4294967295
}
const fade = (t) => t * t * (3 - 2 * t)
function noise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  const xf = x - xi, yf = y - yi, zf = z - zi
  const u = fade(xf), v = fade(yf), w = fade(zf)
  const l = (a, b, k) => a + (b - a) * k
  const c = (dx, dy, dz) => hash(xi + dx, yi + dy, zi + dz)
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), u), l(c(0, 1, 0), c(1, 1, 0), u), v),
    l(l(c(0, 0, 1), c(1, 0, 1), u), l(c(0, 1, 1), c(1, 1, 1), u), v),
    w
  )
}
function fbm(x, y, z) {
  let s = 0, a = 0.5, f = 1
  for (let o = 0; o < 5; o++) {
    s += a * noise(x * f, y * f, z * f)
    f *= 2.03
    a *= 0.5
  }
  return s / 0.97
}
const clamp01 = (v) => Math.min(1, Math.max(0, v))
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

/** Fire colour for a temperature 0..1: smoke → deep red → orange → yellow → white. */
function ramp(T) {
  const stops = [
    [0.0, [45, 32, 30]],
    [0.3, [165, 35, 8]],
    [0.55, [240, 105, 18]],
    [0.8, [255, 190, 60]],
    [1.0, [255, 245, 200]]
  ]
  for (let i = 1; i < stops.length; i++) {
    if (T <= stops[i][0]) {
      const [a, ca] = stops[i - 1]
      const [b, cb] = stops[i]
      const k = (T - a) / (b - a)
      return ca.map((v, j) => v + (cb[j] - v) * k)
    }
  }
  return stops[stops.length - 1][1]
}

const atlas = Buffer.alloc(SIZE * COLS * SIZE * ROWS * 4)
for (let f = 0; f < FRAMES; f++) {
  const t = f / FPS
  // Shock front radius (fast out, then slow), ring thickness grows as it ages.
  const front = 0.08 + 0.6 * (1 - Math.exp(-t * 5))
  const thick = 0.14 + 0.24 * clamp01(t / 1.2)
  const coreFill = 1 - smooth(0.12, 0.55, t) // solid fireball early, centre clears later
  const life = 1 - smooth(1.4, 2.4, t)
  const heat = 1 - smooth(0.0, 1.5, t) // cools from white-hot to red, then smoke
  const ox = (f % COLS) * SIZE
  const oy = Math.floor(f / COLS) * SIZE
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const px = (x + 0.5) / SIZE * 2 - 1
      const py = (y + 0.5) / SIZE * 2 - 1
      const d = Math.hypot(px, py)
      const ang = Math.atan2(py, px)
      // Noise coordinates drift outward with the blast so flame tongues stream away.
      const drift = 1 / (1 + 0.7 * t)
      const n = fbm(px * 3.4 * drift + 11.3, py * 3.4 * drift - 4.7, t * 1.6)
      const n2 = fbm(px * 8 * drift - 2.1, py * 8 * drift + 8.9, t * 3 + 5)
      // Radial flame tongues: noise around the ring, scrolling outward over time.
      const tongue = fbm(Math.cos(ang) * 2.6 + 3.1, Math.sin(ang) * 2.6 - 1.3, d * 2.5 - t * 2.2)
      // (Angular noise pinches at the centre, so it fades in away from it.)
      const tw = smooth(0.1, 0.45, d)
      const wobble = (n - 0.5) * 0.7 + (n2 - 0.5) * 0.25 - (tongue - 0.5) * 0.5 * tw
      const ring = 1 - smooth(0, thick, Math.abs(d - front + wobble * 0.35))
      const core = coreFill * (1 - smooth(front * 0.5, front + 0.12, d + wobble * 0.25))
      let density = Math.max(ring, core) * (0.35 + 1.1 * n) * (0.55 + 0.9 * (0.5 + (tongue - 0.5) * tw))
      // A soft, ragged outer edge well inside the sprite (no visible square/circle cut-off).
      density *= 1 - smooth(0.62, 0.97, d - (n2 - 0.5) * 0.2)
      density = clamp01(density * 1.3) * life
      const T = clamp01(heat * (0.15 + 0.95 * density) + (n2 - 0.5) * 0.3 + (1 - smooth(0, 0.25, t)) * 0.25)
      const [r, g, b] = ramp(T)
      // Hot gas is opaque; cooling smoke fades out.
      const a = clamp01(density * (0.3 + 0.9 * T) * 1.15)
      const i = ((oy + y) * SIZE * COLS + ox + x) * 4
      atlas[i] = Math.round(r)
      atlas[i + 1] = Math.round(g)
      atlas[i + 2] = Math.round(b)
      atlas[i + 3] = Math.round(a * 255)
    }
  }
}

const out = path.join(root, 'resources/effects/explosion.png')
fs.mkdirSync(path.dirname(out), { recursive: true })
const r = spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${SIZE * COLS}x${SIZE * ROWS}`, '-i', '-', '-frames:v', '1', '-compression_level', '9', out], { input: atlas })
if (r.status !== 0) throw new Error(String(r.stderr))
console.log(`wrote ${path.relative(root, out)} (${(fs.statSync(out).size / 1e6).toFixed(2)} MB)`)
