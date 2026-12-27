// Generates anycut's Explosion effect sprite sheet: resources/effects/explosion.png.
//
// Our own flames, made with a small 2D fluid simulation: a scatter of uneven fire bursts goes off
// from the middle outwards, and the hot gas is carried, curled and stretched into wisps by
// turbulence until it burns out. The simulated area is larger than the sprite, so flames run off
// every edge instead of stopping at a circle. 72 frames at 24 fps (3 s).
// Colour and opacity both follow the heat, so the PNG is a 256-colour palette indexed by heat.
// Atlas: 9 columns × 8 rows of 384 px frames (EXPLOSION_SPRITE in src/shared/effects.ts).
//
// The effect covers the frame with this square, so a 16:9 or 9:16 video shows only its middle
// band: the fire has to fill that band as well as the whole square.
//
//   node scripts/genExplosion.mjs   (takes about a minute)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SIZE = 384
const COLS = 9
const ROWS = 8
const FRAMES = 72
const FPS = 24

// ---- Simulation grid: the sprite plus a margin on every side ----
const MARGIN = 48
const N = SIZE + MARGIN * 2
const STEPS = 6 // simulation steps per frame
const DT = 1 / (FPS * STEPS)
const PRESSURE_ITERATIONS = 16
const GUST = 400 // strength of the turbulence
const IGNITE = 22 // how fast a burst heats the gas, per second

// Seeded random numbers, so the sheet comes out the same every time.
let seed = 20261
function random() {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const between = (a, b) => a + (b - a) * random()

const clamp01 = (v) => Math.min(1, Math.max(0, v))
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

// ---- 2D value noise ----
function hash(x, y) {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295
}
function noise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y)
  const u = smooth(0, 1, x - xi), v = smooth(0, 1, y - yi)
  const top = hash(xi, yi) * (1 - u) + hash(xi + 1, yi) * u
  const bottom = hash(xi, yi + 1) * (1 - u) + hash(xi + 1, yi + 1) * u
  return top * (1 - v) + bottom * v
}
function fbm(x, y, octaves = 5) {
  let s = 0, a = 0.5
  for (let o = 0; o < octaves; o++) {
    s += a * noise(x, y)
    x = x * 2.03 + 17.1
    y = y * 2.03 - 9.4
    a *= 0.5
  }
  return s / (1 - Math.pow(0.5, octaves))
}

/** Thin bright threads where the noise crosses its middle value. */
const threads = (x, y) => 1 - Math.min(1, Math.abs(fbm(x, y, 3) - 0.5) * 6)

// ---- Bursts: position and size in sprite widths from the centre, times in seconds ----
const bursts = [{ x: 0.02, y: 0.03, r: 0.17, start: 0, length: 0.3, push: 12, angle: 0.6 }]
for (let i = 0; i < 49; i++) {
  // Scattered over the square and past it (one per tile of a loose 7 × 7 grid, so no edge is left
  // bare); the further out, the later it goes off.
  const x = ((i % 7) - 3 + between(-0.6, 0.6)) * 0.18
  const y = (Math.floor(i / 7) - 3 + between(-0.6, 0.6)) * 0.18
  bursts.push({
    x, y,
    r: between(0.07, 0.15),
    start: 0.03 + Math.hypot(x, y) * 0.42 + between(0, 0.12),
    length: between(0.25, 0.75),
    push: between(2, 9),
    angle: between(0, Math.PI)
  })
}

let u = new Float32Array(N * N) // velocity, in cells per second
let v = new Float32Array(N * N)
let heat = new Float32Array(N * N)
let spare = new Float32Array(N * N)
let spare2 = new Float32Array(N * N)
const pressure = new Float32Array(N * N)
const expansion = new Float32Array(N * N)
const stream = new Float32Array(N * N)
const curl = new Float32Array(N * N)

/** Bilinear sample; outside the grid is still, cold air. */
function sample(field, x, y) {
  if (x < 0 || y < 0 || x >= N - 1 || y >= N - 1) return 0
  const xi = x | 0, yi = y | 0
  const fx = x - xi, fy = y - yi
  const i = yi * N + xi
  return (field[i] * (1 - fx) + field[i + 1] * fx) * (1 - fy) + (field[i + N] * (1 - fx) + field[i + N + 1] * fx) * fy
}

/** Catmull-Rom sample limited to its neighbours' range: keeps thin wisps from blurring away. */
function sampleSharp(field, x, y) {
  if (x < 1 || y < 1 || x >= N - 2 || y >= N - 2) return sample(field, x, y)
  const xi = x | 0, yi = y | 0
  const weights = (t) => [
    ((2 - t) * t - 1) * t / 2,
    ((3 * t - 5) * t * t + 2) / 2,
    ((4 - 3 * t) * t + 1) * t / 2,
    (t - 1) * t * t / 2
  ]
  const wx = weights(x - xi), wy = weights(y - yi)
  let s = 0
  for (let j = 0; j < 4; j++) {
    const i = (yi + j - 1) * N + xi
    s += wy[j] * (wx[0] * field[i - 1] + wx[1] * field[i] + wx[2] * field[i + 1] + wx[3] * field[i + 2])
  }
  const i = yi * N + xi
  const a = field[i], b = field[i + 1], c = field[i + N], d = field[i + N + 1]
  return Math.min(Math.max(a, b, c, d), Math.max(Math.min(a, b, c, d), s))
}

function step(t) {
  // Burning bursts add heat and push the gas apart. Each is a ragged, stretched patch.
  expansion.fill(0)
  for (const b of bursts) {
    const age = (t - b.start) / b.length
    if (age < 0 || age >= 1) continue
    const power = 1 - age * age
    const cx = N / 2 + b.x * SIZE, cy = N / 2 + b.y * SIZE, r = b.r * SIZE
    const cos = Math.cos(b.angle), sin = Math.sin(b.angle)
    const reach = Math.ceil(r * 2.4)
    for (let y = Math.max(1, Math.floor(cy - reach)); y < Math.min(N - 1, cy + reach); y++) {
      for (let x = Math.max(1, Math.floor(cx - reach)); x < Math.min(N - 1, cx + reach); x++) {
        const dx = (x - cx) / r, dy = (y - cy) / r
        const d = Math.hypot((dx * cos + dy * sin) * 0.6, (dy * cos - dx * sin) * 1.35)
        const ragged = d + (fbm(x * 0.045 + b.angle * 40, y * 0.045 + t * 3, 3) - 0.5) * 2.4
        const k = (1 - smooth(0.35, 1, ragged)) * power
        if (k <= 0) continue
        const i = y * N + x
        expansion[i] += k * b.push
        const strand = threads(x * 0.02 + b.x * 30, y * 0.02 + b.y * 30 - t * 0.8)
        const glow = Math.min(1, k * 1.4) * (0.18 + 1.07 * strand)
        if (glow > heat[i]) heat[i] += (glow - heat[i]) * (1 - Math.exp(-IGNITE * DT))
      }
    }
  }

  // Hot gas rises; vorticity confinement keeps the small curls spinning.
  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x
      curl[i] = (v[i + 1] - v[i - 1] - u[i + N] + u[i - N]) / 2
    }
  }
  const swirl = 14
  for (let y = 2; y < N - 2; y++) {
    for (let x = 2; x < N - 2; x++) {
      const i = y * N + x
      const gx = Math.abs(curl[i + 1]) - Math.abs(curl[i - 1])
      const gy = Math.abs(curl[i + N]) - Math.abs(curl[i - N])
      const g = Math.hypot(gx, gy) + 1e-3
      u[i] += (gy / g) * curl[i] * swirl * DT
      v[i] += (-gx / g) * curl[i] * swirl * DT - heat[i] * 150 * DT
    }
  }

  // Turbulence: swirls of a few sizes that keep changing, strongest during the blast.
  const gust = GUST * (0.35 + 0.65 * Math.exp(-t * 1.6))
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      stream[y * N + x] =
        noise(x * 0.014 + 3, y * 0.014 + t * 1.1) * 70 + noise(x * 0.034 - t * 1.7, y * 0.034 + 8) * 29 + noise(x * 0.08 + 6, y * 0.08 + t * 3) * 10
    }
  }
  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x
      u[i] += (stream[i + N] - stream[i - N]) * gust * DT
      v[i] -= (stream[i + 1] - stream[i - 1]) * gust * DT
    }
  }

  // Pressure: make the flow swirl around itself, except where a burst is expanding.
  const over = 1.85
  for (let n = 0; n < PRESSURE_ITERATIONS; n++) {
    for (let colour = 0; colour < 2; colour++) {
      for (let y = 1; y < N - 1; y++) {
        for (let x = 1 + ((y + colour) & 1); x < N - 1; x += 2) {
          const i = y * N + x
          const divergence = (u[i + 1] - u[i - 1] + v[i + N] - v[i - N]) / 2 - expansion[i]
          const target = (pressure[i - 1] + pressure[i + 1] + pressure[i - N] + pressure[i + N] - divergence) / 4
          pressure[i] += (target - pressure[i]) * over
        }
      }
    }
  }
  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x
      u[i] -= (pressure[i + 1] - pressure[i - 1]) / 2
      v[i] -= (pressure[i + N] - pressure[i - N]) / 2
    }
  }

  // Carry velocity and heat along the flow. Air drag settles the blast into a drift.
  const drag = Math.exp(-1.5 * DT)
  const next = [spare, spare2, new Float32Array(N * N)]
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x
      const mx = x - u[i] * DT / 2, my = y - v[i] * DT / 2
      const bx = x - sample(u, mx, my) * DT, by = y - sample(v, mx, my) * DT
      next[0][i] = sample(u, bx, by) * drag
      next[1][i] = sample(v, bx, by) * drag
      // Cooling is uneven, so the fire breaks into strands instead of dimming all at once.
      const patch = fbm(x * 0.022 + 5, y * 0.022 + t * 0.9)
      const cooling = (0.27 + 1.15 * smooth(0.35, 0.7, patch)) * (1 - 0.65 * smooth(0.6, 1.6, t))
      next[2][i] = Math.max(0, sampleSharp(heat, bx, by) - cooling * DT)
    }
  }
  spare = u
  spare2 = v
  u = next[0]
  v = next[1]
  heat = next[2]
}

/** Fire colour for a heat of 0..1: deep red → orange → yellow → near white. */
const RAMP = [
  [0.0, [120, 18, 4]],
  [0.25, [205, 48, 8]],
  [0.5, [250, 118, 20]],
  [0.75, [255, 190, 70]],
  [1.0, [255, 246, 212]]
]
function ramp(T) {
  for (let i = 1; i < RAMP.length; i++) {
    const [a, from] = RAMP[i - 1]
    const [b, to] = RAMP[i]
    if (T <= b) return from.map((c, j) => c + ((to[j] - c) * (T - a)) / (b - a))
  }
  return RAMP[RAMP.length - 1][1]
}

const WIDTH = SIZE * COLS
const HEIGHT = SIZE * ROWS
// PNG rows: a filter byte (0 = none), then one palette index per pixel.
const rows = Buffer.alloc((WIDTH + 1) * HEIGHT)
for (let f = 0; f < FRAMES; f++) {
  for (let s = 0; s < STEPS; s++) step((f + s / STEPS) / FPS)
  const life = 1 - smooth(2, 2.95, f / FPS) // the last wisps are out before the sprite ends
  const ox = (f % COLS) * SIZE + 1
  const oy = Math.floor(f / COLS) * SIZE
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const h = heat[(y + MARGIN) * N + x + MARGIN] * life
      rows[(oy + y) * (WIDTH + 1) + ox + x] = Math.round(clamp01(h) * 255)
    }
  }
}

const palette = Buffer.alloc(256 * 3)
const alpha = Buffer.alloc(256)
for (let i = 0; i < 256; i++) {
  const h = i / 255
  palette.set(ramp(h * 0.95).map(Math.round), i * 3)
  alpha[i] = Math.round(Math.pow(smooth(0.02, 0.75, h), 0.9) * 0.96 * 255)
}

function crc32(data) {
  let c = ~0
  for (const byte of data) {
    c ^= byte
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
  }
  return ~c >>> 0
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}
const header = Buffer.alloc(13)
header.writeUInt32BE(WIDTH, 0)
header.writeUInt32BE(HEIGHT, 4)
header.set([8, 3, 0, 0, 0], 8) // 8 bits per pixel, palette colour
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header),
  chunk('PLTE', palette),
  chunk('tRNS', alpha),
  chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
  chunk('IEND', Buffer.alloc(0))
])

const out = path.join(root, 'resources/effects/explosion.png')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, png)
console.log(`wrote ${path.relative(root, out)} (${(png.length / 1e6).toFixed(2)} MB)`)
