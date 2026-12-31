/**
 * A clip drawn on its own offscreen layer, so its effects and mask only touch its own pixels.
 * The layer is the clip's (cropped) frame before mirror, rotation and placement, which is where
 * export applies them to an overlay clip (shared/ffmpegGraph.ts trimmedSegmentLabel). The canvases
 * are module-level and only ever grow, so playback allocates nothing per frame.
 */
import { applyPostEffects, effectGeometry, isGeometryEffect } from '@shared/effects'
import { CUTS } from '@shared/fx'
import { effectParam, type BlendMode, type ChromaKey, type ClipEffect, type ClipMask } from '@shared/types'
import { maskImageSize, maskKey, rasterizeMask } from '@shared/mask'
import { choppyEffect, choppyHeldFrame, choppySmearFrames } from '@shared/choppy'
import { choppyFrame, forgetChoppy } from './choppyFrames'
import { ZOOM_BLUR_PASSES, zoomBlurReach, zoomPassScale } from '@shared/zoomBlur'

/** What drawContain needs beyond the clip's transform, effects and colour. */
export interface ClipLook {
  clipId: string
  /** On a track above the main one: something can show through. */
  overlay: boolean
  chromaKey?: ChromaKey
  /** Show what the green screen removes, in black and white. */
  keyMatte?: boolean
  mask?: ClipMask
  blendMode?: BlendMode
  /** The source has transparency of its own (an image, or a removed background). */
  srcAlpha: boolean
  /** Width of the clip's frame in the original source's pixels, which export's blur is sized in. */
  frameW: number
}

type Scratch = CanvasRenderingContext2D | null
let layer: Scratch = null
let copy: Scratch = null
let pad: Scratch = null

/** `ctx` (created on first use) at least w × h, cleared. */
function reuse(ctx: Scratch, w: number, h: number): CanvasRenderingContext2D {
  const c = ctx ?? document.createElement('canvas').getContext('2d')!
  if (c.canvas.width < w || c.canvas.height < h) {
    c.canvas.width = Math.max(c.canvas.width, w)
    c.canvas.height = Math.max(c.canvas.height, h)
  } else c.clearRect(0, 0, c.canvas.width, c.canvas.height)
  return c
}

/** Gaussian blur of the layer's w × h area with the border pixels extended outwards, like export's
 *  gblur, so the clip's edges stay solid. */
function blurLayer(ctx: CanvasRenderingContext2D, w: number, h: number, sigma: number) {
  if (sigma < 0.05) return
  const p = Math.ceil(sigma * 3)
  pad = reuse(pad, w + 2 * p, h + 2 * p)
  const c = pad.canvas
  pad.drawImage(ctx.canvas, 0, 0, w, h, p, p, w, h)
  pad.drawImage(c, p, p, 1, h, 0, p, p, h)
  pad.drawImage(c, p + w - 1, p, 1, h, p + w, p, p, h)
  pad.drawImage(c, 0, p, w + 2 * p, 1, 0, 0, w + 2 * p, p)
  pad.drawImage(c, 0, p + h - 1, w + 2 * p, 1, 0, p + h, w + 2 * p, p)
  ctx.save()
  ctx.globalCompositeOperation = 'copy'
  ctx.filter = `blur(${sigma}px)`
  ctx.drawImage(c, 0, 0, w + 2 * p, h + 2 * p, -p, -p, w + 2 * p, h + 2 * p)
  ctx.restore()
}

/** Zoom blur of a layer with transparency: a true average of colour and alpha, so the clip's cut-out
 *  shape streaks along with it. */
function zoomBlurLayer(ctx: CanvasRenderingContext2D, w: number, h: number, reach: number) {
  if (reach <= 0.001) return
  for (let pass = 0; pass < ZOOM_BLUR_PASSES; pass++) {
    const s = zoomPassScale(reach, pass)
    copy = reuse(copy, w, h)
    copy.save()
    copy.globalAlpha = 0.5
    copy.globalCompositeOperation = 'lighter'
    copy.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, w, h)
    copy.beginPath()
    copy.rect(0, 0, w, h)
    copy.clip()
    copy.drawImage(ctx.canvas, 0, 0, w, h, (w - w * s) / 2, (h - h * s) / 2, w * s, h * s)
    copy.restore()
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(copy.canvas, 0, 0, w, h, 0, 0, w, h)
  }
}

/** An effect layer (shared/effectLayers.ts): runs its effects, in order, over the whole picture
 *  drawn so far. `ctx` is the w × h preview canvas. Stop motion holds that picture while playing;
 *  paused, the picture at the playhead shows (what's beneath isn't at the held moment). */
export function applyEffectLayer(ctx: CanvasRenderingContext2D, w: number, h: number, effects: ClipEffect[] | undefined, localT: number, duration: number, clock: { id: string; fps: number; playing: boolean }) {
  const choppy = choppyEffect(effects)
  if (choppy && clock.playing) {
    const n = Math.floor(localT * clock.fps + 1e-3)
    const heldN = choppyHeldFrame(choppy, n, clock.fps)
    const held = choppyFrame(clock.id, ctx.canvas, n, heldN, 'layer', choppySmearFrames(choppy, clock.fps), true)
    ctx.drawImage(held as HTMLCanvasElement, 0, 0, w, h)
    localT = heldN / clock.fps
  } else if (choppy) forgetChoppy(clock.id)
  for (const e of effects ?? []) {
    if (isGeometryEffect(e.type)) {
      const geo = effectGeometry([e], localT, duration)
      copy = reuse(copy, w, h)
      copy.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, w, h)
      const [gw, gh] = [w * geo.scale, h * geo.scale]
      ctx.drawImage(copy.canvas, 0, 0, w, h, w * (0.5 + geo.dx) - gw / 2, h * (0.5 + geo.dy) - gh / 2, gw, gh)
    } else if (e.type === 'blur') blurLayer(ctx, w, h, effectParam(e, 'intensity') * 20)
    else applyPostEffects(ctx, [e], { x: 0, y: 0, w, h }, localT, duration)
  }
}

// ── Mask images, one per clip ──
interface MaskImage {
  ctx: CanvasRenderingContext2D
  key: string
  w: number
  h: number
  changedAt: number
  draft: boolean
}
const masks = new Map<string, MaskImage>()
const MASK_CACHE = 16
/** While a mask is being dragged it's drawn at this size; it sharpens once it has been still. */
const DRAFT_SIDE = 320
const SETTLE_MS = 150
const MASK_SIDES = [320, 640, 1024, 1536]

function maskImage(clipId: string, mask: ClipMask, w: number, h: number): MaskImage {
  const side = MASK_SIDES.find((s) => s >= Math.max(w, h)) ?? MASK_SIDES[MASK_SIDES.length - 1]
  // The mask depends on the frame's proportions; round them so a zooming clip keeps its image.
  const aspect = (w / h).toFixed(2)
  const key = `${maskKey(mask)}|${aspect}|${side}`
  const now = performance.now()
  let m = masks.get(clipId)
  if (m && m.key === key && !(m.draft && now - m.changedAt > SETTLE_MS)) return m
  const changed = !m || m.key !== key
  const draft = changed && side > DRAFT_SIDE
  const size = maskImageSize(w * 64, h * 64, draft ? DRAFT_SIDE : side)
  m ??= { ctx: document.createElement('canvas').getContext('2d')!, key, w: 0, h: 0, changedAt: now, draft }
  if (m.ctx.canvas.width !== size.w || m.ctx.canvas.height !== size.h) {
    m.ctx.canvas.width = size.w
    m.ctx.canvas.height = size.h
  }
  const img = m.ctx.createImageData(size.w, size.h)
  rasterizeMask(mask, size.w, size.h, img.data, 4, 3)
  m.ctx.putImageData(img, 0, 0)
  Object.assign(m, { key, w: size.w, h: size.h, draft, changedAt: changed ? now : m.changedAt })
  masks.delete(clipId)
  masks.set(clipId, m)
  if (masks.size > MASK_CACHE) masks.delete(masks.keys().next().value as string)
  return m
}

/** Whether the clip needs its own layer, or can be drawn straight onto the canvas. */
export function needsLayer(look: ClipLook | undefined, effects: ClipEffect[] | undefined): boolean {
  return !!look && (!!look.mask || (look.overlay && !!effects?.length))
}

/**
 * Draws the clip's frame (sub-rect of `img`), about w × h canvas pixels big, with its effects (overlay
 * clips only: a main-track clip's cover the whole picture, after it's drawn) and mask. The result is in
 * the top left w × h of the returned canvas, valid until the next call.
 */
export function renderClipLayer(
  img: CanvasImageSource,
  src: { x: number; y: number; w: number; h: number },
  drawnW: number,
  drawnH: number,
  maxSide: number,
  look: ClipLook,
  effects: ClipEffect[] | undefined,
  localT: number,
  clipDuration: number
): { canvas: HTMLCanvasElement; w: number; h: number } {
  const k = Math.min(1, maxSide / Math.max(drawnW, drawnH, 1))
  const w = Math.max(1, Math.round(drawnW * k))
  const h = Math.max(1, Math.round(drawnH * k))
  layer = reuse(layer, w, h)
  const ctx = layer
  const own = look.overlay ? effects ?? [] : []
  // Shake and Ken Burns move the picture inside its frame.
  const geo = effectGeometry(own, localT, clipDuration)
  const gw = w * geo.scale
  const gh = h * geo.scale
  ctx.drawImage(img, src.x, src.y, src.w, src.h, w * (0.5 + geo.dx) - gw / 2, h * (0.5 + geo.dy) - gh / 2, gw, gh)
  const rect = { x: 0, y: 0, w, h }
  const seeThrough = look.srcAlpha || !!look.chromaKey
  for (const e of own) {
    if (isGeometryEffect(e.type)) continue
    if (e.type === 'blur') {
      // Same width as export's gblur (shared/effects.ts), which works in source pixels.
      blurLayer(ctx, w, h, (effectParam(e, 'intensity') * 20 * w) / look.frameW)
    } else if (e.type === 'zoomBlur' && seeThrough) {
      zoomBlurLayer(ctx, w, h, zoomBlurReach(effectParam(e, 'intensity'), localT / Math.max(clipDuration, 1e-6)))
    } else if (!seeThrough || e.type === 'explosion' || e.type === 'pixelStretch') {
      applyPostEffects(ctx, [e], rect, localT, clipDuration)
    } else if (e.type === 'mirror') {
      const half = w / 2
      ctx.clearRect(effectParam(e, 'side') >= 0.5 ? 0 : half, 0, half, h)
      applyPostEffects(ctx, [e], rect, localT, clipDuration)
    } else {
      // Colour effects paint the whole rectangle: keep the clip's transparency.
      copy = reuse(copy, w, h)
      copy.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, w, h)
      applyPostEffects(ctx, [e], rect, localT, clipDuration)
      ctx.globalCompositeOperation = 'destination-in'
      ctx.drawImage(copy.canvas, 0, 0, w, h, 0, 0, w, h)
      ctx.globalCompositeOperation = 'source-over'
    }
    const cut = CUTS[e.type]?.((key) => effectParam(e, key))
    if (cut) ctx.clearRect(0, 0, w, Math.round((typeof cut === 'number' ? cut : cut.at(localT)) * h))
  }
  if (look.mask) {
    const m = maskImage(look.clipId, look.mask, w, h)
    ctx.save()
    ctx.globalCompositeOperation = 'destination-in'
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(m.ctx.canvas, 0, 0, m.w, m.h, 0, 0, w, h)
    ctx.restore()
  }
  return { canvas: ctx.canvas, w, h }
}
