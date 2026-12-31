import type { ClipTransform } from './types'

/** Smallest / largest scale a preview corner drag can reach. */
export const MIN_DRAG_SCALE = 0.05
export const MAX_DRAG_SCALE = 10

/** Moves a clip by (dx, dy) canvas fractions. Keyframed transforms move every keyframe by the
 *  same amount, so the clip's motion path is kept and just shifted. */
export function offsetTransform(t: ClipTransform, dx: number, dy: number): ClipTransform {
  return {
    ...t,
    x: t.x + dx,
    y: t.y + dy,
    ...(t.keyframes ? { keyframes: t.keyframes.map((k) => ({ ...k, x: k.x + dx, y: k.y + dy })) } : {})
  }
}

/** Scales a clip by `factor` about its own centre. Keyframed scales are all multiplied, so a
 *  zoom animation keeps its shape. The factor is limited so the static scale stays in range. */
export function scaleTransform(t: ClipTransform, factor: number): ClipTransform {
  const f = Math.min(Math.max(factor, MIN_DRAG_SCALE / t.scale), MAX_DRAG_SCALE / t.scale)
  const clampScale = (s: number) => Math.min(Math.max(s * f, MIN_DRAG_SCALE), MAX_DRAG_SCALE)
  return {
    ...t,
    scale: clampScale(t.scale),
    ...(t.keyframes ? { keyframes: t.keyframes.map((k) => ({ ...k, scale: clampScale(k.scale) })) } : {})
  }
}

/** Within this much of its original proportions, a side drag settles on them. */
const STRETCH_SNAP = 0.03

/** A stretch multiplier kept to sizes a corner drag could reach too. */
export const clampStretch = (stretch: number, scale: number) => Math.min(Math.max(stretch, MIN_DRAG_SCALE / scale), MAX_DRAG_SCALE / scale)

/** Pulling a side handle: that side's new stretch when the pointer goes from `from` to `to` canvas px
 *  off the clip's centre, along its own axis. `other` is the other side's stretch; near it the clip
 *  has its original proportions and the drag snaps. */
export function dragStretch(stretch: number, other: number, scale: number, from: number, to: number): { value: number; snapped: boolean } {
  const value = clampStretch((stretch * to) / Math.max(1, from), scale)
  return Math.abs(value / other - 1) < STRETCH_SNAP ? { value: other, snapped: true } : { value: Math.round(value * 1000) / 1000, snapped: false }
}

/** A clip's on-canvas rectangle: centre, size and clockwise rotation (degrees), in canvas px. */
export interface CanvasBox {
  cx: number
  cy: number
  w: number
  h: number
  rot: number
  /** How far w and h are stretched from the clip's own proportions. Absent = not at all. */
  sx?: number
  sy?: number
}

/** A canvas point relative to the box's centre, along the box's own axes. */
export function boxPoint(box: CanvasBox, px: number, py: number): { lx: number; ly: number } {
  const r = (-box.rot * Math.PI) / 180
  const dx = px - box.cx
  const dy = py - box.cy
  return { lx: dx * Math.cos(r) - dy * Math.sin(r), ly: dx * Math.sin(r) + dy * Math.cos(r) }
}

/** True when canvas point (px, py) falls inside the (possibly rotated) box, with `pad` px slack. */
export function pointInBox(box: CanvasBox, px: number, py: number, pad = 0): boolean {
  const { lx, ly } = boxPoint(box, px, py)
  return Math.abs(lx) <= Math.abs(box.w) / 2 + pad && Math.abs(ly) <= Math.abs(box.h) / 2 + pad
}

/** Snaps a dragged centre coordinate to `target` (the canvas centre line) when within `threshold`. */
export function snapAxis(value: number, target: number, threshold: number): { value: number; snapped: boolean } {
  return Math.abs(value - target) <= threshold ? { value: target, snapped: true } : { value, snapped: false }
}
