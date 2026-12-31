/** The motion path drawn on the preview: where a keyframed clip's centre goes on the canvas. */
import { isInClip } from './keyframes'
import { interpolateTransform, stretchOf, type Clip, type ClipTransform } from './types'

export interface PathPoint {
  x: number
  y: number
}
export interface PathKeyframe extends PathPoint {
  /** Index into transform.keyframes. */
  index: number
  time: number
}
export interface MotionPath {
  keyframes: PathKeyframe[]
  /** Evenly timed points between the first and last keyframe: they bunch up where the clip slows. */
  steps: PathPoint[]
}

/** Canvas px under which the clip counts as staying put. */
const MIN_TRAVEL = 4
const STEP_S = 0.1
const MAX_STEPS = 80

type PlaceValues = Pick<ClipTransform, 'x' | 'y' | 'scale' | 'stretchX' | 'stretchY'>

/** A clip's centre on the canvas for transform values `v`. Media is placed by its centre; text by
 *  its block's top-left at (canvas − block) × fraction, so its size counts too: `block` is that
 *  size at scale 1, unstretched. */
export function centreOnCanvas(kind: Clip['kind'], v: PlaceValues, canvas: { width: number; height: number }, block: { w: number; h: number }): PathPoint {
  if (kind !== 'text') return { x: v.x * canvas.width, y: v.y * canvas.height }
  const { sx, sy } = stretchOf(v)
  const w = block.w * v.scale * sx
  const h = block.h * v.scale * sy
  return { x: v.x * (canvas.width - w) + w / 2, y: v.y * (canvas.height - h) + h / 2 }
}

/** Null when there is nothing to show: fewer than two keyframes in the clip, or they all sit in
 *  one place (a pure zoom, spin or fade). */
export function motionPath(clip: Pick<Clip, 'kind' | 'duration' | 'transform'>, canvas: { width: number; height: number }, block: { w: number; h: number }): MotionPath | null {
  const at = (v: PlaceValues) => centreOnCanvas(clip.kind, v, canvas, block)
  const keyframes = (clip.transform.keyframes ?? [])
    .map((k, index) => ({ index, time: k.time, ...at({ ...k, stretchX: k.stretchX ?? clip.transform.stretchX, stretchY: k.stretchY ?? clip.transform.stretchY }) }))
    .filter((k) => isInClip(k.time, clip.duration))
    .sort((a, b) => a.time - b.time)
  if (keyframes.length < 2) return null
  if (!keyframes.some((k) => Math.hypot(k.x - keyframes[0].x, k.y - keyframes[0].y) >= MIN_TRAVEL)) return null
  const from = keyframes[0].time
  const span = keyframes[keyframes.length - 1].time - from
  const n = Math.min(MAX_STEPS, Math.max(2, Math.round(span / STEP_S)))
  const steps = Array.from({ length: n - 1 }, (_, i) => at(interpolateTransform(clip.transform, from + (span * (i + 1)) / n)))
  return { keyframes, steps }
}
