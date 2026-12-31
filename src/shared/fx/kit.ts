/**
 * A small set of picture operations with two implementations: Canvas 2D for the preview and ffmpeg
 * filters for export. An effect written once against `Kit` (a `Recipe`) therefore looks the same in
 * both, and there is no second version to keep in step. Operations never change the layer they are
 * given; in ffmpeg a label can be read only once, so a layer that is needed twice goes through `fork`.
 *
 * Lengths are fractions of the picture's shorter side, so a small preview matches a large export.
 */
import type { GraphCtx } from '../layerGraph'
import { escapeFilterPath } from '../layerGraph'

/** A number, or one that changes with the clip's time (`expr` is the same formula in `T`). */
export type Level = number | { at: (t: number) => number; expr: string }

export type MixMode = 'normal' | 'screen' | 'multiply' | 'overlay'

/** Frames drawn side by side in one image under resources/effects. */
export interface Sheet {
  file: string
  cols: number
  frames: number
  fps: number
  /** Size of one frame. */
  w: number
  h: number
}

/** A soft dot drifting from (x0, y0) to (x1, y1), in fractions of the frame, from t0 to t1 seconds. */
export interface Dot {
  t0: number
  t1: number
  x0: number
  y0: number
  x1: number
  y1: number
  r: number
  alpha: number
}

/** 'average' weighs the whole smear alike (a blur). A number makes light trails that fade to it at
 *  their end, with black outside the picture; they come out dim, so brighten them with `ramp`. */
export type Trail = 'average' | number

export interface Kit<L> {
  /** Length of the clip in seconds. */
  duration: number
  fork(l: L): [L, L]
  /** A copy `k` times smaller: enough for anything blurred, and much quicker. */
  shrink(l: L, k: number): L
  /** Stretches lo..hi to black..white, per channel. */
  ramp(l: L, lo: number, hi: number): L
  invert(l: L): L
  /** 0 = gray, 1 = unchanged. */
  saturate(l: L, s: number): L
  /** Soft-light with one colour (0..1 each): tints the middle tones, leaves black and white. */
  wash(l: L, rgb: [number, number, number]): L
  blur(l: L, sigma: number): L
  /** Smears outwards from (cx, cy), up to `reach` further out. */
  zoom(l: L, cx: number, cy: number, reach: Level, trail: Trail): L
  /** Smears around (cx, cy), over `degrees` in all. */
  spin(l: L, cx: number, cy: number, degrees: number): L
  /** Smears towards `angle` (degrees, 0 = right, 90 = down). */
  streak(l: L, angle: number, length: Level, trail: Trail): L
  /** Lays `top` (any size) over `base`. */
  mix(base: L, top: L, mode: MixMode, opacity: number): L
  /** `inside` within radius r0 of (cx, cy), `outside` past r1 (fractions of the half diagonal). */
  within(inside: L, outside: L, cx: number, cy: number, r0: number, r1: number): L
  /** A sheet's current frame, looping, covering the whole picture. */
  sheet(sheet: Sheet, rate: number): L
  /** Gray film grain that changes 24 times a second, for mixing in with 'overlay'. */
  grain(): L
  dots(l: L, dots: Dot[]): L
  /** Cell `cell` of a sheet with transparency (none below 0), as tall as the picture. `away` is its
   *  place: 0 = the middle, 1 = just outside the left edge. */
  sprite(l: L, sheet: Sheet, cell: Level, away: Level): L
  /** Black above `edge` (a fraction of the height). */
  cut(l: L, edge: Level): L
}

/** An effect: takes the picture and its settings, returns the finished picture. */
export type Recipe = <L>(kit: Kit<L>, src: L, param: (key: string) => number) => L

/** Doubling passes per smear, so 2^n copies. Separate copies of small lights show sooner than a blur's. */
const PASSES = 6
const LIGHT_PASSES = 7
const passesOf = (trail: Trail) => (trail === 'average' ? PASSES : LIGHT_PASSES)
const passShare = (pass: number, passes: number) => 2 ** pass / 2 ** passes
/** The last pass goes the other way round, which centres the smear on the picture. */
const spinAngle = (degrees: number, pass: number) => ((pass === PASSES - 1 ? -1 : 1) * degrees * passShare(pass, PASSES) * Math.PI) / 180
/** How much of the moved copy goes over the picture. A trail's far copies count for less. */
const passWeight = (trail: Trail, pass: number) => {
  const far = trail === 'average' ? 1 : trail ** passShare(pass, LIGHT_PASSES)
  return far / (1 + far)
}
const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / Math.max(b - a, 1e-6))
  return t * t * (3 - 2 * t)
}
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2)
const LUMA = [0.2126, 0.7152, 0.0722]

/** Seeded random numbers. */
export function seeded(seed: number): () => number {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── Film grain: one tile, bigger than the frame, moved to another place for every step ──
const GRAIN = { w: 960, h: 540, fps: 24, margin: 1.25 }
let grainPixels: Uint8Array | null = null
function grainTile(): Uint8Array {
  if (grainPixels) return grainPixels
  const rnd = seeded(4711)
  grainPixels = new Uint8Array(GRAIN.w * GRAIN.h)
  for (let i = 0; i < grainPixels.length; i++) {
    const v = rnd() + rnd() + rnd() + rnd() - 2 // about a bell curve
    grainPixels[i] = Math.min(255, Math.max(0, Math.round(128 + v * 110)))
  }
  return grainPixels
}
/** Where the tile sits at step n, as a fraction of its margin. */
const grainAt = (n: number) => [((n * 37) % 101) / 101, ((n * 59) % 97) / 97]

/** How a frame of the sheet is scaled so that it covers w × h. */
function cover(s: Sheet, w: number, h: number): { w: number; h: number } {
  const k = Math.max(w / s.w, h / s.h)
  return { w: Math.max(w, Math.ceil(s.w * k)), h: Math.max(h, Math.ceil(s.h * k)) }
}

/** Rings a soft dot is built from. */
const DOT_RINGS = [1, 0.7, 0.45]
const DOT_FADE = 0.6
/** How far past the left edge a sprite's middle goes to be out of sight, in picture heights. */
const SPRITE_OUT = 0.22

// ── Preview ──

type Layer = CanvasRenderingContext2D
const pool: Layer[] = []
let used = 0
function fresh(w: number, h: number): Layer {
  const l = (pool[used] ??= document.createElement('canvas').getContext('2d')!)
  used++
  if (l.canvas.width !== w || l.canvas.height !== h) {
    l.canvas.width = w
    l.canvas.height = h
  } else {
    l.setTransform(1, 0, 0, 1, 0, 0)
    l.globalAlpha = 1
    l.globalCompositeOperation = 'source-over'
    l.filter = 'none'
    l.clearRect(0, 0, w, h)
  }
  return l
}

const sheets = new Map<string, HTMLImageElement>()
/** Images are bundled by the renderer, which hands them over here (renderer/effectAssets.ts). */
export function setSheetImage(file: string, img: HTMLImageElement): void {
  sheets.set(file, img)
}
let grainCanvas: HTMLCanvasElement | null = null

function canvasKit(w: number, h: number, t: number, duration: number): Kit<Layer> {
  const at = (v: Level) => (typeof v === 'number' ? v : v.at(t))
  const filtered = (l: Layer, filter: string) => {
    const out = fresh(l.canvas.width, l.canvas.height)
    out.filter = filter
    out.drawImage(l.canvas, 0, 0)
    out.filter = 'none'
    return out
  }
  /** The layer with its edge pixels carried on for `m` pixels all round, as ffmpeg's filters do. */
  const padded = (l: Layer, m: number) => {
    const [lw, lh] = [l.canvas.width, l.canvas.height]
    const out = fresh(lw + 2 * m, lh + 2 * m)
    const cols = [[0, 1, 0, m], [0, lw, m, lw], [lw - 1, 1, m + lw, m]]
    const rows = [[0, 1, 0, m], [0, lh, m, lh], [lh - 1, 1, m + lh, m]]
    out.imageSmoothingEnabled = false
    for (const [sx, sw, dx, dw] of cols) for (const [sy, sh, dy, dh] of rows) if (dw > 0 && dh > 0) out.drawImage(l.canvas, sx, sy, sw, sh, dx, dy, dw, dh)
    out.imageSmoothingEnabled = true
    return out
  }
  const cropped = (l: Layer, m: number) => {
    const out = fresh(l.canvas.width - 2 * m, l.canvas.height - 2 * m)
    out.drawImage(l.canvas, -m, -m)
    return out
  }
  const copyOf = (l: Layer) => {
    const out = fresh(l.canvas.width, l.canvas.height)
    out.drawImage(l.canvas, 0, 0)
    return out
  }
  const kit: Kit<Layer> = {
    duration,
    fork: (l) => [l, l],
    shrink(l, k) {
      const out = fresh(even(l.canvas.width / k), even(l.canvas.height / k))
      out.imageSmoothingQuality = 'medium'
      out.drawImage(l.canvas, 0, 0, out.canvas.width, out.canvas.height)
      return out
    },
    ramp(l, lo, hi) {
      // contrast(c) after brightness(b) is c·b·v + (1 − c)/2.
      const gain = 1 / (hi - lo)
      const c = 1 + 2 * lo * gain
      return filtered(l, `brightness(${gain / c}) contrast(${c})`)
    },
    invert: (l) => filtered(l, 'invert(1)'),
    saturate: (l, s) => filtered(l, `saturate(${s})`),
    wash(l, rgb) {
      const out = copyOf(l)
      out.globalCompositeOperation = 'soft-light'
      out.fillStyle = `rgb(${rgb.map((v) => Math.round(v * 255)).join(',')})`
      out.fillRect(0, 0, l.canvas.width, l.canvas.height)
      return out
    },
    blur(l, sigma) {
      const px = sigma * Math.min(l.canvas.width, l.canvas.height)
      if (px < 0.2) return l
      const m = Math.ceil(px * 3)
      return cropped(filtered(padded(l, m), `blur(${px}px)`), m)
    },
    zoom(l, cx, cy, reach, trail) {
      const r = at(reach)
      if (r <= 0.001) return l
      const [lw, lh] = [l.canvas.width, l.canvas.height]
      const out = copyOf(l)
      const passes = passesOf(trail)
      for (let pass = 0; pass < passes; pass++) {
        const k = (1 + r) ** -passShare(pass, passes)
        out.globalAlpha = passWeight(trail, pass)
        out.drawImage(out.canvas, cx * lw * (1 - k), cy * lh * (1 - k), lw * k, lh * k, 0, 0, lw, lh)
      }
      return out
    },
    spin(l, cx, cy, degrees) {
      if (degrees <= 0.01) return l
      const [lw, lh] = [l.canvas.width, l.canvas.height]
      const far = Math.hypot(Math.max(cx, 1 - cx) * lw, Math.max(cy, 1 - cy) * lh)
      const m = Math.ceil((far * degrees * Math.PI) / 360)
      const out = padded(l, m)
      const [x, y] = [m + cx * lw, m + cy * lh]
      for (let pass = 0; pass < PASSES; pass++) {
        const a = spinAngle(degrees, pass)
        out.globalAlpha = passWeight('average', pass)
        out.setTransform(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), x - x * Math.cos(a) + y * Math.sin(a), y - x * Math.sin(a) - y * Math.cos(a))
        out.drawImage(out.canvas, 0, 0)
      }
      return cropped(out, m)
    },
    streak(l, angle, length, trail) {
      const px = at(length) * Math.min(l.canvas.width, l.canvas.height)
      if (px < 0.2) return l
      const [dx, dy] = [Math.cos((angle * Math.PI) / 180) * px, Math.sin((angle * Math.PI) / 180) * px]
      const m = trail === 'average' ? Math.ceil(px) : 0
      const out = m ? padded(l, m) : copyOf(l)
      const passes = passesOf(trail)
      for (let pass = 0; pass < passes; pass++) {
        out.globalAlpha = passWeight(trail, pass)
        out.drawImage(out.canvas, dx * passShare(pass, passes), dy * passShare(pass, passes))
      }
      return m ? cropped(out, m) : out
    },
    mix(base, top, mode, opacity) {
      const out = copyOf(base)
      out.globalAlpha = clamp01(opacity)
      out.globalCompositeOperation = mode === 'normal' ? 'source-over' : mode
      out.drawImage(top.canvas, 0, 0, base.canvas.width, base.canvas.height)
      return out
    },
    within(inside, outside, cx, cy, r0, r1) {
      const [lw, lh] = [inside.canvas.width, inside.canvas.height]
      const half = Math.hypot(lw, lh) / 2
      const hole = copyOf(inside)
      const g = hole.createRadialGradient(cx * lw, cy * lh, 0, cx * lw, cy * lh, Math.max(1, r1 * half))
      for (let i = 0; i <= 16; i++) g.addColorStop(i / 16, `rgba(0,0,0,${1 - smooth(r0, r1, (i / 16) * r1)})`)
      hole.globalCompositeOperation = 'destination-in'
      hole.fillStyle = g
      hole.fillRect(0, 0, lw, lh)
      return kit.mix(outside.canvas.width === lw ? outside : kit.mix(inside, outside, 'normal', 1), hole, 'normal', 1)
    },
    sheet(s, rate) {
      const out = fresh(w, h)
      out.fillStyle = '#000'
      out.fillRect(0, 0, w, h)
      const img = sheets.get(s.file)
      if (img?.complete && img.naturalWidth) {
        const n = Math.floor(t * s.fps * rate + 1e-4) % s.frames
        const c = cover(s, w, h)
        out.drawImage(img, (n % s.cols) * s.w, Math.floor(n / s.cols) * s.h, s.w, s.h, (w - c.w) / 2, (h - c.h) / 2, c.w, c.h)
      }
      return out
    },
    grain() {
      if (!grainCanvas) {
        grainCanvas = document.createElement('canvas')
        grainCanvas.width = GRAIN.w
        grainCanvas.height = GRAIN.h
        const g = grainCanvas.getContext('2d')!
        const img = g.createImageData(GRAIN.w, GRAIN.h)
        grainTile().forEach((v, i) => img.data.set([v, v, v, 255], i * 4))
        g.putImageData(img, 0, 0)
      }
      const out = fresh(w, h)
      const c = cover({ ...GRAIN } as unknown as Sheet, w * GRAIN.margin, h * GRAIN.margin)
      const [x, y] = grainAt(Math.floor(t * GRAIN.fps + 1e-4))
      out.drawImage(grainCanvas, -x * (c.w - w), -y * (c.h - h), c.w, c.h)
      return out
    },
    dots(l, dots) {
      const out = copyOf(l)
      const short = Math.min(w, h)
      out.fillStyle = '#fff'
      for (const d of dots) {
        if (t < d.t0 || t >= d.t1) continue
        const p = (t - d.t0) / (d.t1 - d.t0)
        const fade = Math.min(1, (t - d.t0) / DOT_FADE, (d.t1 - t) / DOT_FADE)
        out.globalAlpha = (d.alpha * fade) / DOT_RINGS.length
        for (const ring of DOT_RINGS) {
          out.beginPath()
          out.arc((d.x0 + (d.x1 - d.x0) * p) * w, (d.y0 + (d.y1 - d.y0) * p) * h, d.r * short * ring, 0, Math.PI * 2)
          out.fill()
        }
      }
      return out
    },
    sprite(l, s, cell, away) {
      const out = copyOf(l)
      const n = Math.round(at(cell))
      const img = sheets.get(s.file)
      if (n < 0 || !img?.complete || !img.naturalWidth) return out
      const sw = even((h * s.w) / s.h)
      out.imageSmoothingQuality = 'medium'
      out.drawImage(img, (n % s.cols) * s.w, Math.floor(n / s.cols) * s.h, s.w, s.h, w / 2 - at(away) * (w / 2 + SPRITE_OUT * h) - sw / 2, 0, sw, h)
      return out
    },
    cut(l, edge) {
      const out = copyOf(l)
      out.fillStyle = '#000'
      out.fillRect(0, 0, w, Math.round(at(edge) * h))
      return out
    }
  }
  return kit
}

/** Runs a recipe on the rect of a canvas. */
export function drawRecipe(recipe: Recipe, ctx: CanvasRenderingContext2D, rect: { x: number; y: number; w: number; h: number }, param: (key: string) => number, t: number, duration: number): void {
  // Reading the canvas back ignores the context's scale (the effect cards draw at the screen's density).
  const k = ctx.getTransform().a
  const [x, y, w, h] = [rect.x, rect.y, rect.w, rect.h].map((v) => Math.round(v * k))
  if (w < 2 || h < 2) return
  used = 0
  const src = fresh(w, h)
  src.drawImage(ctx.canvas, x, y, w, h, 0, 0, w, h)
  const out = recipe(canvasKit(w, h, t, duration), src, param)
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.drawImage(out.canvas, x, y, w, h)
  ctx.restore()
}

// ── Export ──

interface Stream {
  label: string
  w: number
  h: number
}

export interface GraphOptions {
  w: number
  h: number
  fps: number
  duration: number
  /** Folder of the sheets. */
  assetDir: string
}

const n6 = (v: number) => String(Math.round(v * 1e6) / 1e6)

function graphKit(g: GraphCtx, o: GraphOptions): Kit<Stream> {
  const run = (l: Stream, chain: string, w = l.w, h = l.h): Stream => {
    const label = g.nextLabel('fk')
    g.filters.push(`[${l.label}]${chain}[${label}]`)
    return { label, w, h }
  }
  const fork = (l: Stream): [Stream, Stream] => {
    const [a, b] = [g.nextLabel('fk'), g.nextLabel('fk')]
    g.filters.push(`[${l.label}]split[${a}][${b}]`)
    return [{ ...l, label: a }, { ...l, label: b }]
  }
  const pair = (a: Stream, b: Stream, chain: string): Stream => {
    const label = g.nextLabel('fk')
    g.filters.push(`[${a.label}][${b.label}]${chain}[${label}]`)
    return { ...a, label }
  }
  const lut = (l: Stream, expr: (channel: number) => string) => run(l, `lutrgb=r='${expr(0)}':g='${expr(1)}':b='${expr(2)}'`)
  const sized = (l: Stream, w: number, h: number) => (l.w === w && l.h === h ? l : run(l, `scale=${w}:${h}:flags=bilinear`, w, h))
  /** `perspective` counts its frames from 1. */
  const inFrames = (v: Level) => (typeof v === 'number' ? n6(v) : `(${v.expr.replace(/\bT\b/g, `((on-1)/${o.fps})`)})`)
  /** Repeated passes that each lay a moved copy over the picture. `corners` are the points of the
   *  picture that end up in its corners (top left, top right, bottom left, bottom right). */
  const passes = (l: Stream, trail: Trail, moving: boolean, corners: (pass: number, count: number) => [string, string][]): Stream => {
    // Light trails must not drag the edge pixels in from outside.
    let cur = trail === 'average' ? l : run(l, 'crop=iw-2:ih-2,pad=iw+2:ih+2:1:1:black')
    const count = passesOf(trail)
    for (let pass = 0; pass < count; pass++) {
      const [still, src] = fork(cur)
      const at = corners(pass, count)
        .map(([x, y], i) => `x${i}='${x}':y${i}='${y}'`)
        .join(':')
      const moved = run(src, `perspective=${at}:sense=source${moving ? ':eval=frame' : ''}`)
      cur = pair(moved, still, trail === 'average' ? 'blend=all_mode=average' : `blend=all_mode=normal:all_opacity=${n6(passWeight(trail, pass))}`)
    }
    return cur
  }
  const still = (file: string, content: () => Uint8Array) => g.input('-framerate', String(o.fps), '-i', g.file(file, content))
  const HOLD = 'loop=loop=-1:size=1:start=0'
  const kit: Kit<Stream> = {
    duration: o.duration,
    fork,
    shrink(l, k) {
      const [w, h] = [even(l.w / k), even(l.h / k)]
      return run(l, `scale=${w}:${h}:flags=area`, w, h)
    },
    ramp: (l, lo, hi) => lut(l, () => `clip((val-${n6(lo * 255)})*${n6(1 / (hi - lo))},0,255)`),
    invert: (l) => lut(l, () => '255-val'),
    saturate(l, s) {
      const rows = ['r', 'g', 'b'].map((out, i) => ['r', 'g', 'b'].map((from, j) => `${out}${from}=${n6(LUMA[j] * (1 - s) + (i === j ? s : 0))}`).join(':'))
      return run(l, `colorchannelmixer=${rows.join(':')}`)
    },
    wash: (l, rgb) =>
      lut(l, (i) => {
        const [c, v] = [Math.round(rgb[i] * 255) / 255, '(val/255)']
        if (c <= 0.5) return `255*(${v}-${n6(1 - 2 * c)}*${v}*(1-${v}))`
        return `255*(${v}+${n6(2 * c - 1)}*(if(lte(${v},0.25),((16*${v}-12)*${v}+4)*${v},sqrt(${v}))-${v}))`
      }),
    blur(l, sigma) {
      const px = sigma * Math.min(l.w, l.h)
      return px < 0.2 ? l : run(l, `gblur=sigma=${px.toFixed(3)}:steps=2`)
    },
    zoom(l, cx, cy, reach, trail) {
      if (typeof reach === 'number' && reach <= 0.001) return l
      return passes(l, trail, typeof reach !== 'number', (pass, count) => {
        const k = `(1-pow(1+${inFrames(reach)},-${passShare(pass, count)}))`
        const [x0, x1] = [`W*${n6(cx)}*${k}`, `W-W*${n6(1 - cx)}*${k}`]
        const [y0, y1] = [`H*${n6(cy)}*${k}`, `H-H*${n6(1 - cy)}*${k}`]
        return [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]
      })
    },
    spin(l, cx, cy, degrees) {
      if (degrees <= 0.01) return l
      const [x, y] = [cx * l.w, cy * l.h]
      return passes(l, 'average', false, (pass) => {
        const a = -spinAngle(degrees, pass)
        return [[0, 0], [l.w, 0], [0, l.h], [l.w, l.h]].map(([px, py]) => [
          n6(x + (px - x) * Math.cos(a) - (py - y) * Math.sin(a)),
          n6(y + (px - x) * Math.sin(a) + (py - y) * Math.cos(a))
        ])
      })
    },
    streak(l, angle, length, trail) {
      if (typeof length === 'number' && length * Math.min(l.w, l.h) < 0.2) return l
      const short = Math.min(l.w, l.h)
      const [dx, dy] = [Math.cos((angle * Math.PI) / 180) * short, Math.sin((angle * Math.PI) / 180) * short]
      return passes(l, trail, typeof length !== 'number', (pass, count) => {
        const [x, y] = [dx, dy].map((d) => `${n6(d * passShare(pass, count))}*${inFrames(length)}`)
        return [[`0-${x}`, `0-${y}`], [`W-${x}`, `0-${y}`], [`0-${x}`, `H-${y}`], [`W-${x}`, `H-${y}`]].map(([a, b]) => [a.replace('--', '+'), b.replace('--', '+')])
      })
    },
    mix(base, top, mode, opacity) {
      const t = sized(top, base.w, base.h)
      const op = n6(clamp01(opacity))
      // `normal` puts the first input on top; the others work on the first input.
      return mode === 'normal' ? { ...pair(t, base, `blend=all_mode=normal:all_opacity=${op}:shortest=1`) } : pair(base, t, `blend=all_mode=${mode}:all_opacity=${op}:shortest=1`)
    },
    within(inside, outside, cx, cy, r0, r1) {
      const { w, h } = inside
      const [mw, mh] = [even(w / 4), even(h / 4)]
      const name = `within-${[mw, mh, cx, cy, r0, r1].map((v) => Math.round(v * 1000)).join('-')}.pgm`
      const mask = still(name, () => {
        const px = new Uint8Array(mw * mh)
        const half = Math.hypot(mw, mh) / 2
        for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) px[y * mw + x] = Math.round(255 * smooth(r0, r1, Math.hypot(x + 0.5 - cx * mw, y + 0.5 - cy * mh) / half))
        return pgm(mw, mh, px)
      })
      const m = run({ label: `${mask}:v`, w: mw, h: mh }, `scale=${w}:${h}:flags=bilinear,format=gbrp,${HOLD}`, w, h)
      const label = g.nextLabel('fk')
      const out = sized(outside, w, h)
      g.filters.push(`[${inside.label}][${out.label}][${m.label}]maskedmerge[${label}]`)
      return { label, w, h }
    },
    sheet(s, rate) {
      const input = g.input('-framerate', String(o.fps), '-i', `${o.assetDir}/${s.file}`)
      const n = `mod(floor(t*${n6(s.fps * rate)}+0.0001),${s.frames})`
      const c = cover(s, o.w, o.h)
      return run(
        { label: `${input}:v`, w: 0, h: 0 },
        `${HOLD},crop=${s.w}:${s.h}:x='mod(${n},${s.cols})*${s.w}':y='floor(${n}/${s.cols})*${s.h}':exact=1,scale=${c.w}:${c.h}:flags=bilinear,format=gbrp,crop=${o.w}:${o.h},setsar=1`,
        o.w,
        o.h
      )
    },
    grain() {
      const input = still('film-grain.pgm', () => pgm(GRAIN.w, GRAIN.h, grainTile()))
      const c = cover({ ...GRAIN } as unknown as Sheet, o.w * GRAIN.margin, o.h * GRAIN.margin)
      const n = `floor(t*${GRAIN.fps}+0.0001)`
      return run(
        { label: `${input}:v`, w: 0, h: 0 },
        `scale=${c.w}:${c.h}:flags=bilinear,format=gbrp,${HOLD},crop=${o.w}:${o.h}:x='mod(${n}*37,101)/101*(iw-ow)':y='mod(${n}*59,97)/97*(ih-oh)':exact=1,setsar=1`,
        o.w,
        o.h
      )
    },
    dots(l, dots) {
      const text = dotsAss(dots.filter((d) => d.t0 < o.duration), l.w, l.h)
      let hash = 0
      for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
      return run(l, `ass=filename=${escapeFilterPath(g.file(`dots-${(hash >>> 0).toString(36)}.ass`, () => text))}`)
    },
    sprite(l, s, cell, away) {
      const input = g.input('-framerate', String(o.fps), '-i', `${o.assetDir}/${s.file}`)
      const n = `max(0,${inSeconds(cell)})`
      const sw = even((l.h * s.w) / s.h)
      const one = run(
        { label: `${input}:v`, w: 0, h: 0 },
        `${HOLD},crop=${s.w}:${s.h}:x='mod(${n},${s.cols})*${s.w}':y='floor(${n}/${s.cols})*${s.h}':exact=1,format=gbrap,premultiply=inplace=1,scale=${sw}:${l.h}:flags=bilinear,unpremultiply=inplace=1,setsar=1`,
        sw,
        l.h
      )
      return pair(l, one, `overlay=x='W/2-(${inSeconds(away)})*(W/2+${SPRITE_OUT}*H)-w/2':y=0:eval=frame:format=gbrp:shortest=1:enable='gte(${inSeconds(cell)},0)',format=gbrp`)
    },
    cut: (l, edge) => ({ ...l, label: cutGraph(g, l.label, edge, l, o.fps) })
  }
  return kit
}

/** A level for the filters that call the clip's time `t`. */
const inSeconds = (v: Level) => (typeof v === 'number' ? n6(v) : v.expr.replace(/\bT\b/g, 't'))

function cutGraph(g: GraphCtx, label: string, edge: Level, size: { w: number; h: number }, fps: number): string {
  const [black, out] = [g.nextLabel('fk'), g.nextLabel('fk')]
  g.filters.push(`color=c=black:s=${size.w}x${size.h}:r=${fps},format=gbrp,setsar=1[${black}]`)
  g.filters.push(`[${label}][${black}]overlay=x=0:y='round((${inSeconds(edge)})*H)-h':eval=frame:format=gbrp:shortest=1,format=gbrp[${out}]`)
  return out
}

/** `cut` for a clip with other pictures beneath: see-through above the edge instead of black. */
export function cutAlphaGraph(g: GraphCtx, label: string, edge: Level, o: { w: number; h: number; fps: number }): string {
  const [colour, copy, alpha, mask, out] = ['fk', 'fk', 'fk', 'fk', 'fk'].map(g.nextLabel)
  g.filters.push(`[${label}]format=yuva420p,split[${colour}][${copy}]`, `[${copy}]alphaextract,format=gbrp[${alpha}]`)
  g.filters.push(`[${cutGraph(g, alpha, edge, o, o.fps)}]format=gray[${mask}]`, `[${colour}][${mask}]alphamerge[${out}]`)
  return out
}

function pgm(w: number, h: number, px: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(`P5\n${w} ${h}\n255\n`)
  const out = new Uint8Array(head.length + px.length)
  out.set(head)
  out.set(px, head.length)
  return out
}

function dotsAss(dots: Dot[], w: number, h: number): string {
  const two = (v: number) => String(v).padStart(2, '0')
  const stamp = (t: number) => {
    const cs = Math.max(0, Math.round(t * 100))
    return `${Math.floor(cs / 360000)}:${two(Math.floor(cs / 6000) % 60)}:${two(Math.floor(cs / 100) % 60)}.${two(cs % 100)}`
  }
  const lines = dots.flatMap((d) =>
    DOT_RINGS.map((ring) => {
      const r = d.r * Math.min(w, h) * ring
      const c = r * 0.5523
      const p = (v: number) => (v * 8).toFixed(0) // \p4: eighths of a pixel
      const circle = `m ${p(2 * r)} ${p(r)} b ${[[2 * r, r + c, r + c, 2 * r, r, 2 * r], [r - c, 2 * r, 0, r + c, 0, r], [0, r - c, r - c, 0, r, 0], [r + c, 0, 2 * r, r - c, 2 * r, r]].map((s) => s.map(p).join(' ')).join(' b ')}`
      const alpha = Math.round((1 - d.alpha / DOT_RINGS.length) * 255).toString(16).padStart(2, '0')
      const pos = [d.x0 * w - r, d.y0 * h - r, d.x1 * w - r, d.y1 * h - r].map((v) => v.toFixed(2)).join(',')
      return `Dialogue: 0,${stamp(d.t0)},${stamp(d.t1)},D,,0,0,0,,{\\move(${pos})\\fad(${DOT_FADE * 1000},${DOT_FADE * 1000})\\1a&H${alpha}&\\p4}${circle}`
    })
  )
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}
ScaledBorderAndShadow: no
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: D,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join('\n')}
`
}

/**
 * Export form of a recipe on an opaque stream. The work is done in RGB. What a two-input filter says
 * about its last frame's length depends on the ffmpeg version, so the stream is padded first and cut
 * to the clip's own frame count at the end (as in choppySubgraph).
 */
export function recipeGraph(recipe: Recipe, g: GraphCtx, label: string, param: (key: string) => number, o: GraphOptions): string {
  const frames = Math.max(1, Math.ceil(o.duration * o.fps - 1e-3))
  const [src, out] = [g.nextLabel('fk'), g.nextLabel('fk')]
  g.filters.push(`[${label}]tpad=stop=2:stop_mode=clone,scale=${o.w}:${o.h}:in_color_matrix=bt709:in_range=tv,format=gbrp,setsar=1[${src}]`)
  const done = recipe(graphKit(g, o), { label: src, w: o.w, h: o.h }, param)
  g.filters.push(`[${done.label}]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:range=tv,fps=${o.fps},trim=end_frame=${frames}[${out}]`)
  return out
}
