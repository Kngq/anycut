/**
 * Stop motion (choppy): the clip's picture sticks on one frame, then jumps, at uneven moments, with an
 * optional slow-shutter smear on the frames it sticks on. The sound plays on normally.
 *
 * The rhythm comes in phrases, as in the reel it's modelled on (Khanh, 2026-12-26): a few long holds of
 * about 5 frames, then a burst of holds of 1-3 frames. It is worked out per project frame from the
 * seed, so preview (renderer/choppyFrames.ts) and export (below) stick on exactly the same frames.
 */
import { effectParam, type ClipEffect } from './types'

/** The random rhythm starts over after this long, which keeps export's expression short. */
const PATTERN_SECONDS = 20
/** Longest smear: the shutter stays open this long at Smear = 1. */
const MAX_SHUTTER = 0.2

/** Small seeded random generator (mulberry32), 0 ≤ x < 1. */
function seeded(seed: number): () => number {
  let a = (Math.round(seed) * 0x9e3779b1) | 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The clip's choppy effect. Only the first counts: holding already held frames adds nothing. */
export function choppyEffect(effects: ClipEffect[] | undefined): ClipEffect | undefined {
  return effects?.find((e) => e.type === 'choppy')
}

const patternFrames = (fps: number) => Math.max(1, Math.round(PATTERN_SECONDS * fps))

const cutCache = new Map<string, number[]>()

/** The frames of one pattern on which the picture changes, ascending, starting with 0. */
export function choppyCuts(effect: ClipEffect, fps: number): number[] {
  const hold = effectParam(effect, 'hold')
  const random = Math.min(1, Math.max(0, effectParam(effect, 'random')))
  const seed = effectParam(effect, 'seed')
  const key = `${hold}|${random}|${seed}|${fps}`
  const cached = cutCache.get(key)
  if (cached) return cached
  const rnd = seeded(seed)
  const base = 0.06 + 0.24 * Math.min(1, Math.max(0, hold)) // seconds per held frame
  const total = patternFrames(fps)
  const cuts: number[] = []
  let at = 0
  let burst = rnd() < 0.5
  while (at < total) {
    const holds = 3 + Math.floor(rnd() * (burst ? 8 : 4))
    const pace = 1 + random * (burst ? -0.6 : 0.2)
    for (let i = 0; i < holds && at < total; i++) {
      const frame = Math.round(at)
      if (frame < total && frame !== cuts[cuts.length - 1]) cuts.push(frame)
      at += Math.max(1, base * pace * (1 + random * (rnd() - 0.5)) * fps)
    }
    burst = !burst
  }
  if (cutCache.size > 64) cutCache.clear()
  cutCache.set(key, cuts)
  return cuts
}

/** The clip frame that shows while frame `n` (0-based, at the project's fps) plays. */
export function choppyHeldFrame(effect: ClipEffect, n: number, fps: number): number {
  if (n <= 0) return 0
  const cuts = choppyCuts(effect, fps)
  const total = patternFrames(fps)
  const inPattern = n % total
  let lo = 0
  let hi = cuts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (cuts[mid] <= inPattern) lo = mid
    else hi = mid - 1
  }
  return n - inPattern + cuts[lo]
}

/** How many frames, ending with the held one, are averaged into it. 1 = no smear. */
export function choppySmearFrames(effect: ClipEffect, fps: number): number {
  return 1 + Math.round(Math.min(1, Math.max(0, effectParam(effect, 'smear'))) * MAX_SHUTTER * fps)
}

/** Export's smear, run on the clip's own pixels before its colour and placement. */
export function choppySmearFilters(effect: ClipEffect, fps: number): string[] {
  const frames = choppySmearFrames(effect, fps)
  return frames > 1 ? [`fps=${fps}`, `tmix=frames=${frames}`] : []
}

/**
 * Export's hold: one branch keeps only the frames in the rhythm, and `blend` at opacity 0 shows
 * the latest of them for every frame of the other branch, so length and timestamps don't change.
 * What a two-input filter says about its last frame's length depends on the ffmpeg version: the next
 * `fps` drops that frame on 7.0 and keeps it on 9.1. So pad, then cut to the clip's own frame count.
 */
export function choppySubgraph(effect: ClipEffect, fps: number, duration: number, inLabel: string, outLabel: string, inter: { a: string; b: string; held: string }): string[] {
  const total = patternFrames(fps)
  const frames = Math.max(1, Math.ceil(duration * fps - 1e-3))
  const picks = choppyCuts(effect, fps)
    .filter((c) => c <= frames)
    .map((c) => `eq(ld(0),${c})`)
  return [
    `[${inLabel}]split[${inter.a}][${inter.b}]`,
    `[${inter.b}]select='st(0,mod(n,${total}));${picks.join('+')}'[${inter.held}]`,
    `[${inter.a}][${inter.held}]blend=all_mode=normal:all_opacity=0,tpad=stop=2:stop_mode=clone,fps=${fps},trim=end_frame=${frames}[${outLabel}]`
  ]
}
