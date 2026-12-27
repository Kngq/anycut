/**
 * Zoom blur: the picture streaks out from its centre. Built from passes that each average the frame
 * with a zoomed copy of itself while the zoom doubles, so n passes look like 2^n evenly spaced
 * copies. Used by the Zoom blur effect (shared/effects.ts) and the Shutter transition
 * (shared/shutter.ts); `drawZoomPasses` is the preview, `zoomPassLines` the export. Change them
 * together.
 */

export const ZOOM_BLUR_PASSES = 5
/** Reach of the Zoom blur effect at full strength (0.4 = smeared out to 140 %). */
export const ZOOM_BLUR_MAX_REACH = 0.4

/** The effect's reach at progress p (0..1) through the clip: eases in, peaks halfway, eases out. */
export function zoomBlurReach(intensity: number, p: number): number {
  const x = 1 - Math.abs(2 * Math.min(Math.max(p, 0), 1) - 1)
  return Math.min(Math.max(intensity, 0), 1) * ZOOM_BLUR_MAX_REACH * x * x * (3 - 2 * x)
}

/** The same curve as an ffmpeg `perspective` expression (`on` counts output frames from 1). */
export function zoomBlurReachExpr(intensity: number, frames: number): string {
  const x = `(1-abs(2*(on-1)/${Math.max(1, frames)}-1))`
  const peak = Math.min(Math.max(intensity, 0), 1) * ZOOM_BLUR_MAX_REACH
  return `${peak.toFixed(5)}*max(0,${x})*max(0,${x})*(3-2*${x})`
}

/** Scale of the zoomed copy in blur pass `pass` (0-based). */
export function zoomPassScale(reach: number, pass: number): number {
  return Math.pow(1 + reach, 2 ** pass / 2 ** ZOOM_BLUR_PASSES)
}

/** Blurs the rect of an opaque canvas in place. */
export function drawZoomPasses(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; w: number; h: number }, reach: number): void {
  if (reach <= 0.001) return
  const { x, y, w, h } = rect
  // Source coordinates ignore the context's scale (the effect cards draw at the screen's density).
  const k = ctx.getTransform().a
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, w, h)
  ctx.clip()
  ctx.globalAlpha = 0.5
  ctx.imageSmoothingQuality = 'low'
  for (let pass = 0; pass < ZOOM_BLUR_PASSES; pass++) {
    const inset = (1 - 1 / zoomPassScale(reach, pass)) / 2
    ctx.drawImage(ctx.canvas, (x + w * inset) * k, (y + h * inset) * k, w * (1 - 2 * inset) * k, h * (1 - 2 * inset) * k, x, y, w, h)
  }
  ctx.restore()
}

/** Export form: `reachExpr` is a `perspective` expression. Returns the lines and the last label. */
export function zoomPassLines(input: string, reachExpr: string, nextLabel: (prefix: string) => string): { lines: string[]; out: string } {
  const lines: string[] = []
  let cur = input
  for (let pass = 0; pass < ZOOM_BLUR_PASSES; pass++) {
    const [still, src, zoomed, blurred] = [nextLabel('zbs'), nextLabel('zbs'), nextLabel('zbz'), nextLabel('zbo')]
    // Half the source rectangle's inset, as a fraction of the frame.
    const inset = `(1-pow(1+${reachExpr},-${2 ** pass / 2 ** ZOOM_BLUR_PASSES}))/2`
    const [l, r, t, b] = [`W*${inset}`, `W-W*${inset}`, `H*${inset}`, `H-H*${inset}`]
    lines.push(`[${cur}]split[${still}][${src}]`)
    lines.push(`[${src}]perspective=x0='${l}':y0='${t}':x1='${r}':y1='${t}':x2='${l}':y2='${b}':x3='${r}':y3='${b}':sense=source:eval=frame[${zoomed}]`)
    lines.push(`[${still}][${zoomed}]blend=all_mode=average[${blurred}]`)
    cur = blurred
  }
  return { lines, out: cur }
}
