/**
 * Move Track: hollow boxes with position labels sit on whatever is moving, over an optional trail,
 * tint and VHS static. Original code; the look is modelled on CapCut's effect of that name.
 *
 * Boxes are found in a small gray copy of the picture (gridSize) and stay put for holdSeconds. Apart
 * from the trail and the loss of colour, everything drawn is a list of filled polygons, so preview
 * (drawMoveTrack, on the canvas) and export (moveTrackAss, a file for ffmpeg's `ass` filter) paint the
 * same shapes. Export first runs ffmpeg once just to get the small gray frames (moveTrackProbeArgs).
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
  const score = contrast.map((c, i) => c * (prev ? 0.35 : 1) + 3 * Math.max(0, motion[i] - base) * (0.2 + 0.8 * Math.min(1, c / 10)))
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
    out.push({ x: x0, y: y0, w: clamp((cx + 0.5 + r) / cols) - x0, h: clamp((cy + 0.5 + b) / rows) - y0 })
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
/** 3 × 5 pixel digits, one row per octal digit. */
const GLYPHS: Record<string, string> = { '0': '75557', '1': '26227', '2': '71747', '3': '71717', '4': '55711', '5': '74717', '6': '74757', '7': '71122', '8': '75757', '9': '75717', '.': '00002', ',': '00024' }

/** Outlines, the X that about half the boxes carry, and each box's position above it. */
export function boxShapes(boxes: Box[], w: number, h: number, look: { color: number; labelColor: number; opacity: number }): Shape[] {
  const line = Math.max(1, Math.round(Math.max(w, h) / 960))
  const dot = Math.max(1, Math.round(Math.max(w, h) / 640))
  const slant = Math.max(1, Math.round(line * 1.4))
  const lines: number[][] = []
  const labels: number[][] = []
  for (const b of boxes) {
    const [x, y, bw, bh] = [b.x * w, b.y * h, b.w * w, b.h * h].map(Math.round)
    lines.push(rect(x, y, bw, line), rect(x, y + bh - line, bw, line), rect(x, y, line, bh), rect(x + bw - line, y, line, bh))
    if (hash(Math.round(b.x * 500), Math.round(b.y * 500), 2) < 0.5) {
      lines.push([x, y, x + slant, y, x + bw, y + bh, x + bw - slant, y + bh], [x + bw - slant, y, x + bw, y, x + slant, y + bh, x, y + bh])
    }
    // Too small to read on the effect's card.
    if (Math.max(w, h) >= 300) labels.push(...labelRects(`${b.x.toFixed(2)},${b.y.toFixed(2)}`, x, y - 7 * dot, dot))
  }
  const alpha = clamp(look.opacity)
  return [
    { polys: lines, color: sliderColor(look.color), alpha },
    { polys: labels, color: sliderColor(look.labelColor), alpha }
  ].filter((s) => s.polys.length > 0 && s.alpha > 0)
}

function labelRects(text: string, x: number, y: number, dot: number): number[][] {
  const out: number[][] = []
  ;[...text].forEach((ch, i) => {
    ;[...GLYPHS[ch]].forEach((digit, row) => {
      const bits = Number(digit)
      for (let c = 0; c < 3; c++) {
        if (!(bits & (4 >> c)) || (c > 0 && bits & (8 >> c))) continue // off, or already in the run
        let run = 1
        while (c + run < 3 && bits & (4 >> (c + run))) run++
        out.push(rect(x + (i * 4 + c) * dot, y + row * dot, run * dot, dot))
      }
    })
  })
  return out
}

/** The static changes this often. */
export const STATIC_FPS = 15

/** What stays the same throughout: the tint and the scan lines. */
export function backdropShapes(w: number, h: number, filter: number, texture: number): Shape[] {
  const shapes: Shape[] = []
  if (filter > 0) shapes.push({ polys: [rect(0, 0, w, h)], color: '#004a46', alpha: 0.32 * clamp(filter) })
  if (texture > 0) {
    const pitch = Math.max(3, Math.round(h / 180))
    const polys: number[][] = []
    for (let y = 0; y < h; y += pitch) polys.push(rect(0, y, w, Math.max(1, Math.round(pitch / 3))))
    shapes.push({ polys, color: '#000000', alpha: 0.5 * clamp(texture) })
  }
  return shapes
}

/** One moment of VHS static: a flicker of the light, and short dashes crowded into two bands. */
export function staticShapes(tick: number, w: number, h: number, texture: number): Shape[] {
  const a = clamp(texture)
  if (a <= 0) return []
  const light = hash(tick, 11) * 2 - 1
  const shapes: Shape[] = [{ polys: [rect(0, 0, w, h)], color: light > 0 ? '#ffffff' : '#000000', alpha: 0.35 * a * Math.abs(light) }]
  const colors = ['#ffffff', '#c8d8ff', '#ff5060']
  const polys: number[][][] = colors.map(() => [])
  const thick = Math.max(1, Math.round(h / 540))
  for (let i = 0; i < 90; i++) {
    const band = i % 3
    const at = band === 2 ? hash(tick, i, 3) : hash(tick, band, 4) + (hash(tick, i, 3) - 0.5) * (band ? 0.03 : 0.12)
    const len = Math.max(2, Math.round(w * (0.004 + 0.05 * hash(tick, i, 5) ** 3)))
    const x = Math.round(hash(tick, i, 6) * w)
    const y = Math.round(at * h)
    if (y < 0 || y > h - thick) continue
    const c = hash(tick, i, 7)
    polys[c < 0.7 ? 0 : c < 0.88 ? 1 : 2].push(rect(x, y, Math.min(len, w - x), thick))
  }
  colors.forEach((color, i) => polys[i].length && shapes.push({ polys: polys[i], color, alpha: 0.8 * a }))
  return shapes
}

/** How long a trail lasts: it fades to a third in this many seconds. */
export const trailSeconds = (trails: number) => 0.2 * clamp(trails)
/** How much colour is left. */
export const saturationLeft = (filter: number) => 1 - 0.45 * clamp(filter)

const boxLook = (e: ClipEffect) => ({ color: effectParam(e, 'color'), labelColor: effectParam(e, 'labelColor'), opacity: effectParam(e, 'opacity') })
const boxOpts = (e: ClipEffect, bucket: number) => ({ count: effectParam(e, 'count'), size: effectParam(e, 'size'), bucket })

// ── Preview ──

interface Live {
  t: number
  bucket: number
  cur: Uint8Array
  prev: Uint8Array | null
  sampledAt: number
  trail: CanvasRenderingContext2D | null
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
    s = { t: localT, bucket, cur: sampleGray(ctx.canvas, sx, sy, sw, sh), prev, sampledAt: now, trail: s?.trail ?? null }
    live.delete(e.id)
    live.set(e.id, s)
    if (live.size > 16) live.delete(live.keys().next().value as string)
  }
  s.t = localT

  const tau = trailSeconds(effectParam(e, 'trails'))
  if (tau > 0.005 && dt !== 0) {
    const [tw, th] = [Math.round(sw), Math.round(sh)]
    s.trail ??= document.createElement('canvas').getContext('2d')!
    const fresh = s.trail.canvas.width !== tw || s.trail.canvas.height !== th
    if (fresh) {
      s.trail.canvas.width = tw
      s.trail.canvas.height = th
    }
    s.trail.globalAlpha = fresh || !rolling ? 1 : 1 - Math.exp(-dt / tau)
    s.trail.drawImage(ctx.canvas, sx, sy, sw, sh, 0, 0, tw, th)
    if (rolling && !fresh) ctx.drawImage(s.trail.canvas, 0, 0, tw, th, r.x, r.y, r.w, r.h)
  }

  const [filter, texture] = [effectParam(e, 'filter'), effectParam(e, 'texture')]
  ctx.save()
  ctx.beginPath()
  ctx.rect(r.x, r.y, r.w, r.h)
  ctx.clip()
  if (filter > 0) {
    ctx.save()
    ctx.globalAlpha = 1 - saturationLeft(filter)
    ctx.globalCompositeOperation = 'saturation'
    ctx.fillStyle = 'hsl(0,0%,50%)'
    ctx.fillRect(r.x, r.y, r.w, r.h)
    ctx.restore()
  }
  ctx.translate(r.x, r.y)
  const boxes = detectBoxes(s.cur, s.prev, grid.w, grid.h, boxOpts(e, bucket))
  const shapes = [...backdropShapes(r.w, r.h, filter, texture), ...staticShapes(Math.floor(localT * STATIC_FPS + 1e-4), r.w, r.h, texture), ...boxShapes(boxes, r.w, r.h, boxLook(e))]
  for (const { polys, color, alpha } of shapes) {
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

/** Trail and loss of colour, as filters. Each frame weighs as much as in the preview's fading trail. */
export function moveTrackFilters(e: ClipEffect, fps: number): string[] {
  const out: string[] = []
  const tau = trailSeconds(effectParam(e, 'trails'))
  const frames = Math.min(24, Math.ceil(3 * tau * fps) + 1)
  if (tau > 0.005 && frames > 1) {
    const weights = Array.from({ length: frames }, (_, i) => Math.exp(-(frames - 1 - i) / fps / tau).toFixed(4))
    out.push(`tmix=frames=${frames}:weights='${weights.join(' ')}'`)
  }
  const left = saturationLeft(effectParam(e, 'filter'))
  if (left < 1) out.push(`hue=s=${left.toFixed(3)}`)
  return out
}

/** The shapes of `frames` frames as an .ass file. `gray` holds their small gray pictures, one after
 *  the other; without it there are no boxes. */
export function moveTrackAss(e: ClipEffect, w: number, h: number, fps: number, frames: number, gray: Uint8Array | undefined): string {
  const speed = effectParam(e, 'speed')
  const texture = effectParam(e, 'texture')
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
  add(0, 0, frames + 2, backdropShapes(w, h, effectParam(e, 'filter'), texture))
  if (texture > 0) stretches((n) => Math.floor((n / fps) * STATIC_FPS + 1e-4), (tick, from, to) => add(10, from, to, staticShapes(tick, w, h, texture)))
  const grid = gridSize(w, h)
  const size = grid.w * grid.h
  if (gray) {
    let prev: Uint8Array | null = null
    stretches((n) => bucketAt(n / fps, speed), (bucket, from, to) => {
      const cur = gray.subarray(from * size, (from + 1) * size)
      if (cur.length < size) return
      add(20, from, to, boxShapes(detectBoxes(cur, prev, grid.w, grid.h, boxOpts(e, bucket)), w, h, boxLook(e)))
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
