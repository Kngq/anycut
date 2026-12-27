/**
 * Adjust (Inspector → Adjust), reimplemented from CapCut's own effect bundle
 * (CapCut.app/Contents/Resources/DefaultAdjustBundle/FC). The slider → shader-parameter maths
 * and the per-pixel formulas below are ports of its Lua scripts and GLSL:
 *
 *   AmazingFeature_adjustColor  temperature / tint / saturation / exposure (brightness) /
 *                               contrast / highlight / shadow / whites / blacks / brilliance
 *                               (light sensation) / fade
 *   AmazingFeature_hsl          the eight-colour HSL panel
 *   AmazingFeature_curves       luma + RGB curves
 *   AmazingFeature_sharpen / _clear (clarity) / _particle / _vignetting   the "Effects" group
 *
 * Everything that is a per-pixel colour function (curves → basic colour → HSL → imported LUT →
 * skin tone protection) composes into ONE 3D LUT together with the clip's Filter, which the
 * preview samples on the GPU and export feeds to ffmpeg's lut3d (shared/filters.ts). Sharpen,
 * clarity, particles and vignette depend on neighbouring pixels or position, so they run as
 * spatial passes after the LUT, with the same maths in the preview shader and the export graph.
 *
 * Where CapCut's own data isn't something we ship (the two Brilliance LUT images, the skin
 * segmentation model, the curve editor's spline code inside the native library), this file
 * uses our own fitted equivalent, noted at each spot.
 */
import type { ClipAdjust, CurveChannel, CurvePoints, HslColor, HslShift } from './types'
import type { Rgb } from './filters'

/* ───────────────────────── sliders ───────────────────────── */

export type BasicKey =
  | 'temperature'
  | 'tint'
  | 'saturation'
  | 'exposure'
  | 'contrast'
  | 'highlight'
  | 'shadow'
  | 'whites'
  | 'blacks'
  | 'brilliance'
  | 'sharpen'
  | 'clarity'
  | 'particles'
  | 'fade'
  | 'vignette'

export interface BasicSlider {
  key: BasicKey
  label: string
  group: 'color' | 'lightness' | 'effects'
  min: number
  max: number
}

/** CapCut's Basic tab, in its order and with its slider ranges. */
export const BASIC_SLIDERS: BasicSlider[] = [
  { key: 'temperature', label: 'Temp', group: 'color', min: -50, max: 50 },
  { key: 'tint', label: 'Tint', group: 'color', min: -50, max: 50 },
  { key: 'saturation', label: 'Saturation', group: 'color', min: -50, max: 50 },
  { key: 'exposure', label: 'Exposure', group: 'lightness', min: -50, max: 50 },
  { key: 'contrast', label: 'Contrast', group: 'lightness', min: -50, max: 50 },
  { key: 'highlight', label: 'Highlight', group: 'lightness', min: -50, max: 50 },
  { key: 'shadow', label: 'Shadow', group: 'lightness', min: -50, max: 50 },
  { key: 'whites', label: 'Whites', group: 'lightness', min: -50, max: 50 },
  { key: 'blacks', label: 'Blacks', group: 'lightness', min: -50, max: 50 },
  { key: 'brilliance', label: 'Brilliance', group: 'lightness', min: -50, max: 50 },
  { key: 'sharpen', label: 'Sharpen', group: 'effects', min: 0, max: 100 },
  { key: 'clarity', label: 'Clarity', group: 'effects', min: 0, max: 100 },
  { key: 'particles', label: 'Particles', group: 'effects', min: 0, max: 100 },
  { key: 'fade', label: 'Fade', group: 'effects', min: 0, max: 100 },
  { key: 'vignette', label: 'Vignette', group: 'effects', min: -50, max: 50 }
]

/** A slider's value as CapCut's effect intensity: -1..1 (bipolar) or 0..1 (one-sided). */
export function adjustIntensity(adj: ClipAdjust | undefined, key: BasicKey): number {
  const v = adj?.[key] ?? 0
  const s = BASIC_SLIDERS.find((b) => b.key === key)!
  return Math.min(1, Math.max(s.min < 0 ? -1 : 0, v / s.max))
}

export const HSL_COLORS: { id: HslColor; label: string; swatch: string }[] = [
  { id: 'red', label: 'Red', swatch: '#f0433a' },
  { id: 'orange', label: 'Orange', swatch: '#f7922c' },
  { id: 'yellow', label: 'Yellow', swatch: '#f6d63b' },
  { id: 'green', label: 'Green', swatch: '#41c449' },
  { id: 'cyan', label: 'Cyan', swatch: '#3fd0d8' },
  { id: 'blue', label: 'Blue', swatch: '#3478f6' },
  { id: 'purple', label: 'Purple', swatch: '#8e4cf0' },
  { id: 'magenta', label: 'Magenta', swatch: '#e544c8' }
]

export const CURVE_CHANNELS: { id: CurveChannel; label: string; color: string }[] = [
  { id: 'y', label: 'Luma', color: '#ffffff' },
  { id: 'r', label: 'Red', color: '#ff5b5b' },
  { id: 'g', label: 'Green', color: '#3fd16b' },
  { id: 'b', label: 'Blue', color: '#4c8dff' }
]

export const IDENTITY_CURVE: CurvePoints = [
  [0, 0],
  [1, 1]
]

/* ───────────────────────── small helpers ───────────────────────── */

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)
const clamp01 = (v: number) => clamp(v, 0, 1)
const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}
const EPS = 1e-5
type Mat3 = [Rgb, Rgb, Rgb]

const matVec = (m: Mat3, v: Rgb): Rgb => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2]
]
const matMul = (a: Mat3, b: Mat3): Mat3 =>
  [0, 1, 2].map((i) => [0, 1, 2].map((j) => a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j])) as Mat3

/* ───────────────────────── Basic: colour + lightness ───────────────────────── */

// Robertson's isotherm table (mired, u, v, slope) CapCut's adjustColor script interpolates.
const TT_TABLE = [
  0, 0.18006, 0.26352, -0.24341, 10, 0.18066, 0.26589, -0.25479, 20, 0.18133, 0.26846, -0.26876, 30, 0.18208, 0.27119, -0.28539, 40, 0.18293,
  0.27407, -0.3047, 50, 0.18388, 0.27709, -0.32675, 60, 0.18494, 0.28021, -0.35156, 70, 0.18611, 0.28342, -0.37915, 80, 0.1874, 0.28668,
  -0.40955, 90, 0.1888, 0.28997, -0.44278, 100, 0.19032, 0.29326, -0.47888, 125, 0.19462, 0.30141, -0.58204, 150, 0.19962, 0.30921, -0.70471,
  175, 0.20525, 0.31647, -0.84901, 200, 0.21142, 0.32312, -1.0182, 225, 0.21807, 0.32909, -1.2168, 250, 0.22511, 0.33439, -1.4512, 275, 0.23247,
  0.33904, -1.7298, 300, 0.2401, 0.34308, -2.0637, 325, 0.24792, 0.34655, -2.4681, 350, 0.25591, 0.34951, -2.9641, 375, 0.264, 0.352, -3.5814,
  400, 0.27218, 0.35407, -4.3633, 425, 0.28039, 0.35577, -5.3762, 450, 0.28863, 0.35714, -6.7262, 475, 0.29685, 0.35823, -8.5955, 500, 0.30505,
  0.35907, -11.324, 525, 0.3132, 0.35968, -15.628, 550, 0.32129, 0.36011, -23.325, 575, 0.32931, 0.36038, -40.77, 600, 0.33724, 0.36051, -116.45
]
const TT_A: Mat3 = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296]
]
const TT_B: Mat3 = [
  [0.987, -0.1471, 0.16],
  [0.4323, 0.5184, 0.0493],
  [-0.0085, 0.04, 0.9685]
]
const TT_P: Mat3 = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
  [0.019330818715591832, 0.11919477979462598, 0.9505321522496607]
]
const TT_Q: Mat3 = [
  [3.2409699419045213, -1.5373831775700935, -0.4986107602930033],
  [-0.9692436362808796, 1.8759675015077208, 0.04155505740717562],
  [0.05563007969699364, -0.20397695888897655, 1.0569715142428784]
]

/** computeTemperatureTintVec3, with Lua's 1-based table indices kept (L(i) = TT_TABLE[i-1]). */
function ttVec3(temperature: number, tint: number): Rgb {
  const L = (i: number) => TT_TABLE[i - 1]
  const x = 1e6 / temperature
  const y = tint * 0.0001
  let index = 5
  let data = L(index)
  index += 4
  while (data <= x && index < TT_TABLE.length + 1) {
    data = L(index)
    index += 4
  }
  let factor = (data - x) / (data - L(index - 8))
  let t1 = [mix(L(index - 3), L(index - 7), factor), mix(L(index - 2), L(index - 6), factor)]
  let a = L(index - 5)
  let b = L(index - 1)
  const sqA = Math.sqrt(a * a + 1)
  const sqB = Math.sqrt(b * b + 1)
  const t2 = [mix(1 / sqB, 1 / sqA, factor), mix(b / sqB, a / sqA, factor)]
  factor = Math.hypot(t2[0], t2[1])
  t1 = [(y * t2[0]) / factor + t1[0], (y * t2[1]) / factor + t1[1]]
  const d = -4 * t1[1] + t1[0] + 2
  a = clamp((t1[0] * 1.5) / d, 0.000001, 0.999999)
  b = clamp(t1[1] / d, 0.000001, 0.999999)
  if (a + b > 0.999999) {
    const t = 0.999999 / (a + b)
    a /= t
    b /= t
  }
  return [a / b, 1, (1 - a - b) / b]
}

function ttMatrix(temperatureIntensity: number, tintIntensity: number): Mat3 {
  const t = clamp(temperatureIntensity, -1, 1)
  const temperature = 6500 - 1970 * t + 876 * t * t - 2630 * t * t * t
  const tint = clamp(tintIntensity, -1, 1) * 100
  const v = matVec(TT_A, ttVec3(temperature, tint))
  const vb = matVec(TT_A, ttVec3(6500, 0))
  const D: Mat3 = [
    [v[0] / vb[0], 0, 0],
    [0, v[1] / vb[1], 0],
    [0, 0, v[2] / vb[2]]
  ]
  let m = matMul(D, TT_A)
  m = matMul(TT_B, m)
  m = matMul(m, TT_P)
  return matMul(TT_Q, m)
}

function brightnessParam(i: number): number {
  if (i > 0 && i <= 0.7) return 0.3 * i
  if (i > 0.7 && i <= 1) return 0.6333 * i - 0.2333
  return i
}

const contrastXFactor = (p: number) => Math.exp(8.33 * p - 12.16) + 5.82 * p - 1.72
function contrastSigmoid(x: number, xf: number, pivot: number) {
  const s = 1 / (1 + Math.exp(-xf * (x - pivot)))
  return { y: s + pivot - 0.5, k: xf * s * (1 - s) }
}
const CONTRAST_PIVOT = 0.435
function contrastParams(intensity: number) {
  const param = intensity <= 0 ? intensity * 0.4 + 1 : intensity * 0.6 + 1
  const xf = contrastXFactor(param)
  const l = contrastSigmoid(0, xf, CONTRAST_PIVOT)
  const r = contrastSigmoid(1, xf, CONTRAST_PIVOT)
  const p = contrastSigmoid(CONTRAST_PIVOT, xf, CONTRAST_PIVOT)
  return { param, xf, leftDiff: -l.y, rightDiff: 1 - r.y, leftSlopeDiff: p.k - l.k, rightSlopeDiff: p.k - r.k, pivotSlope: p.k }
}
type ContrastP = ReturnType<typeof contrastParams>
function enhanceContrast(x: number, c: ContrastP): number {
  const { y, k } = contrastSigmoid(x, c.xf, CONTRAST_PIVOT)
  if (x <= CONTRAST_PIVOT) {
    const s = (c.pivotSlope - k) / c.leftSlopeDiff
    return y + s * s * c.leftDiff
  }
  const s = (c.pivotSlope - k) / c.rightSlopeDiff
  return y + s * s * c.rightDiff
}

const highlightParam = (p: number) => 1 + 0.503 * p + 0.183 * p * p + 0.147 * p ** 3 + 0.067 * p ** 4
const shadowParam = (p: number) => 1 - 0.503 * p + 0.183 * p * p - 0.147 * p ** 3 + 0.067 * p ** 4

function adjustShadow(x: number, p: number): number {
  if (p < 1) {
    if (x < 0) return x + (0.01 ** p + 0.000099 * (p - 1)) * (1 - p)
    if (x <= 1) {
      const t = 0.99 * x + 0.01
      return x * p + (t ** p + (p - 1) * (t * t - t * t * t)) * (1 - p)
    }
    return x
  }
  if (x >= 0 && x <= 1) return x ** p + (p - 1) * (x * x - x * x * x) + 0.035 * (1 - p) * (1 - x)
  return x
}

function adjustHighlight(x: number, p: number): number {
  if (p > 1) {
    if (x >= 0 && x <= 1) {
      const t = 1 - x
      return 1 - t ** p - (p - 1) * (t * t - t * t * t) - 0.033 * (1 - p) * x
    }
    return x
  }
  if (x > 1) return x + (-1 + p + (1 - 0.01 ** p - 0.000099 * (p - 1)) * (1 - p))
  if (x >= 0) {
    const t = -0.99 * x + 1
    return x * p + (1 - t ** p - (p - 1) * (t * t - t * t * t)) * (1 - p)
  }
  return x
}

function adjustFade(x: number, p: number): number {
  if (x < 0.5) {
    const s = -0.82 * p
    if (x < 0) return (1 + 1.6 * s * 0.5 ** 0.6) * x - s * 0.5 ** 1.6
    return x - s * (0.5 - x) ** 1.6
  }
  const s = -0.59 * p
  if (x > 1) return (1 + s) * x - 0.75 * s
  return x + s * (0.5 - x) ** 2
}

function blackWhiteParams(black: number, white: number) {
  const R = 0.5
  const E = 0.005
  let xw = white >= 0 ? 1 - white * R : 1
  let yw = white >= 0 ? 1 : 1 + white * R
  let xb = black >= 0 ? 0 : -black * R
  let yb = black >= 0 ? black * R : 0
  xw = Math.max(xw, E)
  yw = Math.max(yw, E)
  xb = Math.min(xb, xw - E)
  yb = Math.min(yb, yw - E)
  const slope = (yw - yb) / (xw - xb)
  return { slope, bias: yb - slope * xb }
}

// Brilliance ("light sensation"). CapCut blends toward one of two 17³ LUT images; we don't ship
// those. These are the grey-axis tone curves measured from them, applied the way that fits each
// image best: + scales RGB by the curve's luma ratio (≈6/255 mean error against CapCut's LUT),
// − scales by the HSL-lightness ratio and widens chroma 1.25× (≈13/255).
const BRILLIANCE_UP = [0.035, 0.153, 0.263, 0.376, 0.471, 0.561, 0.627, 0.694, 0.745, 0.788, 0.824, 0.851, 0.882, 0.91, 0.949, 0.984, 0.988]
const BRILLIANCE_DOWN = [0, 0.063, 0.122, 0.188, 0.243, 0.302, 0.361, 0.408, 0.463, 0.51, 0.549, 0.6, 0.651, 0.718, 0.804, 0.922, 0.984]
function table(curve: number[], x: number): number {
  const n = curve.length - 1
  const f = clamp01(x) * n
  const i = Math.min(n - 1, Math.floor(f))
  return curve[i] + (curve[i + 1] - curve[i]) * (f - i)
}
const luma709 = (c: Rgb) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
function brillianceTarget(c: Rgb, up: boolean): Rgb {
  const k: Rgb = [clamp01(c[0]), clamp01(c[1]), clamp01(c[2])]
  if (up) {
    const y = luma709(k)
    const s = y > 1e-4 ? table(BRILLIANCE_UP, y) / y : 1
    return [clamp01(k[0] * s), clamp01(k[1] * s), clamp01(k[2] * s)]
  }
  const mx = Math.max(...k)
  const l = (mx + Math.min(...k)) / 2
  const s = l > 1e-4 ? table(BRILLIANCE_DOWN, l) / l : 1
  const v2 = mx * s
  return [clamp01(v2 - (mx - k[0]) * s * 1.25), clamp01(v2 - (mx - k[1]) * s * 1.25), clamp01(v2 - (mx - k[2]) * s * 1.25)]
}

const SAT_LUMA: Rgb = [0.20854, 0.702086, 0.089374]

/** The Basic tab's colour + lightness sliders as one colour function (colorAdjust.frag), or null. */
function basicColorFn(adj: ClipAdjust): ((c: Rgb) => Rgb) | null {
  const I = (k: BasicKey) => adjustIntensity(adj, k)
  const temp = I('temperature')
  const tint = I('tint')
  const sat = I('saturation')
  const bright = I('exposure')
  const con = I('contrast')
  const hi = I('highlight')
  const sh = I('shadow')
  const wh = I('whites')
  const bl = I('blacks')
  const bril = I('brilliance')
  const fade = clamp01(I('fade'))
  const on = (v: number) => Math.abs(v) > EPS
  if (![temp, tint, sat, bright, con, hi, sh, wh, bl, bril, fade].some(on)) return null

  const tt = on(temp) || on(tint) ? ttMatrix(temp, tint) : null
  const satP = sat + 1
  const bP = brightnessParam(bright)
  const cP = on(con) ? contrastParams(con) : null
  const hP = highlightParam(hi)
  const sP = shadowParam(sh)
  const bw = on(wh) || on(bl) ? blackWhiteParams(bl, wh) : null

  return (input) => {
    let c: Rgb = [input[0], input[1], input[2]]
    if (bw) c = [bw.slope * c[0] + bw.bias, bw.slope * c[1] + bw.bias, bw.slope * c[2] + bw.bias]
    if (on(bright)) {
      const ori = c
      if (bP > 0) {
        const p = 1 + bP * 5
        const yBias = 0.001 ** (1 / p)
        const xBias = 1 - yBias
        c = ori.map((v) => (v > xBias ? v + yBias : v < 0 ? v : 1 - (1 - v) ** p)) as Rgb
      } else {
        const p = 1 / (1 - bP * 2.5)
        const yBias = -((-bP * 0.01) ** p)
        c = ori.map((v) => (v > 1 ? v + yBias : v < 0 ? v : 1 - (1 - (v + bP * 0.01 * v)) ** p)) as Rgb
      }
    }
    if (on(hi)) c = c.map((v) => adjustHighlight(v, hP)) as Rgb
    if (on(sh)) c = c.map((v) => adjustShadow(v, sP)) as Rgb
    if (cP) c = cP.param <= 1 ? (c.map((v) => cP.param * (v - CONTRAST_PIVOT) + CONTRAST_PIVOT) as Rgb) : (c.map((v) => enhanceContrast(v, cP)) as Rgb)
    if (on(fade)) c = c.map((v) => adjustFade(v, fade)) as Rgb
    if (on(sat)) {
      const base = SAT_LUMA.map((w) => w * (1 - satP))
      const dot = base[0] * c[0] + base[1] * c[1] + base[2] * c[2]
      c = [dot + satP * c[0], dot + satP * c[1], dot + satP * c[2]]
    }
    if (tt) c = matVec(tt, c)
    if (on(bril)) {
      const ori = c
      const t = brillianceTarget(c, bril > 0)
      const a = Math.abs(bril)
      c = ori.map((v, i) => (v > 1 || v < 0 ? v : mix(v, t[i], a))) as Rgb
    }
    return c
  }
}

/* ───────────────────────── HSL ───────────────────────── */

function rgb2hsl([r, g, b]: Rgb): Rgb {
  const mx = Math.max(r, g, b)
  const mn = Math.min(r, g, b)
  const d = mx - mn
  const l = (mx + mn) / 2
  if (d === 0) return [0, 0, l]
  const s = l <= 0.5 ? d / (mx + mn) : d / (2 - (mx + mn))
  let h: number
  if (mx === r) h = g >= b ? (60 * (g - b)) / d : (60 * (g - b)) / d + 360
  else if (mx === g) h = (60 * (b - r)) / d + 120
  else h = (60 * (r - g)) / d + 240
  return [h, s, l]
}
function hue2rgb(p: number, q: number, t: number) {
  if (t < 0) t += 1
  if (t > 1) t -= 1
  if (t < 1 / 6) return p + (q - p) * 6 * t
  if (t < 1 / 2) return q
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
  return p
}
function hsl2rgb([h0, s, l]: Rgb): Rgb {
  if (s === 0) return [l, l, l]
  const h = h0 / 360
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)]
}

/** fshader.frag pixelAdjust: weight 1 inside [left, right], ramps over [ll, left] / [right, rr]. */
function hslWeight(h: number, ll: number, left: number, right: number, rr: number): number {
  if (ll < left && left > right && right < rr) {
    if (h >= left && h <= 360) return 1
    if (h >= 0 && h <= right) return 1
    if (h >= ll && h <= left) return (h - ll) / (left - ll)
    if (h >= right && h <= rr) return (rr - h) / (rr - right)
  }
  if (ll > left && left < right && right < rr) {
    if (h >= left && h <= right) return 1
    if (h >= 0 && h <= left) return (h + 360 - ll) / (left + 360 - ll)
    if (h >= ll && h <= 360) return (h - ll) / (left + 360 - ll)
    if (h >= right && h <= rr) return (rr - h) / (rr - right)
  }
  if (ll <= left && left < right && right <= rr) {
    if (h >= left && h <= right) return 1
    if (h >= ll && h <= left) return (h - ll) / (left - ll)
    if (h >= right && h <= rr) return (rr - h) / (rr - right)
  }
  if (ll < left && left < right && right > rr) {
    if (h >= left && h <= right) return 1
    if (h >= ll && h <= left) return (h - ll) / (left - ll)
    if (h >= right && h <= 360) return (rr + 360 - h) / (rr + 360 - right)
    if (h >= 0 && h <= rr) return (rr - h) / (rr + 360 - right)
  }
  return 0
}

/** Each colour's hue range (outer-left, inner-left, inner-right, outer-right) and how CapCut
 *  scales its ±100 sliders (hue ×, saturation ×, lightness ÷). */
const HSL_DEF: Record<HslColor, { range: [number, number, number, number]; h: number; s: number; l: number }> = {
  red: { range: [315, 330, 5, 20], h: 0.25, s: 1, l: 2.7 },
  orange: { range: [350, 20, 40, 60], h: 0.15, s: 1, l: 2.7 },
  yellow: { range: [25, 50, 70, 90], h: 0.3, s: 1, l: 2.7 },
  green: { range: [50, 70, 160, 190], h: 0.3, s: 1.1, l: 2.7 },
  cyan: { range: [135, 165, 195, 225], h: 0.4, s: 1, l: 2.2 },
  blue: { range: [145, 180, 235, 275], h: 0.4, s: 1.2, l: 2.0 },
  purple: { range: [235, 255, 315, 335], h: 0.4, s: 1, l: 2.7 },
  magenta: { range: [255, 285, 335, 5], h: 0.4, s: 1, l: 2.7 }
}

const isShift = (v?: HslShift) => !!v && (Math.abs(v.h) > EPS || Math.abs(v.s) > EPS || Math.abs(v.l) > EPS)

function hslFn(hsl: ClipAdjust['hsl']): ((c: Rgb) => Rgb) | null {
  const active = (Object.keys(HSL_DEF) as HslColor[]).filter((k) => isShift(hsl?.[k]))
  if (!active.length) return null
  return (input) => {
    const c: Rgb = [clamp01(input[0]), clamp01(input[1]), clamp01(input[2])]
    const [h0, s0, l0] = rgb2hsl(c)
    let dh = 0
    let ds = 0
    let dl = 0
    for (const k of active) {
      const d = HSL_DEF[k]
      const v = hsl![k]!
      const w = hslWeight(h0, ...d.range)
      dh += v.h * d.h * w
      ds += v.s * d.s * w
      dl += (v.l / d.l) * w
    }
    let h = (((h0 + dh) % 360) + 360) % 360
    let s = s0
    let l = l0
    let dsn = clamp(ds / 100, -1, 1)
    if (dsn < 0) s = s * (1 + dsn)
    else {
      dsn /= 2
      s = s + (s - s * (1 - dsn))
    }
    let dln = clamp(dl / 100, -1, 1)
    const ratio = l < 0.5 ? s * 2 * l : s
    if (dln <= 0) l = l + (l - (l - ratio * (1 - l) * dln))
    else {
      dln = (1 - dsn) * dln
      l = l + ratio * (1.15 - l) * dln
    }
    h = h === 360 ? 0 : h
    return hsl2rgb([h, clamp01(s), clamp01(l)])
  }
}

/* ───────────────────────── Curves ───────────────────────── */

const isIdentityCurve = (p?: CurvePoints) => !p || p.length < 2 || p.every(([x, y]) => Math.abs(x - y) < 1e-4)

/**
 * A smooth curve through the points (monotone cubic Hermite, so it never overshoots between
 * points). CapCut draws its curve as Bézier segments between the points, flat-extended past the
 * end points; its handle placement lives in the native library, so this is our own spline.
 */
export function curveFn(points: CurvePoints): (x: number) => number {
  const p = [...points].sort((a, b) => a[0] - b[0])
  const n = p.length
  if (n < 2) return (x) => x
  const dx = p.slice(1).map((q, i) => Math.max(1e-6, q[0] - p[i][0]))
  const m = p.slice(1).map((q, i) => (q[1] - p[i][1]) / dx[i])
  const t: number[] = new Array(n)
  t[0] = m[0]
  t[n - 1] = m[n - 2]
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0
      t[i + 1] = 0
      continue
    }
    const a = t[i] / m[i]
    const b = t[i + 1] / m[i]
    const s = a * a + b * b
    if (s > 9) {
      const k = 3 / Math.sqrt(s)
      t[i] = k * a * m[i]
      t[i + 1] = k * b * m[i]
    }
  }
  return (x) => {
    if (x <= p[0][0]) return p[0][1]
    if (x >= p[n - 1][0]) return p[n - 1][1]
    let i = 0
    while (i < n - 2 && x > p[i + 1][0]) i++
    const h = dx[i]
    const u = (x - p[i][0]) / h
    const u2 = u * u
    const u3 = u2 * u
    return (2 * u3 - 3 * u2 + 1) * p[i][1] + (u3 - 2 * u2 + u) * h * t[i] + (-2 * u3 + 3 * u2) * p[i + 1][1] + (u3 - u2) * h * t[i + 1]
  }
}

/** curves fshader.frag: R, G, B curves per channel, then the luma curve's change added to all. */
function curvesFn(curves: ClipAdjust['curves']): ((c: Rgb) => Rgb) | null {
  const ch = (k: CurveChannel) => (isIdentityCurve(curves?.[k]) ? null : curveFn(curves![k]!))
  const [fy, fr, fg, fb] = [ch('y'), ch('r'), ch('g'), ch('b')]
  if (!fy && !fr && !fg && !fb) return null
  return (src) => {
    const s: Rgb = [clamp01(src[0]), clamp01(src[1]), clamp01(src[2])]
    const c: Rgb = [fr ? fr(s[0]) : s[0], fg ? fg(s[1]) : s[1], fb ? fb(s[2]) : s[2]]
    if (!fy) return c
    const ySrc = luma709(s)
    const inc = fy(ySrc) - ySrc - (luma709(c) - ySrc)
    return [c[0] + inc, c[1] + inc, c[2] + inc]
  }
}

/* ───────────────────────── imported LUTs (.cube / .3dl) ───────────────────────── */

export interface ParsedLut {
  /** 3D: size³ RGB triples, red fastest (the .cube order). 1D: size RGB triples. */
  dim: 1 | 3
  size: number
  data: Float32Array
  domainMin: Rgb
  domainMax: Rgb
}

export function parseCube(text: string): ParsedLut {
  let size = 0
  let dim: 1 | 3 = 3
  let domainMin: Rgb = [0, 0, 0]
  let domainMax: Rgb = [1, 1, 1]
  const values: number[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const up = line.toUpperCase()
    if (up.startsWith('TITLE')) continue
    if (up.startsWith('LUT_3D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1], 10)
      dim = 3
      continue
    }
    if (up.startsWith('LUT_1D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1], 10)
      dim = 1
      continue
    }
    if (up.startsWith('DOMAIN_MIN')) {
      domainMin = line.split(/\s+/).slice(1, 4).map(Number) as Rgb
      continue
    }
    if (up.startsWith('DOMAIN_MAX')) {
      domainMax = line.split(/\s+/).slice(1, 4).map(Number) as Rgb
      continue
    }
    if (/^[A-Z_]/.test(up)) continue // other keywords (LUT_3D_INPUT_RANGE, …)
    const nums = line.split(/\s+/).map(Number)
    if (nums.length >= 3 && nums.slice(0, 3).every(Number.isFinite)) values.push(nums[0], nums[1], nums[2])
  }
  const expected = dim === 3 ? size ** 3 * 3 : size * 3
  if (size < 2 || values.length < expected) throw new Error('Not a valid .cube LUT')
  return { dim, size, data: Float32Array.from(values.slice(0, expected)), domainMin, domainMax }
}

/** Autodesk / Lustre .3dl: an optional input-shaper row, then size³ integer rows, blue fastest. */
export function parse3dl(text: string): ParsedLut {
  const rows: number[][] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || /^[A-Za-z]/.test(line)) continue
    const nums = line.split(/\s+/).map(Number)
    if (nums.every(Number.isFinite)) rows.push(nums)
  }
  // The input shaper / mesh row: more than three values, or the one extra row on top of a cube.
  const isCube = (n: number) => Math.round(Math.cbrt(n)) ** 3 === n
  if (rows.length && (rows[0].length > 3 || (isCube(rows.length - 1) && !isCube(rows.length)))) rows.shift()
  const triples = rows.filter((r) => r.length >= 3)
  const size = Math.round(Math.cbrt(triples.length))
  if (size < 2 || size ** 3 !== triples.length) throw new Error('Not a valid .3dl LUT')
  let max = 0
  for (const t of triples) max = Math.max(max, t[0], t[1], t[2])
  const scale = max <= 1 ? 1 : 2 ** Math.ceil(Math.log2(max + 1)) - 1
  const data = new Float32Array(size ** 3 * 3)
  // File order: r slowest, b fastest. Store red fastest.
  let i = 0
  for (let r = 0; r < size; r++)
    for (let g = 0; g < size; g++)
      for (let b = 0; b < size; b++) {
        const t = triples[i++]
        const o = ((b * size + g) * size + r) * 3
        data[o] = t[0] / scale
        data[o + 1] = t[1] / scale
        data[o + 2] = t[2] / scale
      }
  return { dim: 3, size, data, domainMin: [0, 0, 0], domainMax: [1, 1, 1] }
}

export function parseLutFile(fileName: string, text: string): ParsedLut {
  return /\.3dl$/i.test(fileName) ? parse3dl(text) : parseCube(text)
}

/** Trilinear (3D) / linear (1D) lookup. */
export function sampleLut(lut: ParsedLut, c: Rgb): Rgb {
  const n = lut.size - 1
  const u = c.map((v, i) => clamp01((v - lut.domainMin[i]) / (lut.domainMax[i] - lut.domainMin[i] || 1)) * n)
  const d = lut.data
  if (lut.dim === 1) {
    return [0, 1, 2].map((ch) => {
      const i = Math.min(n - 1, Math.floor(u[ch]))
      const f = u[ch] - i
      return d[i * 3 + ch] * (1 - f) + d[(i + 1) * 3 + ch] * f
    }) as Rgb
  }
  const S = lut.size
  const r0 = Math.min(n - 1, Math.floor(u[0]))
  const g0 = Math.min(n - 1, Math.floor(u[1]))
  const b0 = Math.min(n - 1, Math.floor(u[2]))
  const dr = u[0] - r0
  const dg = u[1] - g0
  const db = u[2] - b0
  const at = (r: number, g: number, b: number, ch: number) => d[((b * S + g) * S + r) * 3 + ch]
  return [0, 1, 2].map((ch) => {
    const c00 = at(r0, g0, b0, ch) * (1 - dr) + at(r0 + 1, g0, b0, ch) * dr
    const c10 = at(r0, g0 + 1, b0, ch) * (1 - dr) + at(r0 + 1, g0 + 1, b0, ch) * dr
    const c01 = at(r0, g0, b0 + 1, ch) * (1 - dr) + at(r0 + 1, g0, b0 + 1, ch) * dr
    const c11 = at(r0, g0 + 1, b0 + 1, ch) * (1 - dr) + at(r0 + 1, g0 + 1, b0 + 1, ch) * dr
    return (c00 * (1 - dg) + c10 * dg) * (1 - db) + (c01 * (1 - dg) + c11 * dg) * db
  }) as Rgb
}

/* ───────────────────────── skin tone protection ───────────────────────── */

/**
 * How much a colour reads as skin, 0..1. CapCut finds skin with a segmentation model
 * (tt_skin_seg); we use the classic YCbCr skin locus, which is a per-pixel colour test and so
 * bakes into the LUT and runs identically in preview and export.
 */
export function skinWeight(c: Rgb): number {
  const [r, g, b] = c.map(clamp01)
  const y = 0.299 * r + 0.587 * g + 0.114 * b
  const cb = -0.168736 * r - 0.331264 * g + 0.5 * b
  const cr = 0.5 * r - 0.418688 * g - 0.081312 * b
  const d = Math.hypot((cb + 0.095) / 0.095, (cr - 0.1) / 0.075)
  return (1 - smoothstep(0.75, 1.25, d)) * smoothstep(0.08, 0.2, y) * (1 - smoothstep(0.92, 1, y))
}

/** Skin keeps its original hue and saturation, taking only the new brightness. */
function protectSkin(orig: Rgb, out: Rgb): Rgb {
  const w = skinWeight(orig) * 0.9
  if (w <= 0) return out
  const y0 = luma709(orig)
  const y1 = luma709(out)
  const k = clamp(y1 / Math.max(y0, 1e-3), 0.6, 1.6)
  return out.map((v, i) => mix(v, y1 + (orig[i] - y0) * k, w)) as Rgb
}

/* ───────────────────────── the whole colour stage ───────────────────────── */

const lutIntensity = (adj: ClipAdjust) => (adj.lut ? clamp01(adj.lut.intensity / 100) : 0)

/** True when the clip's Adjust changes colour (anything that goes into the LUT). */
export function adjustHasColor(adj: ClipAdjust | undefined): boolean {
  if (!adj) return false
  return !!(basicColorFn(adj) || hslFn(adj.hsl) || curvesFn(adj.curves) || (adj.lut && lutIntensity(adj) > 0))
}

/**
 * The Adjust colour stage as one function on 0..1 RGB, in CapCut's render order: curves →
 * Basic (colorAdjust) → HSL → LUT, then skin tone protection against the stage's input.
 * `userLut` is the parsed adj.lut file (null while it's loading or missing: the LUT is skipped).
 * Returns null when nothing changes colour.
 */
export function adjustColorFn(adj: ClipAdjust | undefined, userLut?: ParsedLut | null): ((c: Rgb) => Rgb) | null {
  if (!adj) return null
  const steps = [curvesFn(adj.curves), basicColorFn(adj), hslFn(adj.hsl)].filter(Boolean) as ((c: Rgb) => Rgb)[]
  const li = lutIntensity(adj)
  if (userLut && li > 0) {
    steps.push((c) => {
      const o = sampleLut(userLut, c)
      return [mix(c[0], o[0], li), mix(c[1], o[1], li), mix(c[2], o[2], li)]
    })
  }
  if (!steps.length) return null
  const protect = !!adj.skinProtect
  return (input) => {
    let c = input
    for (const f of steps) c = f(c)
    c = [clamp01(c[0]), clamp01(c[1]), clamp01(c[2])]
    return protect ? (protectSkin(input, c).map(clamp01) as Rgb) : c
  }
}

/** A stable key for everything that feeds the colour LUT (cache / file name). */
export function adjustColorKey(adj: ClipAdjust | undefined, lutLoaded: boolean): string {
  if (!adjustHasColor(adj)) return ''
  const a = adj!
  const basic = BASIC_SLIDERS.filter((s) => s.group !== 'effects' || s.key === 'fade').map((s) => a[s.key] ?? 0)
  return JSON.stringify([basic, a.hsl ?? null, a.curves ?? null, a.lut && lutLoaded ? [a.lut.path, a.lut.intensity] : null, !!a.skinProtect])
}

/** Short hash (FNV-1a) for LUT file names. */
export function hashKey(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/* ───────────────────────── Effects group (spatial) ───────────────────────── */

function bezierValue(c: number[], t: number) {
  return [3 * c[0] * (1 - t) ** 2 * t + 3 * c[2] * (1 - t) * t * t + t ** 3, 3 * c[1] * (1 - t) ** 2 * t + 3 * c[3] * (1 - t) * t * t + t ** 3]
}
function bezierYAtX(c: number[], x: number) {
  let ts = 0
  let te = 1
  do {
    const tm = (ts + te) / 2
    if (bezierValue(c, tm)[0] > x) te = tm
    else ts = tm
  } while (te - ts >= 0.0001)
  return bezierValue(c, (ts + te) / 2)[1]
}

/** The vignetting shader's two smoothstep edges (in uv units where the corner is √2) and colour. */
export function vignetteEdges(intensity: number): { e0: number; e1: number; toWhite: boolean } | null {
  if (Math.abs(intensity) < 0.0001) return null
  const SQ = 1.415
  if (intensity > 0) {
    const p = Math.abs(bezierYAtX([0.2, 0.45, 0.63, 0.81], intensity * 0.5 + 0.5) * 2 - 1)
    return { e0: mix(1, 0.1, p) * SQ, e1: mix(1.4, 0.85, p) * SQ, toWhite: false }
  }
  const p = Math.abs(bezierYAtX([0.65, 0.2, 0.81, 0.63], intensity * 0.5 + 0.5) * 2 - 1)
  return { e0: mix(1, 0.2, Math.abs(intensity)) * SQ, e1: mix(1.5, 0.9, p) * SQ, toWhite: true }
}

/** How much the vignette covers a point, uv in -1..1 across the frame (0 = untouched). */
export function vignetteWeight(e: { e0: number; e1: number }, ux: number, uy: number): number {
  return smoothstep(e.e0, e.e1, Math.hypot(ux, uy))
}

export interface AdjustSpatial {
  /** 3×3 luma unsharp amount (ffmpeg unsharp's units), 0 = off. CapCut's sharpen adds
   *  1.6·intensity × the strongest directional second derivative; on a step edge that equals
   *  4.8·intensity of a 3×3 box unsharp, which is what both preview and export run. */
  sharpen: number
  /** Clarity: local-contrast gain on luma against a Gaussian blur, 0 = off. */
  clarity: number
  /** Clarity's saturation multiplier (CapCut's sat_ratio 1.12 at full strength). */
  claritySat: number
  /** Particles: uniform per-frame luma noise of ±amplitude (0..1 units). */
  particles: number
  vignette: ReturnType<typeof vignetteEdges>
}

/** Clarity's blur radius, as a fraction of the frame height. */
export const CLARITY_SIGMA = 0.02
/** Clarity's detail boost falls off for large differences like CapCut's pyramid pass does
 *  (d + 0.55·d·exp(−d²/(2·0.15²)) on each band). */
export const CLARITY_FALLOFF = 2 * 0.15 * 0.15

export function adjustSpatial(adj: ClipAdjust | undefined): AdjustSpatial | null {
  if (!adj) return null
  const sh = adjustIntensity(adj, 'sharpen')
  const cl = adjustIntensity(adj, 'clarity')
  const pa = adjustIntensity(adj, 'particles')
  const vg = vignetteEdges(adjustIntensity(adj, 'vignette'))
  if (sh <= 0 && cl <= 0 && pa <= 0 && !vg) return null
  return {
    sharpen: Math.min(5, 4.8 * sh),
    clarity: 0.55 * cl,
    claritySat: 1 + 0.12 * cl,
    particles: 0.125 * pa,
    vignette: vg
  }
}

export function isAdjustEmpty(adj: ClipAdjust | undefined): boolean {
  return !adjustHasColor(adj) && !adjustSpatial(adj) && !adj?.skinProtect && !adj?.lut
}
