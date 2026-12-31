/**
 * Move Track: plain hollow boxes sit on whatever is moving, and nothing else is drawn. Original code.
 *
 * Boxes are found in a small gray copy of the picture (gridSize) and stay put for holdSeconds. They are
 * a list of filled polygons, so preview (drawMoveTrack, on the canvas) and export (moveTrackAss, a file
 * for ffmpeg's `ass` filter) paint the same shapes. Export first runs ffmpeg once just to get the small
 * gray frames (moveTrackProbeArgs).
 *
 * Paused after a jump there is no earlier picture to compare with, so the busiest parts get the boxes.
 */
import { effectParam, type ClipEffect } from './types'

export interface Box { x: number; y: number; w: number; h: number }
/** Polygons (x, y, x, y, …) filled together, all the same way round so overlaps don't show. */
export interface Shape { polys: number[][]; color: string; alpha: number }

export const MAX_BOXES = 30
const CELL = 4
const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v))

/** Repeatable noise, 0 ≤ x < 1. */
export function hash(a: number, b: number, c = 0): number {
  let h = Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b) ^ Math.imul(c | 0, 0xc2b2ae35)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296
}

/** Seconds the boxes stay put before they're placed again. */
export const holdSeconds = (speed: number) => 0.04 + 0.36 * (1 - clamp(speed)) ** 1.7
export const bucketAt = (t: number, speed: number) => Math.floor(Math.max(0, t) / holdSeconds(speed) + 1e-4)

/** Size of the small gray picture boxes are found in: the longer side is 96. */
export function gridSize(w: number, h: number): { w: number; h: number } {
  const k = 96 / Math.max(w, h, 1)
  return { w: Math.max(8, Math.round(w * k)), h: Math.max(8, Math.round(h * k)) }
}

/** How much of the smaller box the other one covers. */
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? (w * h) / Math.min(a.w * a.h, b.w * b.h) : 0
}

/** Boxes (fractions of the frame) on the parts that changed since `prev`; busiest parts without it. */
export function detectBoxes(cur: ArrayLike<number>, prev: ArrayLike<number> | null, w: number, h: number, opts: { count: number; size: number; bucket: number }): Box[] {
  const cols = Math.floor(w / CELL)
  const rows = Math.floor(h / CELL)
  const contrast = new Float64Array(cols * rows)
  const motion = new Float64Array(cols * rows)
  for (let y = 0; y < rows * CELL; y++)
    for (let x = 0; x < cols * CELL; x++) {
      const i = y * w + x
      const c = Math.floor(y / CELL) * cols + Math.floor(x / CELL)
      const right = x + 1 < w ? Math.abs(cur[i + 1] - cur[i]) : 0
      const down = y + 1 < h ? Math.abs(cur[i + w] - cur[i]) : 0
      contrast[c] += (right + down) / (CELL * CELL)
      if (prev) motion[c] += Math.abs(cur[i] - prev[i]) / (CELL * CELL)
    }
  // What the whole picture does (a pan, a flash) isn't an object moving.
  const base = prev ? [...motion].sort((a, b) => a - b)[Math.floor(motion.length / 2)] : 0
  // Something moving changes the place it left too; what's there now has less detail, so counts less.
  const score = contrast.map((c, i) => c * (prev ? 0.1 : 1) + 3 * Math.max(0, motion[i] - base) * (0.2 + 0.8 * Math.min(1, c / 10)))
  const floor = Math.max(3, 0.12 * score.reduce((a, b) => Math.max(a, b), 0))
  const order = [...score.keys()]
    .filter((i) => score[i] > floor)
    .map((i) => ({ i, s: score[i] * (0.85 + 0.3 * hash(i, opts.bucket)) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
  const reach = 1 + Math.round(clamp(opts.size) * 6)
  const want = Math.round(clamp(opts.count) * MAX_BOXES)
  const taken: { x: number; y: number }[] = []
  const out: Box[] = []
  for (const { i } of order) {
    if (out.length >= want) break
    const cx = i % cols
    const cy = Math.floor(i / cols)
    if (taken.some((p) => Math.hypot(p.x - cx, p.y - cy) < 1.5)) continue
    taken.push({ x: cx, y: cy })
    const grow = (dx: number, dy: number) => {
      let n = 0
      while (n < reach) {
        const [x, y] = [cx + dx * (n + 1), cy + dy * (n + 1)]
        if (x < 0 || y < 0 || x >= cols || y >= rows || score[y * cols + x] < score[i] * 0.45) break
        n++
      }
      return n
    }
    const vary = 0.7 + 0.6 * hash(i, 1)
    const [l, r, t, b] = [grow(-1, 0), grow(1, 0), grow(0, -1), grow(0, 1)].map((n) => (n + 0.5) * vary)
    const x0 = clamp((cx + 0.5 - l) / cols)
    const y0 = clamp((cy + 0.5 - t) / rows)
    const box = { x: x0, y: y0, w: clamp((cx + 0.5 + r) / cols) - x0, h: clamp((cy + 0.5 + b) / rows) - y0 }
    // Boxes piled on each other read as a tangle of lines.
    if (!out.some((o) => overlap(o, box) > 0.35)) out.push(box)
  }
  return out
}

/** Hue slider: 0..0.95 goes round the colour wheel, the end is white. */
export function sliderColor(v: number): string {
  if (v > 0.95) return '#ffffff'
  const f = (n: number) => {
    const k = (n + (clamp(v) / 0.95) * 12) % 12
    return Math.round(255 * (0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0')
  }
  return `#${f(0)}${f(8)}${f(4)}`
}

const rect = (x: number, y: number, w: number, h: number) => [x, y, x + w, y, x + w, y + h, x, y + h]

/** The outline of each box. */
export function boxShapes(boxes: Box[], w: number, h: number, look: { color: number; opacity: number }): Shape[] {
  const line = Math.max(1, Math.round(Math.max(w, h) / 960))
  const polys = boxes.flatMap((b) => {
    const [x, y, bw, bh] = [b.x * w, b.y * h, b.w * w, b.h * h].map(Math.round)
    return [rect(x, y, bw, line), rect(x, y + bh - line, bw, line), rect(x, y, line, bh), rect(x + bw - line, y, line, bh)]
  })
  const alpha = clamp(look.opacity)
  return polys.length && alpha > 0 ? [{ polys, color: sliderColor(look.color), alpha }] : []
}

const boxLook = (e: ClipEffect) => ({ color: effectParam(e, 'color'), opacity: effectParam(e, 'opacity') })
const boxOpts = (e: ClipEffect, bucket: number) => ({ count: effectParam(e, 'count'), size: effectParam(e, 'size'), bucket })

// ── Preview ──

interface Live {
  t: number
  bucket: number
  cur: Uint8Array
  prev: Uint8Array | null
  sampledAt: number
}
const live = new Map<string, Live>()
let small: CanvasRenderingContext2D | null = null

/** The canvas area (in its own pixels) as a small gray picture. */
function sampleGray(canvas: HTMLCanvasElement, x: number, y: number, w: number, h: number): Uint8Array {
  const g = gridSize(w, h)
  small ??= document.createElement('canvas').getContext('2d')!
  if (small.canvas.width !== g.w || small.canvas.height !== g.h) {
    small.canvas.width = g.w
    small.canvas.height = g.h
  } else small.clearRect(0, 0, g.w, g.h)
  small.imageSmoothingQuality = 'medium'
  small.drawImage(canvas, x, y, w, h, 0, 0, g.w, g.h)
  const d = small.getImageData(0, 0, g.w, g.h).data
  return Uint8Array.from({ length: g.w * g.h }, (_, i) => 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2])
}

/** Draws the effect over the rect of a canvas that already holds the picture. */
export function drawMoveTrack(ctx: CanvasRenderingContext2D, e: ClipEffect, r: { x: number; y: number; w: number; h: number }, localT: number): void {
  const k = ctx.getTransform().a // source coordinates ignore the context's scale
  const [sx, sy, sw, sh] = [r.x * k, r.y * k, r.w * k, r.h * k]
  const grid = gridSize(sw, sh)
  const bucket = bucketAt(localT, effectParam(e, 'speed'))
  const now = performance.now()
  let s = live.get(e.id)
  if (s && s.cur.length !== grid.w * grid.h) s = undefined
  const dt = s ? localT - s.t : 0
  const rolling = dt > 0 && dt < 0.25
  // Paused: look again now and then, because a video arrives late after a jump.
  if (!s || s.bucket !== bucket || dt < 0 || dt >= 0.25 || (dt === 0 && now - s.sampledAt > 400)) {
    const same = s && s.bucket === bucket && dt === 0
    const prev = same ? s!.prev : s && rolling ? s.cur : null
    s = { t: localT, bucket, cur: sampleGray(ctx.canvas, sx, sy, sw, sh), prev, sampledAt: now }
    live.delete(e.id)
    live.set(e.id, s)
    if (live.size > 16) live.delete(live.keys().next().value as string)
  }
  s.t = localT

  ctx.save()
  ctx.beginPath()
  ctx.rect(r.x, r.y, r.w, r.h)
  ctx.clip()
  ctx.translate(r.x, r.y)
  const boxes = detectBoxes(s.cur, s.prev, grid.w, grid.h, boxOpts(e, bucket))
  for (const { polys, color, alpha } of boxShapes(boxes, r.w, r.h, boxLook(e))) {
    ctx.globalAlpha = alpha
    ctx.fillStyle = color
    ctx.beginPath()
    for (const p of polys) {
      ctx.moveTo(p[0], p[1])
      for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1])
      ctx.closePath()
    }
    ctx.fill()
  }
  ctx.restore()
}

// ── Export ──

/** The boxes of `frames` frames as an .ass file. `gray` holds their small gray pictures, one after
 *  the other; without it there are no boxes. */
export function moveTrackAss(e: ClipEffect, w: number, h: number, fps: number, frames: number, gray: Uint8Array | undefined): string {
  const speed = effectParam(e, 'speed')
  const lines: string[] = []
  // Half a frame early, so rounding to ASS's hundredths can't move a change to another frame.
  const stamp = (n: number) => {
    const cs = Math.max(0, Math.round(((n - 0.5) / fps) * 100))
    const two = (v: number) => String(v).padStart(2, '0')
    return `${Math.floor(cs / 360000)}:${two(Math.floor(cs / 6000) % 60)}:${two(Math.floor(cs / 100) % 60)}.${two(cs % 100)}`
  }
  const add = (layer: number, from: number, to: number, shapes: Shape[]) => {
    for (const { polys, color, alpha } of shapes) {
      const a = Math.round((1 - alpha) * 255)
      if (a >= 255) continue
      const [r, g, b] = [color.slice(1, 3), color.slice(3, 5), color.slice(5, 7)]
      const path = polys.map((p) => `m ${p[0]} ${p[1]} l ${p.slice(2).join(' ')}`).join(' ')
      lines.push(`Dialogue: ${layer++},${stamp(from)},${stamp(to)},D,,0,0,0,,{\\1c&H${b}${g}${r}&\\1a&H${a.toString(16).padStart(2, '0')}&\\p1}${path}`)
    }
  }
  /** Calls `run` for every stretch of frames with the same value. */
  const stretches = (value: (n: number) => number, run: (v: number, from: number, to: number) => void) => {
    for (let from = 0; from < frames; ) {
      let to = from + 1
      while (to < frames && value(to) === value(from)) to++
      run(value(from), from, to === frames ? frames + 2 : to)
      from = to
    }
  }
  const grid = gridSize(w, h)
  const size = grid.w * grid.h
  if (gray) {
    let prev: Uint8Array | null = null
    stretches((n) => bucketAt(n / fps, speed), (bucket, from, to) => {
      const cur = gray.subarray(from * size, (from + 1) * size)
      if (cur.length < size) return
      add(0, from, to, boxShapes(detectBoxes(cur, prev, grid.w, grid.h, boxOpts(e, bucket)), w, h, boxLook(e)))
      prev = cur
    })
  }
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

/** A Move Track in an export plan, waiting for the small gray frames of the picture beneath it. */
export interface MoveTrackProbe {
  label: string
}

/** ffmpeg arguments that write each probe's frames to `files`, running only the filters they need. */
export function moveTrackProbeArgs(plan: { inputs: string[]; filters: string[]; probes: MoveTrackProbe[] }, files: string[]): string[] {
  const { probes, filters } = plan
  const labels = (m: RegExpMatchArray | null) => (m ? [...m[0].matchAll(/\[([^\]]+)\]/g)].map((x) => x[1]) : [])
  const wanted = new Set(probes.map((p) => p.label))
  const keep: string[] = []
  for (const line of [...filters].reverse()) {
    const outs = labels(line.match(/(\[[^\]]+\])+$/))
    if (!outs.some((l) => wanted.has(l))) continue
    for (const l of outs) if (!wanted.has(l)) keep.push(`[${l}]nullsink`)
    keep.push(line)
    for (const l of labels(line.match(/^(\[[^\]]+\])+/))) wanted.add(l)
  }
  const outputs = probes.flatMap((p, i) => ['-map', `[${p.label}]`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', files[i]])
  return ['-y', ...plan.inputs, '-filter_complex', keep.reverse().join(';'), ...outputs]
}
