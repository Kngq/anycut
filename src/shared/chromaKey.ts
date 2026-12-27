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

export const DEFAULT_CHROMA_KEY: ChromaKey = { color: '#00b140', strength: 0.4, softness: 0.25, spill: 0.5 }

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
