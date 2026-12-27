// Generates the light-trail plate for anycut's Shutter transition:
// resources/effects/shutter-streaks.png.
//
// Our own drawing of what a slow shutter records when the camera is whipped sideways past ceiling
// lights: thin, gently curved bright trails, plus wide soft bands of smeared light, on black. It is
// added on top of a sideways smear of the user's own clip. Square, so it can be cover-fitted to any
// canvas shape without stretching the trails.
//
//   node scripts/genShutterStreaks.mjs   (needs ffmpeg-static, used to encode the PNG)
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SIZE = 1024

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

// x0..x1: extent; y: height at the middle; slope and bow (curvature) over that extent; w: half
// thickness; v: brightness; tint: r,g,b. All lengths are fractions of the plate.
const COOL = [0.96, 0.98, 1]
const WARM = [1, 0.86, 0.62]
const trails = [
  { x0: 0.47, x1: 0.73, y: 0.285, slope: -0.012, bow: 0.006, w: 0.0036, v: 1, tint: COOL },
  { x0: 0.36, x1: 0.63, y: 0.395, slope: 0.004, bow: 0.004, w: 0.0032, v: 0.95, tint: COOL },
  { x0: -0.1, x1: 0.43, y: 0.435, slope: 0.055, bow: 0.012, w: 0.003, v: 0.85, tint: COOL },
  { x0: -0.1, x1: 0.24, y: 0.452, slope: 0.034, bow: 0.006, w: 0.0022, v: 0.6, tint: COOL },
  { x0: 0.79, x1: 1.1, y: 0.462, slope: -0.05, bow: 0.008, w: 0.0026, v: 0.6, tint: COOL },
  { x0: 0.7, x1: 1.1, y: 0.35, slope: -0.05, bow: 0.012, w: 0.0024, v: 0.45, tint: WARM },
  { x0: 0.05, x1: 0.4, y: 0.16, slope: 0.03, bow: 0.008, w: 0.0034, v: 0.85, tint: COOL },
  { x0: 0.55, x1: 0.98, y: 0.12, slope: -0.03, bow: 0.012, w: 0.0028, v: 0.7, tint: COOL },
  { x0: 0.28, x1: 0.66, y: 0.79, slope: -0.01, bow: -0.008, w: 0.003, v: 0.55, tint: WARM },
  { x0: 0.6, x1: 1.05, y: 0.88, slope: 0.02, bow: -0.01, w: 0.0036, v: 0.7, tint: COOL }
]
const bands = [
  { x0: -0.2, x1: 0.62, y: 0.3, slope: 0.03, bow: 0.02, w: 0.07, v: 0.2, tint: WARM },
  { x0: 0.45, x1: 1.2, y: 0.66, slope: -0.02, bow: -0.01, w: 0.05, v: 0.13, tint: WARM },
  { x0: -0.2, x1: 0.5, y: 0.7, slope: 0.02, bow: -0.01, w: 0.035, v: 0.12, tint: COOL }
]

const out = Buffer.alloc(SIZE * SIZE * 3)
for (let py = 0; py < SIZE; py++) {
  for (let px = 0; px < SIZE; px++) {
    const x = (px + 0.5) / SIZE
    const y = (py + 0.5) / SIZE
    let r = 0, g = 0, b = 0
    const add = (s, soft, endFade) => {
      if (x < s.x0 || x > s.x1) return
      const u = ((x - s.x0) / (s.x1 - s.x0)) * 2 - 1
      const d = Math.abs(y - (s.y + (s.slope * u) / 2 + s.bow * u * u))
      if (d > s.w * 6) return
      const k = d / s.w
      // Trails: a flat bright core with a faint halo. Bands: a plain soft falloff.
      const profile = soft ? Math.exp(-k * k * 0.8) : 1 - smooth(0.6, 1.4, k) * 0.93 - smooth(1.4, 6, k) * 0.07
      const ends = smooth(0, endFade, 1 - Math.abs(u))
      const v = s.v * profile * ends
      r += v * s.tint[0]
      g += v * s.tint[1]
      b += v * s.tint[2]
    }
    for (const s of trails) add(s, false, 0.05)
    for (const s of bands) add(s, true, 0.9)
    const i = (py * SIZE + px) * 3
    out[i] = Math.round(Math.min(1, r) * 255)
    out[i + 1] = Math.round(Math.min(1, g) * 255)
    out[i + 2] = Math.round(Math.min(1, b) * 255)
  }
}

const dest = path.join(root, 'resources/effects/shutter-streaks.png')
const res = spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${SIZE}x${SIZE}`, '-i', '-', '-frames:v', '1', dest], { input: out, stdio: ['pipe', 'inherit', 'inherit'] })
if (res.status !== 0) process.exit(res.status ?? 1)
console.log('wrote', dest)
