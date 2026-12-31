import { framesWhere, spliceCut, type CutSplice } from './cutSplice'
import { interpolateTransform, type Clip, type ClipTransform, type MediaClip, type Project } from './types'

/**
 * Popshots: like a photographer's flash going off. The incoming clip's subject is snapped as a
 * cut-out still over the outgoing clip (white shape, veiled, blown out, then plain), the whole frame
 * flashes white, and the incoming clip plays.
 *
 * The cut-out is made from the first frame of the incoming clip, on this computer
 * (electron/main/background.ts). When nobody and nothing can be cut out, the whole frame pops.
 *
 * This file holds the numbers and the ffmpeg form (export); renderer/popshots.ts draws the same
 * steps with Canvas 2D (preview). Change them together.
 */
export const POPSHOTS_SECONDS = 0.7

/** before / after: just the clip · flash: white frame · the rest: how the cut-out looks. */
export type PopLook = 'before' | 'white' | 'veil' | 'blown' | 'plain' | 'flash' | 'after'

/** Each look runs until this much of the transition has passed. */
const STEPS: [until: number, look: PopLook][] = [
  [0.19, 'before'],
  [0.24, 'white'],
  [0.29, 'veil'],
  [0.34, 'blown'],
  [0.62, 'plain'],
  [0.72, 'flash']
]
/** 'blown' multiplies the light by this. */
export const POP_GAIN = 3
/** 'veil' mixes in this much white. */
export const POP_VEIL = 0.5
/** The cut-out's thin dark edge: its own shape, this far (of the canvas's short side) to the left. */
export const POP_EDGE = 0.007
export const POP_EDGE_DARK = 0.75

export function popLook(p: number): PopLook {
  return STEPS.find(([until]) => p + 1e-6 < until)?.[1] ?? 'after'
}
export const isCutOut = (look: PopLook) => look === 'white' || look === 'veil' || look === 'blown' || look === 'plain'

/** Clips on the main track that come in with Popshots, so need a cut-out. */
export function popshotClips(project: Project): MediaClip[] {
  const main = project.tracks.find((t) => t.type === 'video')
  return (main?.clips ?? []).filter((c: Clip): c is MediaClip => c.kind === 'media' && !c.disabled && c.transitionIn?.type === 'popshots' && c.transitionIn.duration > 0)
}

/** `transform` held as it is when the clip starts. */
export function openingTransform(transform: ClipTransform): ClipTransform {
  const { x, y, scale, rotation, stretchX, stretchY } = interpolateTransform(transform, 0)
  return { x, y, scale, stretchX, stretchY, opacity: 1, rotation: rotation ?? transform.rotation, flipH: transform.flipH }
}

/** Export form. `mask` is a stream holding the cut-out's shape in its brightness, placed on the canvas
 *  like the clip; undefined pops the whole frame. */
export function popshotsSubgraph(o: CutSplice & { mask?: string }): string[] {
  const { width: w, height: h, fps } = o
  return spliceCut(o, ({ lines, clipA, clipB, frames, built, label }) => {
    const during = (...looks: PopLook[]) => framesWhere(frames, (p) => looks.includes(popLook(p)))
    const hold = `trim=end_frame=1,loop=loop=-1:size=1,setpts=N/${fps}/TB,trim=end_frame=${built}`
    const [live, first, still, shape, shape0, shape1, cutOut, edge, edged, popped, flashed, out] = ['live', 'first', 'still', 'shape', 'shape', 'shape', 'cutout', 'edge', 'mix', 'mix', 'mix', 'mix'].map(label)
    lines.push(`[${clipB}]split[${live}][${first}]`)
    const veil = `(val+${POP_VEIL / (1 - POP_VEIL)}*maxval)*${1 - POP_VEIL}`
    const each = (e: string) => `r='${e}':g='${e}':b='${e}'`
    lines.push(
      `[${first}]${hold},lutrgb=${each('maxval')}:enable=${during('white')},lutrgb=${each(veil)}:enable=${during('veil')},` +
        `lutrgb=${each(`min(val*${POP_GAIN},maxval)`)}:enable=${during('blown')}[${still}]`
    )
    lines.push(o.mask ? `[${o.mask}]${hold},scale=${w}:${h}:in_range=tv:out_range=pc,format=gray,setsar=1[${shape}]` : `color=c=white:s=${w}x${h}:r=${fps},trim=end_frame=${built},format=gray,setsar=1[${shape}]`)
    lines.push(`[${shape}]split[${shape0}][${shape1}]`)
    lines.push(`[${still}][${shape0}]alphamerge[${cutOut}]`)
    // The edge: the shape in black, a touch to the left, under the cut-out.
    const black = label('black')
    const faint = label('shape')
    lines.push(`color=c=black:s=${w}x${h}:r=${fps},trim=end_frame=${built},format=gbrp,setsar=1[${black}]`)
    lines.push(`[${shape1}]lut=y='val*${POP_EDGE_DARK}'[${faint}]`)
    lines.push(`[${black}][${faint}]alphamerge[${edge}]`)
    const shift = Math.max(1, Math.round(Math.min(w, h) * POP_EDGE))
    lines.push(`[${clipA}][${edge}]overlay=x=${-shift}:y=0:format=gbrp:enable=${during('white', 'veil', 'blown', 'plain')}[${edged}]`)
    lines.push(`[${edged}][${cutOut}]overlay=format=gbrp:enable=${during('white', 'veil', 'blown', 'plain')}[${popped}]`)
    lines.push(`[${popped}]lutrgb=${each('maxval')}:enable=${during('flash')}[${flashed}]`)
    lines.push(`[${flashed}][${live}]overlay=format=gbrp:enable=${during('after')}[${out}]`)
    return out
  })
}
