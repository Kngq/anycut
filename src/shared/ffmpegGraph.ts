import { activeEffects, effectParam, projectDuration, clipAudioFades, clipSpeedSegments, fontCatalogEntry, HOLD_SLACK, isFullCrop, resolveSourceOverridesWithAudio, type Clip, type ClipTransform, type EffectClip, type ExportSettings, type KeyframeEasing, type MediaAsset, type MediaClip, type Project, type ProjectCanvas, type Track } from './types'
import { pictureTracks } from './effectLayers'
import { animatedTransform, clipEffects } from './animations'
import { trackedTransform } from './tracking'
import { flattenSingleKeyframe, isClipSilent } from './keyframes'
import { cleanedAudioPath } from './audioCleanup'
import { muffleFilter } from './muffle'
import { GLOW_SIGMA, HALFTONE_HARDNESS, HALFTONE_PITCH, buildLutFrom, LUT_SIZE, lutToCube, vignetteAngle } from './filters'
import { clipGrade, gradeLutFileName } from './grade'
import { CLARITY_FALLOFF, CLARITY_SIGMA, type ParsedLut } from './adjust'
import { activeBlend } from './blendModes'
import { blendGraph, blurWithAlpha, escapeFilterPath, FLATTEN_ON_BLACK, keepAlpha, keyGraph, maskGraph, TO_BLEND_RGB, type GraphCtx } from './layerGraph'
import { effectNeedsSubgraph, effectToFfmpegFilters, explosionSubgraph, isGeometryEffect, mirrorSubgraph, transitionToXfade, zoomBlurSubgraph } from './effects'
import { CUTS, RECIPES } from './fx'
import { cutAlphaGraph, recipeGraph } from './fx/kit'
import { gridSize, moveTrackAss, type MoveTrackProbe } from './moveTrack'
import { pixelStretchSubgraph } from './pixelStretch'
import { audioOnlyArgs, DEFAULT_EXPORT_SETTINGS, isAudioOnly, NO_SOUND_MESSAGE, videoOutput } from './exportSettings'
import { choppyEffect, choppySmearFilters, choppySubgraph } from './choppy'
import { SHUTTER_STREAKS_FILE, shutterSubgraph } from './shutter'
import { isPlateTransition, plateSubgraph } from './plateTransitions'
import { openingTransform, popshotsSubgraph } from './popshots'

export interface FfmpegPlan {
  /** Files the filter graph reads (filter LUTs, mask images), keyed by absolute path; write them
   *  before running ffmpeg (writePlanFiles in electron/main/export.ts). */
  files?: { path: string; content: string | Uint8Array }[]
  inputs: string[] // -i arguments, in order; filter graph refers to them as [0:v], [1:v], etc.
  filterComplex: string
  videoOutLabel: string
  audioOutLabel: string | null
  /** With `moveTracks: 'probe'`: what moveTrackProbeArgs (shared/moveTrack.ts) needs, one probe per
   *  Move Track in the order their frames go back in as `moveTracks`. */
  moveTrackProbe?: { inputs: string[]; filters: string[]; probes: MoveTrackProbe[] }
  /** The audio part of filterComplex on its own, for audio-only exports (no picture is rendered). */
  audioFilterComplex: string
  canvas: ProjectCanvas
  durationSec: number
}

interface InputRef {
  index: number
  asset: MediaAsset
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\n/g, ' ')
}

/** ffprobe transfer names for HDR: HLG and PQ. */
const HDR_TRANSFERS = new Set(['arib-std-b67', 'smpte2084'])
/** Matrices/primaries that aren't Rec. 709 but are SDR (SD Rec. 601, Rec. 2020 SDR). */
const NON_709_SDR = new Set(['smpte170m', 'bt470bg', 'bt470m', 'bt2020', 'bt2020nc', 'bt2020c', 'bt601'])

/**
 * Filters (comma-terminated, or '') that convert one source into Rec. 709 SDR, the project's
 * colour space. Untagged and Rec. 709 sources pass through untouched. HDR (HLG/PQ, e.g. iPhone
 * Dolby Vision/HLG clips) is linearised, gamut-mapped to Rec. 709 primaries and tone-mapped
 * (Hable) down to SDR; tagged SD/Rec. 2020 SDR sources get a primaries+matrix conversion.
 */
export function colorConversionFilters(color: MediaAsset['color']): string {
  if (!color) return ''
  if (color.transfer && HDR_TRANSFERS.has(color.transfer)) {
    // Input tags are spelled out (not read from the frame) so this also works after a scale or
    // other filter that drops the frame's colour properties.
    const tin = color.transfer
    const min = color.matrix && color.matrix !== 'unknown' ? color.matrix : 'bt2020nc'
    const pin = color.primaries && color.primaries !== 'unknown' ? color.primaries : 'bt2020'
    const rin = color.range === 'pc' ? 'full' : 'limited'
    return `zscale=tin=${tin}:min=${min}:pin=${pin}:rin=${rin}:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,`
  }
  if ((color.primaries && NON_709_SDR.has(color.primaries)) || (color.matrix && NON_709_SDR.has(color.matrix))) {
    // The filter refuses an input tag it doesn't know, so name the ones the file leaves out: the matrix
    // follows the primaries, and primaries or transfer fall back to the wide-gamut or Rec. 709 ones.
    const wide = !!color.primaries?.startsWith('bt2020') || !!color.matrix?.startsWith('bt2020')
    const missing = [
      color.primaries ? '' : `:iprimaries=${wide ? 'bt2020' : 'bt709'}`,
      color.transfer ? '' : ':itrc=bt709',
      color.matrix ? '' : `:ispace=${wide ? 'bt2020nc' : color.primaries === 'bt470bg' ? 'bt470bg' : 'smpte170m'}`
    ].join('')
    return `colorspace=all=bt709:fast=0${missing},`
  }
  return ''
}

/** Crop (comma-terminated, or '') for a clip's crop window; sizes rounded to even pixels. */
export function cropFilter(crop: MediaClip['crop']): string {
  if (!crop || isFullCrop(crop)) return ''
  const f = (v: number) => Number(v.toFixed(5))
  return `crop=w='trunc(iw*${f(crop.w)}/2)*2':h='trunc(ih*${f(crop.h)}/2)*2':x='iw*${f(crop.x)}':y='ih*${f(crop.y)}',`
}

/** Output tagging + matrix for the final YUV conversion: everything is Rec. 709 limited range. */
export const REC709_OUTPUT_ARGS = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv']

function sortedClips<T extends Clip>(track: Track): T[] {
  return [...track.clips].sort((a, b) => a.start - b.start) as T[]
}

/**
 * Builds an ffmpeg filter expression that linearly interpolates a value across a sorted list
 * of (time, value) keyframes as a function of `timeVar` (e.g. `t` inside most filters' own
 * per-frame expression evaluation, `T` specifically inside `geq`, which uses uppercase X/Y/T
 * in its per-pixel expression language — verified empirically, not from the filter docs alone).
 * Clamps to the first/last value outside the keyframe range. This is the export-side mirror of
 * `interpolateTransform` in shared/types.ts — used by the keyframe-animation feature for
 * position/scale/opacity (x/y/scale/opacity each get their own call), one property per
 * invocation.
 */
/** Drops keyframes that lie on the straight line between their neighbours (and collapses a
 *  constant track to one point), so baked animations don't bloat ffmpeg expressions. */
interface ExprKeyframe {
  time: number
  value: number
  easing?: KeyframeEasing
}

function simplifyKeyframes(kfs: ExprKeyframe[]): ExprKeyframe[] {
  if (kfs.length <= 2) return kfs
  if (kfs.every((k) => Math.abs(k.value - kfs[0].value) < 1e-9)) return [kfs[0]]
  const out = [kfs[0]]
  for (let i = 1; i < kfs.length - 1; i++) {
    const a = out[out.length - 1]
    const b = kfs[i]
    const c = kfs[i + 1]
    const span = c.time - a.time
    const expected = span <= 0 ? c.value : a.value + ((c.value - a.value) * (b.time - a.time)) / span
    // A curve starting at either end isn't on the straight line, whatever its end values are.
    const curved = (k: ExprKeyframe) => k.easing !== undefined && k.easing !== 'linear'
    if (curved(a) || curved(b) || Math.abs(expected - b.value) > 1e-6) out.push(b)
  }
  out.push(kfs[kfs.length - 1])
  return out
}

/** One transform property's keyframes, as piecewiseLinearExpr takes them. */
const propTrack = (kfs: NonNullable<ClipTransform['keyframes']>, key: 'x' | 'y' | 'scale' | 'opacity'): ExprKeyframe[] =>
  kfs.map((k) => ({ time: k.time, value: k[key], easing: k.easing }))

/** Eased spans are written as the same curves easeProgress (types.ts) uses, so they match the
 *  preview exactly instead of being sampled. */
export function piecewiseLinearExpr(keyframes: ExprKeyframe[], timeVar: string): string {
  const sorted = simplifyKeyframes([...keyframes].sort((a, b) => a.time - b.time))
  if (sorted.length === 0) return '0'
  if (sorted.length === 1) return String(sorted[0].value)
  let expr = String(sorted[sorted.length - 1].value)
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i]
    const b = sorted[i + 1]
    const span = b.time - a.time
    // Times before the clip's start (kept by a trim) are negative: don't write `t--1`.
    const since = a.time < 0 ? `(${timeVar}+${-a.time})` : `(${timeVar}-${a.time})`
    const q = `(${since}/${span})`
    let interp: string
    if (span <= 0) interp = String(b.value)
    else if (a.easing === 'hold') interp = String(a.value)
    else if (a.easing === 'easeIn') interp = `(${a.value}+(${b.value}-${a.value})*${q}*${q})`
    else if (a.easing === 'easeOut') interp = `(${a.value}+(${b.value}-${a.value})*${q}*(2-${q}))`
    else if (a.easing === 'easeInOut') interp = `(${a.value}+(${b.value}-${a.value})*${q}*${q}*(3-2*${q}))`
    else interp = `(${a.value}+(${b.value}-${a.value})*${since}/${span})`
    expr = `if(lt(${timeVar},${a.easing === 'hold' ? b.time - HOLD_SLACK : b.time}),${interp},${expr})`
  }
  return `if(lt(${timeVar},${sorted[0].time}),${sorted[0].value},${expr})`
}

/**
 * ffmpeg's `atempo` filter only accepts a 0.5-2.0 rate per instance, so a speed outside that
 * range needs to be expressed as a chain of several (e.g. 3x -> atempo=2,atempo=1.5). Always
 * returns at least one factor; a flat `[1]` means "no atempo needed at all".
 */
export function atempoFactors(speed: number): number[] {
  const factors: number[] = []
  let remaining = speed
  while (remaining > 2) {
    factors.push(2)
    remaining /= 2
  }
  while (remaining < 0.5) {
    factors.push(0.5)
    remaining /= 0.5
  }
  factors.push(remaining)
  return factors
}

/** Longest side a stretched frame is rotated at, unless the clip itself is larger. */
const MAX_STRETCHED_SIDE = 4096

function hasActiveKeyframes(transform: ClipTransform): boolean {
  return (transform.keyframes?.length ?? 0) >= 2
}

/**
 * Builds the ffmpeg inputs + filter_complex needed to render a Project to a single
 * output file. Scope (barebones v1):
 *  - One or more video tracks, composited bottom-to-top with `overlay`, each clip's own
 *    cut/crossfade transitions handled within its own track's chain before compositing.
 *  - Text tracks rendered with `drawtext`, layered on top of all video.
 *  - Audio tracks and un-muted video clip audio are trimmed, delayed, and mixed with `amix`.
 */
/** A baked text overlay: an RGBA PNG sequence from frame 0 at the project fps (see
 *  electron/main/textOverlay.ts). When given, it replaces drawtext for every text clip. */
export interface TextOverlayInput {
  pattern: string
  fps: number
}

export function buildFfmpegPlan(
  inputProject: Project,
  opts: {
    textOverlay?: TextOverlayInput
    lutDir?: string
    /** Folder holding effect sprites (explosion.png). */
    effectAssetDir?: string
    /** Parsed Adjust → LUT files, keyed by path (export.ts reads them; missing = left out). */
    userLuts?: Record<string, ParsedLut>
    /** Popshots: the cut-out shape of each incoming clip's first frame, by clip id (missing = the
     *  whole frame pops). */
    popShapes?: Record<string, string>
    /** Small gray frames under each Move Track; 'probe' plans the run that makes them. */
    moveTracks?: 'probe' | Uint8Array[]
  } = {}
): FfmpegPlan {
  // Clips with a baked stand-in (e.g. background removed) render from that file instead.
  const resolved = resolveSourceOverridesWithAudio(inputProject)
  const audioAssetFor = resolved.audioAssetFor
  // Deactivated clips: dropped from every track except the main video roll, where they stay as
  // black (the roll is a contiguous sequence, so later clips keep their timing).
  const firstVideoId = resolved.project.tracks.find((t) => t.type === 'video')?.id
  const project: Project = {
    ...resolved.project,
    tracks: resolved.project.tracks.map((t) => {
      const clips = t.id === firstVideoId ? t.clips : t.clips.filter((c) => !c.disabled)
      // Animation presets become ordinary transform keyframes (shared/animations.ts), the same
      // ones the preview plays, so everything below only ever sees keyframed transforms.
      // Motion tracking bakes the same way (shared/tracking.ts), on top of the animations.
      return {
        ...t,
        clips: clips
          // Effects switched off in the Inspector are gone before anything below looks for them.
          .map((c) => (c.kind === 'media' ? { ...c, effects: clipEffects(c) } : c.effects ? { ...c, effects: activeEffects(c) } : c))
          .map((c) =>
            c.kind !== 'media' ? c : c.tracking ? { ...c, transform: trackedTransform(resolved.project, c) } : c.animations ? { ...c, transform: animatedTransform(c) } : c
          )
          // One keyframe alone is a constant value: render it as a static transform.
          .map((c) => (c.transform.keyframes?.length === 1 ? { ...c, transform: flattenSingleKeyframe(c.transform) } : c))
      }
    })
  }
  const { width, height, fps } = project.canvas
  const assetById = new Map(project.assets.map((a) => [a.id, a]))

  const inputs: string[] = []
  let inputCount = 0
  const inputRefByAssetId = new Map<string, InputRef>()
  function inputFor(assetId: string): InputRef {
    const existing = inputRefByAssetId.get(assetId)
    if (existing) return existing
    const asset = assetById.get(assetId)
    if (!asset) throw new Error(`Unknown asset ${assetId}`)
    const index = inputCount++
    if (asset.kind === 'image' && /\.gif$/i.test(asset.path)) {
      // The gif demuxer has no `-loop`/`-framerate` options ("Option loop not found"); loop
      // the whole file instead, which also keeps animated GIFs animating like the preview.
      inputs.push('-stream_loop', '-1', '-i', asset.path)
    } else if (asset.kind === 'image') {
      inputs.push('-loop', '1', '-framerate', String(fps), '-i', asset.path)
    } else {
      inputs.push('-i', asset.path)
    }
    const ref: InputRef = { index, asset }
    inputRefByAssetId.set(assetId, ref)
    return ref
  }

  /** Cleaned-up sound (noise reduction / loudness) baked over the asset's whole source timeline. */
  const cleanedInputs = new Map<string, number>()
  function cleanedInputFor(path: string): { index: number } {
    let index = cleanedInputs.get(path)
    if (index === undefined) {
      index = inputCount++
      inputs.push('-i', path)
      cleanedInputs.set(path, index)
    }
    return { index }
  }

  const filters: string[] = []
  let labelCounter = 0
  const nextLabel = (prefix: string) => `${prefix}${labelCounter++}`

  const layers = pictureTracks(project.tracks)
  const videoTracks = layers.filter((t) => t.type === 'video')
  const audioTracks = project.tracks.filter((t) => t.type === 'audio' && !t.muted)
  const textTracks = project.tracks.filter((t) => t.type === 'text' && !t.hidden)

  // ---- Video ----
  // Only the *first* video track is treated as a contiguous roll (its clips always start
  // at absolute 0 by construction — see repackVideoTrack — so a local xfade/concat chain
  // is safe here). Every later video track is a free-floating overlay: each clip is scaled
  // to its native-fit size (not stretched to fill the canvas), positioned/scaled/faded per
  // its transform, shifted to its own absolute `start`, and composited with
  // `overlay=...:enable=between(...)` so it appears at the right place regardless of what
  // else is happening on the track. Transitions on overlay tracks are not modeled in export
  // (hard cut) — the Inspector only offers the transition control on the primary track to
  // keep preview/export in agreement.
  const scalePadFor = () =>
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`

  /** Bounding box of a w×h frame rotated by `degrees` (what Preview's ctx.rotate covers). */
  function rotatedBox(w: number, h: number, degrees: number): { w: number; h: number } {
    const r = (degrees * Math.PI) / 180
    const c = Math.abs(Math.cos(r))
    const s = Math.abs(Math.sin(r))
    return { w: w * c + h * s, h: w * s + h * c }
  }
  const even = (v: number) => Math.max(2, 2 * Math.round(v / 2))
  /** The clip's constant rotation; meaningless while rotationExpr() says it turns over time. */
  const normRotation = (clip: MediaClip) => (((clip.transform.keyframes?.[0]?.rotation ?? clip.transform.rotation ?? 0) % 360) + 360) % 360
  /** Keyframed rotation as an expression in degrees over the clip's local `t`, or null when it's
   *  constant. A turning clip is rotated on a fixed square as wide as its diagonal, so the frame
   *  size stays the same at every angle. */
  function rotationExpr(clip: MediaClip): string | null {
    const kfs = clip.transform.keyframes ?? []
    const track = kfs.map((k) => ({ time: k.time, value: k.rotation ?? clip.transform.rotation ?? 0, easing: k.easing }))
    return track.every((k) => k.value === track[0].value) ? null : piecewiseLinearExpr(track, 't')
  }
  /** The clip's stretch along one axis: a constant, or an expression over its local time `timeVar`. */
  function stretchExpr(clip: MediaClip, key: 'stretchX' | 'stretchY', timeVar: string): number | string {
    const still = clip.transform[key] ?? 1
    const kfs = clip.transform.keyframes
    if (!hasActiveKeyframes(clip.transform)) return still
    const track = kfs!.map((k) => ({ time: k.time, value: k[key] ?? still, easing: k.easing }))
    return track.every((k) => k.value === track[0].value) ? track[0].value : piecewiseLinearExpr(track, timeVar)
  }
  /** `expr` times a stretch, left as it is when there is none. */
  const times = (expr: string, stretch: number | string) => (stretch === 1 ? expr : `(${expr})*(${stretch})`)
  /** The frame applyRotateFlip rotates, when the clip is both turned and stretched: the stretch comes
   *  before the turn, so it can't wait for the placing step, which does it otherwise. Null then.
   *  `w` × `h` is the w0 × h0 frame at its widest and tallest; `size` is `w` over the width it stands for
   *  (long stretches are worked out smaller than they'd be, not to rotate a huge picture). */
  function stretchedFrame(clip: MediaClip, w0: number, h0: number): { w: number; h: number; size: number } | null {
    if (normRotation(clip) === 0 && !rotationExpr(clip)) return null
    const kfs = hasActiveKeyframes(clip.transform) ? clip.transform.keyframes! : [clip.transform]
    const fx = Math.max(...kfs.map((k) => k.stretchX ?? clip.transform.stretchX ?? 1))
    const fy = Math.max(...kfs.map((k) => k.stretchY ?? clip.transform.stretchY ?? 1))
    if (fx === 1 && fy === 1 && stretchExpr(clip, 'stretchX', 't') === 1 && stretchExpr(clip, 'stretchY', 't') === 1) return null
    const size = Math.min(1, Math.max(w0, h0, MAX_STRETCHED_SIDE) / Math.max(w0 * fx, h0 * fy))
    return { w: even(w0 * fx * size), h: even(h0 * fy * size), size }
  }
  /** Stretches a w0 × h0 stream inside `frame`: filling it, or, when the stretch changes over time,
   *  centred on a frame of that size. */
  function applyStretch(label: string, clip: MediaClip, w0: number, h0: number, frame: { w: number; h: number; size: number }, finish: 'canvas' | 'native'): string {
    const [sx, sy] = [stretchExpr(clip, 'stretchX', 't'), stretchExpr(clip, 'stretchY', 't')]
    const alpha = finish === 'native' ? 'format=rgba,' : ''
    const out = nextLabel('stretch')
    if (typeof sx === 'number' && typeof sy === 'number') {
      filters.push(`[${label}]${alpha}scale=${frame.w}:${frame.h},setsar=1[${out}]`)
      return out
    }
    const [sized, back] = [nextLabel('stretch'), nextLabel('stretch')]
    const side = (base: number, stretch: number | string) => `'max(2,2*trunc(${(base * frame.size).toFixed(3)}*(${stretch})/2))'`
    filters.push(`[${label}]${alpha}scale=w=${side(w0, sx)}:h=${side(h0, sy)}:eval=frame[${sized}]`)
    filters.push(`color=c=${finish === 'native' ? 'black@0' : 'black'}:s=${frame.w}x${frame.h}:r=${fps}:d=${(clip.duration + 1).toFixed(3)}${finish === 'native' ? ',format=rgba' : ''},setsar=1[${back}]`)
    filters.push(`[${back}][${sized}]overlay=x='(W-w)/2':y='(H-h)/2':eval=frame:shortest=1:format=${finish === 'native' ? 'rgb' : 'auto,format=yuv420p'},setsar=1[${out}]`)
    return out
  }
  const diagonal = (w: number, h: number) => 2 * Math.ceil(Math.hypot(w, h) / 2)

  /**
   * Places a primary-track clip's canvas-fit (and already rotated/mirrored) frame on a black
   * canvas exactly the way Preview.tsx's drawContain does: scale around the fit size by
   * `transform.scale` (any value — below 1x leaves black around it), center it at
   * (x·W, y·H) (anywhere — off-canvas positions slide it out of frame), then fade toward black by
   * `opacity` (nothing sits behind the primary track). Scale and position are `eval=frame`
   * expressions when keyframed (animations are baked to keyframes upstream); the composite is an
   * `overlay` onto a W×H black `color` source, which tracks the per-frame size of a dynamically
   * scaled input (see compositeOverlayClip for why overlay rather than crop/pad). The segment's
   * own timestamps start at 0, so `t` is clip-local time.
   *
   * No-op (returns `label` unchanged) at the default transform, so untransformed primary-track
   * clips produce byte-identical filter output to before this feature existed.
   */
  function applyCanvasTransform(label: string, clip: MediaClip): string {
    const transform = clip.transform
    const hasKf = hasActiveKeyframes(transform)
    const kfs = transform.keyframes ?? []
    const rotation = normRotation(clip)
    const stretchX = stretchExpr(clip, 'stretchX', 't')
    const stretchY = stretchExpr(clip, 'stretchY', 't')
    const isDefaultGeometry = !hasKf && transform.x === 0.5 && transform.y === 0.5 && transform.scale === 1 && rotation === 0 && stretchX === 1 && stretchY === 1
    const opacityConst = hasKf ? (kfs.every((k) => k.opacity === kfs[0].opacity) ? kfs[0].opacity : null) : transform.opacity
    const isDefaultOpacity = opacityConst === 1
    if (isDefaultGeometry && isDefaultOpacity) return label

    let out = label

    if (!isDefaultGeometry) {
      const scaleExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs, 'scale'), 't') : String(transform.scale)
      const xExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs, 'x'), 't') : String(transform.x)
      const yExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs, 'y'), 't') : String(transform.y)
      // The rotated frame is its bounding box (applyRotateFlip grows it), so size from that.
      const stretched = stretchedFrame(clip, width, height)
      const own = stretched ?? { w: width, h: height, size: 1 }
      const turned = rotationExpr(clip) ? { w: diagonal(own.w, own.h), h: diagonal(own.w, own.h) } : rotatedBox(own.w, own.h, rotation)
      const box = { w: turned.w / own.size, h: turned.h / own.size }
      // Without a turn the stretch is part of the sizing here.
      const wide = stretched ? 1 : stretchX
      const tall = stretched ? 1 : stretchY
      const scaled = nextLabel('zoomscale')
      if (hasKf) {
        filters.push(
          `[${out}]scale=w='max(2,2*trunc(${box.w.toFixed(3)}*(${times(scaleExpr, wide)})/2))':h='max(2,2*trunc(${box.h.toFixed(3)}*(${times(scaleExpr, tall)})/2))':eval=frame[${scaled}]`
        )
      } else {
        filters.push(`[${out}]scale=${even(box.w * transform.scale * Number(wide))}:${even(box.h * transform.scale * Number(tall))}[${scaled}]`)
      }
      const bg = nextLabel('zoombg')
      // A little longer than the clip; overlay's shortest=1 ends the composite with the clip.
      filters.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${(clip.duration + 1).toFixed(3)},setsar=1[${bg}]`)
      const placed = nextLabel('zoomplace')
      filters.push(
        `[${bg}][${scaled}]overlay=x='${width}*(${xExpr})-w/2':y='${height}*(${yExpr})-h/2':eval=frame:shortest=1:format=auto,format=yuv420p,setsar=1[${placed}]`
      )
      out = placed
    }

    if (!isDefaultOpacity) {
      const opaced = nextLabel('zoomop')
      if (opacityConst !== null) {
        filters.push(`[${out}]colorchannelmixer=rr=${opacityConst}:gg=${opacityConst}:bb=${opacityConst}[${opaced}]`)
      } else {
        // geq is per-pixel, so only run it while the opacity is actually below 1.
        // That includes the way down to the first dimmed keyframe and back up from the last one,
        // and the held value before the first / after the last keyframe.
        const byTime = [...kfs].sort((a, b) => a.time - b.time)
        const first = byTime.findIndex((k) => k.opacity < 1)
        const last = byTime.length - 1 - [...byTime].reverse().findIndex((k) => k.opacity < 1)
        const from = Math.max(0, Math.min(byTime[first].time - 0.05, first > 0 ? byTime[first - 1].time : 0))
        const to = Math.max(byTime[last].time + 0.05, last < byTime.length - 1 ? byTime[last + 1].time : clip.duration)
        const opacityExpr = piecewiseLinearExpr(propTrack(kfs, 'opacity'), 'T')
        filters.push(
          `[${out}]geq=lum='lum(X,Y)*(${opacityExpr})':cb='128+(cb(X,Y)-128)*(${opacityExpr})':cr='128+(cr(X,Y)-128)*(${opacityExpr})':enable='between(t,${from.toFixed(3)},${to.toFixed(3)})'[${opaced}]`
        )
      }
      out = opaced
    }

    return out
  }

  /**
   * Returns one label holding the clip's trimmed, speed-adjusted, (optionally reversed) video,
   * finished per `finish`: 'canvas' scales/pads to fill the full canvas, then mirrors/rotates,
   * places it per its transform (applyCanvasTransform) and runs its effects over the whole
   * frame — the primary-track shape, in the same order Preview draws it; 'native' only
   * normalizes fps/SAR, leaving the clip at its native asset resolution for the caller to
   * position itself (see compositeOverlayClip) — the overlay-track shape. A flat (no curve)
   * 1x-speed, non-reversed, untransformed 'canvas' clip produces exactly the single
   * trim/setpts/scale chain this did before speed/reverse/transform existed; anything else (a
   * curve, non-1x flat speed, `reversed`, or a non-default transform) assembles the clip from
   * clipSpeedSegments() (one constant-speed trim+setpts per segment, concatenated — always in
   * ascending SOURCE-time order regardless of `reversed`), then applies a single `reverse` filter
   * to the whole assembled (still-forward) result before the finish step — reverse is a final
   * flip, never per-segment, so it composes correctly with any speed curve.
   */
  function trimmedSegmentLabel(clip: MediaClip, asset: MediaAsset, finish: 'canvas' | 'native' = 'canvas'): string {
    const finishFilter = finish === 'native' ? `setsar=1,fps=${fps}` : scalePadFor()
    const base = buildBaseSegment(clip, asset, finishFilter, finish === 'canvas')
    if (finish === 'canvas') return applyClipFade(applyEffectsChain(applyCanvasTransform(applyRotateFlip(base, clip, 'canvas', { w: width, h: height }), clip), clip), clip, 'canvas')
    // An overlay's effects and mask work in the clip's own frame, before it's flipped, rotated and
    // placed, so they never touch the picture below (the preview's clipLayer.ts does the same).
    const frame = clipFrameSize(clip, asset)
    let own = applyEffectsChain(base, clip, { ...frame, alpha: hasAlpha(clip, asset) || !!clip.chromaKey })
    if (clip.mask) own = maskGraph(layerCtx, own, clip.mask, frame, hasAlpha(clip, asset) || !!clip.chromaKey || !!clip.effects?.some((e) => CUTS[e.type]))
    if (activeBlend(clip.blendMode)) {
      // Blending happens in RGB: convert once here, so rotate and fade stay in RGB too.
      const rgb = nextLabel('blrgb')
      filters.push(`[${own}]${TO_BLEND_RGB}[${rgb}]`)
      own = rgb
    }
    return applyClipFade(applyRotateFlip(own, clip, 'native', overlaySize(clip, asset)), clip, 'native')
  }

  /** An overlay clip's frame in source pixels, after its crop, as compositeOverlayClip sizes it. */
  function overlaySize(clip: MediaClip, asset: MediaAsset): { w: number; h: number } {
    const crop = clip.crop && !isFullCrop(clip.crop) ? clip.crop : { w: 1, h: 1 }
    return { w: Math.max(1, Math.round((asset.width || width) * crop.w)), h: Math.max(1, Math.round((asset.height || height) * crop.h)) }
  }

  /** The clip's own frame in source pixels, after its crop (even, as cropFilter makes it). */
  function clipFrameSize(clip: MediaClip, asset: MediaAsset): { w: number; h: number } {
    const crop = clip.crop && !isFullCrop(clip.crop) ? clip.crop : { w: 1, h: 1 }
    return { w: even((asset.width || width) * crop.w), h: even((asset.height || height) * crop.h) }
  }
  const hasAlpha = (clip: MediaClip, asset: MediaAsset) => asset.kind === 'image' || !!clip.sourceOverride?.hasAlpha

  /** The clip's fade in / out (timeline corner handles): to black on the main track, to transparent
   *  on an overlay. Runs on the clip's own segment (its timestamps start at 0), linear like the
   *  preview's clipFadeGain. */
  function applyClipFade(label: string, clip: MediaClip, finish: 'canvas' | 'native'): string {
    const fi = Math.min(clip.fadeIn ?? 0, clip.duration)
    const fo = Math.min(clip.fadeOut ?? 0, clip.duration)
    if (fi <= 0 && fo <= 0) return label
    const alpha = finish === 'native' ? ':alpha=1' : ''
    const parts: string[] = finish === 'native' ? [activeBlend(clip.blendMode) ? 'format=rgba' : 'format=yuva420p'] : []
    if (fi > 0) parts.push(`fade=t=in:st=0:d=${fi}${alpha}`)
    if (fo > 0) parts.push(`fade=t=out:st=${Math.max(0, clip.duration - fo)}:d=${fo}${alpha}`)
    const out = nextLabel('fade')
    filters.push(`[${label}]${parts.join(',')}[${out}]`)
    return out
  }

  /**
   * Applies the clip's horizontal mirror (`flipH`) and rotation (`rotation`, any angle) from its
   * transform. Mirrors drawContain in Preview.tsx: flip, then rotate about the center, keeping
   * the whole rotated frame — the output grows to the rotated bounding box. A primary ('canvas')
   * clip's corners fill black (applyCanvasTransform then crops it back onto the canvas); an
   * overlay ('native') clip's corners are transparent so what's beneath shows through, and
   * compositeOverlayClip sizes it from the same bounding box. No-op at the default (rotation 0,
   * flipH false), so untouched clips emit identical output to before. `frame` is the size of what
   * comes in; a stretched clip that is also turned gets its stretch here, before the turn.
   */
  function applyRotateFlip(label: string, clip: MediaClip, finish: 'canvas' | 'native', frame: { w: number; h: number }): string {
    const rotation = normRotation(clip)
    const turning = rotationExpr(clip)
    const flipH = clip.transform.flipH ?? false
    if (rotation === 0 && !flipH && !turning) return label
    let current = label
    if (flipH) {
      const out = nextLabel('flip')
      filters.push(`[${current}]hflip[${out}]`)
      current = out
    }
    const stretched = stretchedFrame(clip, frame.w, frame.h)
    if (stretched) current = applyStretch(current, clip, frame.w, frame.h, stretched, finish)
    const { w: rw, h: rh } = stretched ?? { w: width, h: height }
    if (turning) {
      const out = nextLabel('rot')
      // black@0, not `none`: that leaves the corners unpainted, so reused frame buffers would show
      // the clip at its earlier angles.
      const side = finish === 'canvas' ? String(diagonal(rw, rh)) : `'2*ceil(hypot(iw,ih)/2)'`
      filters.push(`[${current}]${finish === 'canvas' ? '' : 'format=rgba,'}rotate='(${turning})*PI/180':ow=${side}:oh=${side}:fillcolor=${finish === 'canvas' ? 'black' : 'black@0'}[${out}]`)
      current = out
    } else if (rotation !== 0) {
      const out = nextLabel('rot')
      const radians = ((rotation * Math.PI) / 180).toFixed(6)
      if (finish === 'canvas') {
        const box = rotatedBox(rw, rh, rotation)
        filters.push(`[${current}]rotate=${radians}:ow=${even(box.w)}:oh=${even(box.h)}:fillcolor=black[${out}]`)
      } else {
        filters.push(`[${current}]format=rgba,rotate=${radians}:ow='rotw(${radians})':oh='roth(${radians})':fillcolor=none[${out}]`)
      }
      current = out
    }
    // Primary-track clips flow into concat/xfade, which reject a non-1 SAR ("SAR … do not
    // match"); normalize it (and fps) once, same guard as the effect chain uses.
    if (finish === 'canvas') {
      const norm = nextLabel('rfnorm')
      // After the overlay of a changing stretch, `fps` would drop the last frame; the rate is right anyway.
      const steady = !stretched || (typeof stretchExpr(clip, 'stretchX', 't') === 'number' && typeof stretchExpr(clip, 'stretchY', 't') === 'number')
      filters.push(`[${current}]setsar=1${steady ? `,fps=${fps}` : ''}[${norm}]`)
      current = norm
    }
    return current
  }

  /**
   * Splices a clip's effect stack onto its already-finished (trimmed/transformed) video label,
   * mirroring shared/effects.ts (the preview applies the same stack). Most effects are
   * comma-joinable inline filters (effectToFfmpegFilters); mirror needs a labeled subgraph
   * (mirrorSubgraph). Returns the final label — unchanged when the clip has no effects, so
   * effect-free clips produce byte-identical output to before this feature. Overlay clips pass
   * their own frame size, and whether they have transparency the filters must leave alone.
   * Effect layers (applyEffectLayer) come through here with the whole picture.
   */
  const probes: MoveTrackProbe[] = []
  let moveTrackCount = 0
  function applyEffectsChain(label: string, clip: Pick<Clip, 'effects' | 'duration'>, frame?: { w: number; h: number; alpha: boolean }): string {
    const effects = clip.effects
    if (!effects || effects.length === 0) return label
    const [width, height] = frame ? [frame.w, frame.h] : [project.canvas.width, project.canvas.height]
    let current = label
    if (frame && effects.some(effectNeedsSubgraph)) {
      // These crop and stack by exact pixel size.
      current = nextLabel('fxsize')
      filters.push(`[${label}]scale=${width}:${height}[${current}]`)
    }
    const choppy = choppyEffect(effects)
    for (const effect of effects) {
      if (effect.type === 'choppy') continue // holds the finished picture, below
      const recipe = RECIPES[effect.type]
      if (recipe) {
        const options = { w: width, h: height, fps, duration: clip.duration, assetDir: (opts.effectAssetDir ?? '.').replace(/\/+$/, '') }
        const run = (from: string) => recipeGraph(recipe, layerCtx, from, (key) => effectParam(effect, key), options)
        current = frame?.alpha ? keepAlpha(layerCtx, current, run) : run(current)
        const cut = frame && CUTS[effect.type]?.((key) => effectParam(effect, key))
        if (cut) current = cutAlphaGraph(layerCtx, current, cut, options)
      } else if (effect.type === 'explosion') {
        // The sprite atlas, looped as a still at the project rate; one input per use (a filter
        // input can only be consumed once).
        const atlas = inputCount++
        inputs.push('-loop', '1', '-framerate', String(fps), '-i', `${(opts.effectAssetDir ?? '.').replace(/\/+$/, '')}/explosion.png`)
        const out = nextLabel('fxexp')
        for (const line of explosionSubgraph(effect, width, height, atlas, current, out, nextLabel('fxspr'))) filters.push(line)
        current = out
      } else if (effect.type === 'zoomBlur') {
        const zoom = zoomBlurSubgraph(effect, fps, clip.duration, !!frame?.alpha, current, nextLabel)
        filters.push(...zoom.lines)
        current = zoom.out
      } else if (effect.type === 'pixelStretch') {
        const stretch = pixelStretchSubgraph(effect, width, height, !!frame?.alpha, current, nextLabel)
        filters.push(...stretch.lines)
        current = stretch.out
      } else if (effect.type === 'moveTrack') {
        const index = moveTrackCount++
        if (opts.moveTracks === 'probe') {
          const [on, copy, probe] = [nextLabel('fxmt'), nextLabel('fxmc'), nextLabel('fxmp')]
          const grid = gridSize(width, height)
          filters.push(`[${current}]split[${on}][${copy}]`, `[${copy}]fps=${fps},scale=${grid.w}:${grid.h}:flags=area,format=gray[${probe}]`)
          probes.push({ label: probe })
          current = on
          continue
        }
        const gray = opts.moveTracks?.[index]
        const path = layerCtx.file(`movetrack-${index}.ass`, () => moveTrackAss(effect, width, height, fps, Math.ceil(clip.duration * fps) + 1, gray))
        const chain = `format=yuv420p,setparams=colorspace=bt709,ass=filename=${escapeFilterPath(path)}`
        const run = (from: string) => {
          const out = nextLabel('fxmt')
          filters.push(`[${from}]${chain}[${out}]`)
          return out
        }
        current = frame?.alpha ? keepAlpha(layerCtx, current, run) : run(current)
      } else if (effectNeedsSubgraph(effect)) {
        const out = nextLabel('fxmir')
        const inter = { a: nextLabel('fxa'), b: nextLabel('fxb'), flipped: nextLabel('fxf') }
        for (const line of mirrorSubgraph(effect, width, height, current, out, inter)) filters.push(line)
        current = out
      } else {
        const inline = effectToFfmpegFilters(effect, width, height, fps, clip.duration)
        if (inline.length === 0) continue
        const run = (from: string, chain: string) => {
          const out = nextLabel('fx')
          filters.push(`[${from}]${chain}[${out}]`)
          return out
        }
        if (!frame?.alpha || isGeometryEffect(effect.type)) current = run(current, inline.join(','))
        else if (effect.type === 'blur') current = run(current, blurWithAlpha(inline.join(',')))
        else current = keepAlpha(layerCtx, current, (colour) => run(colour, inline.join(',')))
      }
    }
    if (choppy) {
      const out = nextLabel('fxchop')
      const inter = { a: nextLabel('fxa'), b: nextLabel('fxb'), held: nextLabel('fxh') }
      for (const line of choppySubgraph(choppy, fps, clip.duration, current, out, inter)) filters.push(line)
      current = out
    }
    // Geometry effects (shake/Ken Burns) scale to fractional pixel sizes, which leaves a
    // non-1 SAR that breaks a downstream concat/xfade ("SAR … do not match"). Normalize SAR
    // (and fps, for safety) once at the end of the chain. No-op if the chain emitted nothing.
    if (current === label) return label
    const normalized = nextLabel('fxnorm')
    filters.push(`[${current}]setsar=1,fps=${fps}[${normalized}]`)
    return normalized
  }

  const planFiles = new Map<string, string | Uint8Array>()
  const lutDir = (opts.lutDir ?? '.').replace(/\/+$/, '')
  /** What the layer subgraphs (shared/layerGraph.ts) need from this builder. */
  const layerCtx: GraphCtx = {
    filters,
    nextLabel,
    file: (name, content) => {
      const path = `${lutDir}/${name}`
      if (!planFiles.has(path)) planFiles.set(path, content())
      return path
    },
    input: (...args) => {
      inputs.push(...args)
      return inputCount++
    }
  }
  /**
   * The clip's Filter + Adjust colour (shared/grade.ts) as a filter-chain prefix (ending in a
   * comma), applied to the clip's own pixels before it's fitted to the canvas, like the
   * preview's WebGL pass. Colour: one LUT (filter grade, then Adjust's curves / Basic / HSL /
   * imported LUT / skin protection) through `lut3d` in RGB, converting with the Rec. 709 matrix
   * both ways (swscale would otherwise assume 601). Then, in YUV, the filter's finish (unsharp /
   * gblur sized to the source, temporal noise, cos⁴ vignette) and Adjust's sharpen (3×3 luma
   * unsharp). Adjust's clarity, vignette and particles follow in adjustSubgraph.
   */
  function clipFilterChain(clip: MediaClip, asset: MediaAsset, opaque = false): string {
    const grade = clipGrade(clip.filter, clip.adjust, clip.adjust?.lut ? opts.userLuts?.[clip.adjust.lut.path] : undefined)
    if (!grade) return ''
    const alpha = !opaque && hasAlpha(clip, asset)
    const fin = grade.finish
    const srcH = Math.max(1, (asset.height || height) * (clip.crop && !isFullCrop(clip.crop) ? clip.crop.h : 1))
    const parts: string[] = []
    if (fin.glow > 0) {
      // Screen a wide blur over the picture in RGB; filterRenderer.ts's tap() does the same.
      const [a, b, bb] = [nextLabel('gla'), nextLabel('glb'), nextLabel('glbb')]
      const opacity = fin.glow.toFixed(4)
      parts.push(
        `scale=in_color_matrix=bt709:in_range=tv,format=${alpha ? 'gbrap' : 'gbrp'}`,
        `split[${a}][${b}];[${b}]${alpha ? 'premultiply=inplace=1,' : ''}gblur=sigma=${(GLOW_SIGMA * srcH).toFixed(2)}:steps=2[${bb}];[${a}][${bb}]blend=` +
          [0, 1, 2].map((i) => `c${i}_mode=screen:c${i}_opacity=${opacity}`).join(':') +
          (alpha ? ':c3_mode=normal' : ''),
        `scale=out_color_matrix=bt709:out_range=tv,format=${alpha ? 'yuva444p' : 'yuv444p'}`
      )
    }
    if (grade.color) {
      const path = `${lutDir}/${gradeLutFileName(grade.lutKey)}`
      if (!planFiles.has(path)) planFiles.set(path, lutToCube(buildLutFrom(grade.color), LUT_SIZE, 'anycut grade'))
      parts.push(
        `scale=in_color_matrix=bt709:in_range=tv,format=${alpha ? 'rgba' : 'rgb24'}`,
        `lut3d=file=${escapeFilterPath(path)}:interp=trilinear`,
        `scale=out_color_matrix=bt709:out_range=tv,format=${alpha ? 'yuva420p' : 'yuv420p'}`
      )
    }
    if (fin.sharpen > 0) parts.push(`unsharp=5:5:${(fin.sharpen * 1.6).toFixed(3)}:5:5:0`)
    if (fin.soften > 0) parts.push(`gblur=sigma=${(fin.soften * 0.004 * srcH).toFixed(2)}`)
    if (fin.halftone > 0) {
      // halftoneMask() in shared/filters.ts: the dot screen is drawn once (first frame's size),
      // compared with each frame's luma, and scales luma and chroma alike (= scaling RGB).
      const [v, l, f, luma, screen, mask] = ['htv', 'htl', 'htf', 'hty', 'hts', 'htm'].map(nextLabel)
      const [x, y] = ['X', 'Y'].map((axis) => `(${axis}+0.5)/(${HALFTONE_PITCH}*min(W,H))`)
      const show = `(${(1 - fin.halftone).toFixed(4)}+${fin.halftone.toFixed(4)}*y/255)`
      parts.push(
        `format=${alpha ? 'yuva444p' : 'yuv444p'},split=3[${v}][${l}][${f}];[${l}]extractplanes=y[${luma}];` +
          `[${f}]trim=end_frame=1,extractplanes=y,geq=lum='255*(0.5+0.25*(cos((${x}+${y})*${(Math.SQRT2 * Math.PI).toFixed(6)})+cos((${x}-${y})*${(Math.SQRT2 * Math.PI).toFixed(6)})))'[${screen}];` +
          `[${luma}][${screen}]lut2=c0='clip((((x-16)/219+y/255-1)*${HALFTONE_HARDNESS}+0.5)*255,0,255)',mergeplanes=${alpha ? '0x00000000:yuva444p' : '0x000000:yuv444p'}[${mask}];` +
          `[${v}][${mask}]lut2=c0='16+(x-16)*${show}':c1='128+(x-128)*${show}':c2='128+(x-128)*${show}'${alpha ? ':c3=x' : ''}`,
        `format=${alpha ? 'yuva420p' : 'yuv420p'}`
      )
    }
    if (fin.wash) {
      // washLight() in shared/filters.ts, drawn once at the first frame's size and screened on in RGB.
      const [v, f, w] = ['wav', 'waf', 'wag'].map(nextLabel)
      const t = '((X+0.5)/W+(Y+0.5)/H)'
      const light = (i: number) => {
        const [a, b, c] = fin.wash!.map((s) => (s[i] * 255).toFixed(3))
        return `'if(lt(${t},1),${a}+(${b}-${a})*${t},${b}+(${c}-${b})*(${t}-1))'`
      }
      parts.push(
        `scale=in_color_matrix=bt709:in_range=tv,format=${alpha ? 'gbrap' : 'gbrp'}`,
        `split[${v}][${f}];[${f}]trim=end_frame=1,geq=r=${light(0)}:g=${light(1)}:b=${light(2)}[${w}];[${v}][${w}]blend=` +
          [0, 1, 2].map((i) => `c${i}_mode=screen`).join(':') +
          (alpha ? ':c3_mode=normal' : ''),
        `scale=out_color_matrix=bt709:out_range=tv,format=${alpha ? 'yuva420p' : 'yuv420p'}`
      )
    }
    if (fin.grain > 0) parts.push(`noise=c0s=${Math.round(fin.grain * 22)}:c0f=t`)
    if (fin.vignette > 0) parts.push(`vignette=angle=${vignetteAngle(fin.vignette).toFixed(4)}`)
    if (grade.spatial && grade.spatial.sharpen > 0) parts.push(`unsharp=3:3:${grade.spatial.sharpen.toFixed(3)}:3:3:0`)
    return parts.length ? parts.join(',') + ',' : ''
  }

  /**
   * Adjust's clarity, vignette and particles on `label` (YUV, the clip's own frame), mirroring
   * filterRenderer.ts. Clarity: luma pushed away from a Gaussian blur (sigma CLARITY_SIGMA of
   * the height), the boost fading for big differences, then chroma ×claritySat. Vignette:
   * CapCut's smoothstep mask, computed once on a 256² frame, stretched to the clip and
   * multiplied in (darken) or screened (lighten) in RGB. Particles: uniform temporal luma noise.
   * Returns `label` untouched when none apply.
   */
  function adjustSubgraph(label: string, clip: MediaClip, asset: MediaAsset, opaque = false): string {
    const sp = clipGrade(undefined, clip.adjust)?.spatial
    if (!sp || (sp.clarity <= 0 && !sp.vignette && sp.particles <= 0)) return label
    const alpha = !opaque && hasAlpha(clip, asset)
    const srcH = Math.max(1, (asset.height || height) * (clip.crop && !isFullCrop(clip.crop) ? clip.crop.h : 1))
    let current = label
    if (sp.clarity > 0) {
      const [a, b, bb, out] = [nextLabel('cla'), nextLabel('clb'), nextLabel('clbb'), nextLabel('clout')]
      filters.push(`[${current}]split[${a}][${b}]`)
      filters.push(`[${b}]gblur=sigma=${(CLARITY_SIGMA * srcH).toFixed(2)}:planes=1[${bb}]`)
      filters.push(
        `[${a}][${bb}]blend=c0_expr='clip(A+${sp.clarity.toFixed(4)}*(A-B)*exp(-pow((A-B)/255,2)/${CLARITY_FALLOFF.toFixed(4)}),0,255)',hue=s=${sp.claritySat.toFixed(4)}[${out}]`
      )
      current = out
    }
    if (sp.vignette) {
      const { e0, e1, toWhite } = sp.vignette
      const rgb = alpha ? 'gbrap' : 'gbrp'
      const [v0, m0, m1, v1, out] = [nextLabel('vgv'), nextLabel('vgm'), nextLabel('vgms'), nextLabel('vgr'), nextLabel('vgout')]
      const w = `st(0,clip((hypot(2*(X+0.5)/W-1,2*(Y+0.5)/H-1)-${e0.toFixed(5)})/${(e1 - e0).toFixed(5)},0,1));ld(0)*ld(0)*(3-2*ld(0))`
      const mask = toWhite ? `255*(${w})` : `255*(1-(${w}))`
      const mode = toWhite ? 'screen' : 'multiply'
      filters.push(`[${current}]format=${rgb}[${v0}]`)
      filters.push(`color=c=black:s=256x256:r=${fps},trim=end_frame=1,format=gray,geq=lum='${mask}',format=${rgb},loop=loop=-1:size=1[${m0}]`)
      // iw/ih are the second input's size here. (rw/rh say the same, but ffmpeg 7.0 and older reject them.)
      filters.push(`[${m0}][${v0}]scale2ref=w=iw:h=ih[${m1}][${v1}]`)
      filters.push(
        `[${v1}][${m1}]blend=c0_mode=${mode}:c1_mode=${mode}:c2_mode=${mode}${alpha ? ':c3_mode=normal' : ''}:shortest=1,scale=out_color_matrix=bt709:out_range=tv,format=${alpha ? 'yuva420p' : 'yuv420p'}[${out}]`
      )
      current = out
    }
    if (sp.particles > 0) {
      const out = nextLabel('ptc')
      filters.push(`[${current}]noise=c0s=${Math.round(sp.particles * 255 * 2)}:c0f=t+u[${out}]`)
      current = out
    }
    return current
  }

  function buildBaseSegment(clip: MediaClip, asset: MediaAsset, finishFilter: string, onMain: boolean): string {
    const ref = inputFor(clip.assetId)
    const segLabel = nextLabel('vseg')
    // Colour conversion to Rec. 709 and the crop run on the trimmed frames, before fit/scale.
    // Still images decode as RGB; convert to YUV with the Rec. 709 matrix (swscale's implicit
    // conversion would use 601 and shift every colour).
    const rgbIn = asset.kind === 'image' ? 'scale=out_color_matrix=bt709:out_range=tv,format=yuva420p,' : ''
    const toFrame = rgbIn + colorConversionFilters(asset.color) + cropFilter(clip.crop)
    const pre = (toFrame + clipFilterChain(clip, asset)).replace(/,$/, '')
    /** `[input]head…, pre, (Adjust subgraph), finishFilter, tail…[out]`. */
    const sp = clipGrade(undefined, clip.adjust)?.spatial
    const needsSub = !!sp && (sp.clarity > 0 || !!sp.vignette || sp.particles > 0)
    // Green screen runs on the clip's own pixels before its colour; on the main track the mask is
    // applied here too and the result laid on black (an overlay's mask goes on after its effects).
    const maskHere = onMain ? clip.mask : undefined
    // Choppy shutter's smear averages the footage's own frames, before green screen and colour.
    const choppy = asset.kind === 'image' || clip.frozen ? undefined : choppyEffect(clip.effects)
    const smear = choppy ? choppySmearFilters(choppy, fps) : []
    // After a two-input filter, ffmpeg 7.0 and older (Windows ships 6.1) drop the last frame at the next
    // `fps`, which every finishFilter ends with. So pad, then cut to the frame count, like choppySubgraph.
    const frames = clip.frozen ? 1 : Math.max(1, Math.ceil(clip.duration * fps - 1e-3))
    const keepLastFrame = (finish: string) => `tpad=stop=2:stop_mode=clone,${finish},trim=end_frame=${frames}`
    const filterFin = clipGrade(clip.filter, undefined)?.finish
    // A filter that blends a still or blurred copy in (glow, halftone, wash) goes to the project's frame
    // rate and is padded before the blend: older ffmpeg gives frames added after it no time of their own.
    const blends = !!filterFin && (filterFin.glow > 0 || filterFin.halftone > 0 || !!filterFin.wash)
    const layered = (input: string, head: string[], tail: string[], out: string) => {
      const start = nextLabel('lysrc')
      filters.push(`[${input}]${[...head, toFrame.replace(/,$/, '')].filter(Boolean).join(',') || 'null'}[${start}]`)
      const grade = (opaque: boolean) => (label: string) => {
        const colour = clipFilterChain(clip, asset, opaque).replace(/,$/, '')
        const graded = colour ? nextLabel('lygr') : label
        if (colour) filters.push(`[${label}]${colour}[${graded}]`)
        return adjustSubgraph(graded, clip, asset, opaque)
      }
      let current = clip.chromaKey ? keyGraph(layerCtx, start, clip.chromaKey, clipFrameSize(clip, asset), hasAlpha(clip, asset), grade(true)) : grade(false)(start)
      if (maskHere) current = maskGraph(layerCtx, current, maskHere, clipFrameSize(clip, asset), hasAlpha(clip, asset) || !!clip.chromaKey)
      filters.push(`[${current}]${[...(onMain ? ['format=yuva420p', FLATTEN_ON_BLACK] : []), keepLastFrame(finishFilter), ...tail].join(',')}[${out}]`)
    }
    const chain = (input: string, trims: string[], tail: string[], out: string) => {
      const head = [...trims, ...smear, ...(blends ? [`fps=${fps}`, 'tpad=stop=2:stop_mode=clone'] : [])]
      if (clip.chromaKey || maskHere) {
        layered(input, head, tail, out)
        return
      }
      // The main track sits on black: lay a see-through picture on it, or its hidden pixels would show.
      const onBlack = onMain && hasAlpha(clip, asset) ? `format=yuva420p,${FLATTEN_ON_BLACK},${finishFilter}` : finishFilter
      const finishOn = blends ? `${onBlack},trim=end_frame=${frames}` : onBlack
      if (!needsSub) {
        filters.push(`[${input}]${[...head, pre, finishOn, ...tail].filter(Boolean).join(',')}[${out}]`)
        return
      }
      const graded = nextLabel('vgr')
      const before = [...head, pre].filter(Boolean)
      filters.push(`[${input}]${before.length ? before.join(',') : 'null'}[${graded}]`)
      const adjusted = adjustSubgraph(graded, clip, asset)
      filters.push(`[${adjusted}]${[finishOn, ...tail].filter(Boolean).join(',')}[${out}]`)
    }
    if (asset.kind === 'image') {
      chain(`${ref.index}:v`, [`trim=duration=${clip.duration}`], ['setpts=PTS-STARTPTS'], segLabel)
      return segLabel
    }

    // Frozen clips hold a single source frame (trimIn === trimOut, which would be a
    // zero-length span to clipSpeedSegments below) for the clip's authored `duration` —
    // grab one frame and hold it with `tpad`'s clone mode, no speed/reverse/curve involved.
    if (clip.frozen) {
      const held = nextLabel('vfreeze')
      chain(`${ref.index}:v`, [`trim=start=${clip.trimIn}:end=${clip.trimIn + 1 / fps}`, 'setpts=PTS-STARTPTS'], [], held)
      const holdDuration = Math.max(clip.duration - 1 / fps, 0)
      filters.push(`[${held}]tpad=stop_mode=clone:stop_duration=${holdDuration}[${segLabel}]`)
      return segLabel
    }

    const segments = clipSpeedSegments(clip)
    if (segments.length === 1 && !clip.reversed) {
      const seg = segments[0]
      const ptsExpr = seg.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${seg.speed}`
      chain(`${ref.index}:v`, [`trim=start=${seg.start}:end=${seg.end}`, `setpts=${ptsExpr}`], [], segLabel)
      return segLabel
    }

    let assembledLabel: string
    if (segments.length === 1) {
      const seg = segments[0]
      const ptsExpr = seg.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${seg.speed}`
      const pre = nextLabel('vpre')
      filters.push(`[${ref.index}:v]trim=start=${seg.start}:end=${seg.end},setpts=${ptsExpr}[${pre}]`)
      assembledLabel = pre
    } else {
      const pieceLabels = segments.map((seg) => {
        const piece = nextLabel('vspeed')
        const ptsExpr = seg.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${seg.speed}`
        filters.push(`[${ref.index}:v]trim=start=${seg.start}:end=${seg.end},setpts=${ptsExpr}[${piece}]`)
        return piece
      })
      const concatLabel = nextLabel('vconcat')
      filters.push(`${pieceLabels.map((l) => `[${l}]`).join('')}concat=n=${pieceLabels.length}:v=1:a=0[${concatLabel}]`)
      assembledLabel = concatLabel
    }

    if (clip.reversed) {
      const revLabel = nextLabel('vrev')
      filters.push(`[${assembledLabel}]reverse[${revLabel}]`)
      assembledLabel = revLabel
    }

    chain(assembledLabel, [], [], segLabel)
    return segLabel
  }

  /**
   * Composites one overlay-track clip (its 'native'-finished, already pts-shifted label) onto
   * `baseLabel`, applying its (possibly keyframed) position/scale/opacity, and returns the new
   * combined label. Mirrors what Preview.tsx's drawContain already does: fit the asset's native
   * size within the canvas preserving aspect ratio, multiply by `transform.scale`, center at
   * (transform.x*canvasW, transform.y*canvasH).
   *
   * The position+scale step, and opacity, are deliberately NOT combined into one pre-overlay
   * alpha-compositing pass — every alpha mechanism tried there (colorchannelmixer, geq) either
   * doesn't support a time-varying value at all, or (geq specifically) silently resets a
   * stream's per-frame-varying dimensions if placed before a frame-varying `scale`, breaking
   * keyframed scale (confirmed empirically: the overlay visibly stopped growing once geq sat
   * upstream of it, despite `scale`'s own eval=frame output genuinely differing in size every
   * frame when checked directly). What *is* confirmed to track a dynamically-scaled input
   * correctly, every time it was tested in isolation from geq, is `overlay` itself: its own
   * `x`/`y` expressions can reference the overlay input's live current `w`/`h` with
   * `eval=frame`. So position+scale go through a full-opacity `overlay` first; opacity (when
   * not simply 1) is applied *after*, by blending that fully-composited result back toward the
   * untouched `baseLabel` with a time-varying mix factor — both blend inputs are already
   * constant canvasW x canvasH by that point, so there's no dynamic-sizing interaction left to
   * break.
   */
  function compositeOverlayClip(baseLabel: string, nativeLabel: string, clip: MediaClip, asset: MediaAsset): string {
    const transform = clip.transform
    const hasKf = hasActiveKeyframes(transform)
    const kfs = transform.keyframes
    const { w: nativeW, h: nativeH } = overlaySize(clip, asset)
    // A turned clip was stretched before its turn (stretchedFrame); any other is stretched here.
    const stretched = stretchedFrame(clip, nativeW, nativeH)
    const { w: ownW, h: ownH } = stretched ?? { w: nativeW, h: nativeH }
    const fit = Math.min(width / nativeW, height / nativeH) / (stretched?.size ?? 1)
    // A rotated clip arrives as its bounding box (applyRotateFlip), so size that box.
    const side = diagonal(ownW, ownH) * fit
    const box = rotationExpr(clip) ? { w: side, h: side } : rotatedBox(ownW * fit, ownH * fit, normRotation(clip))
    const baseW = Math.max(Math.round(box.w), 1)
    const baseH = Math.max(Math.round(box.h), 1)
    const localT = `(t-${clip.start})`

    const scaleExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs!, 'scale'), localT) : String(transform.scale)
    const xExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs!, 'x'), localT) : String(transform.x)
    const yExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs!, 'y'), localT) : String(transform.y)

    const wide = stretched ? 1 : stretchExpr(clip, 'stretchX', localT)
    const tall = stretched ? 1 : stretchExpr(clip, 'stretchY', localT)
    let scaledLabel = nativeLabel
    const scaled = nextLabel('ovscale')
    if (hasKf) {
      filters.push(`[${scaledLabel}]scale=w='max(1,${baseW}*(${times(scaleExpr, wide)}))':h='max(1,${baseH}*(${times(scaleExpr, tall)}))':eval=frame[${scaled}]`)
    } else {
      const w = Math.max(Math.round(baseW * transform.scale * Number(wide)), 1)
      const h = Math.max(Math.round(baseH * transform.scale * Number(tall)), 1)
      filters.push(`[${scaledLabel}]scale=${w}:${h}[${scaled}]`)
    }
    scaledLabel = scaled

    const end = clip.start + clip.duration

    const blend = activeBlend(clip.blendMode)
    if (blend) {
      const opacity = hasKf ? piecewiseLinearExpr(propTrack(kfs!, 'opacity'), `(T-${clip.start})`) : transform.opacity
      return blendGraph(layerCtx, baseLabel, scaledLabel, blend, { start: clip.start, end, x: `${width}*(${xExpr})-w/2`, y: `${height}*(${yExpr})-h/2`, opacity })
    }

    if (!hasKf && transform.opacity === 1) {
      // format=auto is required, not cosmetic: verified empirically that overlay's default
      // format mode silently drops blending correctness when the main input comes from
      // `xfade`/`concat` rather than a raw decoded stream.
      const composited = nextLabel('comp')
      filters.push(
        `[${baseLabel}][${scaledLabel}]overlay=x='${width}*(${xExpr})-w/2':y='${height}*(${yExpr})-h/2':eval=frame:format=auto:` +
          `enable='between(t,${clip.start},${end})'[${composited}]`
      )
      return composited
    }

    // Opacity needs `baseLabel` a second time (as the blend's "A" input, see below) — using
    // the same label as input to two different filters silently broke ffmpeg's filtergraph
    // resolution in this build (confirmed empirically: identical graph, swap the implicit
    // reuse for an explicit `split`, and a mystifying "Invalid stream specifier" error from a
    // seemingly unrelated label disappears). `split` is the canonical, always-safe way to fan
    // a label out to multiple consumers — use it instead of relying on implicit reuse again.
    const baseA = nextLabel('base')
    const baseB = nextLabel('base')
    filters.push(`[${baseLabel}]split=2[${baseA}][${baseB}]`)

    const composited = nextLabel('comp')
    filters.push(
      `[${baseA}][${scaledLabel}]overlay=x='${width}*(${xExpr})-w/2':y='${height}*(${yExpr})-h/2':eval=frame:format=auto:` +
        `enable='between(t,${clip.start},${end})'[${composited}]`
    )
    baseLabel = baseB

    const opacityExpr = hasKf ? piecewiseLinearExpr(propTrack(kfs!, 'opacity'), `(T-${clip.start})`) : String(transform.opacity)
    const blended = nextLabel('ovblend')
    filters.push(
      `[${baseLabel}][${composited}]blend=all_expr='A*(1-(${opacityExpr}))+B*(${opacityExpr})':enable='between(t,${clip.start},${end})'[${blended}]`
    )
    return blended
  }

  /**
   * An effect layer over the picture so far: a copy of the frames it spans goes through its effects
   * as a stream of its own (so `t` starts at 0, as on a clip) and is laid back over the rest, which
   * passes through untouched.
   */
  function applyEffectLayer(baseLabel: string, clip: EffectClip): string {
    // The frames whose time falls in [start, end), as the preview shows them. The trim points sit a
    // quarter frame early so they round to those frames in any time base. After another overlay a
    // stream ends on its last frame's own time and `fps` would drop that frame, hence the padding.
    const first = Math.ceil(clip.start * fps - 1e-4)
    const last = Math.ceil(Math.min(clip.start + clip.duration, projectDuration(project)) * fps - 1e-4)
    if (last <= first || !clip.effects?.length) return baseLabel
    const [base, copy, span, back, out] = [nextLabel('elb'), nextLabel('elc'), nextLabel('els'), nextLabel('elt'), nextLabel('elo')]
    filters.push(`[${baseLabel}]split[${base}][${copy}]`)
    filters.push(`[${copy}]trim=start=${((first - 0.25) / fps).toFixed(5)}:end=${((last - 0.25) / fps).toFixed(5)},setpts=PTS-STARTPTS,fps=${fps}:eof_action=pass,tpad=stop=2:stop_mode=clone,format=yuv420p,setsar=1[${span}]`)
    const choppy = choppyEffect(clip.effects)
    const smear = choppy ? choppySmearFilters(choppy, fps) : []
    const picture = smear.length ? nextLabel('elm') : span
    if (smear.length) filters.push(`[${span}]${smear.join(',')}[${picture}]`)
    filters.push(`[${applyEffectsChain(picture, clip)}]trim=end_frame=${last - first},settb=1/${fps},setpts=N+${first}[${back}]`)
    filters.push(`[${base}][${back}]overlay=0:0:format=auto:eof_action=pass[${out}]`)
    return out
  }

  let videoOutLabel: string | null = null

  // The roll is always the project's first video track. When that one is hidden, the others are
  // still overlays at their own times (over black), not a roll.
  const primaryTrack = videoTracks.find((t) => t.id === firstVideoId)
  if (primaryTrack) {
    const clips = sortedClips<MediaClip>(primaryTrack).filter((c) => c.kind === 'media')
    if (clips.length > 0) {
      const segmentLabels: string[] = []
      const segmentDurations: number[] = []
      const segmentTransitions: (MediaClip['transitionIn'] | undefined)[] = []
      const segmentClips: (MediaClip | undefined)[] = []
      /** The cut-out shape for Popshots, placed on the canvas like the clip's first frame. */
      const popShape = (clip: MediaClip | undefined): string | undefined => {
        const path = clip && opts.popShapes?.[clip.id]
        if (!path) return undefined
        const asset: MediaAsset = { id: `pop:${path}`, path, kind: 'image', name: 'cut-out', duration: 0, hasAudio: false }
        assetById.set(asset.id, asset)
        const { id, trackId, crop, transform } = clip
        return trimmedSegmentLabel(
          { id, trackId, crop, kind: 'media', assetId: asset.id, start: 0, duration: 1, trimIn: 0, trimOut: 1, volume: 0, muted: true, speed: 1, reversed: false, frozen: false, transform: openingTransform(transform) },
          asset
        )
      }
      const black = (duration: number) => {
        const label = nextLabel('voff')
        filters.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${duration},setsar=1,format=yuv420p[${label}]`)
        return label
      }
      let rollEnd = 0
      for (const clip of clips) {
        const asset = assetById.get(clip.assetId)
        if (!asset) continue
        // With the main track magnet off the roll can have gaps: they render as black.
        if (clip.start - rollEnd > 1e-3) {
          segmentLabels.push(black(clip.start - rollEnd))
          segmentDurations.push(clip.start - rollEnd)
          segmentTransitions.push(undefined)
          segmentClips.push(undefined)
        }
        rollEnd = clip.start + clip.duration
        if (clip.disabled) {
          segmentLabels.push(black(clip.duration))
        } else {
          segmentLabels.push(trimmedSegmentLabel(clip, asset))
        }
        segmentDurations.push(clip.duration)
        segmentTransitions.push(clip.transitionIn)
        segmentClips.push(clip.disabled ? undefined : clip)
      }

      // Chain segments with xfade (crossfade) where a transitionIn is specified, otherwise
      // plain concat. xfade's `offset` is measured on the *running* chain, so we track it.
      let chainLabel = segmentLabels[0]
      let runningDuration = segmentDurations[0]

      for (let i = 1; i < segmentLabels.length; i++) {
        const transitionIn = segmentTransitions[i]
        const nextSeg = segmentLabels[i]
        const nextDuration = segmentDurations[i]
        const out = nextLabel('vchain')

        if (transitionIn && transitionIn.duration > 0) {
          const d = Math.min(transitionIn.duration, runningDuration, nextDuration)
          const offset = Math.max(runningDuration - d, 0)
          const cut = { a: chainLabel, b: nextSeg, out, width, height, fps, offset, duration: d, incomingDuration: nextDuration, nextLabel }
          if (isPlateTransition(transitionIn.type)) {
            filters.push(...plateSubgraph(transitionIn.type, { ...cut, assetDir: (opts.effectAssetDir ?? '.').replace(/\/+$/, ''), input: layerCtx.input }))
          } else if (transitionIn.type === 'popshots') {
            const mask = popShape(segmentClips[i])
            filters.push(...popshotsSubgraph({ ...cut, mask }))
          } else if (transitionIn.type === 'shutter') {
            const streaksInput = inputCount++
            inputs.push('-loop', '1', '-framerate', String(fps), '-i', `${(opts.effectAssetDir ?? '.').replace(/\/+$/, '')}/${SHUTTER_STREAKS_FILE}`)
            filters.push(...shutterSubgraph({ a: chainLabel, b: nextSeg, out, streaksInput, width, height, fps, offset, duration: d, incomingDuration: nextDuration, nextLabel }))
          } else {
            const xfadeType = transitionToXfade(transitionIn.type)
            filters.push(`[${chainLabel}][${nextSeg}]xfade=transition=${xfadeType}:duration=${d}:offset=${offset}[${out}]`)
          }
          runningDuration = runningDuration + nextDuration - d
        } else {
          filters.push(`[${chainLabel}][${nextSeg}]concat=n=2:v=1:a=0[${out}]`)
          runningDuration = runningDuration + nextDuration
        }
        chainLabel = out
      }

      videoOutLabel = chainLabel
    }
  }

  if (videoOutLabel === null) {
    const base = nextLabel('base')
    // Nothing on the roll: black for the whole project, so overlays and text aren't cut short.
    filters.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${projectDuration(project) || 1}[${base}]`)
    videoOutLabel = base
  }

  for (const track of layers) {
    if (track.id === firstVideoId) continue
    if (track.type === 'effect') {
      for (const clip of sortedClips<EffectClip>(track)) videoOutLabel = applyEffectLayer(videoOutLabel, clip)
      continue
    }
    const clips = sortedClips<MediaClip>(track).filter((c) => c.kind === 'media')
    for (const clip of clips) {
      const asset = assetById.get(clip.assetId)
      if (!asset) continue
      const native = trimmedSegmentLabel(clip, asset, 'native')
      const shifted = nextLabel('vshift')
      filters.push(`[${native}]setpts=PTS+${clip.start}/TB[${shifted}]`)
      videoOutLabel = compositeOverlayClip(videoOutLabel, shifted, clip, asset)
    }
  }

  // ---- Text overlays ----
  if (opts.textOverlay) {
    const index = inputCount++
    inputs.push('-framerate', String(opts.textOverlay.fps), '-i', opts.textOverlay.pattern)
    const out = nextLabel('txt')
    // eof_action=pass: after the last caption frame the video continues untouched.
    filters.push(`[${videoOutLabel}][${index}:v]overlay=0:0:format=auto:eof_action=pass[${out}]`)
    videoOutLabel = out
  }
  // (Without the overlay, a fallback the app itself never uses, stretched text comes out unstretched.)
  for (const track of opts.textOverlay ? [] : textTracks) {
    const clips = sortedClips(track).filter((c): c is Clip & { kind: 'text' } => c.kind === 'text')
    for (const clip of clips) {
      const out = nextLabel('txt')
      const start = clip.start
      const end = clip.start + clip.duration
      const fontColor = clip.color || 'white'
      const transform = clip.transform
      const hasKf = hasActiveKeyframes(transform)
      const kfs = transform.keyframes
      const localT = `(t-${start})`

      // Static values keep the exact unquoted format this produced before transform/keyframe
      // support existed (byte-identical filter output at the default transform); keyframed
      // values need the quoting piecewiseLinearExpr's embedded commas require.
      const fontSizeStr = hasKf
        ? `'${clip.fontSize}*(${piecewiseLinearExpr(propTrack(kfs!, 'scale'), localT)})'`
        : String(Math.round(clip.fontSize * transform.scale))
      const xStr = hasKf
        ? `'(w-text_w)*(${piecewiseLinearExpr(propTrack(kfs!, 'x'), localT)})'`
        : `(w-text_w)*${transform.x}`
      const yStr = hasKf
        ? `'(h-text_h)*(${piecewiseLinearExpr(propTrack(kfs!, 'y'), localT)})'`
        : `(h-text_h)*${transform.y}`

      const parts = [`drawtext=text='${escapeDrawtext(clip.text)}'`, `fontcolor=${fontColor}`, `fontsize=${fontSizeStr}`, `x=${xStr}`, `y=${yStr}`]
      const font = fontCatalogEntry(clip.fontFamily)
      // drawtext needs an actual font FILE. Escape the path's special chars the same way the
      // text is escaped (colons/backslashes/quotes). If the file is missing on this machine,
      // ffmpeg falls back to its built-in font rather than failing the whole render.
      if (font.fontFile) parts.push(`fontfile='${escapeDrawtext(font.fontFile)}'`)
      if (clip.stroke && clip.stroke.width > 0) {
        parts.push(`borderw=${Math.round(clip.stroke.width * transform.scale)}`, `bordercolor=${clip.stroke.color}`)
      }
      if (hasKf || transform.opacity !== 1) {
        const alphaStr = hasKf ? `'${piecewiseLinearExpr(propTrack(kfs!, 'opacity'), localT)}'` : String(transform.opacity)
        parts.push(`alpha=${alphaStr}`)
      }
      parts.push(`enable='between(t,${start},${end})'`)

      filters.push(`[${videoOutLabel}]${parts.join(':')}[${out}]`)
      videoOutLabel = out
    }
  }

  // ---- Audio: mix audio-track clips + un-muted video-clip audio ----
  const audioMixLabels: string[] = []
  const audioFiltersFrom = filters.length

  // Main-roll transitions crossfade the audio too (preview does the same): each clip's audio is
  // still placed at its own `start` — the incoming clip already overlaps the outgoing one by the
  // transition length (see repackVideoTrack) — and the overlap gets an equal-power fade (qsin)
  // out on the outgoing clip and in on the incoming one, so the sum stays level and the total
  // length matches the xfade'd video. A transition next to a deactivated clip has nothing to
  // fade against (preview plays the live clip at full volume), so it gets no fade.
  const audioFades = new Map<string, { in?: number; out?: number }>()
  if (primaryTrack) {
    const rollClips = sortedClips<MediaClip>(primaryTrack).filter((c) => c.kind === 'media')
    for (let i = 1; i < rollClips.length; i++) {
      const clip = rollClips[i]
      const prev = rollClips[i - 1]
      if (!clip.transitionIn || clip.transitionIn.duration <= 0 || clip.disabled || prev.disabled) continue
      const d = Math.min(clip.transitionIn.duration, prev.duration, clip.duration)
      if (d <= 0) continue
      audioFades.set(clip.id, { ...audioFades.get(clip.id), in: d })
      audioFades.set(prev.id, { ...audioFades.get(prev.id), out: d })
    }
  }
  /** `afade=…,` for a clip's transition fades (clip-local time, after speed/reverse), or ''. */
  function fadePrefix(clip: MediaClip): string {
    const f = audioFades.get(clip.id)
    // The clip's own fade handles (linear), then any transition crossfade (equal-power).
    const own = clipAudioFades(clip)
    const ui = Math.min(own.fadeIn, clip.duration)
    const uo = Math.min(own.fadeOut, clip.duration)
    let chain = ''
    if (ui > 0) chain += `afade=t=in:st=0:d=${ui},`
    if (uo > 0) chain += `afade=t=out:st=${Math.max(0, clip.duration - uo)}:d=${uo},`
    if (!f) return chain
    if (f.in) chain += `afade=t=in:st=0:d=${f.in}:curve=qsin,`
    if (f.out) chain += `afade=t=out:st=${Math.max(0, clip.duration - f.out)}:d=${f.out}:curve=qsin,`
    return chain
  }

  /** The clip's volume: constant, or its keyframes over clip-local time (before `adelay`), stepped
   *  every 256 samples so a ramp has no audible steps. */
  function volumeFilter(clip: MediaClip): string {
    const kfs = clip.volumeKeyframes ?? []
    if (kfs.length === 0) return `volume=${clip.volume}`
    const expr = piecewiseLinearExpr(kfs.map((k) => ({ time: k.time, value: k.volume })), 't')
    return expr.includes('t') ? `asetnsamples=n=256:p=0,volume='${expr}':eval=frame` : `volume=${expr}`
  }

  function addAudioClip(clip: MediaClip, asset: MediaAsset) {
    if (clip.disabled || !asset.hasAudio || clip.muted || isClipSilent(clip)) return
    // An overridden clip (e.g. background removed) still plays the ORIGINAL file's audio.
    const cleaned = cleanedAudioPath(clip)
    const ref = cleaned ? cleanedInputFor(cleaned) : inputFor(audioAssetFor.get(clip.assetId) ?? clip.assetId)
    const trimmed = nextLabel('atrim')
    const delayMs = Math.round(clip.start * 1000)
    const segments = clipSpeedSegments(clip)

    if (segments.length === 1 && segments[0].speed === 1 && !clip.reversed) {
      filters.push(
        `[${ref.index}:a]${muffleFilter(clip, 1)}atrim=start=${segments[0].start}:end=${segments[0].end},asetpts=PTS-STARTPTS,` +
          `${fadePrefix(clip)}${volumeFilter(clip)},adelay=${delayMs}|${delayMs}[${trimmed}]`
      )
      audioMixLabels.push(trimmed)
      return
    }

    // atempo only accepts 0.5-2.0 per instance, so each segment's speed may need chaining
    // (see atempoFactors). Segments are assembled first, then volume/adelay applied once to
    // the whole concatenated clip (those don't need to vary per segment).
    const pieceLabels = segments.map((seg) => {
      const piece = nextLabel('aspeed')
      const factors = atempoFactors(seg.speed)
      // "Change audio pitch": resample like a sped-up tape (pitch follows speed) instead of
      // atempo's pitch-preserving time-stretch.
      const tempoChain =
        seg.speed === 1
          ? ''
          : clip.changeAudioPitch
            ? `,aresample=48000,asetrate=${Math.round(48000 * seg.speed)},aresample=48000`
            : factors.length === 1 && factors[0] === 1
              ? ''
              : `,${factors.map((f) => `atempo=${f}`).join(',')}`
      filters.push(`[${ref.index}:a]${muffleFilter(clip, seg.speed)}atrim=start=${seg.start}:end=${seg.end},asetpts=PTS-STARTPTS${tempoChain}[${piece}]`)
      return piece
    })
    let concatLabel =
      pieceLabels.length > 1
        ? (() => {
            const label = nextLabel('aconcat')
            filters.push(`${pieceLabels.map((l) => `[${l}]`).join('')}concat=n=${pieceLabels.length}:v=0:a=1[${label}]`)
            return label
          })()
        : pieceLabels[0]

    // Mirrors trimmedSegmentLabel's video handling: reverse is a final flip applied to the
    // whole assembled (still-forward) clip, not per-segment.
    if (clip.reversed) {
      const revLabel = nextLabel('arev')
      filters.push(`[${concatLabel}]areverse[${revLabel}]`)
      concatLabel = revLabel
    }

    filters.push(`[${concatLabel}]${fadePrefix(clip)}${volumeFilter(clip)},adelay=${delayMs}|${delayMs}[${trimmed}]`)
    audioMixLabels.push(trimmed)
  }

  for (const track of audioTracks) {
    for (const clip of sortedClips<MediaClip>(track)) {
      if (clip.kind !== 'media') continue
      const asset = assetById.get(clip.assetId)
      if (asset) addAudioClip(clip, asset)
    }
  }
  for (const track of videoTracks) {
    if (track.muted) continue
    for (const clip of sortedClips<MediaClip>(track)) {
      if (clip.kind !== 'media') continue
      const asset = assetById.get(clip.assetId)
      if (asset) addAudioClip(clip, asset)
    }
  }

  let audioOutLabel: string | null = null
  if (audioMixLabels.length === 1) {
    audioOutLabel = audioMixLabels[0]
  } else if (audioMixLabels.length > 1) {
    const out = nextLabel('amix')
    // The mix starts at 0 and has no gaps, so time it by its samples: when another input (a mask, a
    // still) ends before the first sound arrives, amix can hand out impossible timestamps.
    filters.push(`${audioMixLabels.map((l) => `[${l}]`).join('')}amix=inputs=${audioMixLabels.length}:normalize=0,asetpts=N/SR/TB[${out}]`)
    audioOutLabel = out
  }

  return {
    inputs,
    filterComplex: filters.join(';'),
    videoOutLabel,
    audioOutLabel,
    audioFilterComplex: filters.slice(audioFiltersFrom).join(';'),
    canvas: project.canvas,
    durationSec: projectDuration(project),
    ...(probes.length ? { moveTrackProbe: { inputs, filters, probes } } : {}),
    files: [...planFiles].map(([path, content]) => ({ path, content }))
  }
}

/** `range` renders only [start, end) of the timeline (Export selected clips / compound clips).
 *  `settings` are the export dialog's choices (src/shared/exportSettings.ts). */
export function planToFfmpegArgs(
  plan: FfmpegPlan,
  outputPath: string,
  range?: { start: number; end: number },
  settings: ExportSettings = DEFAULT_EXPORT_SETTINGS
): string[] {
  const rangeArgs = range ? ['-ss', range.start.toFixed(3), '-t', Math.max(0.05, range.end - range.start).toFixed(3)] : []
  if (isAudioOnly(settings)) {
    if (!plan.audioOutLabel) throw new Error(NO_SOUND_MESSAGE)
    // Padded with silence so the file is as long as the project even when the sound ends earlier.
    const graph = `${plan.audioFilterComplex};[${plan.audioOutLabel}]apad[aoutfull]`
    const length = range ? rangeArgs : ['-t', Math.max(0.05, plan.durationSec).toFixed(3)]
    return ['-y', ...plan.inputs, '-filter_complex', graph, '-map', '[aoutfull]', '-vn', ...length, ...audioOnlyArgs(settings.format), outputPath]
  }
  const out = videoOutput(plan.canvas, settings, plan.durationSec)
  // The final RGB/YUV conversion uses the Rec. 709 matrix explicitly; swscale's default is
  // Rec. 601, which would shift colours (most visibly in text and RGBA overlays).
  const filterComplex = `${plan.filterComplex};[${plan.videoOutLabel}]scale=in_color_matrix=bt709:in_range=tv:out_color_matrix=bt709:out_range=tv,format=yuv420p${out.filter}[vout709]`
  const args: string[] = ['-y', ...plan.inputs, '-filter_complex', filterComplex]
  args.push('-map', '[vout709]')
  if (plan.audioOutLabel) {
    args.push('-map', `[${plan.audioOutLabel}]`)
  }
  args.push(...rangeArgs)
  args.push(...out.sizeArgs, ...out.codecArgs, '-pix_fmt', 'yuv420p', ...REC709_OUTPUT_ARGS)
  if (plan.audioOutLabel) {
    args.push('-c:a', 'aac')
  } else {
    args.push('-an')
  }
  args.push(outputPath)
  return args
}
