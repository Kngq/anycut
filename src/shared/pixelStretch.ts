/**
 * Pixel stretch: from a line across the picture onwards, the picture freezes into the row or column
 * of pixels there, pulled out to the edge as streaks. Just past the line the picture is squeezed
 * over a short lead-in, slowing to a stop, so it runs into the streaks without a visible seam.
 * `drawPixelStretch` is the preview, `pixelStretchSubgraph` the export; both cut the picture up with
 * `stretchLayout`, so change them together.
 */
import { effectParam, type ClipEffect } from './types'

/** Length of the lead-in, as a fraction of the frame's shorter side. */
const LEAD_IN = 1 / 24

export interface StretchLayout {
  /** Streaks run up or down instead of sideways. */
  vertical: boolean
  /** Streaks run towards 0 (left / up). */
  reverse: boolean
  /** Whole pixels along the streaks: where the line is, and the lengths of the untouched picture,
   *  the lead-in and the streaks. */
  line: number
  keep: number
  ramp: number
  smear: number
  /** Lead-in length before it was cut short by the frame's edge. */
  full: number
}

export function stretchLayout(effect: ClipEffect, w: number, h: number): StretchLayout {
  const dir = ((Math.round(effectParam(effect, 'direction')) % 4) + 4) % 4
  const vertical = dir % 2 === 1
  const reverse = dir >= 2
  const length = vertical ? h : w
  const line = Math.round(Math.min(1, Math.max(0, effectParam(effect, 'position'))) * length)
  const keep = reverse ? length - line : line
  const full = Math.max(2, Math.round(Math.min(w, h) * LEAD_IN))
  const ramp = Math.min(full, length - keep)
  return { vertical, reverse, line, keep, ramp, smear: length - keep - ramp, full }
}

/** How far past the line the picture shown at distance `d` past it comes from. */
export function stretchSource(d: number, full: number): number {
  const x = Math.min(Math.max(d, 0), full)
  return x - (x * x) / (2 * full)
}

/** Slices the preview builds the lead-in from (each a straight-line piece of stretchSource). */
const SLICES = 12
let scratch: CanvasRenderingContext2D | null = null

/** Stretches the rect of a canvas in place. Transparent parts streak along. */
export function drawPixelStretch(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; w: number; h: number }, effect: ClipEffect): void {
  // Work in the canvas's own pixels, so the pieces meet without hairlines.
  const k = ctx.getTransform().a
  const [x, y, w, h] = [rect.x, rect.y, rect.w, rect.h].map((v) => Math.round(v * k))
  const { vertical, reverse, line, ramp, smear, full } = stretchLayout(effect, w, h)
  if (ramp <= 0) return
  // The stretch of picture just past the line that everything beyond it is made of.
  const len = Math.min(ramp, Math.ceil(full / 2) + 1)
  const from = reverse ? line - len : line
  const [sw, sh] = vertical ? [w, len] : [len, h]
  scratch ??= document.createElement('canvas').getContext('2d')!
  const c = scratch.canvas
  if (c.width < sw || c.height < sh) {
    c.width = Math.max(c.width, sw)
    c.height = Math.max(c.height, sh)
  }
  scratch.globalCompositeOperation = 'copy'
  scratch.drawImage(ctx.canvas, vertical ? x : x + from, vertical ? y + from : y, sw, sh, 0, 0, sw, sh)

  /** Fills distances d0..d1 past the line with the picture from s0..s1 past it. */
  const piece = (d0: number, d1: number, s0: number, s1: number) => {
    const at = reverse ? line - d1 : line + d0
    const src = reverse ? len - s1 : s0
    if (vertical) ctx.drawImage(c, 0, src, w, s1 - s0, x, y + at, w, d1 - d0)
    else ctx.drawImage(c, src, 0, s1 - s0, h, x + at, y, d1 - d0, h)
  }
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  const past = ramp + smear
  if (vertical) ctx.clearRect(x, y + (reverse ? line - past : line), w, past)
  else ctx.clearRect(x + (reverse ? line - past : line), y, past, h)
  for (let i = 0, d0 = 0; i < SLICES; i++) {
    const d1 = Math.round((ramp * (i + 1)) / SLICES)
    if (d1 === d0) continue
    const [s0, s1] = [stretchSource(d0, full), stretchSource(d1, full)]
    // Never thinner than a sliver: the last slices hardly move through the picture.
    piece(d0, d1, Math.min(s0, s1 - 0.05), s1)
    d0 = d1
  }
  if (smear > 0) {
    const s = Math.floor(stretchSource(full, full))
    piece(ramp, past, s, s + 1)
  }
  ctx.restore()
}

/** Export form, on a w × h stream: the untouched part, the lead-in and the streaks are cut out
 *  separately and put side by side. */
export function pixelStretchSubgraph(effect: ClipEffect, w: number, h: number, alpha: boolean, input: string, nextLabel: (prefix: string) => string): { lines: string[]; out: string } {
  const { vertical, reverse, line, keep, ramp, smear, full } = stretchLayout(effect, w, h)
  if (ramp <= 0) return { lines: [], out: input }
  /** Cuts out `len` pixels starting `at` pixels along the streaks. */
  const crop = (at: number, len: number) => (vertical ? `crop=${w}:${len}:0:${at}` : `crop=${len}:${h}:${at}:0`)
  const pieces: string[] = []
  if (keep > 0) pieces.push(crop(reverse ? line : 0, keep))

  const axis = vertical ? 'Y' : 'X'
  const d = reverse ? `(${ramp}-${axis}-0.5)` : `(${axis}+0.5)`
  const s = `(${d}-${d}*${d}/${2 * full})`
  const src = reverse ? `${ramp}-${s}-0.5` : `${s}-0.5`
  const at = vertical ? `X,${src}` : `${src},Y`
  const planes = [`lum='lum(${at})'`, `cb='cb(${at})'`, `cr='cr(${at})'`, ...(alpha ? [`a='alpha(${at})'`] : [])]
  pieces.push(`${crop(reverse ? line - ramp : line, ramp)},geq=${planes.join(':')}`)

  if (smear > 0) {
    const mid = Math.floor(stretchSource(full, full))
    pieces.push(`${crop(reverse ? line - mid - 1 : line + mid, 1)},scale=${vertical ? `${w}:${smear}` : `${smear}:${h}`}:flags=neighbor,setsar=1`)
  }

  const [out, cuts, done] = [nextLabel('psout'), pieces.map(() => nextLabel('pscut')), pieces.map(() => nextLabel('pspart'))]
  const order = reverse ? [...done].reverse() : done
  const [work, end] = alpha ? ['yuva444p', 'yuva420p'] : ['yuv444p', 'yuv420p']
  return {
    lines: [
      `[${input}]format=${work},split=${pieces.length}${cuts.map((l) => `[${l}]`).join('')}`,
      ...pieces.map((p, i) => `[${cuts[i]}]${p}[${done[i]}]`),
      `${order.map((l) => `[${l}]`).join('')}${pieces.length === 1 ? '' : `${vertical ? 'vstack' : 'hstack'}=inputs=${pieces.length},`}format=${end}[${out}]`
    ],
    out
  }
}
