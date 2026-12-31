/**
 * Skeleton pull-down, an Out animation (shared/animations.ts): a skeleton walks in over the clip,
 * reaches up, takes the picture by its top edge and drags it down out of view. The skeleton is our
 * own, modelled and rendered by scripts/genSkeleton.mjs, where the same timing is written down.
 */
import type { Level, Recipe, Sheet } from './kit'

/** Length the movement was drawn for, in frames at 30 a second. */
const FRAMES = 45
/** The sheet starts at frame 6: nothing is in view before. */
const FIRST = 6
export const SKELETON_SHEET: Sheet = { file: 'skeleton-pull.png', cols: 10, frames: 39, fps: 30, w: 400, h: 512 }
const [PULL_START, PULL_END, PULL_POWER] = [21, 44, 2.15]
const [WALK_START, WALK_END, WALK_POWER] = [7, 26, 1.6]

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** Where the picture's top edge is at frame f, as a fraction of its height. */
export const pullEdge = (f: number) => clamp01((f - PULL_START) / (PULL_END - PULL_START)) ** PULL_POWER
/** How far the skeleton still has to walk: 1 = just outside the left edge, 0 = in the middle. */
export const pullWalk = (f: number) => clamp01((WALK_END - f) / (WALK_END - WALK_START)) ** WALK_POWER
/** The sheet's cell at frame f; below 0 there is nothing to draw. */
export const pullCell = (f: number) => Math.min(SKELETON_SHEET.frames - 1, Math.floor(f + 1e-3) - FIRST)
/** Frame f of the movement at progress p (0..1). */
export const pullFrame = (p: number) => p * FRAMES

function timing(param: (key: string) => number) {
  const [start, duration] = [param('start'), Math.max(param('duration'), 1e-3)]
  const f = (t: number) => pullFrame((t - start) / duration)
  return { f, expr: `((T-${start.toFixed(6)})*${(FRAMES / duration).toFixed(6)})` }
}

/** The top edge over the clip's time. */
export function skeletonEdge(param: (key: string) => number): Level {
  const { f, expr } = timing(param)
  return { at: (t) => pullEdge(f(t)), expr: `pow(clip((${expr}-${PULL_START})/${PULL_END - PULL_START},0,1),${PULL_POWER})` }
}

export const skeletonPull: Recipe = (kit, src, param) => {
  const { f, expr } = timing(param)
  const cell: Level = { at: (t) => pullCell(f(t)), expr: `min(floor(${expr}+0.001)-${FIRST},${SKELETON_SHEET.frames - 1})` }
  const walk: Level = { at: (t) => pullWalk(f(t)), expr: `pow(clip((${WALK_END}-${expr})/${WALK_END - WALK_START},0,1),${WALK_POWER})` }
  return kit.cut(kit.sprite(src, SKELETON_SHEET, cell, walk), skeletonEdge(param))
}
