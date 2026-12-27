import { PLATES, plateFiles, plateStep, type PlateTransitionType } from '@shared/plateTransitions'
import filmFlare from '../../resources/effects/film-flare.png?url'
import filmErase from '../../resources/effects/film-erase.png?url'
import paperWide from '../../resources/effects/paper-wide.png?url'
import paperWideHole from '../../resources/effects/paper-wide-hole.png?url'
import paperSquare from '../../resources/effects/paper-square.png?url'
import paperSquareHole from '../../resources/effects/paper-square-hole.png?url'

/** Canvas 2D form of Film flare, Film erase and Paper ball (see shared/plateTransitions.ts for what
 *  they do and for the export form, which must keep matching this). */

const URLS: Record<string, string> = {
  'film-flare.png': filmFlare,
  'film-erase.png': filmErase,
  'paper-wide.png': paperWide,
  'paper-wide-hole.png': paperWideHole,
  'paper-square.png': paperSquare,
  'paper-square-hole.png': paperSquareHole
}
const sheets = new Map<string, HTMLImageElement>()
function sheet(file: string): HTMLImageElement {
  let img = sheets.get(file)
  if (!img) {
    img = new Image()
    img.decoding = 'async'
    img.src = URLS[file]
    sheets.set(file, img)
  }
  return img
}

/** Loads a transition's sheets ahead of time, so its first run isn't missing them. */
export function preloadPlates(type: PlateTransitionType, w: number, h: number): void {
  const files = plateFiles(type, w, h)
  sheet(files.plate)
  if (files.hole) sheet(files.hole)
}

function drawCell(ctx: CanvasRenderingContext2D, file: string, type: PlateTransitionType, step: number, transpose: boolean, w: number, h: number): void {
  const img = sheet(file)
  if (!img.complete || !img.naturalWidth) return
  const { cols, rows } = PLATES[type]
  const cw = img.naturalWidth / cols
  const ch = img.naturalHeight / rows
  ctx.save()
  if (transpose) ctx.transform(0, 1, 1, 0, 0, 0)
  ctx.drawImage(img, (step % cols) * cw, Math.floor(step / cols) * ch, cw, ch, 0, 0, transpose ? h : w, transpose ? w : h)
  ctx.restore()
}

let opening: CanvasRenderingContext2D | null = null

/** Draws the transition from `a` to `b` (both w × h) at progress `p` onto `ctx`. */
export function drawPlateTransition(ctx: CanvasRenderingContext2D, type: PlateTransitionType, a: HTMLCanvasElement, b: HTMLCanvasElement, p: number, w: number, h: number): void {
  const spec = PLATES[type]
  const step = plateStep(type, p)
  const files = plateFiles(type, w, h)
  ctx.drawImage(step >= spec.cut ? b : a, 0, 0)
  if (files.hole && spec.zoom) {
    opening ??= document.createElement('canvas').getContext('2d')!
    const { canvas } = opening
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    const z = spec.zoom[step]
    opening.globalCompositeOperation = 'source-over'
    opening.fillStyle = '#000'
    opening.fillRect(0, 0, w, h)
    opening.drawImage(b, (w - w * z) / 2, (h - h * z) / 2, w * z, h * z)
    opening.globalCompositeOperation = 'destination-in'
    drawCell(opening, files.hole, type, step, files.transpose, w, h)
    ctx.drawImage(canvas, 0, 0)
  }
  drawCell(ctx, files.plate, type, step, files.transpose, w, h)
}
