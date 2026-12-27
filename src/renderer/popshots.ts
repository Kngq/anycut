import { isCutOut, POP_EDGE, POP_EDGE_DARK, POP_GAIN, POP_VEIL, popLook } from '@shared/popshots'
import { sourceTimeFor, type MediaAsset, type MediaClip } from '@shared/types'

/** Canvas 2D form of the Popshots transition (see shared/popshots.ts for what it does and for the
 *  export form, which must keep matching this), and the cut-out stills it needs. */

/** The incoming clip's first frame and its subject's shape (in the alpha), both placed on the
 *  canvas like the clip. Without a shape the whole frame pops. */
export interface PopLayers {
  still: HTMLCanvasElement
  shape: HTMLCanvasElement | null
}

const surfaces: Record<string, CanvasRenderingContext2D> = {}
/** A reusable, cleared w × h canvas. */
export function popSurface(name: 'still' | 'shape' | 'cutout' | 'edge', w: number, h: number): CanvasRenderingContext2D {
  const ctx = (surfaces[name] ??= document.createElement('canvas').getContext('2d')!)
  if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
    ctx.canvas.width = w
    ctx.canvas.height = h
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.clearRect(0, 0, w, h)
  return ctx
}

/** Draws the transition from `a` to `b` (both w × h) at progress `p` onto `ctx`. */
export function drawPopshots(ctx: CanvasRenderingContext2D, a: HTMLCanvasElement, b: HTMLCanvasElement, layers: PopLayers | null, p: number, w: number, h: number): void {
  const look = popLook(p)
  if (look === 'flash') {
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, w, h)
    return
  }
  ctx.drawImage(look === 'after' ? b : a, 0, 0)
  if (!isCutOut(look)) return

  const still = layers?.still ?? b
  const cut = popSurface('cutout', w, h)
  cut.drawImage(still, 0, 0)
  if (look === 'blown') {
    cut.globalCompositeOperation = 'lighter'
    for (let i = 1; i < POP_GAIN; i++) cut.drawImage(still, 0, 0)
  } else if (look !== 'plain') {
    cut.globalAlpha = look === 'white' ? 1 : POP_VEIL
    cut.fillStyle = '#fff'
    cut.fillRect(0, 0, w, h)
    cut.globalAlpha = 1
  }
  if (layers?.shape) {
    cut.globalCompositeOperation = 'destination-in'
    cut.drawImage(layers.shape, 0, 0)
  }
  // The thin dark edge: the same shape in black, a touch to the left.
  const edge = popSurface('edge', w, h)
  edge.fillStyle = '#000'
  edge.fillRect(0, 0, w, h)
  if (layers?.shape) {
    edge.globalCompositeOperation = 'destination-in'
    edge.drawImage(layers.shape, 0, 0)
  }
  ctx.save()
  ctx.globalAlpha = POP_EDGE_DARK
  ctx.drawImage(edge.canvas, -Math.max(1, Math.round(Math.min(w, h) * POP_EDGE)), 0)
  ctx.restore()
  ctx.drawImage(cut.canvas, 0, 0)
}

// ── Cut-outs, made once per clip start (main process, cached on disk) ──
interface PopImages {
  still: HTMLImageElement
  shape: HTMLImageElement | null
}
const cutouts = new Map<string, PopImages | null>()

async function loadImage(path: string): Promise<HTMLImageElement> {
  const img = new Image()
  img.src = window.api.fileUrl(path)
  await img.decode()
  return img
}

/** The clip's cut-out, or null while it's being made (call again next frame). */
export function popImages(clip: MediaClip, asset: MediaAsset): PopImages | null {
  const path = clip.sourceOverride?.path ?? asset.path
  const time = asset.kind === 'image' ? 0 : sourceTimeFor(clip, 0)
  const key = `${path}|${time.toFixed(3)}`
  const known = cutouts.get(key)
  if (known !== undefined) return known
  cutouts.set(key, null)
  void window.api
    .popCutout(path, time, clip.sourceOverride ? undefined : asset.color)
    .then(async (res) => {
      if (res) cutouts.set(key, { still: await loadImage(res.still), shape: res.shape ? await loadImage(res.shape) : null })
    })
    .catch((err: unknown) => console.warn('[popshots] no cut-out', err))
  return null
}
