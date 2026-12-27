import type { MotionBlurSettings, SourceOverride, StabilizeLevel } from './types'

/**
 * Video > Stabilize: levels, ffmpeg filter strings (run by electron/main/stabilize.ts), and how a
 * clip's baked layers (background removal, motion blur, stabilizing) stack on each other.
 */
export const STABILIZE_LEVELS: { id: StabilizeLevel; label: string; hint: string }[] = [
  { id: 'minimumCut', label: 'Minimum cut', hint: 'Smooths small shakes and keeps nearly all of the picture.' },
  { id: 'recommended', label: 'Recommended', hint: 'Steadies handheld footage with a little cropping.' },
  { id: 'mostStable', label: 'Most stable', hint: 'Smoothest movement. Crops in the most.' }
]
export const DEFAULT_STABILIZE_LEVEL: StabilizeLevel = 'recommended'

interface LevelParams {
  /** Seconds of camera movement averaged on each side of a frame. */
  smoothSec: number
  /** Furthest the picture may be shifted, as a fraction of its long side, and turned (radians). */
  maxShift: number
  maxAngle: number
  /** deshake fallback: search range in pixels, and how much is cropped to hide moving edges. */
  deshakeRange: number
  deshakeCrop: number
}
const LEVELS: Record<StabilizeLevel, LevelParams> = {
  minimumCut: { smoothSec: 0.25, maxShift: 0.025, maxAngle: 0.02, deshakeRange: 16, deshakeCrop: 0.03 },
  recommended: { smoothSec: 0.6, maxShift: 0.07, maxAngle: 0.06, deshakeRange: 32, deshakeCrop: 0.07 },
  mostStable: { smoothSec: 2, maxShift: 0.16, maxAngle: 0.15, deshakeRange: 64, deshakeCrop: 0.12 }
}

export function normalizeLevel(level: unknown): StabilizeLevel {
  return STABILIZE_LEVELS.some((l) => l.id === level) ? (level as StabilizeLevel) : DEFAULT_STABILIZE_LEVEL
}

/** Pass 1. `file` is a bare name in ffmpeg's working folder, so no path ever needs escaping. */
export function detectFilter(file: string): string {
  return `vidstabdetect=shakiness=8:accuracy=15:result=${file}`
}

/** Pass 2: the same movement file gives the same moves, so colour and alpha can run separately. */
export function transformFilter(file: string, level: StabilizeLevel, opts: { fps: number; width: number; height: number; alpha?: boolean }): string {
  const p = LEVELS[level]
  const smoothing = Math.max(2, Math.min(1000, Math.round(p.smoothSec * opts.fps)))
  const shift = Math.max(2, Math.min(500, Math.round(p.maxShift * Math.max(opts.width, opts.height))))
  return `vidstabtransform=input=${file}:smoothing=${smoothing}:optalgo=gauss:maxshift=${shift}:maxangle=${p.maxAngle}:optzoom=1:interpol=bicubic:crop=${opts.alpha ? 'black' : 'keep'}`
}

const BAKE_TIMEBASE = 'settb=1/90000'

/**
 * The whole bake graph for one source, input [0:v:0] → output [out]. Frame timestamps pass
 * through untouched, so source times (trimIn / trimOut) stay valid on the bake.
 */
export function stabilizeGraph(opts: {
  engine: 'vidstab' | 'deshake'
  level: StabilizeLevel
  file: string
  fps: number
  width: number
  height: number
  alpha: boolean
  /** colorConversionFilters() for the source: comma-terminated, or ''. */
  colorFilters: string
}): string {
  const { engine, level, file, alpha, colorFilters, width, height } = opts
  // H.264 4:2:0 needs even sizes.
  const w = Math.max(2, 2 * Math.floor(width / 2))
  const h = Math.max(2, 2 * Math.floor(height / 2))
  const size = w !== width || h !== height ? `,scale=${w}:${h},setsar=1` : ''
  const tail = `${size},${BAKE_TIMEBASE}[out]`
  if (engine === 'vidstab') {
    const colour = `${colorFilters}format=yuv420p,${transformFilter(file, level, opts)}`
    if (!alpha) return `[0:v:0]${colour}${tail}`
    return (
      `[0:v:0]format=yuva444p,split[c][a];[c]${colorFilters}format=yuv444p,${transformFilter(file, level, opts)}[c2];` +
      `[a]alphaextract,format=gray,${transformFilter(file, level, { ...opts, alpha: true })}[a2];[c2][a2]alphamerge${tail}`
    )
  }
  const p = LEVELS[level]
  const shake = `deshake=rx=${p.deshakeRange}:ry=${p.deshakeRange}:edge=mirror`
  const crop = `,crop=trunc(iw*${1 - p.deshakeCrop}):trunc(ih*${1 - p.deshakeCrop}),scale=${w}:${h}:flags=bicubic,setsar=1`
  if (!alpha) return `[0:v:0]${colorFilters}format=yuv420p,${shake}${crop},${BAKE_TIMEBASE}[out]`
  // deshake finds the movement in the luma plane while it works, so alpha rides along as the
  // chroma planes of a second copy with the same luma and gets exactly the same moves.
  return (
    `[0:v:0]format=yuva444p,split[c][a];[c]${colorFilters}format=yuv444p,split[c1][c2];[a]alphaextract,format=gray,split[a1][a2];` +
    `[c1]${shake}[cs];[c2]extractplanes=y[y];[y][a1][a2]mergeplanes=0x001020:yuv444p,${shake},extractplanes=u[as];` +
    `[cs][as]alphamerge${crop},${BAKE_TIMEBASE}[out]`
  )
}

/* ── Baked layers ───────────────────────────────────────────────────────────────────── */

/** A clip's override and everything it was baked on top of, bottom layer first. */
export function overrideLayers(o: SourceOverride | undefined): SourceOverride[] {
  if (!o) return []
  return [...overrideLayers(o.motionBlur?.base ?? o.stabilize?.base), o]
}

export function findLayer(o: SourceOverride | undefined, kind: SourceOverride['kind']): SourceOverride | undefined {
  return overrideLayers(o).find((l) => l.kind === kind)
}

/** One bake to run on top of what's below it. */
export type BakeStep = { kind: 'motionBlur'; settings: MotionBlurSettings } | { kind: 'stabilized'; level: StabilizeLevel }

export type LayerChange =
  | { set: BakeStep }
  /** Background removal always sits at the bottom: it's made from the original picture. */
  | { background: SourceOverride }
  | { remove: SourceOverride['kind'] }

function stepOf(l: SourceOverride): BakeStep[] {
  if (l.kind === 'motionBlur' && l.motionBlur) {
    const { blur, blend, direction, times } = l.motionBlur
    return [{ kind: 'motionBlur', settings: { blur, blend, direction, times } }]
  }
  return l.kind === 'stabilized' ? [{ kind: 'stabilized', level: normalizeLevel(l.stabilize?.level) }] : []
}

/**
 * What to bake so one layer changes and the others stay: `base` is kept as it is, then `steps`
 * run in order on top of it. Changing a layer re-bakes the ones above it (bakes are cached, so
 * going back to an earlier combination is instant).
 */
export function planLayerChange(current: SourceOverride | undefined, change: LayerChange): { base?: SourceOverride; steps: BakeStep[] } {
  const layers = overrideLayers(current)
  if ('background' in change) return { base: change.background, steps: layers.flatMap(stepOf) }
  const kind = 'set' in change ? change.set.kind : change.remove
  const at = layers.findIndex((l) => l.kind === kind)
  const added = 'set' in change ? [change.set] : []
  if (at < 0) return { base: current, steps: added }
  return { base: layers[at - 1], steps: [...added, ...layers.slice(at + 1).flatMap(stepOf)] }
}

/** The override for a finished step. */
export function overrideForStep(step: BakeStep, base: SourceOverride | undefined, baked: { path: string; previewPath?: string; hasAlpha: boolean }): SourceOverride {
  return step.kind === 'motionBlur'
    ? { ...baked, kind: 'motionBlur', motionBlur: { ...step.settings, base } }
    : { ...baked, kind: 'stabilized', stabilize: { level: step.level, base } }
}
