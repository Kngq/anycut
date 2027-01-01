/**
 * Filters (left panel → Filters, Inspector → Video → Filter): CapCut-style looks, as original
 * colour grades. CapCut ships its filters as server-downloaded LUT images that aren't in the app
 * or its data folder, so these are anycut's own grades written to match each look's
 * description (warm soft sunset, flash-camera Umber, subtle Blue Grey, …).
 *
 * A filter is a per-pixel colour function plus optional spatial finishing (sharpen, soften,
 * grain, vignette). The colour part is baked into a 3D LUT (`buildLut`) that BOTH sides use:
 * the preview samples it as a WebGL 3D texture (hardware trilinear), export writes it as a .cube
 * file for ffmpeg's `lut3d` (trilinear). Intensity is folded into the LUT (a mix with identity),
 * so 0 = untouched and 1 = the full look.
 */

export type Rgb = [number, number, number]

export type Wash = [Rgb, Rgb, Rgb]

export interface FilterDef {
  id: string
  label: string
  category: 'Featured' | 'Portrait' | 'Life' | 'Scenery' | 'Food' | 'Night' | 'Movies' | 'Retro' | 'B&W'
  /** 0..1 — the strength a newly applied filter starts at. */
  defaultIntensity: number
  /** Colour transform on gamma-encoded RGB in 0..1. */
  grade: (c: Rgb) => Rgb
  /** Spatial finishing, each 0..1 at full intensity (scaled by intensity). */
  sharpen?: number
  soften?: number
  /** Dreamy bloom: a wide blur of the picture screened over it, before the colour grade. */
  glow?: number
  /** Print-style dot screen: the picture shows through a 45° grid of dots that grow with brightness. */
  halftone?: number
  /** Coloured light screened over the frame on the diagonal: top left, middle, bottom right. */
  wash?: Wash
  grain?: number
  vignette?: number
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)
const luma = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const smooth = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

/* ── grading building blocks (all on 0..1 gamma-encoded RGB) ── */
const map = (c: Rgb, f: (v: number, i: number) => number): Rgb => [f(c[0], 0), f(c[1], 1), f(c[2], 2)]
/** Exposure in stops-ish (multiplicative gain). */
const exposure = (c: Rgb, ev: number): Rgb => map(c, (v) => v * 2 ** ev)
/** S-curve contrast around mid-grey; k > 0 adds contrast, k < 0 flattens. */
const contrast = (c: Rgb, k: number, pivot = 0.5): Rgb => map(c, (v) => pivot + (v - pivot) * (1 + k))
const saturation = (c: Rgb, s: number): Rgb => {
  const y = luma(c)
  return map(c, (v) => y + (v - y) * s)
}
/** Saturation boost that spares already-saturated colours. */
const vibrance = (c: Rgb, amt: number): Rgb => {
  const mx = Math.max(...c)
  const mn = Math.min(...c)
  const sat = mx - mn
  return saturation(c, 1 + amt * (1 - sat))
}
/** Warm (+) / cool (−) white balance, and green (−) / magenta (+) tint. */
const balance = (c: Rgb, temp: number, tint = 0): Rgb => [c[0] * (1 + temp * 0.12 + tint * 0.04), c[1] * (1 - tint * 0.08), c[2] * (1 - temp * 0.14 + tint * 0.04)]
/** Lift blacks toward `to` (faded film). */
const fade = (c: Rgb, amt: number, to: Rgb = [1, 1, 1]): Rgb => map(c, (v, i) => v + (to[i] * 0.25 - v * 0.25) * amt * (1 - v))
/** Tint shadows and highlights separately (split toning), strength 0..1. */
const splitTone = (c: Rgb, shadow: Rgb, highlight: Rgb, amt: number): Rgb => {
  const y = luma(c)
  const ws = (1 - smooth(0, 0.55, y)) * amt
  const wh = smooth(0.45, 1, y) * amt
  return map(c, (v, i) => v + (shadow[i] - 0.5) * 0.35 * ws + (highlight[i] - 0.5) * 0.35 * wh)
}
/** Brightness that protects highlights (gamma). */
const brighten = (c: Rgb, amt: number): Rgb => map(c, (v) => clamp01(v) ** (1 / (1 + amt)))
/** Soft highlight roll-off (less harsh whites). */
const rolloff = (c: Rgb, amt: number): Rgb => map(c, (v) => (v > 0.7 ? 0.7 + (v - 0.7) * (1 - amt * 0.6) : v))
/** Shift one hue family: push channel weights where `select` is strong. */
const hueBoost = (c: Rgb, select: (c: Rgb) => number, gain: Rgb): Rgb => {
  const w = clamp01(select(c))
  return map(c, (v, i) => v * (1 + (gain[i] - 1) * w))
}
const greens = ([r, g, b]: Rgb) => (g - Math.max(r, b)) * 3
const skinOrange = ([r, g, b]: Rgb) => (r - b) * 1.6 * (g > b ? 1 : 0.3)
const blues = ([r, g, b]: Rgb) => (b - Math.max(r, g)) * 3

const pipe = (c: Rgb, ...fs: ((c: Rgb) => Rgb)[]) => fs.reduce((acc, f) => f(acc), c)

/** 0..1: how much a colour looks like skin (orange hue, moderate saturation). Soft edges, so a
 *  33-step LUT carries it without banding. */
const skin = ([r, g, b]: Rgb) => {
  const d = r - b
  if (d <= 0.02) return 0
  const hue = (g - b) / d // 0 = red, 1 = yellow
  return smooth(0.06, 0.24, d) * smooth(0.08, 0.32, hue) * (1 - smooth(0.68, 0.98, hue)) * (1 - smooth(0.55, 0.85, d))
}
/** Grades the scene one way and skin tones another, so faces stay natural under a strong look. */
const skinSafe = (c: Rgb, scene: (c: Rgb) => Rgb, face: (c: Rgb) => Rgb): Rgb => {
  const w = skin(c)
  const s = scene(c)
  const f = face(c)
  return map(s, (v, i) => mix(v, f[i], w))
}
/** Black-and-white mix: how bright red, green and blue things turn out (weights are normalised). */
const mono = (c: Rgb, wr: number, wg: number, wb: number): Rgb => {
  const y = (c[0] * wr + c[1] * wg + c[2] * wb) / (wr + wg + wb)
  return [y, y, y]
}

/** The usual black-and-white mix by hue (reds and greens 40 %, blues 20, yellows and cyans 60,
 *  magentas 80), then an S-curve from dark teal ink to white paper. */
const tealPrint = (c: Rgb): Rgb => {
  const [lo, mid, hi] = [...c].sort((a, b) => a - b)
  const strongest = [0.4, 0.4, 0.2][c.indexOf(hi)]
  const pair = [0.6, 0.8, 0.6][c.indexOf(lo)] // red missing = cyan, green = magenta, blue = yellow
  const y = Math.min(1, Math.max(0, lo + (hi - mid) * strongest + (mid - lo) * pair))
  const ink = (dark: number, p: number, q: number) => dark + (1 - dark) * (1 - (1 - y ** p) ** q)
  return [ink(0.063, 2.5, 2.7), ink(0.118, 2.6, 3.6), ink(0.107, 2.55, 3.4)]
}
/** Grey negative: the mean of the strongest and weakest channel, each through a falling curve. */
const greyNegative = (c: Rgb): Rgb => {
  const fall = (v: number) => (1 - Math.min(1, Math.max(0, v)) ** 1.15) ** 1.5
  const y = (fall(Math.max(...c)) + fall(Math.min(...c))) / 2
  return [y, y, y]
}

/* The two looks from a before/after reel (Dream Silk and Blooming Fields, used together there).
 * The colours were set by eye and checked against the reel's own before/after pictures. */
/** Pulls the glow's extra brightness back down into deep, soft tones. */
const silkTone = (c: Rgb): Rgb => pipe(c, (x) => brighten(x, -0.27), (x) => map(x, (v) => v * 0.96), (x) => saturation(x, 0.94))
/** Sunlit yellow over everything but blues, easing off in the brightest highlights. */
const sunlitFields = (c: Rgb): Rgb => {
  const w = (1 - smooth(0, 0.18, c[2] - c[0])) * (1 - 0.65 * smooth(0.7, 1, luma(c)))
  return pipe(c, (x) => balance(x, mix(-0.4, 1.0, w), -0.7), (x) => vibrance(x, 0.12))
}

export const FILTER_CATALOG: FilterDef[] = [
  /* Featured */
  {
    id: 'dream_silk',
    label: 'Dream Silk',
    category: 'Featured',
    defaultIntensity: 1,
    // Misty bloom around the light, silky detail, deep shadows.
    grade: silkTone,
    glow: 0.8,
    soften: 0.35
  },
  {
    id: 'blooming_fields',
    label: 'Blooming Fields',
    category: 'Featured',
    defaultIntensity: 1,
    // Golden light, orange reds, fresh yellow-greens; blues stay blue.
    grade: sunlitFields
  },
  {
    id: 'silk_fields',
    label: 'Silk + Fields',
    category: 'Featured',
    defaultIntensity: 1,
    // Both at once, as in the reel (a clip holds one filter).
    grade: (c) => sunlitFields(silkTone(c)),
    glow: 0.8,
    soften: 0.35
  },
  {
    id: 'rio_de_janeiro',
    label: 'Rio de Janeiro',
    category: 'Featured',
    defaultIntensity: 1,
    // Instagram's Stories filter of that name, measured from a before/after picture: purple
    // light from the top left turning pink, then orange. Lifts the shadows, leaves whites alone.
    grade: (c) => contrast(c, 0.12),
    wash: [[0.29, 0.13, 0.47], [0.46, 0.14, 0.37], [0.65, 0.24, 0.22]]
  },
  {
    id: 'clear_ii',
    label: 'Clear II',
    category: 'Featured',
    defaultIntensity: 0.8,
    // Clean, high-clarity: a touch brighter, crisper midtone contrast, colours that pop
    // without clipping skin.
    grade: (c) => pipe(c, (x) => brighten(x, 0.06), (x) => contrast(x, 0.12), (x) => vibrance(x, 0.35), (x) => balance(x, 0.03)),
    sharpen: 0.5
  },
  {
    id: 'shadow',
    label: 'Shadow',
    category: 'Featured',
    defaultIntensity: 0.8,
    // Softened, slightly darker and flatter, so text on top reads clearly.
    grade: (c) => pipe(c, (x) => exposure(x, -0.25), (x) => contrast(x, -0.12), (x) => saturation(x, 0.85), (x) => rolloff(x, 0.5)),
    soften: 0.45
  },
  {
    id: 'umber',
    label: 'Umber',
    category: 'Featured',
    defaultIntensity: 0.4,
    // Digital point-and-shoot flash: hot, slightly blown centre, hard contrast, cool-green
    // shadows against warm skin, dark corners and a little sensor noise.
    grade: (c) =>
      pipe(
        c,
        (x) => exposure(x, 0.25),
        (x) => contrast(x, 0.3, 0.45),
        (x) => splitTone(x, [0.42, 0.52, 0.56], [0.6, 0.52, 0.44], 0.7),
        (x) => saturation(x, 0.9)
      ),
    vignette: 0.55,
    grain: 0.25
  },
  {
    id: 'september_sunset',
    label: 'September sunset',
    category: 'Featured',
    defaultIntensity: 0.8,
    // Warm and soft: slightly lower brightness, contrast and brilliance, golden highlights,
    // small sharpen to keep it from going mushy.
    grade: (c) =>
      pipe(
        c,
        (x) => balance(x, 0.55, 0.12),
        (x) => exposure(x, -0.1),
        (x) => contrast(x, -0.1),
        (x) => rolloff(x, 0.45),
        (x) => splitTone(x, [0.5, 0.46, 0.5], [0.66, 0.52, 0.36], 0.55),
        (x) => fade(x, 0.25, [1, 0.85, 0.75])
      ),
    sharpen: 0.2
  },
  /* Life */
  {
    id: 'taro',
    label: 'Taro',
    category: 'Life',
    defaultIntensity: 0.8,
    // Pastel lavender: airy, low contrast, lifted lilac blacks, gentle magenta tint.
    grade: (c) => pipe(c, (x) => brighten(x, 0.12), (x) => contrast(x, -0.18), (x) => saturation(x, 0.75), (x) => balance(x, -0.15, 0.55), (x) => fade(x, 0.5, [0.85, 0.75, 1])),
  },
  {
    id: 'light_green',
    label: 'Light Green',
    category: 'Life',
    defaultIntensity: 0.8,
    // Bright, fresh greenery: lifted exposure, greens pushed lighter and yellower.
    grade: (c) => pipe(c, (x) => brighten(x, 0.15), (x) => hueBoost(x, greens, [1.05, 1.22, 0.9]), (x) => contrast(x, -0.05), (x) => vibrance(x, 0.2), (x) => balance(x, -0.05, -0.2))
  },
  {
    id: 'grey_orange',
    label: 'Grey Orange',
    category: 'Life',
    defaultIntensity: 0.8,
    // Muted grey world with orange kept alive (skin, signage), slate-blue shadows.
    grade: (c) => {
      const keep = clamp01(skinOrange(c))
      const desat = saturation(c, mix(0.35, 1.05, keep))
      return pipe(desat, (x) => splitTone(x, [0.44, 0.49, 0.56], [0.56, 0.5, 0.45], 0.5), (x) => contrast(x, 0.08), (x) => fade(x, 0.2, [0.8, 0.82, 0.86]))
    }
  },
  {
    id: 'gold_ivory',
    label: 'Gold Ivory',
    category: 'Life',
    defaultIntensity: 0.8,
    // Warm vintage: cream highlights, golden mids, softened contrast and faded blacks.
    grade: (c) =>
      pipe(c, (x) => balance(x, 0.4, 0.05), (x) => saturation(x, 0.85), (x) => contrast(x, -0.08), (x) => splitTone(x, [0.52, 0.48, 0.44], [0.6, 0.56, 0.44], 0.6), (x) => fade(x, 0.4, [0.95, 0.88, 0.75])),
    grain: 0.1
  },
  {
    id: 'fresh_lime',
    label: 'Fresh Lime',
    category: 'Life',
    defaultIntensity: 0.8,
    // Zesty everyday vlog look: bright, saturated, a citrus yellow-green cast in the highlights.
    grade: (c) => pipe(c, (x) => brighten(x, 0.1), (x) => vibrance(x, 0.4), (x) => splitTone(x, [0.48, 0.5, 0.52], [0.56, 0.6, 0.4], 0.5), (x) => contrast(x, 0.06))
  },
  /* Retro */
  {
    id: 'vhs',
    label: 'VHS',
    category: 'Retro',
    defaultIntensity: 0.8,
    // Tape: washed-out colour, lifted blue-grey blacks, crushed highlights, soft and noisy.
    grade: (c) => pipe(c, (x) => saturation(x, 0.7), (x) => balance(x, -0.1, 0.15), (x) => fade(x, 0.55, [0.7, 0.72, 0.85]), (x) => rolloff(x, 0.7), (x) => contrast(x, 0.05)),
    soften: 0.35,
    grain: 0.6,
    vignette: 0.25
  },
  /* Movies */
  {
    id: 'blue_grey',
    label: 'Blue Grey',
    category: 'Movies',
    defaultIntensity: 0.25,
    // Cool, desaturated, polished: steel shadows, neutral-cool highlights.
    grade: (c) => pipe(c, (x) => saturation(x, 0.55), (x) => balance(x, -0.45), (x) => splitTone(x, [0.42, 0.48, 0.6], [0.48, 0.5, 0.54], 0.7), (x) => contrast(x, 0.1))
  },
  {
    id: 'sicily',
    label: 'Sicily',
    category: 'Movies',
    defaultIntensity: 0.8,
    // Mediterranean golden hour: rich warm mids, teal shadows, saturated but soft whites.
    grade: (c) => pipe(c, (x) => balance(x, 0.35), (x) => splitTone(x, [0.4, 0.52, 0.56], [0.62, 0.54, 0.4], 0.7), (x) => vibrance(x, 0.25), (x) => contrast(x, 0.12), (x) => rolloff(x, 0.4))
  },
  {
    id: 'dune_1',
    label: 'Dune 1',
    category: 'Movies',
    defaultIntensity: 0.8,
    // Desert epic: everything pulled toward sand and rust, blues killed, heavy contrast.
    grade: (c) =>
      pipe(
        c,
        (x) => hueBoost(x, blues, [1.2, 1.05, 0.6]),
        (x) => saturation(x, 0.7),
        (x) => balance(x, 0.6, 0.05),
        (x) => contrast(x, 0.25, 0.42),
        (x) => splitTone(x, [0.5, 0.45, 0.4], [0.64, 0.54, 0.38], 0.6)
      ),
    vignette: 0.3
  },
  {
    id: 'love_city',
    label: 'Love City',
    category: 'Movies',
    defaultIntensity: 0.8,
    // Neon romance: magenta-pink highlights, violet shadows, punchy contrast.
    grade: (c) => pipe(c, (x) => balance(x, -0.05, 0.6), (x) => splitTone(x, [0.5, 0.42, 0.62], [0.64, 0.46, 0.56], 0.65), (x) => contrast(x, 0.18), (x) => vibrance(x, 0.3))
  },
  {
    id: 'bright_summer',
    label: 'Bright Summer',
    category: 'Movies',
    defaultIntensity: 0.8,
    // High-key summer: bright, warm, saturated sky and skin, soft highlights.
    grade: (c) => pipe(c, (x) => brighten(x, 0.22), (x) => balance(x, 0.25), (x) => vibrance(x, 0.45), (x) => rolloff(x, 0.5), (x) => contrast(x, 0.04))
  },
  /* ── Second set. How CapCut-style looks are built, from studying which adjustments they use:
     scene and skin are often graded separately, saturation is raised per hue rather than
     everywhere, and warm/cool looks tint mids and highlights more than shadows. The values
     below are anycut's own. ── */
  {
    id: 'vivid',
    label: 'Vivid',
    category: 'Featured',
    defaultIntensity: 0.8,
    // Strong colour everywhere except faces, which only gain a little warmth.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => vibrance(y, 0.7), (y) => contrast(y, 0.1)), (x) => pipe(x, (y) => vibrance(y, 0.2), (y) => brighten(y, 0.04))),
    sharpen: 0.25
  },
  {
    id: 'ultra_crisp',
    label: 'Ultra Crisp',
    category: 'Featured',
    defaultIntensity: 0.8,
    // Hi-res look: deeper mids, clean whites, extra detail.
    grade: (c) => pipe(c, (x) => contrast(x, 0.16, 0.55), (x) => vibrance(x, 0.3)),
    sharpen: 0.9
  },
  {
    id: 'creamy_warm',
    label: 'Creamy Warm',
    category: 'Featured',
    defaultIntensity: 0.8,
    // Milky blacks, buttery highlights, blues calmed down.
    grade: (c) => pipe(c, (x) => hueBoost(x, blues, [1.08, 1.04, 0.85]), (x) => balance(x, 0.3), (x) => brighten(x, 0.16), (x) => fade(x, 0.5, [1, 0.92, 0.76]), (x) => rolloff(x, 0.3)),
    soften: 0.12
  },
  {
    id: 'dreamy_dusk',
    label: 'Dreamy Dusk',
    category: 'Featured',
    defaultIntensity: 0.75,
    // The scene drops into a muted mauve evening while skin keeps its light.
    grade: (c) =>
      skinSafe(
        c,
        (x) => pipe(x, (y) => exposure(y, -0.4), (y) => saturation(y, 0.62), (y) => splitTone(y, [0.5, 0.45, 0.6], [0.6, 0.5, 0.5], 0.6), (y) => fade(y, 0.25, [0.85, 0.78, 1])),
        (x) => pipe(x, (y) => exposure(y, -0.14), (y) => saturation(y, 0.9), (y) => balance(y, 0.1, 0.1))
      ),
    soften: 0.25,
    vignette: 0.25
  },
  /* Portrait */
  {
    id: 'soft_skin',
    label: 'Soft Skin',
    category: 'Portrait',
    defaultIntensity: 0.8,
    // Lifts and evens skin; everything else is left close to neutral.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => brighten(y, 0.08), (y) => saturation(y, 0.95)), (x) => pipe(x, (y) => brighten(y, 0.2), (y) => saturation(y, 0.88), (y) => balance(y, 0.02, 0.08))),
    soften: 0.2
  },
  {
    id: 'peach_glow',
    label: 'Peach Glow',
    category: 'Portrait',
    defaultIntensity: 0.8,
    // Rosy-orange warmth in the highlights, gentle contrast.
    grade: (c) => pipe(c, (x) => brighten(x, 0.12), (x) => splitTone(x, [0.54, 0.48, 0.5], [0.62, 0.5, 0.46], 0.55), (x) => contrast(x, -0.06), (x) => vibrance(x, 0.12)),
    soften: 0.12
  },
  {
    id: 'honey_skin',
    label: 'Honey Skin',
    category: 'Portrait',
    defaultIntensity: 0.8,
    // Golden skin against slightly cooled, quieter surroundings.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => saturation(y, 0.8), (y) => balance(y, -0.08)), (x) => pipe(x, (y) => balance(y, 0.35), (y) => brighten(y, 0.08), (y) => vibrance(y, 0.15)))
  },
  {
    id: 'porcelain',
    label: 'Porcelain',
    category: 'Portrait',
    defaultIntensity: 0.75,
    // Pale, cool and luminous; reds are kept so lips don't wash out.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => brighten(y, 0.14), (y) => balance(y, -0.15)), (x) => pipe(x, (y) => brighten(y, 0.3), (y) => saturation(y, 0.65), (y) => balance(y, -0.12, 0.12))),
    soften: 0.15
  },
  {
    id: 'bronze_tan',
    label: 'Bronze Tan',
    category: 'Portrait',
    defaultIntensity: 0.75,
    // Deep sun-tanned skin, punchy warm contrast.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => balance(y, 0.18), (y) => contrast(y, 0.12)), (x) => pipe(x, (y) => exposure(y, -0.16), (y) => balance(y, 0.42), (y) => vibrance(y, 0.3), (y) => contrast(y, 0.12)))
  },
  {
    id: 'rose_blush',
    label: 'Rose Blush',
    category: 'Portrait',
    defaultIntensity: 0.75,
    // Pink cast with airy, lifted blacks.
    grade: (c) => pipe(c, (x) => balance(x, 0.05, 0.55), (x) => brighten(x, 0.14), (x) => saturation(x, 0.9), (x) => fade(x, 0.35, [1, 0.82, 0.9])),
    soften: 0.15
  },
  /* Scenery */
  {
    id: 'clear_sky',
    label: 'Clear Sky',
    category: 'Scenery',
    defaultIntensity: 0.8,
    // Rich blue skies and lively greens, with skin left alone.
    grade: (c) =>
      skinSafe(c, (x) => pipe(x, (y) => hueBoost(y, blues, [0.82, 1.02, 1.12]), (y) => hueBoost(y, greens, [0.95, 1.12, 0.88]), (y) => vibrance(y, 0.35), (y) => brighten(y, 0.05)), (x) => brighten(x, 0.05)),
    sharpen: 0.25
  },
  {
    id: 'deep_forest',
    label: 'Deep Forest',
    category: 'Scenery',
    defaultIntensity: 0.8,
    // Dark, cool greens with a misty green-blue shadow.
    grade: (c) => pipe(c, (x) => hueBoost(x, greens, [0.75, 0.88, 0.95]), (x) => exposure(x, -0.14), (x) => splitTone(x, [0.42, 0.54, 0.54], [0.5, 0.53, 0.47], 0.6), (x) => saturation(x, 0.85), (x) => contrast(x, 0.08)),
    vignette: 0.25
  },
  {
    id: 'golden_leaf',
    label: 'Golden Leaf',
    category: 'Scenery',
    defaultIntensity: 0.8,
    // Autumn: greens turn to amber, light turns to late afternoon.
    grade: (c) => pipe(c, (x) => hueBoost(x, greens, [1.5, 0.98, 0.7]), (x) => balance(x, 0.28), (x) => vibrance(x, 0.25), (x) => contrast(x, 0.08))
  },
  {
    id: 'sea_blue',
    label: 'Sea Blue',
    category: 'Scenery',
    defaultIntensity: 0.8,
    // Turquoise water: blues lean cyan, highlights stay clean and cool.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => hueBoost(y, blues, [0.7, 1.12, 1.04]), (y) => balance(y, -0.22, -0.1), (y) => vibrance(y, 0.3), (y) => brighten(y, 0.06)), (x) => pipe(x, (y) => balance(y, -0.05), (y) => brighten(y, 0.06)))
  },
  {
    id: 'spring_meadow',
    label: 'Spring Meadow',
    category: 'Scenery',
    defaultIntensity: 0.8,
    // Light yellow-green foliage, soft contrast, sunny but not orange.
    grade: (c) => pipe(c, (x) => brighten(x, 0.16), (x) => hueBoost(x, greens, [1.22, 1.14, 0.85]), (x) => splitTone(x, [0.49, 0.52, 0.5], [0.54, 0.55, 0.46], 0.45), (x) => contrast(x, -0.08), (x) => vibrance(x, 0.18))
  },
  {
    id: 'alpine_mist',
    label: 'Alpine Mist',
    category: 'Scenery',
    defaultIntensity: 0.8,
    // Cold morning haze: raised blue blacks and low colour.
    grade: (c) => pipe(c, (x) => saturation(x, 0.68), (x) => balance(x, -0.28), (x) => contrast(x, -0.1), (x) => fade(x, 0.6, [0.78, 0.88, 1])),
    soften: 0.1
  },
  /* Food */
  {
    id: 'fresh_plate',
    label: 'Fresh Plate',
    category: 'Food',
    defaultIntensity: 0.8,
    // Bright table light, crisp greens and reds.
    grade: (c) => pipe(c, (x) => brighten(x, 0.14), (x) => vibrance(x, 0.45), (x) => hueBoost(x, greens, [0.98, 1.08, 0.88]), (x) => contrast(x, 0.06), (x) => balance(x, 0.08)),
    sharpen: 0.35
  },
  {
    id: 'toasty',
    label: 'Toasty',
    category: 'Food',
    defaultIntensity: 0.8,
    // Baked and grilled food: deep orange mids, glossy contrast.
    grade: (c) => pipe(c, (x) => balance(x, 0.42, 0.04), (x) => vibrance(x, 0.35), (x) => contrast(x, 0.14, 0.45), (x) => rolloff(x, 0.3)),
    sharpen: 0.3
  },
  {
    id: 'sweet_cream',
    label: 'Sweet Cream',
    category: 'Food',
    defaultIntensity: 0.8,
    // Dessert pastels: pale, soft and faintly pink.
    grade: (c) => pipe(c, (x) => brighten(x, 0.24), (x) => saturation(x, 0.88), (x) => balance(x, 0.12, 0.18), (x) => fade(x, 0.35, [1, 0.92, 0.9]), (x) => contrast(x, -0.06))
  },
  {
    id: 'espresso',
    label: 'Espresso',
    category: 'Food',
    defaultIntensity: 0.8,
    // Café mood: brown shadows, dim warm light, dulled greens and blues.
    grade: (c) => pipe(c, (x) => saturation(x, 0.72), (x) => exposure(x, -0.15), (x) => splitTone(x, [0.58, 0.49, 0.42], [0.57, 0.52, 0.43], 0.7), (x) => contrast(x, 0.1)),
    vignette: 0.3
  },
  /* Night */
  {
    id: 'neon_night',
    label: 'Neon Night',
    category: 'Night',
    defaultIntensity: 0.8,
    // Violet-blue shadows under hot pink lights, saturated signs.
    grade: (c) => pipe(c, (x) => vibrance(x, 0.5), (x) => splitTone(x, [0.44, 0.44, 0.66], [0.66, 0.44, 0.58], 0.65), (x) => contrast(x, 0.2, 0.42))
  },
  {
    id: 'city_teal',
    label: 'City Teal',
    category: 'Night',
    defaultIntensity: 0.8,
    // Teal streets with lamps and skin kept warm.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => splitTone(y, [0.36, 0.54, 0.58], [0.54, 0.51, 0.46], 0.8), (y) => saturation(y, 0.9), (y) => contrast(y, 0.14, 0.45)), (x) => pipe(x, (y) => balance(y, 0.1), (y) => contrast(y, 0.08)))
  },
  {
    id: 'midnight_blue',
    label: 'Midnight Blue',
    category: 'Night',
    defaultIntensity: 0.75,
    // Day-for-night: darker, blue all the way through the mids.
    grade: (c) => pipe(c, (x) => exposure(x, -0.35), (x) => saturation(x, 0.65), (x) => balance(x, -0.7), (x) => splitTone(x, [0.42, 0.48, 0.64], [0.46, 0.5, 0.56], 0.6)),
    vignette: 0.35
  },
  {
    id: 'low_light',
    label: 'Low Light',
    category: 'Night',
    defaultIntensity: 0.75,
    // Dims a bright room around the subject; faces drop far less than the background.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => exposure(y, -0.45), (y) => saturation(y, 0.65), (y) => balance(y, 0.1)), (x) => pipe(x, (y) => exposure(y, -0.18), (y) => balance(y, 0.12))),
    vignette: 0.3
  },
  {
    id: 'amber_street',
    label: 'Amber Street',
    category: 'Night',
    defaultIntensity: 0.8,
    // Sodium lamps: amber highlights over green-black shadows.
    grade: (c) => pipe(c, (x) => saturation(x, 0.85), (x) => balance(x, 0.3), (x) => splitTone(x, [0.46, 0.53, 0.46], [0.7, 0.54, 0.3], 0.7), (x) => contrast(x, 0.18, 0.45)),
    grain: 0.15
  },
  /* Movies */
  {
    id: 'teal_orange',
    label: 'Teal & Orange',
    category: 'Movies',
    defaultIntensity: 0.75,
    // Blockbuster split: warm skin pushed against a teal world.
    grade: (c) => skinSafe(c, (x) => pipe(x, (y) => splitTone(y, [0.34, 0.55, 0.6], [0.6, 0.52, 0.42], 0.75), (y) => contrast(y, 0.12)), (x) => pipe(x, (y) => balance(y, 0.25), (y) => vibrance(y, 0.2), (y) => contrast(y, 0.06)))
  },
  {
    id: 'silver_screen',
    label: 'Silver Screen',
    category: 'Movies',
    defaultIntensity: 0.8,
    // Bleach-bypass style: hard contrast with most of the colour stripped out.
    grade: (c) => pipe(c, (x) => saturation(x, 0.42), (x) => contrast(x, 0.32, 0.48), (x) => rolloff(x, 0.25)),
    sharpen: 0.2,
    grain: 0.2
  },
  {
    id: 'cold_case',
    label: 'Cold Case',
    category: 'Movies',
    defaultIntensity: 0.75,
    // Thriller: green-cyan mids, dark and drained.
    grade: (c) => pipe(c, (x) => exposure(x, -0.18), (x) => saturation(x, 0.6), (x) => balance(x, -0.25, -0.35), (x) => contrast(x, 0.14), (x) => fade(x, 0.15, [0.75, 0.95, 1])),
    vignette: 0.25
  },
  {
    id: 'woody_brown',
    label: 'Woody Brown',
    category: 'Movies',
    defaultIntensity: 0.75,
    // Red-brown timber mids fading to pale gold highlights.
    grade: (c) => pipe(c, (x) => brighten(x, 0.08), (x) => balance(x, 0.38, 0.18), (x) => splitTone(x, [0.58, 0.47, 0.44], [0.56, 0.54, 0.43], 0.55), (x) => contrast(x, 0.14))
  },
  /* Retro */
  {
    id: 'warm_film',
    label: 'Warm Film',
    category: 'Retro',
    defaultIntensity: 0.8,
    // Consumer print film: warm mids, olive greens, fine grain.
    grade: (c) => pipe(c, (x) => hueBoost(x, greens, [1.12, 0.97, 0.85]), (x) => balance(x, 0.25), (x) => fade(x, 0.3, [0.95, 0.85, 0.75]), (x) => rolloff(x, 0.5), (x) => vibrance(x, 0.12)),
    grain: 0.3
  },
  {
    id: 'faded_film',
    label: 'Faded Film',
    category: 'Retro',
    defaultIntensity: 0.8,
    // Old print left in the sun: flat, greenish blacks and yellowed whites.
    grade: (c) => pipe(c, (x) => saturation(x, 0.68), (x) => contrast(x, -0.18), (x) => fade(x, 0.65, [0.82, 0.95, 0.85]), (x) => splitTone(x, [0.5, 0.52, 0.5], [0.55, 0.54, 0.44], 0.5)),
    grain: 0.25
  },
  {
    id: 'instant_photo',
    label: 'Instant Photo',
    category: 'Retro',
    defaultIntensity: 0.8,
    // Instant print: cyan-leaning shadows, creamy highlights, soft focus.
    grade: (c) => pipe(c, (x) => brighten(x, 0.1), (x) => splitTone(x, [0.44, 0.52, 0.56], [0.58, 0.54, 0.44], 0.65), (x) => saturation(x, 0.82), (x) => fade(x, 0.4, [0.8, 0.9, 0.95])),
    soften: 0.2,
    vignette: 0.35
  },
  {
    id: 'pocket_flash',
    label: 'Pocket Flash',
    category: 'Retro',
    defaultIntensity: 0.75,
    // Early-2000s compact camera: cold flash, harsh whites, noisy blacks.
    grade: (c) => pipe(c, (x) => exposure(x, 0.18), (x) => balance(x, -0.2, 0.08), (x) => contrast(x, 0.22, 0.48), (x) => vibrance(x, 0.2)),
    sharpen: 0.5,
    grain: 0.3,
    vignette: 0.3
  },
  {
    id: 'cross_process',
    label: 'Cross Process',
    category: 'Retro',
    defaultIntensity: 0.7,
    // Wrong-chemistry slide film: blue-green shadows, yellow highlights, loud colour.
    grade: (c) => pipe(c, (x) => contrast(x, 0.2), (x) => splitTone(x, [0.36, 0.52, 0.66], [0.6, 0.6, 0.34], 0.75), (x) => vibrance(x, 0.3)),
    grain: 0.15
  },
  {
    id: 'retro_halftone',
    label: 'Retro Halftone',
    category: 'Retro',
    defaultIntensity: 1,
    // Cheap colour print: crushed blacks, loud mids, pale green paper, all through a dot screen.
    grade: (c) => pipe(c, (x) => contrast(x, 0.28, 0.4), (x) => vibrance(x, 0.4), (x) => splitTone(x, [0.5, 0.5, 0.5], [0.44, 0.55, 0.42], 0.55), (x) => map(x, (v) => Math.min(1, v) * 0.94)),
    halftone: 1,
    grain: 0.2
  },
  {
    id: 'negative',
    label: 'Negative',
    category: 'Retro',
    defaultIntensity: 1,
    // Every colour swapped for its opposite.
    grade: (c) => map(c, (v) => 1 - v)
  },
  {
    id: 'film_negative',
    label: 'Film Negative',
    category: 'Retro',
    defaultIntensity: 1,
    // A one-colour teal negative with deep contrast.
    grade: (c) => tealPrint(map(c, (v) => 1 - Math.min(1, Math.max(0, v))))
  },
  {
    id: 'bw_negative',
    label: 'B&W Negative',
    category: 'Retro',
    defaultIntensity: 1,
    // A grey negative with bright shadows.
    grade: greyNegative
  },
  /* B&W */
  {
    id: 'classic_mono',
    label: 'Classic Mono',
    category: 'B&W',
    defaultIntensity: 1,
    // Balanced black and white with a little snap.
    grade: (c) => contrast(mono(c, 0.35, 0.5, 0.15), 0.1)
  },
  {
    id: 'noir',
    label: 'Noir',
    category: 'B&W',
    defaultIntensity: 1,
    // Red-filter mix: black skies, bright skin, hard contrast.
    grade: (c) => contrast(mono(c, 0.65, 0.3, 0.05), 0.42, 0.52),
    grain: 0.25,
    vignette: 0.45
  },
  {
    id: 'soft_grey',
    label: 'Soft Grey',
    category: 'B&W',
    defaultIntensity: 1,
    // Low-contrast greys with lifted blacks.
    grade: (c) => pipe(mono(c, 0.4, 0.45, 0.15), (x) => brighten(x, 0.1), (x) => contrast(x, -0.15), (x) => fade(x, 0.4)),
    soften: 0.15
  },
  {
    id: 'silver_tone',
    label: 'Silver Tone',
    category: 'B&W',
    defaultIntensity: 1,
    // Cool metallic greys, crisp edges.
    grade: (c) => pipe(mono(c, 0.3, 0.5, 0.2), (x) => contrast(x, 0.18), (x) => splitTone(x, [0.47, 0.49, 0.56], [0.48, 0.5, 0.53], 0.6)),
    sharpen: 0.4
  },
  {
    id: 'sepia',
    label: 'Sepia',
    category: 'B&W',
    defaultIntensity: 1,
    // Brown-toned antique print.
    grade: (c) => pipe(mono(c, 0.35, 0.5, 0.15), (x) => balance(x, 0.55), (x) => fade(x, 0.3, [1, 0.88, 0.7]), (x) => rolloff(x, 0.3)),
    grain: 0.2,
    vignette: 0.25
  }
]

export const FILTER_CATEGORIES = ['Featured', 'Portrait', 'Life', 'Scenery', 'Food', 'Night', 'Movies', 'Retro', 'B&W'] as const

export function filterDef(id: string | undefined): FilterDef | undefined {
  return id ? FILTER_CATALOG.find((f) => f.id === id) : undefined
}

/** Applies a filter's colour grade at `intensity` to one colour (what a LUT cell stores). */
export function gradeColor(def: FilterDef, c: Rgb, intensity: number): Rgb {
  const g = def.grade(c)
  return [clamp01(mix(c[0], g[0], intensity)), clamp01(mix(c[1], g[1], intensity)), clamp01(mix(c[2], g[2], intensity))]
}

export const LUT_SIZE = 33

/** Any colour function as an RGB 3D LUT: index ((b·N + g)·N + r)·3, the .cube order (red
 *  fastest). */
export function buildLutFrom(fn: (c: Rgb) => Rgb, size = LUT_SIZE): Float32Array {
  const lut = new Float32Array(size * size * size * 3)
  const n = size - 1
  let i = 0
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const o = fn([r / n, g / n, b / n])
        lut[i++] = o[0]
        lut[i++] = o[1]
        lut[i++] = o[2]
      }
  return lut
}

/** The filter's colour grade at `intensity` as an RGB 3D LUT. */
export function buildLut(def: FilterDef, intensity: number, size = LUT_SIZE): Float32Array {
  return buildLutFrom((c) => gradeColor(def, c, intensity), size)
}

/** A LUT as Adobe/Resolve .cube text (what ffmpeg's lut3d reads). */
export function lutToCube(lut: Float32Array, size = LUT_SIZE, title = 'anycut'): string {
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`]
  for (let i = 0; i < lut.length; i += 3) lines.push(`${lut[i].toFixed(5)} ${lut[i + 1].toFixed(5)} ${lut[i + 2].toFixed(5)}`)
  return lines.join('\n') + '\n'
}

/** Stable name for a filter+intensity LUT file (export writes each one once). */
export function lutFileName(id: string, intensity: number): string {
  return `${id}-${Math.round(intensity * 100)}.cube`
}

/** Spatial finishing amounts at an intensity. */
export function filterFinish(def: FilterDef, intensity: number) {
  return {
    sharpen: (def.sharpen ?? 0) * intensity,
    soften: (def.soften ?? 0) * intensity,
    glow: (def.glow ?? 0) * intensity,
    halftone: (def.halftone ?? 0) * intensity,
    wash: def.wash ? (def.wash.map((c) => map(c, (v) => v * intensity)) as Wash) : null,
    grain: (def.grain ?? 0) * intensity,
    vignette: (def.vignette ?? 0) * intensity
  }
}

/** Glow's Gaussian sigma, as a fraction of the clip's height. */
export const GLOW_SIGMA = 0.02

/** Halftone: dot spacing as a fraction of the clip's shorter side, and dot edge hardness. */
export const HALFTONE_PITCH = 0.0065
export const HALFTONE_HARDNESS = 2.5
/** How much of a pixel of brightness `luma01` shows through at (x, y), given in dot spacings. The
 *  shader and the export graph repeat this formula. */
export const halftoneMask = (luma01: number, x: number, y: number) => {
  const s = 0.5 + 0.25 * (Math.cos((x + y) * Math.SQRT2 * Math.PI) + Math.cos((x - y) * Math.SQRT2 * Math.PI))
  return clamp01((luma01 + s - 1) * HALFTONE_HARDNESS + 0.5)
}

/** The wash's light at (x, y), each 0..1 from the top left. Screened on: c + light·(1 − c). The
 *  shader and the export graph repeat this formula. */
export const washLight = (wash: Wash, x: number, y: number): Rgb => {
  const t = x + y // 0 top left, 1 on the middle diagonal, 2 bottom right
  return map(wash[0], (v, i) => (t < 1 ? mix(v, wash[1][i], t) : mix(wash[1][i], wash[2][i], t - 1)))
}

/** ffmpeg `vignette` angle for an amount (the preview shader uses the same cos⁴ falloff). */
export const vignetteAngle = (amount: number) => amount * (Math.PI / 3)
