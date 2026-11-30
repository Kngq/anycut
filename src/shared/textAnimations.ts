/**
 * Text animations (Inspector → Animation on a text clip): CapCut's In / Out / Loop presets.
 *
 * Timing follows CapCut's draft model (materials.material_animations): an In plays over the
 * first `in.duration` seconds, an Out over the last `out.duration`, and a Loop repeats with
 * period = its duration over whatever is left in between (progress = (t % period) / period).
 * Defaults are CapCut's catalog defaults (In/Out 0.5 s, Loop 0.5–0.8 s, a few 1–2 s ones).
 *
 * Each preset is a pose over its own progress p ∈ [0, 1]; textRender.ts draws the text with the
 * combined pose, so the preview and the export bake (which uses the same renderer) agree.
 *
 * Font Cycle is rebuilt from CapCut's own pack (Loop 7698599199012670738, TextAnim.lua +
 * multi_font_config.json): 8 equal slots per period, hard switches with no tween, fonts in the
 * "anchor return" order 1,2,3,1,4,2,1,1, and small per-slot letter-spacing / scale / y nudges.
 * Its fonts are open stand-ins: Noto Serif Black (CapCut uses Noto Serif JP Black), Montserrat
 * Bold (for the commercial Sofia Pro Bold), Martel Sans and Alegreya Sans Bold (the same OFL
 * families CapCut's pack uses).
 */
import { cubicBezier, easeOpacity, easeOut } from './animations'

export type TextAnimKind = 'in' | 'out' | 'loop'

export interface TextAnimRef {
  id: string
  /** Seconds. For a loop: the period. */
  duration: number
}

export interface TextAnimations {
  in?: TextAnimRef
  out?: TextAnimRef
  loop?: TextAnimRef
}

/** A font swapped in by a font animation. letterSpacing is in em; scale multiplies the size;
 *  dy is a fraction of the canvas height (CapCut's normalised units). */
export interface FontSwap {
  family: string
  weight: number
  stretch?: string
  letterSpacing: number
  scale: number
  dy: number
}

/** Per-character modifiers for character-level presets (typewriter, waves). */
export interface CharPose {
  alpha: number
  /** em, down is positive. */
  dy: number
  scale: number
}

export interface TextPose {
  opacity: number
  scaleX: number
  scaleY: number
  /** Offsets in em (the clip's font size), right/down positive. */
  dx: number
  dy: number
  /** Degrees clockwise. */
  rotation: number
  /** Gaussian blur radius in em. */
  blur: number
  font?: FontSwap
  /** Per-character pose: character `i` of `n` (spaces excluded). Absent = whole-block only. */
  char?: (i: number, n: number) => CharPose
}

export const IDENTITY_POSE: TextPose = { opacity: 1, scaleX: 1, scaleY: 1, dx: 0, dy: 0, rotation: 0, blur: 0 }

export interface TextAnimDef {
  id: string
  label: string
  kind: TextAnimKind
  defaultDuration: number
  /** p ∈ [0, 1]: In runs 0 → 1 (ending at rest), Out 0 → 1 (starting at rest), Loop one period. */
  pose: (p: number) => Partial<TextPose>
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
const lerp = (a: number, b: number, k: number) => a + (b - a) * k
const easeInOutSine = (x: number) => -(Math.cos(Math.PI * clamp01(x)) - 1) / 2
/** Ease-in counterpart of easeOut, for Out presets (the text accelerates away). */
const easeIn = cubicBezier(1, 0, 0.67, 1)

/** Damped spring from 0 to 1 (CapCut's caption "pop", funcEaseAction3). */
function spring(p: number): number {
  if (p >= 1) return 1
  return Math.exp(-7 * p) * Math.sin(((p - 0.075) * 2 * Math.PI) / 0.3) + 1
}

/** Bounce settle (easeOutBounce): lands at 1 after a few shrinking hops. */
function bounce(x: number): number {
  const n1 = 7.5625
  const d1 = 2.75
  if (x < 1 / d1) return n1 * x * x
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375
  return n1 * (x -= 2.625 / d1) * x + 0.984375
}

/** Typewriter: characters appear one at a time, each with a short fade (`soft` of a char). */
function typing(p: number, soft: number) {
  return (i: number, n: number): CharPose => {
    // The reveal front runs past the last character by `soft`, so it ends fully shown.
    const w = Math.max(soft, 1e-3)
    return { alpha: clamp01((p * (n + w) - i) / w), dy: 0, scale: 1 }
  }
}

// ---- Font Cycle (CapCut Loop 7698599199012670738) ----

const CYCLE_FONTS: Omit<FontSwap, 'letterSpacing' | 'scale' | 'dy'>[] = [
  { family: '"Noto Serif", Georgia, serif', weight: 900 },
  { family: 'Montserrat, sans-serif', weight: 700 },
  { family: '"Martel Sans", sans-serif', weight: 400 },
  { family: '"Alegreya Sans", sans-serif', weight: 700 }
]
/** [font index, letterSpacing em, dy (canvas heights, CapCut y-up flipped to y-down), scale] */
const CYCLE_SLOTS: [number, number, number, number][] = [
  [0, 0, 0, 1.04],
  [1, -0.04, 0, 1.04],
  [2, 0.03, -0.012, 1.01],
  [0, 0.06, 0.006, 0.96],
  [3, 0, 0, 1.02],
  [1, -0.04, 0, 1.04],
  [0, 0.03, -0.012, 1.0],
  [0, 0.06, 0.006, 0.96]
]

function cycleSlot(p: number): FontSwap {
  const slot = Math.min(CYCLE_SLOTS.length - 1, Math.max(0, Math.floor(p * CYCLE_SLOTS.length)))
  const [f, letterSpacing, dy, scale] = CYCLE_SLOTS[slot]
  return { ...CYCLE_FONTS[f], letterSpacing, dy, scale }
}

/** "Font Switch": CapCut's 6-font variant (7548370044074462480) with bigger size jumps. Open
 *  display faces stand in for its fonts. */
const SWITCH_SLOTS: (FontSwap & {})[] = [
  { family: 'Anton, sans-serif', weight: 400, letterSpacing: 0, scale: 1, dy: 0 },
  { family: '"Luckiest Guy", fantasy', weight: 400, letterSpacing: 0, scale: 1.015, dy: -0.009 },
  { family: 'Archivo, sans-serif', weight: 800, stretch: 'expanded', letterSpacing: 0, scale: 1.107, dy: 0.009 },
  { family: '"Noto Serif", Georgia, serif', weight: 900, letterSpacing: 0, scale: 1.046, dy: -0.009 },
  { family: 'Fredoka, sans-serif', weight: 700, letterSpacing: 0, scale: 1.107, dy: 0.009 },
  { family: 'Rubik, sans-serif', weight: 900, letterSpacing: 0, scale: 1.353, dy: 0 }
]

function switchSlot(p: number): FontSwap {
  // CapCut: slot = ceil(progress * 6), so slot 1 covers (0, 1/6].
  const slot = Math.min(SWITCH_SLOTS.length - 1, Math.max(0, Math.ceil(p * SWITCH_SLOTS.length) - 1))
  return SWITCH_SLOTS[slot]
}

export const TEXT_ANIMATIONS: TextAnimDef[] = [
  // ---- In ----
  { id: 'fade-in', label: 'Fade In', kind: 'in', defaultDuration: 0.5, pose: (p) => ({ opacity: easeOpacity(p) }) },
  {
    id: 'pop-in',
    label: 'Pop In',
    kind: 'in',
    defaultDuration: 0.5,
    pose: (p) => {
      const s = Math.max(0, spring(p))
      return { scaleX: s, scaleY: s, opacity: clamp01(p * 6) }
    }
  },
  {
    id: 'zoom-in',
    label: 'Zoom In',
    kind: 'in',
    defaultDuration: 0.5,
    pose: (p) => {
      const s = lerp(1.8, 1, easeOut(p))
      return { scaleX: s, scaleY: s, opacity: easeOpacity(p) }
    }
  },
  { id: 'slide-left-in', label: 'Slide Left', kind: 'in', defaultDuration: 0.5, pose: (p) => ({ dx: lerp(4, 0, easeOut(p)), opacity: clamp01(p * 3) }) },
  { id: 'slide-right-in', label: 'Slide Right', kind: 'in', defaultDuration: 0.5, pose: (p) => ({ dx: lerp(-4, 0, easeOut(p)), opacity: clamp01(p * 3) }) },
  { id: 'rise-up', label: 'Rise Up', kind: 'in', defaultDuration: 0.5, pose: (p) => ({ dy: lerp(1.2, 0, easeOut(p)), opacity: easeOpacity(p) }) },
  { id: 'drop-in', label: 'Drop In', kind: 'in', defaultDuration: 1, pose: (p) => ({ dy: lerp(-4, 0, bounce(clamp01(p))), opacity: clamp01(p * 8) }) },
  {
    id: 'rotate-in',
    label: 'Rotation',
    kind: 'in',
    defaultDuration: 0.5,
    pose: (p) => {
      const k = easeOut(p)
      return { rotation: lerp(-180, 0, k), scaleX: k, scaleY: k, opacity: clamp01(p * 4) }
    }
  },
  { id: 'blur-in', label: 'Blur Fade-In', kind: 'in', defaultDuration: 0.5, pose: (p) => ({ blur: lerp(0.35, 0, easeOut(p)), opacity: easeOpacity(p) }) },
  { id: 'typewriter-in', label: 'Typewriter', kind: 'in', defaultDuration: 1.5, pose: (p) => ({ char: typing(p, 0.01) }) },
  { id: 'typing-fade-in', label: 'Fade-In Typing', kind: 'in', defaultDuration: 1, pose: (p) => ({ char: typing(p, 3) }) },
  {
    id: 'wave-bounce-in',
    label: 'Wave Bounce',
    kind: 'in',
    defaultDuration: 1,
    pose: (p) => ({
      char: (i, n) => {
        // Each character drops in, staggered across the first 60% of the animation.
        const start = n > 1 ? (i / (n - 1)) * 0.6 : 0
        const k = clamp01((p - start) / 0.4)
        return { alpha: clamp01(k * 4), dy: lerp(-1.5, 0, bounce(k)), scale: 1 }
      }
    })
  },
  {
    id: 'font-cycle-in',
    label: 'Font Cycle',
    kind: 'in',
    defaultDuration: 0.5,
    // Cycles through the fonts and lands on the clip's own font.
    pose: (p) => (p < 1 ? { font: cycleSlot(p), opacity: clamp01(p * 6) } : {})
  },

  // ---- Out (p runs 0 → 1 from rest to gone) ----
  { id: 'fade-out', label: 'Fade Out', kind: 'out', defaultDuration: 0.5, pose: (p) => ({ opacity: 1 - easeOpacity(p) }) },
  {
    id: 'pop-out',
    label: 'Pop Out',
    kind: 'out',
    defaultDuration: 0.5,
    pose: (p) => {
      // A small swell, then shrink to nothing.
      const s = p < 0.25 ? lerp(1, 1.15, easeInOutSine(p / 0.25)) : lerp(1.15, 0, easeIn((p - 0.25) / 0.75))
      return { scaleX: s, scaleY: s, opacity: 1 - clamp01((p - 0.7) / 0.3) }
    }
  },
  {
    id: 'zoom-out',
    label: 'Zoom Out',
    kind: 'out',
    defaultDuration: 0.5,
    pose: (p) => {
      const s = lerp(1, 1.8, easeIn(p))
      return { scaleX: s, scaleY: s, opacity: 1 - easeOpacity(p) }
    }
  },
  { id: 'slide-left-out', label: 'Slide Left', kind: 'out', defaultDuration: 0.5, pose: (p) => ({ dx: lerp(0, -4, easeIn(p)), opacity: 1 - clamp01((p - 0.66) * 3) }) },
  { id: 'slide-right-out', label: 'Slide Right', kind: 'out', defaultDuration: 0.5, pose: (p) => ({ dx: lerp(0, 4, easeIn(p)), opacity: 1 - clamp01((p - 0.66) * 3) }) },
  { id: 'sink-out', label: 'Sink', kind: 'out', defaultDuration: 0.5, pose: (p) => ({ dy: lerp(0, 1.2, easeIn(p)), opacity: 1 - easeOpacity(p) }) },
  {
    id: 'rotate-out',
    label: 'Rotation',
    kind: 'out',
    defaultDuration: 0.5,
    pose: (p) => {
      const k = 1 - easeIn(p)
      return { rotation: lerp(0, 180, easeIn(p)), scaleX: k, scaleY: k, opacity: 1 - clamp01((p - 0.75) * 4) }
    }
  },
  { id: 'blur-out', label: 'Blur Out', kind: 'out', defaultDuration: 0.5, pose: (p) => ({ blur: lerp(0, 0.35, easeIn(p)), opacity: 1 - easeOpacity(p) }) },
  { id: 'typewriter-out', label: 'Typewriter', kind: 'out', defaultDuration: 1.5, pose: (p) => ({ char: typing(1 - p, 0.01) }) },
  {
    id: 'bounce-out',
    label: 'Bounce Out',
    kind: 'out',
    defaultDuration: 0.5,
    pose: (p) => {
      // A hop up, then a fall out of frame.
      const dy = p < 0.3 ? lerp(0, -0.6, easeOut(p / 0.3)) : lerp(-0.6, 5, easeIn((p - 0.3) / 0.7))
      return { dy, opacity: 1 - clamp01((p - 0.6) / 0.4) }
    }
  },

  // ---- Loop (p is one period) ----
  { id: 'font-cycle', label: 'Font Cycle', kind: 'loop', defaultDuration: 0.8, pose: (p) => ({ font: cycleSlot(p) }) },
  { id: 'font-switch', label: 'Font Switch', kind: 'loop', defaultDuration: 0.8, pose: (p) => ({ font: switchSlot(p) }) },
  {
    id: 'heartbeat',
    label: 'Heartbeat',
    kind: 'loop',
    defaultDuration: 1.5,
    pose: (p) => {
      // Two beats ("lub-dub") then a rest.
      const beat = (c: number, w: number) => Math.max(0, 1 - Math.abs(p - c) / w)
      const s = 1 + 0.14 * easeInOutSine(beat(0.12, 0.12)) + 0.1 * easeInOutSine(beat(0.36, 0.1))
      return { scaleX: s, scaleY: s }
    }
  },
  { id: 'fade-cycle', label: 'Fade Cycle', kind: 'loop', defaultDuration: 0.5, pose: (p) => ({ opacity: 0.25 + 0.75 * (0.5 + 0.5 * Math.cos(p * 2 * Math.PI)) }) },
  { id: 'swing', label: 'Swing', kind: 'loop', defaultDuration: 1, pose: (p) => ({ rotation: 8 * Math.sin(p * 2 * Math.PI) }) },
  {
    id: 'wave',
    label: 'Wave',
    kind: 'loop',
    defaultDuration: 1,
    pose: (p) => ({ char: (i) => ({ alpha: 1, dy: -0.18 * Math.sin((p - i * 0.08) * 2 * Math.PI), scale: 1 }) })
  },
  { id: 'float', label: 'Float', kind: 'loop', defaultDuration: 2, pose: (p) => ({ dy: -0.15 * Math.sin(p * 2 * Math.PI) }) },
  {
    id: 'shake',
    label: 'Shake',
    kind: 'loop',
    defaultDuration: 0.5,
    pose: (p) => {
      const a = p * 2 * Math.PI
      return { dx: 0.05 * (Math.sin(a * 3) + 0.5 * Math.sin(a * 7)), dy: 0.04 * (Math.cos(a * 5) + 0.5 * Math.sin(a * 2)), rotation: 1.5 * Math.sin(a * 4) }
    }
  },
  {
    id: 'jelly',
    label: 'Jelly',
    kind: 'loop',
    defaultDuration: 1,
    pose: (p) => {
      const w = 0.08 * Math.sin(p * 2 * Math.PI)
      return { scaleX: 1 + w, scaleY: 1 - w }
    }
  }
]

export function textAnimationDef(id: string | undefined): TextAnimDef | undefined {
  return TEXT_ANIMATIONS.find((d) => d.id === id)
}

export function textAnimationsOfKind(kind: TextAnimKind): TextAnimDef[] {
  return TEXT_ANIMATIONS.filter((d) => d.kind === kind)
}

/** Combines poses: multiplied opacity/scale, summed offsets/rotation, the larger blur; a later
 *  font swap or per-character pose wins over an earlier one. */
export function combinePoses(...poses: Partial<TextPose>[]): TextPose {
  const out: TextPose = { ...IDENTITY_POSE }
  for (const q of poses) {
    if (q.opacity !== undefined) out.opacity *= q.opacity
    if (q.scaleX !== undefined) out.scaleX *= q.scaleX
    if (q.scaleY !== undefined) out.scaleY *= q.scaleY
    if (q.dx !== undefined) out.dx += q.dx
    if (q.dy !== undefined) out.dy += q.dy
    if (q.rotation !== undefined) out.rotation += q.rotation
    if (q.blur !== undefined) out.blur = Math.max(out.blur, q.blur)
    if (q.font) out.font = q.font
    if (q.char) {
      const prev = out.char
      const next = q.char
      out.char = prev
        ? (i, n) => {
            const a = prev(i, n)
            const b = next(i, n)
            return { alpha: a.alpha * b.alpha, dy: a.dy + b.dy, scale: a.scale * b.scale }
          }
        : next
    }
  }
  return out
}

/** In/Out lengths fitted into the clip: if they'd overlap, both shrink in proportion. */
export function fittedInOut(anims: TextAnimations, clipDuration: number): { inDur: number; outDur: number } {
  let inDur = anims.in && textAnimationDef(anims.in.id) ? Math.max(0, anims.in.duration) : 0
  let outDur = anims.out && textAnimationDef(anims.out.id) ? Math.max(0, anims.out.duration) : 0
  const total = inDur + outDur
  if (total > clipDuration && total > 0) {
    const k = clipDuration / total
    inDur *= k
    outDur *= k
  }
  return { inDur, outDur }
}

/** The text's animation pose at clip-local time `local`. */
export function textPoseAt(anims: TextAnimations | undefined, local: number, clipDuration: number): TextPose {
  if (!anims) return IDENTITY_POSE
  const { inDur, outDur } = fittedInOut(anims, clipDuration)
  const parts: Partial<TextPose>[] = []
  const inDef = textAnimationDef(anims.in?.id)
  const outDef = textAnimationDef(anims.out?.id)
  const loopDef = textAnimationDef(anims.loop?.id)
  const outStart = clipDuration - outDur
  // The loop runs between the In and the Out (CapCut keeps them from playing at once).
  if (loopDef && anims.loop && local >= inDur && local < outStart) {
    const period = Math.max(0.05, anims.loop.duration)
    const p = ((local - inDur) % period) / period
    parts.push(loopDef.pose(p))
  }
  if (inDef && inDur > 0 && local < inDur) parts.push(inDef.pose(clamp01(local / inDur)))
  if (outDef && outDur > 0 && local >= outStart) parts.push(outDef.pose(clamp01((local - outStart) / outDur)))
  return parts.length ? combinePoses(...parts) : IDENTITY_POSE
}
