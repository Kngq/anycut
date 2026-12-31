/**
 * Green screen (MediaClip.chromaKey): the one definition of the maths that preview
 * (renderer/chromaKeyRenderer.ts) and export (shared/layerGraph.ts) both use.
 *
 * Alpha follows the formula ffmpeg documents for its `chromakey` filter, so export runs that filter
 * and the shader repeats it: the distance between a pixel's chroma and the key's chroma, averaged
 * over the 3×3 pixels around it, goes through a linear ramp `similarity … similarity + blend`.
 * Chroma is 8-bit limited-range Rec. 709, the space the export graph works in.
 *
 * Spill suppression is ours: a pure colour → colour function, which export bakes into a LUT.
 */
import type { ChromaKey } from './types'
import type { Rgb } from './filters'

export const DEFAULT_CHROMA_KEY: ChromaKey = { color: '#00b140', strength: 0.4, softness: 0.25, spill: 0.8 }

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** '#rrggbb' → 0..1 RGB (green when it isn't a colour). */
export function parseHex(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  const n = parseInt(m ? m[1] : '00b140', 16)
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

export function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`
}

const KR = 0.2126
const KB = 0.0722
const luma = (c: Rgb) => KR * c[0] + (1 - KR - KB) * c[1] + KB * c[2]
/** Rec. 709 colour-difference pair, each -0.5..0.5. */
function chroma(c: Rgb): [number, number] {
  const y = luma(c)
  return [(c[2] - y) / (2 * (1 - KB)), (c[0] - y) / (2 * (1 - KR))]
}

/** Distances are fractions of the 8-bit chroma plane's diagonal, as in ffmpeg. */
const DIAG = 255 * Math.SQRT2
/** Greys have no chroma to key on; treat a weakly coloured key as at least this far from grey. */
const MIN_KEY_DISTANCE = 0.06

export interface KeyParams {
  /** Key colour as 8-bit limited-range Y, U, V. */
  y: number
  u: number
  v: number
  similarity: number
  blend: number
  spill: number
}

/** The filter values for a clip's settings, or null when the key does nothing (strength 0). Strength
 *  and softness scale with how colourful the key is: 1 reaches from the key all the way to grey. */
export function keyParams(key: ChromaKey): KeyParams | null {
  const strength = clamp01(key.strength)
  if (strength <= 0) return null
  const c = parseHex(key.color)
  const [pb, pr] = chroma(c)
  const u = Math.round(128 + 224 * pb)
  const v = Math.round(128 + 224 * pr)
  const reach = Math.max(MIN_KEY_DISTANCE, Math.hypot(u - 128, v - 128) / DIAG)
  // The soft edge opens up over the first tenth of Strength, so 0 → 0.01 doesn't jump.
  const blend = reach * clamp01(key.softness) * Math.min(1, strength * 10)
  return {
    y: Math.round(16 + 219 * luma(c)),
    u,
    v,
    similarity: Number(Math.max(1e-5, reach * strength).toFixed(5)),
    blend: blend < 0.0005 ? 0 : Number(blend.toFixed(5)),
    spill: clamp01(key.spill)
  }
}

/** Trim edge in pixels of a w × h picture: each one takes the outermost ring of pixels off the subject. */
export function trimPixels(key: ChromaKey, w: number, h: number): number {
  return Math.round((clamp01(key.trim ?? 0) * Math.min(w, h)) / 150)
}

/** Below this much colour (0..0.5) a pick is close to grey: the key would take whites, greys and blacks with it. */
const GREYISH = 0.08
export function isGreyish(hex: string): boolean {
  return Math.hypot(...chroma(parseHex(hex))) < GREYISH
}

/** How far a colour is from the key, in Strength's own units: a Strength above it removes the colour. */
function strengthNeeded(p: KeyParams, reach: number, r: number, g: number, b: number): number {
  const [pb, pr] = chroma([r / 255, g / 255, b / 255])
  return Math.hypot(224 * pb + 128 - p.u, 224 * pr + 128 - p.v) / DIAG / reach
}

/**
 * The Strength that suits a picture: where the soft edge above it catches the fewest pixels, so the
 * cut runs through the gap between backdrop and subject. `picked` (RGBA pixels, like `frame`) are
 * ones the user pointed at as backdrop, nearly all of which must go.
 */
export function autoStrength(color: string, frame: ArrayLike<number>, picked?: ArrayLike<number>): number {
  const p = keyParams({ ...DEFAULT_CHROMA_KEY, color })!
  const reach = p.similarity / DEFAULT_CHROMA_KEY.strength
  const BINS = 100
  const counts = new Array<number>(BINS * 2).fill(0)
  for (let i = 0; i < frame.length; i += 4) {
    if (frame[i + 3] < 128) continue
    counts[Math.min(counts.length - 1, Math.floor(strengthNeeded(p, reach, frame[i], frame[i + 1], frame[i + 2]) * BINS))]++
  }
  let from = 15
  if (picked?.length) {
    const need: number[] = []
    for (let i = 0; i < picked.length; i += 4) need.push(strengthNeeded(p, reach, picked[i], picked[i + 1], picked[i + 2]))
    need.sort((a, b) => a - b)
    from = Math.min(75, Math.max(from, Math.ceil(need[Math.ceil((need.length - 1) * 0.98)] * BINS) + 3))
  }
  const ramp = Math.round(DEFAULT_CHROMA_KEY.softness * BINS)
  const total = Math.max(1, frame.length / 4)
  let best = from
  let bestCost = Infinity
  for (let s = from; s <= 75; s++) {
    let caught = 0
    for (let i = s; i < s + ramp; i++) caught += counts[i]
    // Ties (a clean studio backdrop) go to the usual value.
    const cost = caught / total + 0.0004 * Math.abs(s - 40)
    if (cost < bestCost) {
      bestCost = cost
      best = s
    }
  }
  return best / BINS
}

/** The colour of a plain, strongly coloured backdrop, judged by the picture's top and side edges
 *  (RGBA pixels); null when there isn't one. */
export function findBackdrop(frame: ArrayLike<number>, w: number, h: number): string | null {
  const edge = Math.max(1, Math.round(Math.min(w, h) * 0.06))
  const STEP = 0.04
  const N = 27
  const counts = new Array<number>(N * N).fill(0)
  const pixels: { i: number; bin: number }[] = []
  let seen = 0
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (y >= edge && x >= edge && x < w - edge) continue
      const i = (y * w + x) * 4
      seen++
      if (frame[i + 3] < 128) continue
      const [pb, pr] = chroma([frame[i] / 255, frame[i + 1] / 255, frame[i + 2] / 255])
      if (Math.hypot(pb, pr) < GREYISH * 1.25) continue
      const bin = Math.round(pr / STEP + 13) * N + Math.round(pb / STEP + 13)
      counts[bin]++
      pixels.push({ i, bin })
    }
  const near = (a: number, b: number) => Math.abs((a % N) - (b % N)) <= 1 && Math.abs(Math.floor(a / N) - Math.floor(b / N)) <= 1
  let peak = 0
  for (let b = 1; b < counts.length; b++) if (counts[b] > counts[peak]) peak = b
  const own = pixels.filter((q) => near(q.bin, peak))
  if (own.length < seen * 0.45) return null
  const sum = [0, 0, 0]
  for (const { i } of own) for (let c = 0; c < 3; c++) sum[c] += frame[i + c]
  return toHex(sum[0] / own.length, sum[1] / own.length, sum[2] / own.length)
}

/** Alpha (0..1) of a flat area of colour `c`. */
export function keyAlpha(p: KeyParams, c: Rgb): number {
  const [pb, pr] = chroma(c)
  const d = Math.hypot(224 * pb + 128 - p.u, 224 * pr + 128 - p.v) / DIAG
  return p.blend > 0 ? clamp01((d - p.similarity) / p.blend) : d > p.similarity ? 1 : 0
}

/** How far a colour may lean away from the key's hue before it no longer counts as spill. */
const SPILL_CONE = 0.5

/** Takes key-coloured light off a colour: the part of its chroma that points along the key's hue
 *  (less an allowance for colours leaning elsewhere, so skin and yellow survive) is removed.
 *  Brightness is kept, so the key colour itself turns grey. */
export function despill(p: KeyParams, c: Rgb): Rgb {
  const n = Math.hypot(p.u - 128, p.v - 128)
  if (p.spill <= 0 || n < 1) return c
  const ku = (p.u - 128) / n
  const kv = (p.v - 128) / n
  const [pb, pr] = chroma(c)
  const along = pb * ku + pr * kv
  const across = Math.abs(pb * kv - pr * ku)
  const cut = Math.max(0, along - SPILL_CONE * across) * p.spill
  const b2 = pb - cut * ku
  const r2 = pr - cut * kv
  const y = luma(c)
  const r = y + 2 * (1 - KR) * r2
  const b = y + 2 * (1 - KB) * b2
  return [clamp01(r), clamp01((y - KR * r - KB * b) / (1 - KR - KB)), clamp01(b)]
}

/** keyAlpha's distance and despill() for the preview shader; needs uniforms `uKey` (u, v,
 *  similarity, blend) and `uSpill`. */
export const KEY_GLSL = `
const vec3 KEY_LUMA = vec3(${KR}, ${(1 - KR - KB).toFixed(4)}, ${KB});
vec2 keyChroma(vec3 c) {
  float y = dot(c, KEY_LUMA);
  return vec2((c.b - y) / ${(2 * (1 - KB)).toFixed(4)}, (c.r - y) / ${(2 * (1 - KR)).toFixed(4)});
}
float keyDistance(vec3 c) {
  return length(floor(keyChroma(c) * 224.0 + 128.5) - uKey.xy) / ${DIAG.toFixed(5)};
}
float keyRamp(float d) {
  return uKey.w > 0.0 ? clamp((d - uKey.z) / uKey.w, 0.0, 1.0) : (d > uKey.z ? 1.0 : 0.0);
}
vec3 despill(vec3 c) {
  vec2 k = uKey.xy - 128.0;
  float n = length(k);
  if (uSpill <= 0.0 || n < 1.0) return c;
  k /= n;
  vec2 p = keyChroma(c);
  float cut = max(0.0, dot(p, k) - ${SPILL_CONE.toFixed(2)} * abs(p.x * k.y - p.y * k.x)) * uSpill;
  p -= cut * k;
  float y = dot(c, KEY_LUMA);
  float r = y + ${(2 * (1 - KR)).toFixed(4)} * p.y;
  float b = y + ${(2 * (1 - KB)).toFixed(4)} * p.x;
  return clamp(vec3(r, (y - KEY_LUMA.r * r - KEY_LUMA.b * b) / KEY_LUMA.g, b), 0.0, 1.0);
}`
