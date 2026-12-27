import {
  SHUTTER_SMEAR_COLUMNS,
  SHUTTER_SMEAR_HALVINGS,
  SHUTTER_SMEAR_ROWS,
  shutterPassScale,
  shutterStep,
  shutterZoom
} from '@shared/shutter'
import { ZOOM_BLUR_PASSES } from '@shared/zoomBlur'
import streaksUrl from '../../resources/effects/shutter-streaks.png?url'

/** Canvas 2D form of the Shutter transition (see shared/shutter.ts for what it does and for the
 *  export form, which must keep matching this). */

const streaks = new Image()
streaks.decoding = 'async'
streaks.src = streaksUrl

const scratch = new Map<string, CanvasRenderingContext2D>()
/** A reusable offscreen canvas, resized as needed. Contents are whatever was last drawn. */
function surface(name: string, w: number, h: number): CanvasRenderingContext2D {
  let ctx = scratch.get(name)
  if (!ctx) {
    ctx = document.createElement('canvas').getContext('2d')!
    scratch.set(name, ctx)
  }
  if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
    ctx.canvas.width = w
    ctx.canvas.height = h
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'low'
  return ctx
}

/** The clip smeared sideways, plus light trails, drawn over the whole of `out`. */
function drawPlate(out: CanvasRenderingContext2D, clip: HTMLCanvasElement, w: number, h: number, flip: boolean): void {
  // Halving with bilinear sampling averages exactly two columns at a time, so this is a true
  // sideways average rather than a few sparse samples.
  let cols = SHUTTER_SMEAR_COLUMNS * 2 ** SHUTTER_SMEAR_HALVINGS
  let src = surface('squash-src', cols, SHUTTER_SMEAR_ROWS)
  src.imageSmoothingQuality = 'medium'
  src.fillStyle = '#000'
  src.fillRect(0, 0, cols, SHUTTER_SMEAR_ROWS)
  src.drawImage(clip, 0, 0, w, h, 0, 0, cols, SHUTTER_SMEAR_ROWS)
  for (let i = 0; i < SHUTTER_SMEAR_HALVINGS; i++) {
    const dst = surface(`squash-${i}`, cols / 2, SHUTTER_SMEAR_ROWS)
    dst.drawImage(src.canvas, 0, 0, cols, SHUTTER_SMEAR_ROWS, 0, 0, cols / 2, SHUTTER_SMEAR_ROWS)
    src = dst
    cols /= 2
  }
  out.imageSmoothingQuality = 'low'
  out.drawImage(src.canvas, 0, 0, cols, SHUTTER_SMEAR_ROWS, 0, 0, w, h)
  if (streaks.complete && streaks.naturalWidth) {
    const side = Math.max(w, h)
    out.save()
    out.globalCompositeOperation = 'lighter'
    if (flip) {
      out.translate(w, 0)
      out.scale(-1, 1)
    }
    out.drawImage(streaks, (w - side) / 2, (h - side) / 2, side, side)
    out.restore()
  }
}

/** Draws the transition from `a` to `b` (both w × h) at progress `p` onto `ctx`. */
export function drawShutter(ctx: CanvasRenderingContext2D, a: HTMLCanvasElement, b: HTMLCanvasElement, p: number, w: number, h: number): void {
  const step = shutterStep(p)
  const clip = step.clip === 0 ? a : b
  let cur = surface('mix-0', w, h)
  cur.fillStyle = '#000'
  cur.fillRect(0, 0, w, h)
  if (step.look === 'clean' || step.look === 'add') cur.drawImage(clip, 0, 0)
  if (step.look !== 'clean') {
    const plate = surface('plate', w, h)
    drawPlate(plate, clip, w, h, step.clip === 1)
    if (step.look === 'add') cur.globalCompositeOperation = 'lighter'
    cur.drawImage(plate.canvas, 0, 0)
    if (step.look === 'mono') {
      cur.globalCompositeOperation = 'saturation'
      cur.fillStyle = '#000'
      cur.fillRect(0, 0, w, h)
    }
  }
  if (shutterZoom(p) > 0.001) {
    for (let pass = 0; pass < ZOOM_BLUR_PASSES; pass++) {
      const s = shutterPassScale(p, pass)
      const next = surface(`mix-${(pass + 1) % 2}`, w, h)
      next.drawImage(cur.canvas, 0, 0)
      next.globalAlpha = 0.5
      next.drawImage(cur.canvas, (w - w * s) / 2, (h - h * s) / 2, w * s, h * s)
      cur = next
    }
  }
  ctx.drawImage(cur.canvas, 0, 0, w, h)
}
