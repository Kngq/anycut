import { clipSpeedSegments, type MediaClip } from './types'

/**
 * Beat detection on decoded mono PCM. Pure DSP, no DOM or Node:
 *  1. Onset strength: short FFTs, energy in log-spaced bands, log-compressed, and the summed rise
 *     from one frame to the next. Drum hits and note starts show up as peaks.
 *  2. Tempo: autocorrelation of that curve, scored over several multiples of each candidate
 *     period, with a mild preference for everyday tempos.
 *  3. Beats: dynamic programming picks the chain of frames that sits on strong onsets while
 *     staying close to the tempo's spacing, so it follows small tempo drift and bridges breaks.
 * OnsetAnalyzer takes the PCM in chunks (the main process feeds it straight from ffmpeg), so a long
 * song neither sits in memory nor blocks for long at a time.
 */

export const BEAT_SAMPLE_RATE = 22050
const FFT_SIZE = 1024
const HOP = 256
const FRAME_RATE = BEAT_SAMPLE_RATE / HOP
const BANDS = 32
const MIN_BPM = 50
const MAX_BPM = 210
/** A hit is first noticed when it enters the leading edge of the FFT window, so onset peaks run
 *  ahead of the window's centre by about this long (measured on synthetic clicks and drums). */
const ONSET_LEAD = 0.011
/** Share of the onset curve's energy that must repeat at the found tempo to call it a beat. */
const MIN_CONFIDENCE = 0.12
/** How strongly the beat chain sticks to an even spacing. */
const TIGHTNESS = 100

export interface BeatResult {
  /** Beat times, seconds from the first sample. */
  beats: number[]
  /** 0 when no steady beat was found. */
  bpm: number
}

/** In-place radix-2 complex FFT with precomputed tables. */
class Fft {
  private cos: Float64Array
  private sin: Float64Array
  private rev: Uint32Array
  constructor(private n: number) {
    this.cos = new Float64Array(n / 2)
    this.sin = new Float64Array(n / 2)
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n)
      this.sin[i] = -Math.sin((2 * Math.PI * i) / n)
    }
    const bits = Math.log2(n)
    this.rev = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b)
      this.rev[i] = r
    }
  }
  run(re: Float64Array, im: Float64Array) {
    const { n, cos, sin, rev } = this
    for (let i = 0; i < n; i++) {
      const j = rev[i]
      if (j > i) {
        const a = re[i]
        re[i] = re[j]
        re[j] = a
        const b = im[i]
        im[i] = im[j]
        im[j] = b
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2
      const step = n / size
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * step]
          const s = sin[k * step]
          const p = start + k
          const q = p + half
          const xr = re[q] * c - im[q] * s
          const xi = re[q] * s + im[q] * c
          re[q] = re[p] - xr
          im[q] = im[p] - xi
          re[p] += xr
          im[p] += xi
        }
      }
    }
  }
}

/** Per frame, FRAME_RATE frames a second. */
export interface Onsets {
  /** Log-compressed rise over all bands: where something starts, however quiet. */
  strength: Float64Array
  /** Plain loudness rise: how hard it hits. */
  punch: Float64Array
}

/** Turns mono PCM at BEAT_SAMPLE_RATE, pushed in chunks of any size, into the onset curve. */
export class OnsetAnalyzer {
  private fft = new Fft(FFT_SIZE)
  private window = new Float64Array(FFT_SIZE)
  // Half a window of silence in front, so frame i is centred on sample i * HOP.
  private buf = new Float32Array(FFT_SIZE)
  private filled = FFT_SIZE / 2
  private re = new Float64Array(FFT_SIZE)
  private im = new Float64Array(FFT_SIZE)
  private prev: Float64Array | null = null
  private bandOf: Int16Array
  private onsets: number[] = []
  private punch: number[] = []
  private prevLevel = 0

  constructor() {
    for (let i = 0; i < FFT_SIZE; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE)
    // Log-spaced bands from 40 Hz to 10 kHz; bins outside belong to none.
    this.bandOf = new Int16Array(FFT_SIZE / 2).fill(-1)
    const lo = Math.log(40)
    const hi = Math.log(10000)
    for (let i = 1; i < FFT_SIZE / 2; i++) {
      const f = (i * BEAT_SAMPLE_RATE) / FFT_SIZE
      const b = Math.floor(((Math.log(f) - lo) / (hi - lo)) * BANDS)
      if (b >= 0 && b < BANDS) this.bandOf[i] = b
    }
  }

  push(pcm: Float32Array) {
    let at = 0
    while (at < pcm.length) {
      const n = Math.min(FFT_SIZE - this.filled, pcm.length - at)
      this.buf.set(pcm.subarray(at, at + n), this.filled)
      this.filled += n
      at += n
      if (this.filled === FFT_SIZE) {
        this.frame()
        this.buf.copyWithin(0, HOP)
        this.filled = FFT_SIZE - HOP
      }
    }
  }

  private frame() {
    const { re, im, window, buf, bandOf } = this
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = buf[i] * window[i]
      im[i] = 0
    }
    this.fft.run(re, im)
    const bands = new Float64Array(BANDS)
    const scale = 4 / FFT_SIZE // a full-scale sine reads 1
    for (let i = 1; i < FFT_SIZE / 2; i++) {
      const b = bandOf[i]
      if (b >= 0) bands[b] += (re[i] * re[i] + im[i] * im[i]) * scale * scale
    }
    const level = Math.sqrt(bands.reduce((a, b) => a + b, 0))
    this.punch.push(Math.max(0, level - this.prevLevel))
    this.prevLevel = level
    for (let b = 0; b < BANDS; b++) bands[b] = Math.log(1 + 1000 * Math.sqrt(bands[b]))
    let rise = 0
    if (this.prev) for (let b = 0; b < BANDS; b++) rise += Math.max(0, bands[b] - this.prev[b])
    this.onsets.push(rise / BANDS)
    this.prev = bands
  }

  finish(): Onsets {
    this.push(new Float32Array(FFT_SIZE / 2))
    return { strength: Float64Array.from(this.onsets), punch: Float64Array.from(this.punch) }
  }
}

/** Subtracts the slow-moving average, keeps the peaks, and scales to unit deviation. */
function normalizeOnsets(raw: Float64Array): Float64Array | null {
  const n = raw.length
  const sum = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + raw[i]
  const r = Math.round(0.4 * FRAME_RATE)
  const peaks = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - r)
    const b = Math.min(n, i + r + 1)
    peaks[i] = Math.max(0, raw[i] - (sum[b] - sum[a]) / (b - a))
  }
  // A light blur, so a period that isn't a whole number of frames still lines up with itself.
  const kernel = [0.06, 0.24, 0.4, 0.24, 0.06]
  const out = new Float64Array(n)
  let mean = 0
  for (let i = 0; i < n; i++) {
    for (let k = -2; k <= 2; k++) out[i] += kernel[k + 2] * (peaks[i + k] ?? 0)
    mean += out[i] / n
  }
  let v = 0
  for (let i = 0; i < n; i++) v += (out[i] - mean) ** 2 / n
  const dev = Math.sqrt(v)
  if (!(dev > 1e-4)) return null // silence, or a steady tone
  for (let i = 0; i < n; i++) out[i] /= dev
  return out
}

/** Beat period in frames, or null when nothing repeats clearly enough. `doubled`: the slower pulse
 *  at twice this period is just as plausible. */
function estimatePeriod(env: Float64Array): { period: number; doubled: boolean } | null {
  const n = env.length
  let mean = 0
  for (const v of env) mean += v / n
  const minLag = (60 / MAX_BPM) * FRAME_RATE
  const maxLag = (60 / MIN_BPM) * FRAME_RATE
  const acfLen = Math.min(n - 1, Math.ceil(maxLag * 4) + 2)
  const acf = new Float64Array(acfLen + 1)
  for (let lag = 0; lag <= acfLen; lag++) {
    let s = 0
    for (let i = lag; i < n; i++) s += (env[i] - mean) * (env[i - lag] - mean)
    acf[lag] = s / (n - lag)
  }
  if (!(acf[0] > 0)) return null
  const at = (x: number) => {
    const i = Math.floor(x)
    return i + 1 > acfLen ? null : (acf[i] + (acf[i + 1] - acf[i]) * (x - i)) / acf[0]
  }
  /** Mean correlation at 1-4 times the lag, as far as the sound is long enough to tell. */
  const comb = (lag: number) => {
    let s = 0
    let k = 0
    for (let m = 1; m <= 4; m++) {
      if (lag * m > n * 0.75) break
      const v = at(lag * m)
      if (v === null) break
      s += v
      k++
    }
    return k > 0 ? s / k : 0
  }
  const search = (from: number, to: number, weight: (lag: number) => number) => {
    let best = { lag: 0, score: -Infinity }
    for (let lag = from; lag <= to; lag += 0.1) {
      const score = comb(lag) * weight(lag)
      if (score > best.score) best = { lag, score }
    }
    return best.lag
  }
  let lag = search(minLag, maxLag, (l) => Math.exp(-0.5 * (Math.log2((60 * FRAME_RATE) / l / 120) / 1.0) ** 2))
  if (lag <= 0) return null
  let doubled = false
  // Every other hit of a faster steady pulse correlates just as well: take the faster one.
  if (lag / 2 >= minLag * 0.98) {
    const half = search((lag / 2) * 0.97, (lag / 2) * 1.03, () => 1)
    if (comb(half) >= 0.85 * comb(lag)) {
      lag = half
      doubled = true
    }
  }
  return comb(lag) >= MIN_CONFIDENCE ? { period: lag, doubled } : null
}

/** The chain of frames that best trades onset strength against even spacing. */
function trackBeats(env: Float64Array, period: number): number[] {
  const n = env.length
  const score = new Float64Array(n)
  const from = new Int32Array(n).fill(-1)
  const near = Math.max(1, Math.round(period / 2))
  const far = Math.round(period * 2)
  const cost = new Float64Array(far + 1)
  for (let d = near; d <= far; d++) cost[d] = TIGHTNESS * Math.log(d / period) ** 2
  for (let i = 0; i < n; i++) {
    let best = 0
    for (let d = near; d <= far && d <= i; d++) {
      const s = score[i - d] - cost[d]
      if (s > best) {
        best = s
        from[i] = i - d
      }
    }
    score[i] = env[i] + best
  }
  // The chain may end anywhere in the last period.
  let end = n - 1
  for (let i = Math.max(0, n - Math.round(period)); i < n; i++) if (score[i] > score[end]) end = i
  const beats: number[] = []
  for (let i = end; i >= 0; i = from[i]) beats.push(i)
  beats.reverse()
  // Beats that only extrapolate into a silent start or end aren't there to hear.
  const peakAt = (i: number) => Math.max(env[i], env[i - 1] ?? 0, env[i + 1] ?? 0, env[i - 2] ?? 0, env[i + 2] ?? 0)
  const strength = beats.map(peakAt)
  const typical = [...strength].sort((a, b) => a - b)[Math.floor(strength.length / 2)] ?? 0
  let a = 0
  let b = beats.length
  while (a < b && strength[a] < typical * 0.25) a++
  while (b > a && strength[b - 1] < typical * 0.25) b--
  return beats.slice(a, b)
}

/** Beats from an onset curve (OnsetAnalyzer.finish()). */
export function beatsFromOnsets({ strength, punch }: Onsets): BeatResult {
  const none: BeatResult = { beats: [], bpm: 0 }
  // Fewer than about three seconds can't show a tempo.
  if (strength.length < 3 * FRAME_RATE) return none
  const env = normalizeOnsets(strength)
  if (!env) return none
  const found = estimatePeriod(env)
  if (!found) return none
  let { period } = found
  let frames = trackBeats(env, period)
  if (found.doubled) {
    // Strong hits with weaker ones halfway between (kick and off-beat hi-hat) are the slower pulse.
    const hard = [0, 1].map((odd) => {
      const own = frames.filter((_, i) => i % 2 === odd)
      return own.reduce((s, i) => s + Math.max(punch[i - 1] ?? 0, punch[i], punch[i + 1] ?? 0), 0) / Math.max(1, own.length)
    })
    if (Math.min(...hard) < 0.5 * Math.max(...hard)) {
      const keep = hard[0] >= hard[1] ? 0 : 1
      frames = frames.filter((_, i) => i % 2 === keep)
      period *= 2
    }
  }
  if (frames.length < 4) return none
  const beats = frames.map((i) => {
    // Between-frame position of the peak.
    const l = env[i - 1] ?? 0
    const r = env[i + 1] ?? 0
    const den = l - 2 * env[i] + r
    const shift = env[i] >= l && env[i] >= r && den < 0 ? (0.5 * (l - r)) / den : 0
    return Math.max(0, (i + shift) / FRAME_RATE + ONSET_LEAD)
  })
  // A hit right at the start has nothing before it to rise from, so it leaves no onset. When the
  // spacing says there's a beat there (a clip trimmed to the beat), count it.
  const lead = beats[0] - period / FRAME_RATE
  if (Math.abs(lead) < 0.03) beats.unshift(Math.max(0, lead))
  return { beats, bpm: (60 * FRAME_RATE) / period }
}

/** Beats of a whole buffer of mono PCM at BEAT_SAMPLE_RATE. */
export function detectBeats(pcm: Float32Array): BeatResult {
  const a = new OnsetAnalyzer()
  a.push(pcm)
  return beatsFromOnsets(a.finish())
}

/** The timeline time at which a clip plays source time `source`; null when it's trimmed off (or
 *  the clip is a freeze frame). The inverse of sourceTimeFor: follows speed curves and reverse. */
export function timelineTimeOfSource(clip: MediaClip, source: number): number | null {
  if (clip.frozen || source < clip.trimIn - 1e-6 || source > clip.trimOut + 1e-6) return null
  let before = 0
  let total = 0
  for (const seg of clipSpeedSegments(clip)) {
    total += (seg.end - seg.start) / seg.speed
    before += Math.max(0, Math.min(source, seg.end) - seg.start) / seg.speed
  }
  return clip.start + (clip.reversed ? total - before : before)
}

/** Source beat times → timeline times inside the clip, ascending. */
export function beatsOnTimeline(clip: MediaClip, sourceBeats: readonly number[]): number[] {
  return sourceBeats
    .map((b) => timelineTimeOfSource(clip, b))
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b)
}
