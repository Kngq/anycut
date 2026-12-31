/**
 * ffmpeg subgraphs for a clip as its own layer: green screen, mask, flattening onto black (main
 * track) and blend modes (overlays). ffmpegGraph.ts calls these; each takes an input label, pushes
 * its lines and returns the output label. Preview side: renderer/clipLayer.ts and
 * renderer/chromaKeyRenderer.ts.
 */
import { buildLutFrom, LUT_SIZE, lutToCube } from './filters'
import { hashKey } from './adjust'
import { despill, keyParams, trimPixels } from './chromaKey'
import { maskImageSize, maskKey, maskPgm } from './mask'
import type { BlendModeDef } from './blendModes'
import type { ChromaKey, ClipMask } from './types'

/** A path as an unquoted filter option: escaped once for the option and once for the graph, so
 *  apostrophes, commas and drive colons survive. */
export function escapeFilterPath(path: string): string {
  return path.replace(/[\\':]/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&')
}

export interface GraphCtx {
  filters: string[]
  nextLabel: (prefix: string) => string
  /** Registers a file the graph reads and returns its path. */
  file: (name: string, content: () => string | Uint8Array) => string
  /** Adds an input and returns its index. */
  input: (...args: string[]) => number
}

/** RGB ↔ limited-range YUV with the Rec. 709 matrix spelled out (swscale would assume 601). */
const TO_RGB = 'scale=in_color_matrix=bt709:in_range=tv'
const TO_YUV = 'scale=out_color_matrix=bt709:out_range=tv'

/** Runs `chain` on the colour only and puts the untouched alpha back: several ffmpeg filters drop
 *  or alter the alpha plane. */
export function keepAlpha(g: GraphCtx, label: string, run: (opaque: string) => string): string {
  const [a, b, alpha, colour, out] = [g.nextLabel('kaa'), g.nextLabel('kab'), g.nextLabel('kam'), g.nextLabel('kac'), g.nextLabel('kao')]
  g.filters.push(`[${label}]format=yuva420p,split[${a}][${b}]`, `[${a}]alphaextract[${alpha}]`, `[${b}]format=yuv420p[${colour}]`)
  g.filters.push(`[${run(colour)}][${alpha}]alphamerge[${out}]`)
  return out
}

/** Blurs a clip with transparency without dragging the colour of its transparent pixels in. */
export function blurWithAlpha(filter: string): string {
  return `format=yuva420p,${TO_RGB},format=gbrap,premultiply=inplace=1,${filter},unpremultiply=inplace=1,${TO_YUV},format=yuva420p`
}

/**
 * Green screen on a clip's own frame (`frame`: its size), then `grade` (filter / Adjust) on the keyed colour. The
 * key's alpha is multiplied into any alpha the source already has (`chromakey` overwrites it).
 */
export function keyGraph(g: GraphCtx, label: string, key: ChromaKey, frame: { w: number; h: number }, srcAlpha: boolean, grade: (label: string) => string): string {
  const p = keyParams(key)
  if (!p) return srcAlpha ? keepAlpha(g, label, grade) : grade(label)
  const [colourIn, keyIn, colour, alphaKey, out] = [g.nextLabel('ckc'), g.nextLabel('ckk'), g.nextLabel('ckd'), g.nextLabel('cka'), g.nextLabel('cko')]
  let alpha = alphaKey
  const hex = [p.y, p.u, p.v].map((v) => v.toString(16).padStart(2, '0')).join('')
  // `chromakey` reads each pixel's neighbours, and in the first column wrongly keeps the ones from the
  // right edge of the row above. Two repeated border pixels keep that out of the picture.
  const toAlpha =
    `pad=iw+4:ih+4:2:2,fillborders=2:2:2:2:mode=smear,format=yuva420p,` +
    `chromakey=color=0x${hex}:similarity=${p.similarity}:blend=${p.blend}:yuv=1,alphaextract,crop=iw-4:ih-4:2:2` +
    ',erosion'.repeat(trimPixels(key, frame.w, frame.h))
  if (srcAlpha) {
    const own = g.nextLabel('cks')
    const ownAlpha = g.nextLabel('ckt')
    g.filters.push(`[${label}]format=yuva420p,split=3[${colourIn}][${keyIn}][${own}]`, `[${own}]alphaextract[${ownAlpha}]`)
    alpha = g.nextLabel('ckm')
    g.filters.push(`[${keyIn}]format=yuv420p,${toAlpha}[${alphaKey}]`, `[${alphaKey}][${ownAlpha}]blend=all_mode=multiply[${alpha}]`)
  } else {
    // Full-range sources come down to the limited range the key's values are in.
    g.filters.push(`[${label}]${TO_YUV},format=yuv420p,split[${colourIn}][${keyIn}]`)
    g.filters.push(`[${keyIn}]${toAlpha}[${alpha}]`)
  }
  let spill = ''
  if (p.spill > 0) {
    const path = g.file(`spill-${hashKey(`${p.u},${p.v},${p.spill}`)}.cube`, () => lutToCube(buildLutFrom((c) => despill(p, c)), LUT_SIZE, 'anycut spill'))
    spill = `,${TO_RGB},format=rgb24,lut3d=file=${escapeFilterPath(path)}:interp=trilinear,${TO_YUV},format=yuv420p`
  }
  g.filters.push(`[${colourIn}]format=yuv420p${spill}[${colour}]`)
  g.filters.push(`[${grade(colour)}][${alpha}]alphamerge[${out}]`)
  return out
}

/** The mask as the clip's alpha (times the alpha it already has). `frame` is the clip's frame size;
 *  the clip is brought to it exactly, since alphamerge needs both inputs the same size. */
export function maskGraph(g: GraphCtx, label: string, mask: ClipMask, frame: { w: number; h: number }, srcAlpha: boolean): string {
  const img = maskImageSize(frame.w, frame.h)
  const path = g.file(`mask-${hashKey(`${maskKey(mask)}|${img.w}x${img.h}`)}.pgm`, () => maskPgm(mask, img.w, img.h))
  const index = g.input('-f', 'image2', '-pattern_type', 'none', '-i', path)
  const [shape, sized, out] = [g.nextLabel('mkm'), g.nextLabel('mks'), g.nextLabel('mko')]
  // One frame; alphamerge / blend keep repeating it.
  g.filters.push(`[${index}:v]scale=${frame.w}:${frame.h},format=gray[${shape}]`)
  if (!srcAlpha) {
    g.filters.push(`[${label}]scale=${frame.w}:${frame.h},format=yuva420p,setsar=1[${sized}]`, `[${sized}][${shape}]alphamerge[${out}]`)
    return out
  }
  const [a, own, both] = [g.nextLabel('mka'), g.nextLabel('mkw'), g.nextLabel('mkb')]
  g.filters.push(`[${label}]scale=${frame.w}:${frame.h},format=yuva420p,setsar=1,split[${sized}][${a}]`, `[${a}]alphaextract[${own}]`)
  g.filters.push(`[${own}][${shape}]blend=all_mode=multiply[${both}]`, `[${sized}][${both}]alphamerge[${out}]`)
  return out
}

/** Puts a clip with transparency on black (the main track has nothing under it). */
export const FLATTEN_ON_BLACK = `${TO_RGB},format=gbrap,premultiply=inplace=1,format=gbrp,${TO_YUV},format=yuv420p`

/** Turns a finished overlay clip into straight-alpha RGB, the form blendGraph takes. */
export const TO_BLEND_RGB = `${TO_RGB},format=rgba`

/**
 * Composites an overlay clip with a blend mode. `clipLabel` is RGBA (TO_BLEND_RGB), sized, on
 * timeline time. Over the clip's span only: the clip is placed on a transparent canvas, mixed with a
 * copy of the picture below in RGB (Rec. 709), and the mix is laid over the picture through the
 * clip's alpha × opacity, which is what canvas compositing does. The rest of the timeline
 * passes through untouched.
 */
export function blendGraph(
  g: GraphCtx,
  baseLabel: string,
  clipLabel: string,
  mode: BlendModeDef,
  o: { start: number; end: number; x: string; y: string; opacity: number | string }
): string {
  const L = (p: string) => g.nextLabel(p)
  const [base, under, b1, b2, b3, empty, placed, colour, alphaIn, col, alpha, mixed, merged, out] = [
    L('blb'), L('blu'), L('bl1'), L('bl2'), L('bl3'), L('ble'), L('blp'), L('blc'), L('bli'), L('blk'), L('bla'), L('blm'), L('blr'), L('blo')
  ]
  const scaleAlpha = typeof o.opacity === 'string' ? `geq=lum='lum(X,Y)*(${o.opacity})'` : o.opacity < 1 ? `lut=y='val*${Math.max(0, o.opacity)}'` : ''
  // Pinned to grey on both sides: ffmpeg would otherwise run these on GBR and change one channel.
  const opacity = scaleAlpha ? `,format=gray,${scaleAlpha},format=gray` : ''
  g.filters.push(
    `[${baseLabel}]split[${base}][${under}]`,
    `[${under}]trim=start=${o.start}:end=${o.end},${TO_RGB},format=gbrp,split=3[${b1}][${b2}][${b3}]`,
    `[${b3}]format=rgba,lutrgb=r=0:g=0:b=0:a=0[${empty}]`,
    `[${empty}][${clipLabel}]overlay=x='${o.x}':y='${o.y}':eval=frame:format=rgb[${placed}]`,
    `[${placed}]split[${colour}][${alphaIn}]`,
    `[${colour}]format=gbrp[${col}]`,
    `[${alphaIn}]alphaextract${opacity},format=gbrp[${alpha}]`,
    `[${b1}][${col}]lut2=${['c0', 'c1', 'c2'].map((c) => `${c}='${mode.expr}+0.5'`).join(':')}[${mixed}]`,
    `[${b2}][${mixed}][${alpha}]maskedmerge,${TO_YUV},format=yuv420p[${merged}]`,
    `[${base}][${merged}]overlay=0:0:format=auto:eof_action=pass[${out}]`
  )
  return out
}
