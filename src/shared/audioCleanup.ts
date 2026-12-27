import type { AudioCleanup, MediaClip, Project } from './types'

/**
 * Sound clean-up (Inspector > Audio): "Reduce noise" and "Even out loudness". The main process
 * bakes the asset's whole sound once (electron/main/audioCleanupBake.ts) and both the preview and
 * export play that file, so they can't disagree. This module holds the pure parts: settings,
 * filter strings, and which file a clip's sound comes from.
 */

export const LOUDNESS_TARGET = { lufs: -14, truePeak: -1 }
/** Rate of the baked file, and of everything inside the bake. */
export const CLEANUP_RATE = 48000
/** afftdn hands its output over two hops (rate / 80 samples each) late; the bake cuts that off. */
export const DENOISE_DELAY = (2 * CLEANUP_RATE) / 80
/** Length of the stretch of plain background the noise profile is taken from. */
export const NOISE_PROFILE_SECONDS = 0.4

export type CleanupSettings = Pick<AudioCleanup, 'denoise' | 'normalize'>

/** Strength in 5 % steps, so nudging the slider doesn't fill the cache with near-identical files. */
export function normalizeCleanup(s: CleanupSettings): CleanupSettings {
  const d = Number.isFinite(s.denoise) ? Math.min(1, Math.max(0, s.denoise)) : 0
  return { denoise: Math.round(d * 20) / 20, normalize: !!s.normalize }
}

export function cleanupActive(s: CleanupSettings | undefined): boolean {
  if (!s) return false
  const n = normalizeCleanup(s)
  return n.denoise > 0 || n.normalize
}

/** Settings part of the cache file name. */
export function cleanupKey(s: CleanupSettings): string {
  const n = normalizeCleanup(s)
  return `dn${Math.round(n.denoise * 100)}-ln${n.normalize ? 1 : 0}`
}

/** The baked file a clip's sound should play from, or undefined for the original sound. */
export function cleanedAudioPath(clip: Pick<MediaClip, 'audioCleanup'>): string | undefined {
  return cleanupActive(clip.audioCleanup) ? clip.audioCleanup!.path || undefined : undefined
}

/** The project with clean-up files that don't exist (cache cleaned, project moved to another
 *  computer) left out, so those clips use their original sound. Unchanged when all are there. */
export function withoutMissingCleanup(project: Project, exists: (path: string) => boolean): Project {
  let changed = false
  const tracks = project.tracks.map((t) => ({
    ...t,
    clips: t.clips.map((c) => {
      const path = c.kind === 'media' ? cleanedAudioPath(c) : undefined
      if (!path || exists(path)) return c
      changed = true
      return { ...c, audioCleanup: undefined }
    })
  }))
  return changed ? { ...project, tracks } : project
}

/** Points assets' clips back at "needs redoing" (settings kept, file dropped). For relinked media:
 *  the old file's cleaned sound may not belong to the new one. */
export function dropCleanupFiles(project: Project, assetIds: readonly string[]): Project {
  return {
    ...project,
    tracks: project.tracks.map((t) => ({
      ...t,
      clips: t.clips.map((c) => (c.kind === 'media' && c.audioCleanup?.path && assetIds.includes(c.assetId) ? { ...c, audioCleanup: { ...c.audioCleanup, path: undefined } } : c))
    }))
  }
}

export interface NoiseEstimate {
  /** Loudness of the background, dB (RMS). */
  level: number
  /** Where a stretch of plain background starts (seconds); null when the sound never pauses. */
  at: number | null
}

/**
 * Finds the background noise from the RMS (dB) of consecutive `blockSeconds` blocks: the quiet
 * stretches between words. Digital silence says nothing about the noise and is skipped. Sound that
 * never drops well below its loud parts (music, a hum that is itself the content) gets a cautious
 * level and no profile, so the filter can't take the content for noise.
 */
export function estimateNoise(blocks: readonly number[], blockSeconds: number): NoiseEstimate {
  const span = Math.max(1, Math.round(NOISE_PROFILE_SECONDS / blockSeconds))
  const windows: { at: number; db: number }[] = []
  for (let i = 0; i + span <= blocks.length; i++) {
    const w = blocks.slice(i, i + span)
    if (w.some((v) => !(v > -80))) continue
    windows.push({ at: i * blockSeconds, db: 10 * Math.log10(w.reduce((s, v) => s + 10 ** (v / 10), 0) / span) })
  }
  if (windows.length === 0) return { level: -60, at: null }
  windows.sort((a, b) => a.db - b.db)
  const quiet = windows[Math.floor(windows.length * 0.05)]
  const loud = windows[Math.floor((windows.length - 1) * 0.95)].db
  if (quiet.db > loud - 12) return { level: Math.min(quiet.db, loud - 25), at: null }
  return { level: quiet.db, at: quiet.at }
}

/** The noise reduction filter. `profiled`: the first NOISE_PROFILE_SECONDS of its input are the
 *  plain background, sampled as the noise's shape. */
export function denoiseFilter(strength: number, noiseLevel: number, profiled: boolean): string {
  const nr = 6 + 30 * Math.min(1, Math.max(0, strength))
  const nf = Math.min(-20, Math.max(-80, noiseLevel + (profiled ? 9 : 4)))
  const sample = profiled ? `asendcmd=c='0.0 afftdn sn start;${(NOISE_PROFILE_SECONDS - 0.02).toFixed(2)} afftdn sn stop',` : ''
  return `${sample}afftdn=nr=${nr.toFixed(1)}:nf=${nf.toFixed(1)}`
}

/** What loudnorm's first pass measured. */
export interface LoudnessMeasure {
  i: number
  tp: number
  lra: number
  thresh: number
  offset: number
}

/** Reads the JSON block loudnorm prints at the end of its measuring pass. Null when there is none, or
 *  the sound is (nearly) silent and has no loudness to correct. */
export function parseLoudness(log: string): LoudnessMeasure | null {
  const block = /\{[^{}]*"input_i"[^{}]*\}/.exec(log)?.[0]
  if (!block) return null
  try {
    const j = JSON.parse(block) as Record<string, string>
    const m = { i: Number(j.input_i), tp: Number(j.input_tp), lra: Number(j.input_lra), thresh: Number(j.input_thresh), offset: Number(j.target_offset) }
    return Object.values(m).every(Number.isFinite) && m.i > -69 ? m : null
  } catch {
    return null
  }
}

/** loudnorm, measuring (no `measured`) or correcting. Correcting is one constant gain when the
 *  peaks leave room for it, and loudnorm's gentle riding of the level when they don't. It always
 *  comes out at CLEANUP_RATE (riding works, and outputs, at 192 kHz). */
export function loudnessFilter(measured?: LoudnessMeasure): string {
  const lra = measured ? Math.min(50, Math.max(11, Math.ceil(measured.lra + 1))) : 11
  const base = `loudnorm=I=${LOUDNESS_TARGET.lufs}:TP=${LOUDNESS_TARGET.truePeak}:LRA=${lra}:dual_mono=true`
  if (!measured) return `${base}:print_format=json`
  const m = measured
  return `${base}:linear=true:measured_I=${m.i}:measured_TP=${m.tp}:measured_LRA=${m.lra}:measured_thresh=${m.thresh}:offset=${m.offset},aresample=${CLEANUP_RATE}`
}

/**
 * The bake's filter graph, ending in [out]. Input 0 is the source; with `noise.at` set, input 1 is
 * the same file opened at that time. The sound is laid out from the file's time 0 (a late audio
 * stream keeps its lead-in as silence) and comes out exactly `duration` seconds long.
 */
export function cleanupGraph(o: { settings: CleanupSettings; noise: NoiseEstimate | null; duration: number; loudness: 'measure' | LoudnessMeasure | null }): string {
  const s = normalizeCleanup(o.settings)
  const layout = `aresample=${CLEANUP_RATE}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=mono|stereo`
  const chains: string[] = []
  let head = `[0:a:0]${layout}`
  if (s.denoise > 0) {
    const noise = o.noise ?? { level: -60, at: null }
    let skip = DENOISE_DELAY
    if (noise.at !== null) {
      const n = NOISE_PROFILE_SECONDS * CLEANUP_RATE
      chains.push(`${head}[main]`, `[1:a:0]${layout},apad=whole_len=${n},atrim=end_sample=${n}[bg]`)
      head = '[bg][main]concat=n=2:v=0:a=1,asetpts=N/SR/TB'
      skip += n
    }
    head += `,apad=pad_len=${DENOISE_DELAY},${denoiseFilter(s.denoise, noise.level, noise.at !== null)},atrim=start_sample=${skip},asetpts=N/SR/TB`
  }
  if (s.normalize && o.loudness) head += `,${loudnessFilter(o.loudness === 'measure' ? undefined : o.loudness)}`
  const len = Math.max(1, Math.round(o.duration * CLEANUP_RATE))
  chains.push(o.loudness === 'measure' ? `${head}[out]` : `${head},asetpts=N/SR/TB,apad=whole_len=${len},atrim=end_sample=${len}[out]`)
  return chains.join(';')
}
