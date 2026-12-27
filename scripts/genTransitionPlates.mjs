// Draws the plates for anycut's Film flare, Film erase and Paper ball transitions into
// resources/effects/. Everything here is our own procedural drawing: no footage, no scans.
//
//   film-flare.png, film-erase.png     RGBA, square frames, stretched to the canvas
//   paper-wide.png, paper-square.png   grey + alpha: a crumpled sheet that opens from its middle
//   paper-*-hole.png                   white + alpha: the opening the incoming clip shows through
//
// The frame counts and cell sizes must match PLATES in src/shared/plateTransitions.ts.
//
//   node scripts/genTransitionPlates.mjs [film|paper]   (needs ffmpeg-static to encode the PNGs)
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ffmpeg = createRequire(import.meta.url)('ffmpeg-static')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const only = process.argv[2]

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v))
const mix = (a, b, t) => a + (b - a) * t
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
/** Soft bump: 1 at `c`, fading to 0 at distance `w`. */
const bump = (x, c, w) => 1 - smooth(0, w, Math.abs(x - c))
/** Soft-edged box from a to b. */
const box = (x, a, b, soft) => smooth(a - soft, a + soft, x) * (1 - smooth(b - soft, b + soft, x))
const hash = (x, y) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453
  return s - Math.floor(s)
}
const noise = (x, y) => {
  const ix = Math.floor(x), iy = Math.floor(y)
  const fx = smooth(0, 1, x - ix), fy = smooth(0, 1, y - iy)
  return mix(mix(hash(ix, iy), hash(ix + 1, iy), fx), mix(hash(ix, iy + 1), hash(ix + 1, iy + 1), fx), fy)
}
function random(seed) {
  let s = seed
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function writePng(name, pixFmt, w, h, data) {
  const dest = path.join(root, 'resources/effects', name)
  const res = spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', pixFmt, '-s', `${w}x${h}`, '-i', '-', '-frames:v', '1', '-compression_level', '9', '-pred', 'mixed', dest], { input: data, stdio: ['pipe', 'inherit', 'inherit'] })
  if (res.status !== 0) process.exit(res.status ?? 1)
  console.log('wrote', dest)
}

// ── Film ─────────────────────────────────────────────────────────────────────────────────────────

const FILM_CELL = 640

/** Each frame is (x, y) in 0..1 → light [r, g, b] (0..1, may exceed 1) laid over the clip. How much
 *  of the clip it hides is the light's own strength, or `cover` when the frame gives one. */
function drawFilm(name, cols, frames) {
  const rows = Math.ceil(frames.length / cols)
  const W = cols * FILM_CELL
  const out = Buffer.alloc(W * rows * FILM_CELL * 4)
  frames.forEach((frame, k) => {
    for (let py = 0; py < FILM_CELL; py++) {
      for (let px = 0; px < FILM_CELL; px++) {
        const { rgb, cover = 0 } = frame((px + 0.5) / FILM_CELL, (py + 0.5) / FILM_CELL)
        const a = clamp(Math.max(cover, ...rgb))
        const i = ((Math.floor(k / cols) * FILM_CELL + py) * W + (k % cols) * FILM_CELL + px) * 4
        for (let c = 0; c < 3; c++) out[i + c] = a > 0 ? Math.round(clamp(rgb[c] / a) * 255) : 0
        out[i + 3] = Math.round(a * 255)
      }
    }
  })
  writePng(name, 'rgba', W, rows * FILM_CELL, out)
}

const add = (...layers) => layers.reduce((s, [v, r, g, b]) => [s[0] + v * r, s[1] + v * g, s[2] + v * b], [0, 0, 0])
/** Film perforations down the frame: 1 inside a hole. */
const holes = (y, pitch, phase, fill, soft) => {
  const v = y / pitch + phase + 0.22 * Math.sin(y * 7 + phase * 9)
  const n = Math.floor(v)
  const f = fill * (0.75 + 0.5 * hash(n, phase * 13))
  return box(v - n, 0.5 - f / 2, 0.5 + f / 2, soft * 1.6) * (0.72 + 0.28 * hash(n, 5 + phase))
}

if (only !== 'paper') {
  const PITCH = 0.155
  const redHoles = (x, y, v) => v * box(x, 0.915, 1.1, 0.012) * mix(0.22, 1, holes(y, 0.105, 0.2, 0.5, 0.12))
  // The curved inner edge of the strip.
  const bow = (y) => 0.035 * Math.sin(y * 5.2 + 0.4) + 0.012 * noise(3, y * 9)
  // Flare: a strip of film whips past the gate, burns out, and is gone.
  drawFilm('film-flare.png', 4, [
    (x, y) => {
      const haze = 0.09 + 0.05 * noise(x * 7, y * 1.5)
      const green = 0.17 * box(x, 0.3, 0.44, 0.05) * smooth(0.05, 0.3, y) * (1 - smooth(0.5, 0.85, y))
      const red = 0.2 * box(x, 0.5, 0.62, 0.04) * noise(4, y * 6)
      const spots = 0.75 * box(x, 0.485, 0.575, 0.02) * Math.max(bump(y, 0.14, 0.045), 0.7 * bump(y, 0.31, 0.05), bump(y, 0.8, 0.045))
      return { rgb: add([haze, 0.7, 1, 1], [green, 0.2, 0.9, 0.5], [red, 1, 0.15, 0.1], [spots, 0.9, 0.05, 0.06], [redHoles(x, y, 0.15), 1, 0.2, 0.15]) }
    },
    (x, y) => {
      const e = 0.5 + bow(y)
      const streak = 0.75 + 0.5 * noise(x * 5, y * 46)
      const strip = box(x, 0.105, e, 0.008) * streak
      const inner = holes(y, PITCH, 0.1, 0.62, 0.07) * box(x, 0.31 + 0.05 * noise(8, y * 7), e - 0.02, 0.028)
      const outer = holes(y, PITCH, 0.62, 0.6, 0.12) * box(x, 0.15 + 0.06 * noise(9, y * 8), 0.33 + 0.08 * noise(5, y * 7), 0.06)
      const mid = strip * smooth(0.27, 0.36, x)
      const edge = 0.9 * bump(x, e - 0.008, 0.012)
      const glow = 0.75 * smooth(e - 0.02, e + 0.01, x) * (1 - smooth(e, e + 0.17, x))
      const sprocket = 0.85 * box(x, 0.055, 0.085, 0.012) * holes(y, 0.082, 0, 0.5, 0.15)
      const veil = 0.1
      return {
        rgb: add([strip * 0.75, 0.25, 0.3, 0.85], [mid, 0.0, 0.35, 0.55], [1.4 * inner, 1, 1, 1], [1.3 * outer, 0.95, 0.95, 1], [edge, 0.8, 0.95, 1], [glow, 0.18, 0.08, 1], [sprocket, 1, 1, 1], [redHoles(x, y, 0.85), 1, 0.12, 0.1], [veil, 0.7, 0.7, 0.9]),
        cover: x < 0.11 ? 0.92 : 0
      }
    },
    (x, y) => {
      const e = 0.53 + bow(y + 0.2)
      const w = e - 0.1 - 0.03 * holes(y, PITCH, 0.3, 0.5, 0.25)
      const white = 1.5 * box(x, 0.1, w, 0.03)
      const cyan = 1.1 * box(x, w - 0.05, e, 0.02)
      const glow = 0.7 * smooth(e - 0.03, e, x) * (1 - smooth(e, e + 0.12, x))
      const sprocket = 0.9 * box(x, 0.02, 0.07, 0.02) * holes(y, 0.082, 0.4, 0.5, 0.15)
      const dark = 1 - 0.7 * bump(x, 0.13, 0.07) * holes(y, PITCH * 2, 0.35, 0.3, 0.2)
      return {
        rgb: add([white * dark, 1, 0.99, 0.96], [cyan, 0.12, 0.72, 1], [glow, 0.2, 0.15, 1], [sprocket, 0.9, 1, 1], [redHoles(x, y + 0.05, 0.95), 1, 0.2, 0.17], [0.14 * smooth(0.6, 0.9, x), 1, 0.3, 0.2], [0.07, 0.7, 0.8, 1]),
        cover: x < 0.1 ? 0.92 : 0
      }
    },
    (x, y) => {
      const left = 0.55 * (1 - smooth(0.06, 0.1, x)) * holes(y, 0.12, 0.25, 0.5, 0.08) * (1 - smooth(0.4, 0.5, y))
      const right = box(x, 0.895, 1.1, 0.006) * smooth(0.15, 0.2, y) * (0.35 + 0.65 * (1 - holes(y, 0.13, 0.45, 0.4, 0.06))) * mix(1, 0.35, box(y, 0.5, 0.8, 0.02))
      return { rgb: add([left * (noise(1, y * 9) > 0.55 ? 0 : 1), 0.95, 0.05, 0.1], [left * (noise(1, y * 9) > 0.55 ? 0.6 : 0), 0.05, 0.6, 0.25], [right * 0.85, 0.22, 0.08, 1], [0.6 * right * smooth(0.8, 0.9, y), 0.8, 0.5, 0.9]) }
    },
    (x, y) => {
      const yellow = smooth(0.9, 1.02, x) * holes(y, 0.11, 0.3, 0.45, 0.2)
      return { rgb: [1, 1, 1 - 0.55 * yellow], cover: 1 }
    },
    (x, y) => {
      const scallop = 0.19 + 0.035 * Math.cos((y / PITCH) * 2 * Math.PI) + 0.06 * noise(6, y * 5)
      const white = 1.6 * smooth(scallop - 0.08, scallop + 0.08, x) * (1 - smooth(0.88, 0.9, x))
      const dash = holes(y, 0.225, 0.02, 0.16, 0.1) * Math.max(box(x, 0.2, 0.42, 0.05), box(x, 0.56, 0.82, 0.08))
      const fringe = 0.5 * bump(x, scallop - 0.02, 0.09) * holes(y, PITCH, 0.5, 0.5, 0.25)
      const rightHoles = holes(y, 0.115, 0.1, 0.48, 0.08) * box(x, 0.915, 1.1, 0.012)
      const pink = 0.35 * smooth(0.72, 0.9, x) * noise(2, y * 3)
      const lit = clamp(white - 0.9 * dash)
      return {
        rgb: add([lit, 1, 1 - pink, 1 - 0.6 * pink], [0.75 * dash * smooth(0.12, 0.25, x), 0.1, 0.85, 0.88], [fringe * (1 - lit), 0.25, 0.3, 0.95], [box(x, 0.895, 1.1, 0.005) * 0.4, 1, 0.12, 0.12], [1.2 * rightHoles, 1, 0.97, 0.93], [0.14 * (1 - smooth(0.1, 0.2, x)), 0.2, 0.9, 1]),
        cover: 0.9 * smooth(0.88, 0.9, x)
      }
    },
    (x, y) => {
      const glow = 0.5 * bump(x, 0.62, 0.42) * (0.75 + 0.25 * noise(x * 2, y * 4))
      const right = 0.3 * box(x, 0.93, 1.1, 0.02) * holes(y, 0.115, 0.4, 0.5, 0.15)
      return { rgb: add([glow, 1, 0.92, 0.85], [right, 1, 0.4, 0.3], [0.06, 0.4, 0.9, 1]) }
    }
  ])

  // Erase: the roll burns out to white, blank coloured leader flickers by, light leaks settle.
  const scratches = [
    [[0.17, 0.26], [0.195, 0.285], [0.185, 0.325]],
    [[0.75, 0.33], [0.8, 0.345], [0.835, 0.378]],
    [[0.88, 0.48], [0.93, 0.455], [1.01, 0.462]],
    [[0.18, 0.5], [0.205, 0.505], [0.24, 0.497]]
  ]
  const specks = Array.from({ length: 26 }, (_, i) => [hash(i, 7), hash(i, 19), 0.0012 + 0.0022 * hash(i, 31)])
  const segment = (x, y, [ax, ay], [bx, by]) => {
    const t = clamp(((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2))
    return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay))
  }
  const dust = (x, y) => {
    let v = 0
    for (const s of scratches) for (let i = 1; i < s.length; i++) v = Math.max(v, 1 - smooth(0.0008, 0.0035, segment(x, y, s[i - 1], s[i])))
    for (const [sx, sy, r] of specks) v = Math.max(v, 1 - smooth(r * 0.5, r * 1.4, Math.hypot(x - sx, y - sy)))
    return v
  }
  /** The rounded edge of the camera gate, seen at the left. */
  const gate = (x, y) => {
    const dx = Math.max(0, x - 0.06), dy = Math.max(0, Math.abs(y - 0.545) - 0.075)
    return bump(Math.hypot(dx, dy), 0.055, 0.007) * (x < 0.125 ? 1 : 0)
  }
  const grain = (x, y, k) => (hash(Math.floor(x * 320) + k * 57, Math.floor(y * 320)) - 0.5) * 0.045
  const leader = (k, colour, { mark = 0.5, edge = 0 } = {}) => (x, y) => {
    const c = colour(x, y)
    const d = dust(x, y) * mark + gate(x, y) * edge
    return { rgb: c.map((v) => clamp(v + d + grain(x, y, k) * (0.3 + v))), cover: 1 }
  }
  const blue = (x, y) => 0.4 * (1 - smooth(0.05, 0.12, x)) * (1 - smooth(0.12, 0.2, y))
  drawFilm('film-erase.png', 4, [
    (x, y) => {
      const hot = bump(Math.hypot((x - 0.92) * 1.1, (y - 0.38) * 1.5), 0, 0.6)
      return { rgb: add([0.42, 1, 0.06, 0.07], [hot * 0.6, 1, 0.18, 0.08]), cover: 0.45 + 0.35 * hot }
    },
    (x, y) => {
      const warm = Math.max(smooth(0.7, 0.86, x + 0.08 * noise(x * 3, 2)) * (1 - smooth(0.1, 0.2, y)), smooth(0.5, 0.72, x) * smooth(0.82, 0.93, y))
      return { rgb: [mix(0.95, 0.98, warm), mix(0.54, 0.92, warm), mix(0.47, 0.52, warm)], cover: 0.94 }
    },
    () => ({ rgb: [1, 1, 1], cover: 1 }),
    leader(3, (x, y) => {
      const v = 0.1 + 0.12 * smooth(0.14, 0.24, x) + 0.5 * smooth(0.6, 0.72, x) + 0.12 * x
      return [v, v * 0.07, blue(x, y) + v * 0.04]
    }, { mark: 0.45, edge: 0.3 }),
    leader(4, (x, y) => {
      const lit = smooth(0.08, 0.27, y + 0.05 * Math.sin(x * 4) - 0.08 * x * (1 - x))
      return [0.98 * lit, mix(0.36, 0.5, x) * lit, 0.03 * lit + blue(x, y)]
    }, { mark: 0.35, edge: -0.9 }),
    leader(5, (x, y) => [0.01, 0.01, 0.012 + blue(x, y) * 0.6], { mark: 0.5, edge: 0.95 }),
    leader(6, (x, y) => {
      const lit = smooth(0.02, 0.2, y + 0.18 * x)
      return [0.97 * lit, mix(0.36, 0.52, x) * lit, mix(0.01, 0.08, x) * lit]
    }, { mark: 0.35 }),
    leader(7, (x) => {
      const s = smooth(0.42, 0.52, x)
      return [mix(0.5 - 0.35 * smooth(0, 0.4, x), 0.07, s), mix(0.95, 0.65, s), mix(0.98, 0.92, s)]
    }, { mark: -0.4 }),
    leader(8, (x, y) => {
      const n = noise(x * 60, y * 60) * (1 - smooth(0.02, 0.24, x)) * smooth(0.25, 0.6, y)
      // A burnt-through spot with a ragged edge.
      const spot = 1 - smooth(0.085, 0.092, Math.max(Math.abs(x - 0.88) * 0.95, Math.abs(y - 0.74) * 1.5) + 0.05 * (noise(x * 22, y * 22) - 0.5))
      const core = spot * smooth(0.35, 0.65, noise(x * 9 + 3, y * 11))
      const base = [0.95, mix(0.12, 0.32, smooth(0.25, 0.85, x + 0.25 * (0.5 - y))), 0.06]
      return [mix(base[0], mix(0.5, 0.25, core), spot) - 0.2 * n, mix(base[1], mix(0.05, 0.5, core), spot), mix(base[2], mix(0.62, 0.95, core), spot) + 0.6 * n]
    }, { mark: 0.3 }),
    (x, y) => {
      const v = 0.75 * bump(Math.hypot(x - 0.45, (y - 0.62) * 0.9), 0, 0.75) * (0.7 + 0.3 * noise(x * 4, y))
      const bar = 0.3 * bump(x, 0.3, 0.13) + 0.3 * bump(x, 0.75, 0.16)
      const green = 0.28 * smooth(0.9, 0.98, x) * (1 - smooth(0.5, 0.8, y))
      return { rgb: add([v, 1, 0.42, 0.1], [bar * (1 - y * 0.8), 0.8, 0.2, 0.08], [green, 0.1, 0.8, 0.2], [dust(x, y) * 0.4, 1, 0.7, 0.2]) }
    },
    (x, y) => {
      // A dark hair of film lying across a red and yellow leak.
      const line = 0.42 - 0.42 * x * x - 0.06 * Math.sin(x * 5)
      const shade = bump(y, line, 0.09)
      const red = 0.6 * bump(Math.hypot(x - 0.25, y - 0.45), 0, 0.5) + 0.35 * bump(Math.hypot(x - 0.5, y - 0.12), 0, 0.4)
      const yellow = 0.45 * smooth(0.45, 0.95, x) * smooth(0.55, 0.95, y)
      return { rgb: add([red * (1 - shade), 1, 0.1, 0.14], [yellow, 0.95, 0.75, 0.1], [dust(x, y) * 0.25, 1, 0.7, 0.3]), cover: 0.6 * shade }
    }
  ])
}

// ── Paper ────────────────────────────────────────────────────────────────────────────────────────

// Half sizes in units of half the canvas's short side. outer/hole: [short, long, squareness]; the
// long ones are for 16:9 and shrink with the canvas. A hole past the sheet's edge leaves corners.
const PAPER = [
  { outer: [0.2, 0.2, 2], hole: null },
  { outer: [0.29, 0.29, 2], hole: null },
  { outer: [0.31, 0.31, 2], hole: [0.035, 0.13, 2] },
  { outer: [0.4, 0.45, 2], hole: [0.07, 0.22, 2] },
  { outer: [0.45, 0.54, 2], hole: [0.19, 0.27, 2] },
  { outer: [0.55, 0.8, 2.1], hole: [0.33, 0.52, 2] },
  { outer: [0.66, 1.02, 2.3], hole: [0.49, 0.78, 2] },
  { outer: [0.78, 1.28, 2.7], hole: [0.67, 1.1, 2] },
  { outer: [0.9, 1.55, 3.4], hole: [0.86, 1.48, 2.1] },
  { outer: [0.97, 1.72, 5], hole: [0.99, 1.76, 2.3] },
  { outer: [1.06, 1.88, 7], hole: [1.1, 1.96, 2.6] },
  { outer: [1.2, 2.13, 8], hole: [1.27, 2.25, 3] }
]
const PAPER_COLS = 4

function drawPaper(name, cw, ch) {
  const aspect = cw / ch
  const W = PAPER_COLS * cw
  const H = Math.ceil(PAPER.length / PAPER_COLS) * ch
  const sheet = Buffer.alloc(W * H * 2)
  const opening = Buffer.alloc(W * H * 2)
  const rnd = random(11)

  // Crumpling = folding the sheet over itself along random lines, again and again. Each fold tilts
  // everything past its line, so the slopes come out as flat facets that meet in sharp creases.
  const folds = Array.from({ length: 46 }, (_, i) => {
    const a = rnd() * Math.PI * 2
    return { nx: Math.cos(a), ny: Math.sin(a), c: (rnd() - 0.42) * 0.8 * Math.pow(0.968, i), tilt: (rnd() < 0.5 ? -1 : 1) * mix(0.4, 1, rnd()) * Math.pow(0.985, i) }
  })
  const height = (x, y) => {
    let h = 0
    for (const f of folds) {
      const d = x * f.nx + y * f.ny - f.c
      h += f.tilt * Math.abs(d)
      if (d > 0) {
        x -= 2 * d * f.nx
        y -= 2 * d * f.ny
      }
    }
    return h
  }

  // Ragged outlines: straight pieces between corners that keep their character as the sheet opens.
  const corners = (n, rough, seed) => {
    const r = random(seed)
    return Array.from({ length: n }, (_, i) => ({ a: ((i + 0.15 + 0.7 * r()) / n) * Math.PI * 2, k: 1 + rough * (r() * 2 - 1) }))
  }
  const outerCorners = corners(27, 0.085, 5)
  const holeCorners = corners(15, 0.17, 23)
  const outline = (corner, [short, long, sq], jitter, seed) => {
    const l = short + ((long - short) * (aspect - 1)) / (16 / 9 - 1)
    const r = random(seed)
    const pts = corner.map(({ a, k }) => {
      const c = Math.cos(a), s = Math.sin(a)
      const radius = Math.pow(Math.pow(Math.abs(c) / l, sq) + Math.pow(Math.abs(s) / short, sq), -1 / sq) * (k + jitter * (r() * 2 - 1))
      return [c * radius, s * radius, a]
    })
    /** Distance from the middle to the outline in direction `a`. */
    return (a) => {
      let i = pts.findIndex((p) => p[2] > a)
      if (i < 0) i = 0
      const p = pts[(i + pts.length - 1) % pts.length], q = pts[i]
      const c = Math.cos(a), s = Math.sin(a)
      const ex = q[0] - p[0], ey = q[1] - p[1]
      return (p[0] * ey - p[1] * ex) / (c * ey - s * ex)
    }
  }

  const px = 2 / ch
  PAPER.forEach((step, k) => {
    const rOut = outline(outerCorners, step.outer, 0.05, 100 + k)
    const rHole = step.hole ? outline(holeCorners, step.hole, 0.06, 200 + k) : () => -1
    const table = 4096
    const T = (f) => Float32Array.from({ length: table + 1 }, (_, i) => f(((i % table) / table) * Math.PI * 2))
    // A torn edge isn't a clean line.
    const fray = (a, s) => 0.004 * (noise(a * 40, s) - 0.5) + 0.005 * (noise(a * 14, s + 3) - 0.5)
    const outT = T((a) => rOut(a) + fray(a, k))
    const holeT = T((a) => (step.hole ? rHole(a) + fray(a, k + 40) : -1))
    // Radial distances overstate how far a slanted edge is; this is the correction.
    const slant = (t) => Float32Array.from(t, (v, i) => 1 / Math.hypot(1, (t[(i + 8) % table] - t[(i + table - 8) % table]) / ((16 / table) * Math.PI * 2) / Math.max(Math.abs(v), 0.02)))
    const outS = slant(outT), holeS = slant(holeT)
    const at = (x, y) => {
      const r = Math.hypot(x, y)
      const i = Math.floor(((Math.atan2(y, x) / (Math.PI * 2) + 1) % 1) * table)
      return { r, i, inside: (outT[i] - r) * outS[i], past: (r - holeT[i]) * holeS[i] }
    }
    const open = k / (PAPER.length - 1)
    const crease = mix(1.05, 0.7, smooth(0.15, 0.6, open))
    const ox = (k % PAPER_COLS) * cw, oy = Math.floor(k / PAPER_COLS) * ch
    for (let py = 0; py < ch; py++) {
      for (let qx = 0; qx < cw; qx++) {
        const x = ((qx + 0.5) / cw - 0.5) * 2 * aspect
        const y = ((py + 0.5) / ch - 0.5) * 2
        const p = at(x, y)
        const o = ((oy + py) * W + ox + qx) * 2
        const cover = clamp(p.inside / px + 0.5) * (step.hole ? clamp(p.past / px + 0.5) : 1)
        opening[o] = 255
        opening[o + 1] = step.hole ? Math.round(clamp(0.5 - p.past / px) * 255) : 0
        // The sheet's shadow, falling down and to the right on whatever is behind it.
        const s = at(x - 0.022, y - 0.032)
        const shadow = cover < 1 ? 0.42 * smooth(-0.05, 0.03, s.inside) * (step.hole ? smooth(-0.045, 0.03, s.past) : 1) : 0
        const alpha = cover + (1 - cover) * shadow
        let shade = 0
        if (cover > 0) {
          // Where on the flat sheet this point is: its middle has been pulled out to the hole.
          const size = Math.max(outT[p.i], 0.01)
          const m = mix(0.55 * open, 1, clamp((p.r - Math.max(holeT[p.i], 0)) / Math.max(size - Math.max(holeT[p.i], 0), 0.02)))
          const zoom = mix(1, p.r / size, 0.55) * mix(1, m, 0.3)
          const u = (x / size) * zoom, v = (y / size) * zoom
          const e = 0.0035
          const h = height(u, v)
          const gx = (height(u + e, v) - h) / e, gy = (height(u, v + e) - h) / e
          const light = (gx * 0.55 + gy * 0.83) * 0.3 * crease
          // Edges curl away from the light and the torn rim catches it.
          const curl = 0.1 * (1 - smooth(0, 0.05, p.inside)) * (0.4 + y * 0.6)
          const rim = step.hole ? 0.05 * (1 - smooth(0.004, 0.012, p.past)) : 0
          const t = Math.tanh(light)
          shade = 0.93 + (t > 0 ? 0.07 : 0.24) * t - curl + rim
          shade += 0.012 * (hash(qx, py) - 0.5)
          if (!step.hole || k < 5) shade -= 0.13 * smooth(0.55, 1, p.r / size) * (0.5 + 0.5 * (y / size) + 0.25 * (x / size))
        }
        sheet[o] = alpha > 0 ? Math.round((clamp(shade) * cover * 255) / alpha) : 0
        sheet[o + 1] = Math.round(alpha * 255)
      }
    }
  })
  writePng(`paper-${name}.png`, 'ya8', W, H, sheet)
  writePng(`paper-${name}-hole.png`, 'ya8', W, H, opening)
}

if (only !== 'film') {
  drawPaper('wide', 1280, 720)
  drawPaper('square', 960, 960)
}
