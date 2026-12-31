// Draws the particle sheets of two effects, our own artwork, into resources/effects:
//   golden-magic.jpg  Golden Magic: gold dust spirals in, bursts, and a ring of sparks spreads out
//   light-trails.jpg  Old Footage: smeared points of light, another set every few frames
// Both are light on black, laid over the picture with a screen blend. Sizes and frame counts must
// match GOLDEN_SHEET and TRAILS_SHEET in src/shared/fx.
//
//   node scripts/genParticleSheets.mjs [golden|trails]   (about half a minute)
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../resources/effects')

let seed = 1
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const between = (a, b) => a + (b - a) * rnd()
const bell = () => (rnd() + rnd() + rnd() - 1.5) / 1.5
const clamp01 = (v) => Math.min(1, Math.max(0, v))
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

/** Light collected on one frame, in floating point. */
class Frame {
  constructor(w, h) {
    this.w = w
    this.h = h
    this.px = new Float32Array(w * h * 3)
  }
  /** A soft-ended line of light `r` pixels thick; a point when both ends meet. */
  line(x0, y0, x1, y1, r, light, [cr, cg, cb]) {
    const reach = r * 2.6
    const [dx, dy] = [x1 - x0, y1 - y0]
    const len2 = dx * dx + dy * dy
    const [ax, bx] = [Math.max(0, Math.floor(Math.min(x0, x1) - reach)), Math.min(this.w - 1, Math.ceil(Math.max(x0, x1) + reach))]
    const [ay, by] = [Math.max(0, Math.floor(Math.min(y0, y1) - reach)), Math.min(this.h - 1, Math.ceil(Math.max(y0, y1) + reach))]
    for (let y = ay; y <= by; y++) {
      for (let x = ax; x <= bx; x++) {
        const s = len2 > 0 ? clamp01(((x - x0) * dx + (y - y0) * dy) / len2) : 0
        const d2 = (x - x0 - s * dx) ** 2 + (y - y0 - s * dy) ** 2
        const v = light * Math.exp(-d2 / (r * r))
        if (v < 0.002) continue
        const i = (y * this.w + x) * 3
        this.px[i] += v * cr
        this.px[i + 1] += v * cg
        this.px[i + 2] += v * cb
      }
    }
  }
  /** A flat disc with a soft rim, like a light out of focus. */
  disc(x, y, r, light, [cr, cg, cb]) {
    for (let py = Math.max(0, Math.floor(y - r * 1.2)); py < Math.min(this.h, y + r * 1.2); py++) {
      for (let px = Math.max(0, Math.floor(x - r * 1.2)); px < Math.min(this.w, x + r * 1.2); px++) {
        const v = light * (1 - smooth(0.7, 1.15, Math.hypot(px - x, py - y) / r))
        const i = (py * this.w + px) * 3
        this.px[i] += v * cr
        this.px[i + 1] += v * cg
        this.px[i + 2] += v * cb
      }
    }
  }
}

async function writeSheet(name, frames, cols, quality) {
  const { w, h } = frames[0]
  const W = w * cols
  const rgb = Buffer.alloc(W * h * Math.ceil(frames.length / cols) * 3)
  frames.forEach((f, k) => {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w * 3; x++) {
        const i = ((Math.floor(k / cols) * h + y) * W + (k % cols) * w) * 3 + x
        rgb[i] = Math.round(255 * (1 - Math.exp(-f.px[y * w * 3 + x])))
      }
    }
  })
  const info = await sharp(rgb, { raw: { width: W, height: rgb.length / 3 / W, channels: 3 } }).jpeg({ quality, chromaSubsampling: '4:4:4', mozjpeg: true }).toFile(path.join(out, name))
  console.log(name, `${info.width}×${info.height}`, `${(info.size / 1e6).toFixed(1)} MB`)
}

// ── Golden Magic: 3 s at 24 fps, 16:9 ──
async function golden() {
  const [W, H, N, FPS] = [512, 288, 72, 24]
  const frames = Array.from({ length: N }, () => new Frame(W, H))
  seed = 7
  const GOLD = [1.5, 0.95, 0.32]
  const PALE = [1.25, 1.1, 0.62]
  const EMBER = [1.35, 0.55, 0.12]
  const [CX, CY] = [W / 2, H / 2]
  const MEET = 1.02 // s: the spiral's arms reach the middle

  // Lights out of focus, far behind.
  const bokeh = Array.from({ length: 13 }, () => ({ x: rnd() * W, y: rnd() * H, r: between(9, 26), vx: between(-7, 7), vy: between(-9, -2), l: between(0.04, 0.17), p: rnd() * 6 }))
  frames.forEach((f, k) => {
    const t = k / FPS
    for (const b of bokeh) f.disc(b.x + b.vx * t, b.y + b.vy * t, b.r, b.l * (0.6 + 0.4 * Math.sin((2 * Math.PI * k) / N + b.p)) * smooth(0, 0.15, t) * smooth(3, 2.85, t), [1, 0.5, 0.2])
  })

  /** Where the head of an arm is at time s: from past the corners round and round into the middle. */
  const arm = (s, which) => {
    const u = clamp01(s / MEET)
    const r = 0.6 * W * (1 - u) ** 1.2
    const a = which * Math.PI + 0.2 + 7.2 * u ** 1.1
    return [CX + r * Math.cos(a), CY + r * Math.sin(a) * 0.82]
  }
  for (let i = 0; i < 11000; i++) {
    const which = i % 2
    const born = -0.12 + rnd() * (MEET + 0.12)
    const [x, y] = arm(born, which)
    const [hx, hy] = arm(born + 0.02, which)
    const away = Math.hypot(x - CX, y - CY)
    const speed = Math.hypot(hx - x, hy - y) || 1
    const along = [(hx - x) / speed, (hy - y) / speed]
    const spread = 2.5 + away * 0.13
    const [ox, oy] = [bell() * spread, bell() * spread]
    const life = between(0.25, 1.05) * (0.6 + away / W)
    const [vx, vy] = [along[0] * between(5, 34) + bell() * 26, along[1] * between(5, 34) + bell() * 26]
    const [r, l] = [between(0.45, 1.05), between(0.35, 1.5)]
    for (let k = Math.max(0, Math.ceil(born * FPS)); k < N; k++) {
      const age = k / FPS - born
      if (age > life) break
      const light = l * smooth(0, 0.03, age) * (1 - age / life) ** 1.3
      const [px, py] = [x + ox * (0.35 + age * 2.4) + vx * age, y + oy * (0.35 + age * 2.4) + vy * age]
      const tail = between(1.5, 5.5)
      const turn = bell() * 0.6
      frames[k].line(px, py, px - (along[0] - along[1] * turn) * tail, py - (along[1] + along[0] * turn) * tail, r, light, rnd() < 0.3 ? PALE : GOLD)
    }
  }
  // The arms meet: a white-gold flash.
  frames.forEach((f, k) => {
    const t = k / FPS - MEET
    const l = t < 0 ? smooth(-0.14, 0, t) : 1 - smooth(0, 0.17, t)
    if (l <= 0) return
    f.disc(CX, CY, 3 + 13 * l, 2.6 * l, PALE)
    f.line(CX, CY, CX, CY, 34, 0.55 * l, GOLD)
    for (let i = 0; i < 26; i++) {
      const a = rnd() * 2 * Math.PI
      const d = between(16, 48) * l
      f.line(CX + Math.cos(a) * 9, CY + Math.sin(a) * 9, CX + Math.cos(a) * d, CY + Math.sin(a) * d, 0.8, 0.7 * l, GOLD)
    }
  })
  // It bursts into a shell of fine dust, flung out fast and then hanging in the air.
  for (let i = 0; i < 3400; i++) {
    const a = rnd() * 2 * Math.PI
    const wobble = 1 + 0.05 * Math.sin(a * 3 + 1) + 0.03 * Math.sin(a * 7 + 2) + 0.025 * Math.sin(a * 17) + 0.05 * bell()
    const far = (rnd() < 0.55 ? between(0.86, 1.02) : Math.sqrt(rnd()) * 0.9) * 0.46 * H * wobble
    const life = between(0.25, 1.05)
    const [l, r] = [between(0.2, 0.95), between(0.4, 0.8)]
    const drift = [bell() * 14, bell() * 14 + 5]
    const at = (t) => {
      const d = far * (1 - Math.exp(-t * 9)) * (1 + 0.28 * t)
      return [CX + Math.cos(a) * d + drift[0] * t, CY + Math.sin(a) * d + drift[1] * t]
    }
    for (let k = Math.ceil(MEET * FPS); k < N; k++) {
      const t = k / FPS - MEET
      if (t > life) break
      const [x, y] = at(t)
      const [bx, by] = at(Math.max(0, t - 0.03))
      frames[k].line(x, y, bx, by, r, l * (1 - t / life) ** 1.2 * (0.55 + 0.45 * Math.sin(i + k * 1.7)), rnd() < 0.5 ? EMBER : GOLD)
    }
  }
  // Then a ring of sparks opens from the middle, with a wave of light running out along the ground.
  const RING = 1.86
  const ring = (t) => H * (0.13 + 0.42 * (1 - Math.exp(-2.6 * t)))
  for (let i = 0; i < 2300; i++) {
    const a = rnd() * 2 * Math.PI
    const low = 0.45 + 0.55 * smooth(-0.6, 0.8, Math.sin(a)) // thicker at the bottom
    const life = between(0.45, 1.05) * (0.6 + 0.4 * low)
    const start = RING + rnd() * 0.12
    const [len, off, l] = [between(3, 15), Math.abs(bell()) * 16, between(0.25, 1) * low]
    const lean = bell() * 0.6 + 0.2
    for (let k = Math.ceil(start * FPS); k < N; k++) {
      const t = k / FPS - start
      if (t > life) break
      const d = ring(t) + off
      const open = 0.4 + 0.6 * smooth(0, 0.3, t)
      const [x, y] = [CX + Math.cos(a) * d, CY + Math.sin(a) * d]
      const b = a + lean
      frames[k].line(x, y, x + Math.cos(b) * len * open, y + Math.sin(b) * len * open, between(0.55, 0.95), l * smooth(0, 0.06, t) * (1 - t / life) ** 1.1, EMBER)
    }
  }
  for (let i = 0; i < 1900; i++) {
    const side = i % 2 ? 1 : -1
    const u = rnd() // 0 at the ring, 1 at the frame's edge
    const start = RING + 0.16 + u * 0.24
    const life = between(0.25, 0.6)
    const l = between(0.2, 0.85) * (1 - 0.35 * u)
    for (let k = Math.ceil(start * FPS); k < N; k++) {
      const t = k / FPS - start
      if (t > life) break
      const x = CX + side * (0.3 * H + u * (W / 2 - 0.3 * H)) + side * 22 * t
      const y = H * 0.68 - 10 * smooth(0.35, 0, u) + Math.sin(u * 7 + t * 3) * 3 + bell() * 5 + bell() * 22 * t
      frames[k].line(x, y, x + between(4, 12), y + bell() * 5, between(0.5, 0.9), l * smooth(0, 0.05, t) * (1 - t / life), EMBER)
    }
  }
  await writeSheet('golden-magic.jpg', frames, 8, 84)
}

// ── Light trails: 36 frames at 12 fps ──
async function trails() {
  const [W, H, N] = [320, 320, 36]
  const frames = Array.from({ length: N }, () => new Frame(W, H))
  seed = 21
  const WHITE = [1, 1, 1]
  const SET = 3 // frames that share a set of lights
  for (let s = 0; s < N / SET; s++) {
    const lean = rnd() * Math.PI
    const waves = Array.from({ length: 3 }, () => ({ kx: between(-2.6, 2.6), ky: between(-2.6, 2.6), p: rnd() * 6.3, a: between(0.15, 0.6) }))
    // Which way everything was moving at each spot when the shutter was open.
    const flow = (x, y) => lean + waves.reduce((v, q) => v + q.a * Math.sin((q.kx * x + q.ky * y) / 60 + q.p), 0)
    const busy = 0.45 + 0.55 * rnd()
    const lights = Array.from({ length: Math.round(18 + 22 * busy) }, (_, i) => ({
      x: rnd() * W, y: rnd() * H, len: between(25, 150) * (i < 4 ? 0.3 : 1), r: i < 4 ? between(2.2, 4.5) : between(0.7, 1.5), l: (i < 4 ? between(0.8, 1.8) : between(0.08, 0.55)) * busy
    }))
    for (let j = 0; j < SET; j++) {
      const f = frames[s * SET + j]
      const on = [0.75, 1, 0.55][j]
      for (const q of lights) {
        let [x, y] = [q.x + j * 5 * Math.cos(lean), q.y + j * 5 * Math.sin(lean)]
        const steps = Math.ceil(q.len / 3)
        for (let i = 0; i < steps; i++) {
          const a = flow(x, y)
          const [nx, ny] = [x + Math.cos(a) * 3, y + Math.sin(a) * 3]
          const l = q.l * on * Math.sin((Math.PI * (i + 1)) / (steps + 1)) ** 0.6 * 0.5
          f.line(x, y, nx, ny, q.r, l, WHITE)
          f.line(x, y, nx, ny, q.r * 5, l * 0.07, WHITE)
          ;[x, y] = [nx, ny]
        }
      }
    }
  }
  await writeSheet('light-trails.jpg', frames, 6, 82)
}

const only = process.argv[2]
if (only !== 'trails') await golden()
if (only !== 'golden') await trails()
