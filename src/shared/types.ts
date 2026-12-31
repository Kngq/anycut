import type { TextAnimations } from './textAnimations'
import type { TextTracking } from './tracking'
export type MediaKind = 'video' | 'audio' | 'image'

export interface ThumbnailCover {
  /** Absolute path to a thumbnail sprite: FRAMES distinct frames sampled across the source and
   *  laid out left-to-right in one image (or the image file itself for image assets, frames=1).
   *  Generated locally with ffmpeg. The renderer tiles/slices these across a timeline clip. */
  path: string
  /** Number of distinct frames in the sprite (1 for images). */
  frames: number
  /** Pixel width and height of one frame within the sprite. */
  frameWidth: number
  frameHeight: number
}

export interface Waveform {
  /** Normalized peak magnitudes in 0..1, evenly spaced across the source duration. */
  peaks: number[]
}

export interface MediaAsset {
  id: string
  path: string
  kind: MediaKind
  name: string
  duration: number // seconds, source duration (0 for images)
  width?: number
  height?: number
  hasAudio: boolean
  /** A browser-playable transcode of `path`, used only for live preview when the source codec
   *  (e.g. ProRes) can't be decoded by Chromium's <video>/<audio> even though ffmpeg can.
   *  Export always reads `path` directly, never this. */
  previewPath?: string
  /** Cover image for the timeline clip — the video's first frame, or the image itself for image
   *  assets. Absent for audio or if generation failed; the clip then falls back to a flat color. */
  cover?: ThumbnailCover
  /** Normalized audio peaks for the timeline waveform (sources with audio only). */
  waveform?: Waveform
  /** Colour metadata from the probe (ffprobe names, e.g. primaries 'bt2020', transfer
   *  'arib-std-b67' = HLG, 'smpte2084' = PQ, matrix 'bt709'). Absent = untagged / not probed,
   *  treated as Rec. 709. Drives conversion to the project's colour space on export. */
  color?: { primaries?: string; transfer?: string; matrix?: string; range?: string }
}

/**
 * Transition between two adjacent primary-track clips. CapCut treats every transition as an
 * overlap of the outgoing and incoming clip over a normalized 0..1 progress (catalog type 19,
 * `sdk_extra.transition = {isOverlap:true}`) — see docs/capcut-effects-reimplementation.md.
 * anycut models that overlap the same way the original crossfade did (pull the incoming clip's
 * start back by the transition duration, mirrored in both preview and the ffmpeg `xfade`
 * offset math). Each type here maps to an ffmpeg `xfade=transition=<name>` on export and to a
 * best-effort Canvas-2D approximation in the live preview.
 *
 * `crossfade`/`dipToBlack` are kept as-is for backward compatibility with existing `.fcproj`
 * files (crossfade === fade, dipToBlack === fadeblack).
 */
export type TransitionType =
  | 'crossfade' // plain cross dissolve (ffmpeg xfade=fade)
  | 'dipToBlack' // fade through black (xfade=fadeblack)
  | 'dipToWhite' // fade through white (xfade=fadewhite)
  | 'dissolve' // grainy pixel dissolve (xfade=dissolve)
  | 'slideLeft' // push: new clip enters from the right, old exits left (xfade=slideleft)
  | 'slideRight'
  | 'slideUp'
  | 'slideDown'
  | 'wipeLeft' // hard wipe boundary sweeping across (xfade=wipeleft)
  | 'wipeRight'
  | 'wipeUp'
  | 'wipeDown'
  | 'zoomIn' // CapCut "Zoom" transition, approximated (xfade=zoomin)
  | 'circleOpen' // iris (xfade=circleopen)
  | 'circleClose'
  | 'popshots' // the incoming clip's subject pops out in camera flashes (shared/popshots.ts)
  | 'filmFlare' // drawn film plates over the cut (shared/plateTransitions.ts)
  | 'filmErase'
  | 'paperBall' // a crumpled paper ball tears open onto the incoming clip (same file)
  | 'shutter' // slow-shutter smear burst with zoom blur (own filtergraph, see shared/shutter.ts)

export interface Transition {
  type: TransitionType
  duration: number // seconds, overlaps the end of the previous clip with the start of this clip
}

/** Ordered catalog of selectable transition types with human-readable labels, for the
 *  Inspector's dropdown. Order roughly follows docs/capcut-effects-reimplementation.md. */
export const TRANSITION_CATALOG: { type: TransitionType; label: string }[] = [
  { type: 'crossfade', label: 'Cross dissolve' },
  { type: 'dipToBlack', label: 'Fade to black' },
  { type: 'dipToWhite', label: 'Fade to white' },
  { type: 'dissolve', label: 'Dissolve (grainy)' },
  { type: 'slideLeft', label: 'Slide left' },
  { type: 'slideRight', label: 'Slide right' },
  { type: 'slideUp', label: 'Slide up' },
  { type: 'slideDown', label: 'Slide down' },
  { type: 'wipeLeft', label: 'Wipe left' },
  { type: 'wipeRight', label: 'Wipe right' },
  { type: 'wipeUp', label: 'Wipe up' },
  { type: 'wipeDown', label: 'Wipe down' },
  { type: 'zoomIn', label: 'Zoom' },
  { type: 'circleOpen', label: 'Circle open' },
  { type: 'circleClose', label: 'Circle close' },
  { type: 'shutter', label: 'Shutter' },
  { type: 'popshots', label: 'Popshots' },
  { type: 'filmFlare', label: 'Film flare' },
  { type: 'paperBall', label: 'Paper ball' },
  { type: 'filmErase', label: 'Film erase' }
]

/** Selectable text fonts. `family` is the CSS/canvas font-family used in the live preview;
 *  `fontFile` is an absolute font path ffmpeg's drawtext uses on export (macOS system fonts,
 *  which are present on every Mac). Keeping both in one catalog means preview and export agree.
 *  The default (first entry) matches the previous hardcoded sans-serif look. */
export interface FontCatalogEntry {
  /** Stable key stored on the clip (TextClip.fontFamily). */
  id: string
  label: string
  /** CSS font-family stack for the preview canvas. */
  family: string
  /** Absolute font file for ffmpeg drawtext on export (best-effort; macOS paths). Empty for
   *  fonts bundled with the app: text is baked into an overlay on export, so this is only the
   *  drawtext fallback. */
  fontFile: string
  /** CSS font-stretch for the canvas (wide display cuts). */
  stretch?: string
}

export const FONT_CATALOG: FontCatalogEntry[] = [
  { id: 'sans', label: 'Sans (Helvetica)', family: 'Helvetica, Arial, sans-serif', fontFile: '/System/Library/Fonts/Helvetica.ttc' },
  { id: 'arial', label: 'Arial', family: 'Arial, Helvetica, sans-serif', fontFile: '/Library/Fonts/Arial.ttf' },
  { id: 'avenir', label: 'Avenir Next', family: '"Avenir Next", Avenir, sans-serif', fontFile: '/System/Library/Fonts/Avenir Next.ttc' },
  { id: 'georgia', label: 'Georgia (serif)', family: 'Georgia, "Times New Roman", serif', fontFile: '/System/Library/Fonts/Supplemental/Georgia.ttf' },
  { id: 'times', label: 'Times New Roman', family: '"Times New Roman", Times, serif', fontFile: '/System/Library/Fonts/Supplemental/Times New Roman.ttf' },
  { id: 'courier', label: 'Courier (mono)', family: '"Courier New", Courier, monospace', fontFile: '/System/Library/Fonts/Supplemental/Courier New.ttf' },
  { id: 'menlo', label: 'Menlo (mono)', family: 'Menlo, Monaco, monospace', fontFile: '/System/Library/Fonts/Menlo.ttc' },
  { id: 'impact', label: 'Impact', family: 'Impact, "Arial Black", sans-serif', fontFile: '/System/Library/Fonts/Supplemental/Impact.ttf' },
  { id: 'markerfelt', label: 'Marker Felt', family: '"Marker Felt", fantasy', fontFile: '/System/Library/Fonts/Supplemental/MarkerFelt.ttc' },
  { id: 'chalkboard', label: 'Chalkboard', family: '"Chalkboard SE", "Comic Sans MS", cursive', fontFile: '/System/Library/Fonts/Supplemental/Chalkboard.ttc' },
  // Bundled with the app (src/renderer/assets/fonts, SIL OFL / Apache). Open stand-ins for the
  // display fonts CapCut's trending caption templates use.
  { id: 'tiktoksans', label: 'TikTok Sans', family: '"TikTok Sans", sans-serif', fontFile: '' },
  { id: 'montserrat', label: 'Montserrat', family: 'Montserrat, sans-serif', fontFile: '' },
  { id: 'archivo-wide', label: 'Archivo Expanded', family: 'Archivo, sans-serif', fontFile: '', stretch: '125%' },
  { id: 'archivo', label: 'Archivo', family: 'Archivo, sans-serif', fontFile: '' },
  { id: 'anton', label: 'Anton', family: 'Anton, sans-serif', fontFile: '' },
  { id: 'luckiest', label: 'Luckiest Guy', family: '"Luckiest Guy", fantasy', fontFile: '' },
  { id: 'fredoka', label: 'Fredoka', family: 'Fredoka, sans-serif', fontFile: '' },
  { id: 'rubik', label: 'Rubik', family: 'Rubik, sans-serif', fontFile: '' }
]

export function fontCatalogEntry(id: string | undefined): FontCatalogEntry {
  return FONT_CATALOG.find((f) => f.id === id) ?? FONT_CATALOG[0]
}

/** Output canvas aspect-ratio presets. Width/height are the export resolution; the preview
 *  canvas and ffmpeg both read project.canvas, so switching here changes both. */
export interface AspectPreset {
  id: string
  label: string
  width: number
  height: number
}

export const ASPECT_PRESETS: AspectPreset[] = [
  { id: 'portrait', label: '9:16 Portrait', width: 1080, height: 1920 },
  { id: 'landscape', label: '16:9 Landscape', width: 1920, height: 1080 },
  { id: 'square', label: '1:1 Square', width: 1080, height: 1080 },
  { id: 'classic', label: '4:3 Classic', width: 1440, height: 1080 },
  { id: 'cinema', label: '21:9 Cinema', width: 2560, height: 1080 }
]

/** Finds the preset matching a canvas's exact resolution, or null for a custom size. */
export function aspectPresetFor(width: number, height: number): AspectPreset | null {
  return ASPECT_PRESETS.find((p) => p.width === width && p.height === height) ?? null
}

export interface TransformKeyframe {
  time: number // clip-local timeline seconds, 0..effective clip duration
  x: number
  y: number
  scale: number
  opacity: number
  /** Degrees clockwise. Absent = the transform's static `rotation`. */
  rotation?: number
  /** Width and height multipliers on top of `scale`. Absent = the transform's static ones. */
  stretchX?: number
  stretchY?: number
  /** How the value travels from this keyframe to the next one. Absent = 'linear'. */
  easing?: KeyframeEasing
}

export type KeyframeEasing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' | 'hold'

/** Position/scale/opacity/rotation for a clip. Static unless `keyframes` has points, in which case
 *  the static x/y/scale/opacity (and `rotation`, once a keyframe carries one) are ignored and
 *  interpolateTransform() drives the value instead; a single keyframe holds its value throughout.
 *  Keyframe times may lie outside the clip (left there by a trim or split): the motion between
 *  them still plays, exactly as before the cut. `flipH` (horizontal mirror) is always static.
 *  `stretchX` / `stretchY` widen or heighten the clip in its own frame (before it's rotated) and follow
 *  keyframes the way `rotation` does; `scale` stays the size of the whole.
 *  `rotation`, `flipH` and the stretch are optional so pre-existing `.fcproj` files round-trip without them. */
export interface ClipTransform {
  x: number // 0-1, relative to canvas width, anchor center
  y: number // 0-1, relative to canvas height, anchor center
  scale: number // 1 = 100%
  stretchX?: number // width multiplier, default 1
  stretchY?: number // height multiplier, default 1
  opacity: number // 0-1
  rotation?: number // degrees clockwise, default 0
  flipH?: boolean // horizontal mirror, default false
  keyframes?: TransformKeyframe[]
}

export function defaultTransform(): ClipTransform {
  return { x: 0.5, y: 0.5, scale: 1, opacity: 1, rotation: 0, flipH: false }
}

type Stretch = Pick<ClipTransform, 'stretchX' | 'stretchY'>
const hasStretch = (v: Stretch) => v.stretchX !== undefined || v.stretchY !== undefined
/** Width and height multipliers of transform values, 1 when they have none. */
export const stretchOf = (v: Stretch): { sx: number; sy: number } => ({ sx: v.stretchX ?? 1, sy: v.stretchY ?? 1 })

/** How far along (0..1) a keyframe span's value is at time fraction `p`. ffmpegGraph.ts's
 *  piecewiseLinearExpr writes the same curves as ffmpeg expressions; keep the two in step. */
export function easeProgress(easing: KeyframeEasing | undefined, p: number): number {
  switch (easing) {
    case 'easeIn':
      return p * p
    case 'easeOut':
      return p * (2 - p)
    case 'easeInOut':
      return p * p * (3 - 2 * p)
    case 'hold':
      return p >= 1 ? 1 : 0
    default:
      return p
  }
}

/** A transform's value at a clip-local time: the static values without keyframes, else the
 *  (eased) keyframe track. `rotation` is only returned when a keyframe carries one; otherwise the
 *  transform's static rotation applies. The stretch is only returned when the clip has one (stretchOf). */
export function interpolateTransform(
  transform: ClipTransform,
  localT: number
): { x: number; y: number; scale: number; opacity: number; rotation?: number; stretchX?: number; stretchY?: number } {
  const kfs = transform.keyframes
  const still = hasStretch(transform) ? { stretchX: transform.stretchX ?? 1, stretchY: transform.stretchY ?? 1 } : null
  if (!kfs || kfs.length === 0) return { x: transform.x, y: transform.y, scale: transform.scale, opacity: transform.opacity, ...still }
  const turns = kfs.some((k) => k.rotation !== undefined)
  const rot = (k: TransformKeyframe) => k.rotation ?? transform.rotation ?? 0
  const stretches = still !== null || kfs.some(hasStretch)
  const wide = (k: TransformKeyframe) => k.stretchX ?? transform.stretchX ?? 1
  const tall = (k: TransformKeyframe) => k.stretchY ?? transform.stretchY ?? 1
  const pick = (k: TransformKeyframe) => ({
    x: k.x, y: k.y, scale: k.scale, opacity: k.opacity,
    ...(turns ? { rotation: rot(k) } : {}),
    ...(stretches ? { stretchX: wide(k), stretchY: tall(k) } : {})
  })
  const sorted = [...kfs].sort((a, b) => a.time - b.time)
  if (localT <= sorted[0].time) return pick(sorted[0])
  const last = sorted[sorted.length - 1]
  if (localT >= last.time) return pick(last)
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (localT >= a.time && localT <= b.time) {
      // A hold jumps on the next keyframe; float noise in the playhead mustn't delay it a frame.
      if (a.easing === 'hold') return pick(localT >= b.time - HOLD_SLACK ? b : a)
      const p = easeProgress(a.easing, b.time === a.time ? 0 : (localT - a.time) / (b.time - a.time))
      return {
        x: a.x + (b.x - a.x) * p,
        y: a.y + (b.y - a.y) * p,
        scale: a.scale + (b.scale - a.scale) * p,
        opacity: a.opacity + (b.opacity - a.opacity) * p,
        ...(turns ? { rotation: rot(a) + (rot(b) - rot(a)) * p } : {}),
        ...(stretches ? { stretchX: wide(a) + (wide(b) - wide(a)) * p, stretchY: tall(a) + (tall(b) - tall(a)) * p } : {})
      }
    }
  }
  return pick(last)
}

/** A 'hold' span ends this many seconds early, so a frame at the next keyframe's time shows it. */
export const HOLD_SLACK = 1e-4

/* ────────────────────────────────────────────────────────────────────────────
 * Clip effects
 *
 * A single-clip, per-frame visual effect, applied in the preview (Canvas 2D) and on export
 * (an ffmpeg filter chain) — see docs/capcut-effects-reimplementation.md "Effects (applied to
 * a single clip)". CapCut's effects are AE-style layer stacks driven by cubic-bezier curves;
 * anycut reimplements the cheap ones that have faithful Canvas-2D + ffmpeg equivalents.
 *
 * Each effect is `{ type, params }` where `params` is a flat bag of numbers in documented
 * ranges (mostly 0..1, matching CapCut's `effects_adjust_*`). The authoritative default params,
 * ranges and labels live in EFFECT_CATALOG so the data model, the Inspector UI, the preview and
 * the exporter all agree. The actual rendering math lives in shared/effects.ts (pure functions)
 * so it stays unit-testable and shared between preview and export.
 * ──────────────────────────────────────────────────────────────────────────── */

export type ClipEffectType =
  | 'kenBurns' // slow zoom/pan (CapCut "Zoom"/Ken Burns), effect #1
  | 'shake' // seeded camera shake (LumiSShake), effect #2
  | 'blur' // gaussian blur, effect #5
  | 'vignette' // darkened edges, effect #8
  | 'grain' // old-film grain + optional desaturation, effect #9
  | 'blackWhite' // desaturate to B&W
  | 'flash' // exposure strobe/flash, effect #4
  | 'mirror' // horizontal mirror fold, effect #12 (simple mirror)
  | 'explosion' // fireball burst overlay (CapCut "Explosion"), see shared/effects.ts
  | 'zoomBlur' // streaks out from the centre, strongest halfway through, see shared/zoomBlur.ts
  | 'pixelStretch' // one row or column of pixels pulled out into streaks, see shared/pixelStretch.ts
  | 'moveTrack' // boxes on whatever moves, see shared/moveTrack.ts
  | 'choppy' // sticks on frames at uneven moments, with a slow-shutter smear, see shared/choppy.ts
  | 'godRays' // these are written once for preview and export, see shared/fx
  | 'glow2'
  | 'goldenMagic'
  | 'luminance'
  | 'oldFootage'
  | 'radialBlur'
  | 'skeletonPull' // not in the catalog: comes with the animation of that name (shared/animations.ts)

export interface ClipEffect {
  /** Stable id so the Inspector can key/patch/remove a specific instance. */
  id: string
  type: ClipEffectType
  /** Flat numeric parameter bag; valid keys per type are documented in EFFECT_CATALOG. */
  params: Record<string, number>
  /** Switched off in the Inspector's list: stays there with its settings, but isn't rendered. */
  disabled?: boolean
}

export interface EffectParamSpec {
  key: string
  label: string
  min: number
  max: number
  step: number
  default: number
  /** A random seed: shown as a Shuffle button instead of a slider, and different on every clip. */
  shuffle?: boolean
  /** Picked with a row of buttons instead of a slider: the labels of the values min, min + 1, … */
  options?: string[]
}

export interface EffectCatalogEntry {
  type: ClipEffectType
  label: string
  params: EffectParamSpec[]
}

/** Authoritative metadata for every effect: label + its tunable params (ranges/defaults).
 *  Parameter semantics (how each maps to a Canvas-2D op and an ffmpeg filter) are implemented
 *  in shared/effects.ts. Ranges follow CapCut's 0..1 `effects_adjust_*` convention where it
 *  makes sense. */
export const EFFECT_CATALOG: EffectCatalogEntry[] = [
  {
    type: 'kenBurns',
    label: 'Zoom (Ken Burns)',
    params: [
      { key: 'intensity', label: 'Zoom amount', min: 0, max: 1, step: 0.01, default: 0.2 },
      // direction: 0 = zoom in, 1 = zoom out (treated as a toggle, kept numeric for a uniform param bag)
      { key: 'direction', label: 'Out (0=in,1=out)', min: 0, max: 1, step: 1, default: 0 }
    ]
  },
  {
    type: 'shake',
    label: 'Camera shake',
    params: [
      { key: 'intensity', label: 'Intensity', min: 0, max: 1, step: 0.01, default: 0.4 },
      { key: 'speed', label: 'Speed', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'seed', label: 'Seed', min: 0, max: 99, step: 1, default: 7 }
    ]
  },
  {
    type: 'blur',
    label: 'Blur (gaussian)',
    params: [{ key: 'intensity', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.3 }]
  },
  {
    type: 'vignette',
    label: 'Vignette',
    params: [{ key: 'intensity', label: 'Strength', min: 0, max: 1, step: 0.01, default: 0.5 }]
  },
  {
    type: 'grain',
    label: 'Old film / grain',
    params: [
      { key: 'intensity', label: 'Grain', min: 0, max: 1, step: 0.01, default: 0.3 },
      { key: 'desaturate', label: 'Desaturate', min: 0, max: 1, step: 0.01, default: 0.4 }
    ]
  },
  {
    type: 'blackWhite',
    label: 'Black & white',
    params: [{ key: 'intensity', label: 'Amount', min: 0, max: 1, step: 0.01, default: 1 }]
  },
  {
    type: 'flash',
    label: 'Flash / strobe',
    params: [
      { key: 'intensity', label: 'Strength', min: 0, max: 1, step: 0.01, default: 0.6 },
      { key: 'speed', label: 'Rate (Hz)', min: 0.5, max: 12, step: 0.5, default: 4 }
    ]
  },
  {
    type: 'mirror',
    label: 'Mirror',
    params: [
      // 0 = mirror left half onto right, 1 = mirror right half onto left
      { key: 'side', label: 'Side (0=L,1=R)', min: 0, max: 1, step: 1, default: 0 }
    ]
  },
  {
    type: 'explosion',
    label: 'Explosion',
    params: [
      // CapCut's sliders: Speed 0..1 (default 0.33) → 0.5×..2× playback; Opacity.
      { key: 'speed', label: 'Speed', min: 0, max: 1, step: 0.01, default: 0.33 },
      { key: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, default: 1 }
    ]
  },
  {
    type: 'zoomBlur',
    label: 'Zoom blur',
    params: [{ key: 'intensity', label: 'Strength', min: 0, max: 1, step: 0.01, default: 0.5 }]
  },
  {
    type: 'pixelStretch',
    label: 'Pixel stretch',
    params: [
      // Which way the streaks run: 0 = right, 1 = down, 2 = left, 3 = up.
      { key: 'direction', label: 'Direction', min: 0, max: 3, step: 1, default: 0, options: ['→', '↓', '←', '↑'] },
      // Where the streaks start, from the left (or top) edge.
      { key: 'position', label: 'Start', min: 0, max: 1, step: 0.01, default: 0.6 }
    ]
  },
  {
    type: 'moveTrack',
    label: 'Move Track',
    params: [
      { key: 'speed', label: 'Speed', min: 0, max: 1, step: 0.01, default: 0.55 },
      { key: 'count', label: 'Number of boxes', min: 0, max: 1, step: 0.01, default: 0.7 },
      { key: 'size', label: 'Box size', min: 0, max: 1, step: 0.01, default: 0.3 },
      // Goes round the colour wheel; the right end is white.
      { key: 'color', label: 'Box color', min: 0, max: 1, step: 0.01, default: 0.98 },
      { key: 'opacity', label: 'Box opacity', min: 0, max: 1, step: 0.01, default: 1 }
    ]
  },
  {
    type: 'choppy',
    label: 'Stop motion (choppy)',
    params: [
      { key: 'hold', label: 'Choppiness', min: 0, max: 1, step: 0.01, default: 0.4 },
      { key: 'random', label: 'Randomness', min: 0, max: 1, step: 0.01, default: 0.8 },
      { key: 'smear', label: 'Smear', min: 0, max: 1, step: 0.01, default: 0.3 },
      { key: 'seed', label: 'Rhythm', min: 0, max: 9999, step: 1, default: 7, shuffle: true }
    ]
  },
  {
    type: 'godRays',
    label: 'God rays',
    params: [
      { key: 'brightness', label: 'Brightness', min: 0, max: 1, step: 0.01, default: 0.75 },
      { key: 'range', label: 'Range', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'length', label: 'Ray length', min: 0, max: 1, step: 0.01, default: 0.55 },
      { key: 'x', label: 'Light left / right', min: 0, max: 1, step: 0.01, default: 0.9 },
      { key: 'y', label: 'Light up / down', min: 0, max: 1, step: 0.01, default: 0.08 },
      { key: 'dust', label: 'Dust', min: 0, max: 1, step: 0.01, default: 0.8 },
      { key: 'dustSize', label: 'Dust size', min: 0, max: 1, step: 0.01, default: 1 },
      { key: 'filter', label: 'Filter', min: 0, max: 1, step: 0.01, default: 0.4 },
      { key: 'blur', label: 'Soft edges', min: 0, max: 1, step: 0.01, default: 0.4 }
    ]
  },
  {
    type: 'glow2',
    label: 'Glow 2',
    params: [
      { key: 'brightness', label: 'Brightness', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'size', label: 'Size', min: 0, max: 1, step: 0.01, default: 0.5 }
    ]
  },
  {
    type: 'goldenMagic',
    label: 'Golden Magic',
    params: [
      { key: 'speed', label: 'Speed', min: 0, max: 1, step: 0.01, default: 0.33 },
      { key: 'brightness', label: 'Brightness', min: 0, max: 1, step: 0.01, default: 1 }
    ]
  },
  {
    type: 'luminance',
    label: 'Luminance',
    params: [
      { key: 'intensity', label: 'Intensity', min: 0, max: 1, step: 0.01, default: 1 },
      { key: 'length', label: 'Streak length', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'angle', label: 'Angle', min: 0, max: 180, step: 1, default: 35 },
      { key: 'filter', label: 'Filter', min: 0, max: 1, step: 0.01, default: 1 }
    ]
  },
  {
    type: 'oldFootage',
    label: 'Old Footage',
    params: [
      { key: 'speed', label: 'Speed', min: 0, max: 1, step: 0.01, default: 0.33 },
      { key: 'filter', label: 'Black & white', min: 0, max: 1, step: 0.01, default: 0.8 },
      { key: 'grain', label: 'Grain', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'trails', label: 'Light trails', min: 0, max: 1, step: 0.01, default: 0.8 },
      { key: 'blur', label: 'Smear', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'glow', label: 'Glow', min: 0, max: 1, step: 0.01, default: 0.4 }
    ]
  },
  {
    type: 'radialBlur',
    label: 'Radial blur',
    params: [
      { key: 'style', label: 'Style', min: 0, max: 1, step: 1, default: 0, options: ['Spin', 'Zoom'] },
      { key: 'intensity', label: 'Intensity', min: 0, max: 1, step: 0.01, default: 0.6 },
      { key: 'clear', label: 'Sharp middle', min: 0, max: 1, step: 0.01, default: 0.35 },
      { key: 'x', label: 'Center left / right', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'y', label: 'Center up / down', min: 0, max: 1, step: 0.01, default: 0.5 },
      { key: 'glow', label: 'Glow', min: 0, max: 1, step: 0.01, default: 0.15 }
    ]
  }
]

/** Looks up an effect's catalog entry by type. */
export function effectCatalogEntry(type: ClipEffectType): EffectCatalogEntry | undefined {
  return EFFECT_CATALOG.find((e) => e.type === type)
}

/** Builds a fresh effect instance with the catalog's default params. `id` is caller-supplied
 *  (uuid in the store; a fixed value in tests) so this stays pure/deterministic. */
export function createEffect(type: ClipEffectType, id: string): ClipEffect {
  const entry = effectCatalogEntry(type)
  const params: Record<string, number> = {}
  if (entry) for (const p of entry.params) params[p.key] = p.default
  return { id, type, params }
}

/** The effects of a clip that are switched on. Everything that draws or exports them goes through this. */
export function activeEffects(clip: { effects?: ClipEffect[]; effectsDisabled?: boolean }): ClipEffect[] | undefined {
  if (clip.effectsDisabled) return undefined
  if (!clip.effects?.some((e) => e.disabled)) return clip.effects
  const on = clip.effects.filter((e) => !e.disabled)
  return on.length > 0 ? on : undefined
}

/** Reads an effect param with a catalog default fallback, so rendering code never has to
 *  guard against a missing/partial param bag. */
export function effectParam(effect: ClipEffect, key: string): number {
  const v = effect.params[key]
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const entry = effectCatalogEntry(effect.type)
  return entry?.params.find((p) => p.key === key)?.default ?? 0
}

/**
 * Seeded camera-shake waveform, ported from CapCut's `LumiSShake`
 * (docs/capcut-effects-reimplementation.md transition #10 / effect #2): a base sine plus a
 * "random" wave that sums three sines at frequency ratios 2/3/5 with weights 0.5/0.32/0.18,
 * each phase-shifted by a function of the seed. Deterministic and cheap — no noise texture —
 * so the preview and the export produce the exact same displacement for a given (seed, t).
 *
 * Returns a normalized offset in roughly [-1, 1] for one axis; callers scale it by an
 * amplitude in pixels. `phase` separates the x and y axes (CapCut uses per-channel phases).
 *
 * @param t       time in seconds
 * @param seed    integer seed (stable across preview/export)
 * @param freq    base frequency in Hz
 * @param phase   phase offset (use 0 for x, ~1.7 for y to decorrelate the axes)
 */
export function shakeWave(t: number, seed: number, freq: number, phase: number): number {
  const s = seed % 97
  const base = Math.sin(Math.PI * 2 * t * freq + phase)
  const r1 = Math.sin(Math.PI * 2 * t * freq * 2 + phase + (s % 7))
  const r2 = Math.sin(Math.PI * 2 * t * freq * 3 + phase + (s % 11))
  const r3 = Math.sin(Math.PI * 2 * t * freq * 5 + phase + (s % 13))
  const random = r1 * 0.5 + r2 * 0.32 + r3 * 0.18
  // 60/40 blend of the base sine and the summed-sine "random" wave, kept within [-1,1].
  return base * 0.6 + random * 0.4
}

interface ClipBase {
  id: string
  trackId: string
  start: number // position on the timeline, seconds
  duration: number // visible length on the timeline, seconds
  /** Transition into this clip from the previous clip on the same track. */
  transitionIn?: Transition
  transform: ClipTransform
  /** Per-clip visual effects, applied in order (preview + export). Optional/absent means none;
   *  omitted entirely from serialized projects when empty, so old `.fcproj` files round-trip. */
  effects?: ClipEffect[]
  /** All of the clip's effects switched off at once; each keeps its own switch for when they return. */
  effectsDisabled?: boolean
  /** "Deactivate clip": kept on the timeline (dimmed) but skipped by preview and export. A
   *  deactivated main-track clip leaves black in its slot so later clips keep their timing. */
  disabled?: boolean
  /** Clips sharing a groupId are selected, copied, cut, deleted and deactivated together. */
  groupId?: string
}

/** A crop window as fractions of the source frame (0..1), applied before fit/scale. */
export interface ClipCrop {
  x: number
  y: number
  w: number
  h: number
}

/** True when a crop is absent or covers the whole frame (nothing to do). */
export function isFullCrop(crop: ClipCrop | undefined): boolean {
  return !crop || (crop.x <= 1e-4 && crop.y <= 1e-4 && crop.w >= 1 - 1e-4 && crop.h >= 1 - 1e-4)
}

/** A speed value that takes effect at a given SOURCE-relative time (within [trimIn, trimOut]).
 *  With >=2 points, this overrides the clip's flat `speed` and the clip becomes a piecewise-
 *  constant speed curve: each consecutive pair of keyframes defines one constant-speed segment
 *  (the earlier keyframe's speed holds until the next keyframe's source time). */
export interface SpeedKeyframe {
  time: number
  speed: number
}

/** A user-facing speed-curve control point (Speed > Curve graph). `x` is the position within
 *  the clip's trimmed source range (0 = trimIn, 1 = trimOut). These are only the editor's
 *  handles: playback/export always read `speedKeyframes`, which the store samples from the
 *  smooth curve through these points (see src/shared/speedCurve.ts). */
export interface SpeedCurvePoint {
  x: number
  speed: number
}

/** Video > Motion blur settings (CapCut's Blur / Blend / Direction / Times). */
export interface MotionBlurSettings {
  /** Shutter length, 0..100 (100 = streak across one whole frame interval). */
  blur: number
  /** 0..100: how much of the sharp frame is mixed back over the streaks (100 = half and half). */
  blend: number
  direction: 'both' | 'forward' | 'backward'
  /** The blur pass applied 1/2/4/6 times (each pass widens and softens the streak). */
  times: 1 | 2 | 4 | 6
}

/** Stabilize strength: least cropping, balanced, or steadiest picture. */
export type StabilizeLevel = 'minimumCut' | 'recommended' | 'mostStable'

/** A baked stand-in for a media clip's source file (see MediaClip.sourceOverride). */
export interface SourceOverride {
  path: string
  /** Browser-playable copy of `path` for the live preview (e.g. VP9+alpha WebM, since Chromium
   *  can't decode ProRes 4444). Export always uses `path`. */
  previewPath?: string
  /** What produced it, for the UI ("Background removed"). */
  kind: 'backgroundRemoved' | 'motionBlur' | 'stabilized'
  /** Whether the override file carries an alpha channel (ProRes 4444 / WebM). */
  hasAlpha: boolean
  /** kind 'motionBlur': the settings it was baked with, plus the override it was baked ON TOP of
   *  (e.g. a background-removed bake), which "Remove motion blur" restores. The bake is Rec. 709
   *  SDR whatever the source was, so export must not colour-convert it again. */
  motionBlur?: MotionBlurSettings & { base?: SourceOverride }
  /** kind 'stabilized': the level it was baked at, and the override it was baked on top of. */
  stabilize?: { level: StabilizeLevel; base?: SourceOverride }
  /** kind 'backgroundRemoved', made by clicking a subject: what was picked, to extend it later. */
  subject?: SubjectCutout
}

/** A picked subject (shared/subject.ts): the clicks on the source frame at `time`, whether the
 *  subject is what stays or what goes, and the source seconds it was followed through. */
export interface SubjectCutout {
  time: number
  /** 0..1 in the full (uncropped) source frame, top-left origin. `add`: that is part of it, or
   *  isn't. `outline`: drawn around it instead of a dot on it (x, y is where the line starts).
   *  `part`: only what's under the dot (a face, a hand), not the whole person or thing. */
  clicks: { x: number; y: number; add: boolean; part?: boolean; outline?: { x: number; y: number }[] }[]
  mode: 'keep' | 'remove'
  from: number
  to: number
}

/** Green screen: pixels near `color` turn transparent. */
export interface ChromaKey {
  /** '#rrggbb' */
  color: string
  /** 0..1: how far from the key colour still counts as background. */
  strength: number
  /** 0..1: width of the soft edge between background and subject. */
  softness: number
  /** 0..1: how much key-coloured spill is taken off the subject. */
  spill: number
  /** 0..1: how far the cut-out's edge is moved inwards, over a leftover outline (none when unset). */
  trim?: number
}

export type MaskShape = 'line' | 'mirror' | 'circle' | 'rectangle' | 'heart' | 'star'

/** A shape that limits which part of a clip shows. In the clip's own (cropped) frame, so it moves,
 *  scales and rotates with the clip. */
export interface ClipMask {
  shape: MaskShape
  /** Centre, 0..1 of the frame. */
  x: number
  y: number
  /** Size as fractions of the frame's width / height. 'line' ignores both; 'mirror' uses `h`. */
  w: number
  h: number
  /** Degrees clockwise. */
  rotation: number
  /** 0..1 soft edge, as a fraction of half the frame's shorter side. */
  feather: number
  /** Rectangle corner radius, 0..1 of half its shorter side. */
  radius?: number
  invert?: boolean
}

/** How an overlay clip mixes with what's under it. Absent = 'normal'. */
export type BlendMode = 'normal' | 'screen' | 'multiply' | 'overlay' | 'darken' | 'lighten' | 'softLight' | 'hardLight' | 'colorDodge' | 'colorBurn' | 'difference'

/** One point of a clip's volume envelope; `volume` is a 0..2 gain that replaces MediaClip.volume. */
export interface VolumeKeyframe {
  time: number // clip-local timeline seconds
  volume: number
}

/** Sound clean-up baked into a cached audio file that preview and export both play. */
export interface AudioCleanup {
  /** 0..1 noise reduction strength; 0 = off. */
  denoise: number
  /** Even out loudness to a standard level. */
  normalize: boolean
  /** The baked audio, covering the same source timeline as the asset. */
  path?: string
}

/** 'rows' = one above the other, 'columns' = side by side. */
export type SplitLayout = 'rows' | 'columns'

/** A clip's place on a split screen. The two sides share `id`, `ratio` and `layout`. */
export interface SplitPane {
  id: string
  /** 0 = top or left, 1 = bottom or right. */
  slot: 0 | 1
  /** Slot 0's share of the canvas, 0..1. */
  ratio: number
  layout: SplitLayout
  /** Zoom inside the pane; 1 = just fills it. */
  zoom: number
  /** Which part shows, 0..1 along the source's width and height; 0.5 = the middle. */
  fx: number
  fy: number
  /** What to go back to when the split screen is removed. */
  before: { crop?: ClipCrop; transform: ClipTransform }
}

export interface MediaClip extends ClipBase {
  kind: 'media'
  chromaKey?: ChromaKey
  mask?: ClipMask
  /** Overlay tracks only; the main track has nothing under it. */
  blendMode?: BlendMode
  /** When present (even one point), replaces `volume` over time; see clipVolumeAt. */
  volumeKeyframes?: VolumeKeyframe[]
  audioCleanup?: AudioCleanup
  /** Muffle (as if heard through a wall): strength 0..1, absent = off. See shared/muffle.ts. */
  muffle?: number
  /** Fade in / out lengths in timeline seconds (the timeline's corner handles, like CapCut).
   *  Video and images fade from/to black on the main track and from/to transparent on overlay
   *  tracks; sound fades with them. */
  fadeIn?: number
  fadeOut?: number
  /** Sound-only fades, set from the handles on a video clip's waveform strip. When absent the
   *  sound follows `fadeIn` / `fadeOut`. (Standalone audio clips just use fadeIn / fadeOut.) */
  audioFadeIn?: number
  audioFadeOut?: number
  assetId: string
  trimIn: number // seconds into the source media
  trimOut: number // seconds into the source media
  volume: number // 0-1
  muted: boolean
  speed: number // constant-speed multiplier, default 1; ignored when speedKeyframes has >=2 points
  speedKeyframes?: SpeedKeyframe[]
  /** Speed > Curve control points the `speedKeyframes` were sampled from (absent for a flat
   *  speed or a legacy hand-entered keyframe list). */
  speedCurvePoints?: SpeedCurvePoint[]
  /** Which Curve preset tile is selected ('custom' once a point is edited). */
  speedCurvePreset?: string
  reversed: boolean // plays the (speed-adjusted) source range back to front
  /** Edit > Crop. Absent = full frame. */
  crop?: ClipCrop
  /** On a split screen: `crop` and `transform` then follow from this (shared/splitScreen.ts). */
  split?: SplitPane
  /** When true, speed changes also shift audio pitch (asetrate) instead of preserving it
   *  (atempo). Optional/absent ⇒ preserve pitch (the default). */
  changeAudioPitch?: boolean
  /** Holds a single source frame (at trimIn) for `duration` seconds. When true, trimIn/trimOut
   *  stay pinned together and `duration` is an authored value, not derived from trim/speed. */
  frozen: boolean
  /** A processed stand-in for this clip's source (e.g. a background-removed ProRes 4444 bake),
   *  used by BOTH preview and export instead of the asset's own file. CapCut does the same thing by
   *  swapping the timeline material's `path` to a cache output while the bin entry keeps the
   *  original. It must cover the same source timeline as the asset (frame-for-frame), so trimIn/
   *  trimOut stay valid. Absent = use the asset's file. */
  sourceOverride?: SourceOverride
  /** Animation tab: In/Out (or a whole-clip Combo) motion presets. Applied on top of the static
   *  transform by shared/animations.ts for both preview and export. */
  animations?: ClipAnimations
  /** Filters: one colour look (id from FILTER_CATALOG in shared/filters.ts) at an intensity
   *  0..1. Graded on the clip's own pixels before it's fitted/placed, in preview and export. */
  filter?: ClipFilter
  /** Adjust (CapCut's Inspector → Adjust): Basic sliders, LUT, skin tone protection, HSL and
   *  Curves. Colour parts bake into one 3D LUT with the filter; the rest are spatial passes.
   *  See shared/adjust.ts. */
  adjust?: ClipAdjust
  /** Motion tracking (image clips): follows an object in a video clip (shared/tracking.ts). */
  tracking?: TextTracking
}

export interface ClipFilter {
  id: string
  intensity: number
}

/** The eight HSL colour ranges, CapCut's order. */
export type HslColor = 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'magenta'
/** Hue / saturation / lightness shifts for one colour range, each -100..100. */
export interface HslShift {
  h: number
  s: number
  l: number
}
/** One curve's control points in 0..1 (x ascending; the end points are included). */
export type CurvePoints = [number, number][]
export type CurveChannel = 'y' | 'r' | 'g' | 'b'

/**
 * A clip's Adjust settings, as CapCut's slider values: the bipolar sliders are -50..50 and the
 * one-sided ones (sharpen, clarity, particles, fade) 0..100. Missing / 0 = untouched.
 */
export interface ClipAdjust {
  temperature?: number
  tint?: number
  saturation?: number
  exposure?: number
  contrast?: number
  highlight?: number
  shadow?: number
  whites?: number
  blacks?: number
  brilliance?: number
  sharpen?: number
  clarity?: number
  particles?: number
  fade?: number
  vignette?: number
  /** Keeps skin tones natural: skin keeps its own hue and saturation through the colour changes. */
  skinProtect?: boolean
  /** An imported .cube / .3dl LUT and its strength 0..100. */
  lut?: { path: string; name: string; intensity: number }
  hsl?: Partial<Record<HslColor, HslShift>>
  curves?: Partial<Record<CurveChannel, CurvePoints>>
}

/** One applied animation preset (id from ANIMATION_CATALOG) and its length in seconds. */
export interface ClipAnimationRef {
  id: string
  duration: number
}
/** CapCut's model: an In and/or an Out animation, or a single Combo that replaces both. */
export interface ClipAnimations {
  in?: ClipAnimationRef
  out?: ClipAnimationRef
  combo?: ClipAnimationRef
}

export interface TextClip extends ClipBase {
  kind: 'text'
  text: string
  fontSize: number // px, relative to a 1080-tall canvas
  color: string
  bold: boolean
  /** Inspector "Pattern" toggles next to bold. Absent = off (old .fcproj files stay valid). */
  italic?: boolean
  underline?: boolean
  /** Inspector "Case": AA / aa / Aa. Absent = text as typed. */
  textCase?: TextCase
  /** CSS/ffmpeg font family name. Absent ⇒ default sans-serif (keeps old .fcproj files valid). */
  fontFamily?: string
  /** Outline around the glyphs (preview strokeText, export drawtext borderw). Absent = none. */
  stroke?: TextStroke
  /** Present on auto-generated captions: the recognised words with CLIP-LOCAL times. Marks the
   *  clip as a caption (so "apply to all captions" and future templates can find it) and keeps
   *  per-word timing for word-highlight styles. */
  caption?: { words: CaptionWord[] }
  /** Richer styling used by caption templates (and available to any text): shadows, per-word
   *  highlight, word-at-a-time pages, entrance animation. Absent = plain text as before. */
  look?: TextLook  /** In / Out / Loop text animations (shared/textAnimations.ts). Absent = none. */
  textAnimations?: TextAnimations
  /** Motion tracking: the text follows an object in a video clip (shared/tracking.ts). */
  tracking?: TextTracking
}

/** Letter case applied at render time; the typed text is kept as-is. */
export type TextCase = 'upper' | 'lower' | 'title'

/** Applies a text clip's case setting. 'title' capitalises each word and lowercases the rest. */
export function applyTextCase(s: string, mode: TextCase | undefined): string {
  if (mode === 'upper') return s.toUpperCase()
  if (mode === 'lower') return s.toLowerCase()
  if (mode === 'title') return s.toLowerCase().replace(/(^|[\s\-/(\["“]|\s['‘])(\p{L})/gu, (_, pre: string, ch: string) => pre + ch.toUpperCase())
  return s
}

/** A drop shadow. Offsets and blur are fractions of the font size, so they scale with the text. */
export interface TextShadow {
  color: string
  offsetX: number
  offsetY: number
  blur: number
}

/** A rounded box drawn behind text. Padding and radius are fractions of the font size. */
export interface TextBox {
  color: string
  radius: number
  padX: number
  padY: number
}

/**
 * Template-level text styling, modelled on what CapCut's caption templates control (see
 * handoff "Caption templates"): words are shown a page at a time, the word being spoken can be
 * recoloured, boxed, enlarged, and words not yet spoken can be dimmed or hidden.
 */
export interface TextLook {
  /** Which caption template produced this look (for the gallery's selected state). */
  templateId?: string
  uppercase?: boolean
  /** CSS font weight; overrides `bold` when set. */
  weight?: number
  shadows?: TextShadow[]
  /** A box behind the whole visible page of words. */
  pageBox?: TextBox
  /** How the word currently being spoken is marked. */
  highlight?: {
    color?: string
    box?: TextBox
    /** The box glides from the previous word to the current one. */
    slide?: boolean
    /** Size multiplier for the current word. */
    scale?: number
  }
  /** Opacity of words not spoken yet: 1 = shown normally, 0 = hidden (words appear as spoken). */
  unreadOpacity?: number
  /** Show the caption this many words at a time (0 or absent = the whole caption). */
  wordsPerPage?: number
  /** Break lines after this many words (CapCut's max_units_per_line), else wrap by width. */
  wordsPerLine?: number
  /** Entrance animation for each page. */
  animation?: 'none' | 'pop' | 'overshoot' | 'squash'
}

export interface TextStroke {
  color: string
  /** Outline width in px on a 1080-tall canvas, like fontSize. */
  width: number
}

/** One recognised word from auto-captions. Times are seconds; the frame (source, timeline or
 *  clip-local) depends on where it's stored. */
export interface CaptionWord {
  text: string
  start: number
  end: number
}

/** An effect layer: its `effects` change everything drawn beneath its track while it lasts (text and
 *  captions stay on top, unchanged). `transform` is unused. */
export interface EffectClip extends ClipBase {
  kind: 'effect'
}

export type Clip = MediaClip | TextClip | EffectClip

/** 'effect' tracks hold effect layers and sit among the video tracks: each one covers the video tracks
 *  before it in `project.tracks` (shared/effectLayers.ts). */
export type TrackType = 'video' | 'audio' | 'text' | 'effect'

export interface Track {
  id: string
  type: TrackType
  name: string
  clips: Clip[]
  muted: boolean
  hidden: boolean
  /** Clips on a locked track can't be selected or changed. Absent = unlocked. */
  locked?: boolean
}

/** Project colour spaces. Rec. 709 (SDR, HD standard) is the default and the only one offered. */
export type ColorSpaceId = 'rec709'

export const COLOR_SPACES: { id: ColorSpaceId; label: string; description: string }[] = [
  { id: 'rec709', label: 'Rec. 709 SDR', description: 'Standard HD colour. HDR footage is tone-mapped to SDR on export.' }
]

export function colorSpaceLabel(id: string | undefined): string {
  return COLOR_SPACES.find((c) => c.id === id)?.label ?? COLOR_SPACES[0].label
}

export interface ProjectCanvas {
  width: number
  height: number
  fps: number
  /** Working/output colour space. Every source is converted into it on export (HDR footage is
   *  tone-mapped) and the file is tagged with it. Absent = 'rec709' (old .fcproj files). */
  colorSpace?: ColorSpaceId
}

/** A point on the timeline ruler. Clips and the playhead snap to it. */
export interface TimelineMarker {
  id: string
  time: number // timeline seconds
  /** 'beat' markers come from beat detection and can be cleared together. */
  kind: 'marker' | 'beat'
  label?: string
  color?: string
}

/** Choices from the export dialog, remembered with the project. */
export interface ExportSettings {
  format: 'mp4' | 'mov' | 'mp3' | 'wav' | 'm4a' | 'flac'
  codec: 'h264' | 'hevc'
  /** Short side in pixels; absent = the project's resolution. */
  resolution?: 480 | 720 | 1080 | 1440 | 2160
  /** Absent = the project's frame rate. */
  fps?: 24 | 25 | 30 | 50 | 60
  quality: 'lower' | 'recommended' | 'higher' | 'custom'
  /** Mbit/s, for quality 'custom'. */
  bitrateMbps?: number
}

export interface Project {
  markers?: TimelineMarker[]
  exportSettings?: ExportSettings
  id: string
  name: string
  canvas: ProjectCanvas
  tracks: Track[]
  assets: MediaAsset[]
  /** "Main track magnet" switched off: the first video track may have gaps. Absent = magnet on. */
  mainMagnetOff?: boolean
  createdAt: number
  updatedAt: number
}

export const FILE_EXTENSION = '.fcproj'

/** Media file extensions anycut can import, by kind. The single source of truth shared by the
 *  main-process probe (what ffprobe is asked to read) and the renderer's import error messaging
 *  (so a rejection can say exactly which formats ARE supported). */
export const SUPPORTED_EXTENSIONS = {
  video: ['.mp4', '.mov', '.mkv', '.webm', '.avi'],
  audio: ['.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg'],
  image: ['.png', '.jpg', '.jpeg', '.webp', '.gif']
} as const

/** All supported extensions flattened, for a quick membership check. */
export const ALL_SUPPORTED_EXTENSIONS: string[] = [
  ...SUPPORTED_EXTENSIONS.video,
  ...SUPPORTED_EXTENSIONS.audio,
  ...SUPPORTED_EXTENSIONS.image
]

/** Lowercase extension (with leading dot) of a path, or '' if none. */
export function fileExtension(filePath: string): string {
  const base = filePath.split(/[/\\]/).pop() ?? filePath
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot).toLowerCase() : ''
}

/**
 * Returns a copy of the project where every clip with a `sourceOverride` points at a synthetic
 * asset whose `path` is the override file. Export runs on this "resolved" project so its per-asset
 * input dedup keeps working: two clips sharing one baked file share one ffmpeg input, and a clip
 * without an override still shares the original asset's input with its siblings.
 */
export function resolveSourceOverrides(project: Project): Project {
  return resolveSourceOverridesWithAudio(project).project
}

/**
 * Same as resolveSourceOverrides, plus `audioAssetFor`: synthetic asset id → the ORIGINAL asset id.
 * A bake like background removal changes pixels, not sound, and may not even carry an audio stream,
 * so export must keep reading audio from the original source.
 */
export function resolveSourceOverridesWithAudio(project: Project): { project: Project; audioAssetFor: Map<string, string> } {
  const audioAssetFor = new Map<string, string>()
  const extra: MediaAsset[] = []
  const byKey = new Map<string, string>()
  const assetById = new Map(project.assets.map((a) => [a.id, a]))
  const tracks = project.tracks.map((t) => ({
    ...t,
    clips: t.clips.map((c) => {
      if (c.kind !== 'media' || !c.sourceOverride) return c
      const base = assetById.get(c.assetId)
      if (!base) return c
      const key = `${c.assetId}|${c.sourceOverride.path}`
      let id = byKey.get(key)
      if (!id) {
        id = `${c.assetId}::override::${extra.length}`
        byKey.set(key, id)
        // Motion-blur and stabilized bakes are already Rec. 709 SDR (HDR was tone-mapped while
        // baking): drop the source's colour tags so export doesn't convert it a second time.
        const color = c.sourceOverride.kind === 'backgroundRemoved' ? base.color : undefined
        extra.push({ ...base, id, path: c.sourceOverride.path, previewPath: undefined, color })
        audioAssetFor.set(id, c.assetId)
      }
      return { ...c, assetId: id }
    })
  }))
  if (extra.length === 0) return { project, audioAssetFor }
  return { project: { ...project, tracks, assets: [...project.assets, ...extra] }, audioAssetFor }
}

export function projectDuration(project: Project): number {
  let max = 0
  for (const track of project.tracks) {
    // An effect layer has nothing of its own to show, so it doesn't make the video longer.
    if (track.type === 'effect') continue
    for (const clip of track.clips) {
      max = Math.max(max, clip.start + clip.duration)
    }
  }
  return max
}

/** Zero-padded MM:SS clock (e.g. "00:00", "01:30", "90:00"). Shared by the timeline ruler/
 *  readout and the preview's time display so every timestamp uses one consistent format. */
export function formatMMSS(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function createEmptyProject(name: string): Project {
  const now = Date.now()
  return {
    id: cryptoRandomId(),
    name,
    canvas: { width: 1080, height: 1920, fps: 30 },
    tracks: [
      { id: cryptoRandomId(), type: 'video', name: 'Video 1', clips: [], muted: false, hidden: false },
      { id: cryptoRandomId(), type: 'audio', name: 'Audio 1', clips: [], muted: false, hidden: false },
      { id: cryptoRandomId(), type: 'text', name: 'Text 1', clips: [], muted: false, hidden: false }
    ],
    assets: [],
    createdAt: now,
    updatedAt: now
  }
}

function cryptoRandomId(): string {
  // Lightweight id generator usable in both renderer and main process without extra deps at import time.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface SpeedSegment {
  start: number // source time
  end: number // source time
  speed: number
}

/** Splits a media clip's source range into constant-speed pieces (SOURCE time), clamped to
 *  [trimIn, trimOut]. A single segment when the clip has no curve (flat `speed`). */
export function clipSpeedSegments(clip: MediaClip): SpeedSegment[] {
  if (clip.speedKeyframes && clip.speedKeyframes.length >= 2) {
    return speedSegmentsFromKeyframes(clip.trimIn, clip.trimOut, clip.speedKeyframes)
  }
  return [{ start: clip.trimIn, end: clip.trimOut, speed: clip.speed > 0 ? clip.speed : 1 }]
}

function speedSegmentsFromKeyframes(trimIn: number, trimOut: number, keyframes: SpeedKeyframe[]): SpeedSegment[] {
  const sorted = [...keyframes].sort((a, b) => a.time - b.time)
  const boundaryTimes = new Set<number>([trimIn, trimOut])
  for (const k of sorted) {
    if (k.time > trimIn && k.time < trimOut) boundaryTimes.add(k.time)
  }
  const boundaries = [...boundaryTimes].sort((a, b) => a - b)
  const segments: SpeedSegment[] = []
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i]
    const end = boundaries[i + 1]
    if (end <= start) continue
    let speed = sorted[0].speed
    for (const k of sorted) {
      if (k.time <= start + 1e-9) speed = k.speed
    }
    segments.push({ start, end, speed: speed > 0 ? speed : 1 })
  }
  return segments.length > 0 ? segments : [{ start: trimIn, end: trimOut, speed: 1 }]
}

/** The clip's length on the timeline: authored directly for frozen clips, otherwise derived
 *  by integrating its (possibly curved) speed over its trimmed source range. This is the
 *  speed-aware analogue of reading `clip.duration` directly — video-track repacking and
 *  trim/split logic should use this instead of the raw field for MediaClips. */
export function effectiveDuration(clip: MediaClip): number {
  if (clip.frozen) return clip.duration
  let total = 0
  for (const seg of clipSpeedSegments(clip)) total += (seg.end - seg.start) / seg.speed
  return total
}

/** Maps clip-local timeline time (0..effectiveDuration(clip)) to a source time, honoring the
 *  clip's speed curve and `reversed` flag. The single source of truth for "what source frame
 *  is playing right now" — used by live preview and conceptually mirrored by the export
 *  segment-splitting in ffmpegGraph.ts. */
/** The source playback rate at timeline-local time `localT`: the speed of the (piecewise-constant)
 *  speed segment playing then, or clip.speed without a curve. Direction (reversed) is not included. */
/** The clip's fade multiplier (0..1) at clip-local time `localT`: a linear ramp over fadeIn /
 *  fadeOut, the same curve export's `fade` / `afade` filters draw. */
export function clipFadeGain(clip: Pick<MediaClip, 'duration' | 'fadeIn' | 'fadeOut'>, localT: number): number {
  let g = 1
  const fi = Math.min(clip.fadeIn ?? 0, clip.duration)
  const fo = Math.min(clip.fadeOut ?? 0, clip.duration)
  if (fi > 0 && localT < fi) g *= Math.max(0, localT / fi)
  if (fo > 0 && localT > clip.duration - fo) g *= Math.max(0, (clip.duration - localT) / fo)
  return g
}

/** The sound's fade lengths: its own (waveform-strip handles) when set, else the clip's. */
export function clipAudioFades(clip: Pick<MediaClip, 'fadeIn' | 'fadeOut' | 'audioFadeIn' | 'audioFadeOut'>): { fadeIn: number; fadeOut: number } {
  return { fadeIn: clip.audioFadeIn ?? clip.fadeIn ?? 0, fadeOut: clip.audioFadeOut ?? clip.fadeOut ?? 0 }
}

/** clipFadeGain for the clip's sound (see clipAudioFades). */
export function clipAudioFadeGain(clip: Pick<MediaClip, 'duration' | 'fadeIn' | 'fadeOut' | 'audioFadeIn' | 'audioFadeOut'>, localT: number): number {
  return clipFadeGain({ duration: clip.duration, ...clipAudioFades(clip) }, localT)
}

export function clipSpeedAt(clip: MediaClip, localT: number): number {
  const segments = clipSpeedSegments(clip)
  if (segments.length === 1) return segments[0].speed
  const src = sourceTimeFor(clip, localT)
  for (const seg of segments) if (src < seg.end) return seg.speed
  return segments[segments.length - 1].speed
}

export function sourceTimeFor(clip: MediaClip, localT: number): number {
  if (clip.frozen) return clip.trimIn
  const dur = effectiveDuration(clip)
  const forwardT = clip.reversed ? Math.max(dur - localT, 0) : Math.max(localT, 0)
  const segments = clipSpeedSegments(clip)
  let elapsed = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const segTimelineLen = (seg.end - seg.start) / seg.speed
    if (forwardT <= elapsed + segTimelineLen || i === segments.length - 1) {
      const intoSeg = Math.min(Math.max(forwardT - elapsed, 0), segTimelineLen)
      return seg.start + intoSeg * seg.speed
    }
    elapsed += segTimelineLen
  }
  return clip.trimOut
}
