import type { MediaClip } from './types'

/**
 * Muffle (Inspector > Audio, and the clip's right-click menu): music heard through a wall. One
 * low-pass filter, 12 dB per octave, as in an equalizer's high cut. The preview runs it live as a
 * Web Audio BiquadFilterNode and export as ffmpeg's `lowpass`; both are the same two-pole filter,
 * so nothing has to be baked. Keep Q and the cutoff in step between the two.
 */
export const DEFAULT_MUFFLE = 0.5
export const MIN_MUFFLE = 0.05
/** Cutoff (Hz) at strength 0 and 1; in between it moves evenly in pitch. 35-60 % is 300-600 Hz. */
const WEAKEST_HZ = 1600
const STRONGEST_HZ = 100
/** Butterworth: flat up to the cutoff, no resonance. */
const Q = Math.SQRT1_2
/** BiquadFilterNode reads a low-pass filter's Q in dB. */
export const MUFFLE_Q_DB = 20 * Math.log10(Q)

const RATE = 48000

/** The clip's low-pass cutoff in Hz, or null when its sound isn't muffled. */
export function muffleCutoff(clip: Pick<MediaClip, 'muffle'>): number | null {
  const m = clip.muffle
  if (!m || !(m > 0)) return null
  return WEAKEST_HZ * (STRONGEST_HZ / WEAKEST_HZ) ** Math.min(1, m)
}

/**
 * Export's filter for a stretch of the clip playing at `speed`, or ''. It goes on the source BEFORE
 * the stretch is trimmed out, so the filter is already settled at the first sample and a cut inside
 * muffled music makes no click. Tape-style speed (changeAudioPitch) then shifts the cutoff along
 * with the pitch, which dividing by the speed undoes.
 */
export function muffleFilter(clip: Pick<MediaClip, 'muffle' | 'changeAudioPitch'>, speed: number): string {
  const hz = muffleCutoff(clip)
  if (hz === null) return ''
  const f = Math.min(RATE * 0.45, clip.changeAudioPitch ? hz / speed : hz)
  return `aresample=${RATE},aformat=sample_fmts=fltp,lowpass=f=${f.toFixed(2)}:p=2:t=q:w=${Q.toFixed(6)},`
}
