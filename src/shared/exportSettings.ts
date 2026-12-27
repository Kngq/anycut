import type { ExportSettings, ProjectCanvas } from './types'

/**
 * Export dialog settings → ffmpeg output options. Pure, so it's unit-tested and shared by the
 * dialog (sizes, estimate) and the export itself (planToFfmpegArgs in ffmpegGraph.ts).
 *
 * The timeline is always composited at the project's own size and frame rate (text overlays are
 * baked as frames at exactly that), and only the finished picture is resized / re-timed.
 */
export const DEFAULT_EXPORT_SETTINGS: ExportSettings = { format: 'mp4', codec: 'h264', quality: 'recommended' }

export const EXPORT_FORMATS: { id: ExportSettings['format']; label: string }[] = [
  { id: 'mp4', label: 'MP4' },
  { id: 'mov', label: 'MOV' },
  { id: 'mp3', label: 'MP3 (audio only)' },
  { id: 'wav', label: 'WAV (audio only)' },
  { id: 'm4a', label: 'M4A (audio only)' },
  { id: 'flac', label: 'FLAC (audio only)' }
]
export const EXPORT_RESOLUTIONS: { value: NonNullable<ExportSettings['resolution']>; label: string }[] = [
  { value: 480, label: '480p' },
  { value: 720, label: '720p' },
  { value: 1080, label: '1080p' },
  { value: 1440, label: '2K' },
  { value: 2160, label: '4K' }
]
export const EXPORT_FRAME_RATES: NonNullable<ExportSettings['fps']>[] = [24, 25, 30, 50, 60]
export const CUSTOM_BITRATE = { min: 0.5, max: 200, default: 10 }

const AUDIO_ONLY = new Set<ExportSettings['format']>(['mp3', 'wav', 'm4a', 'flac'])

export function isAudioOnly(s: ExportSettings): boolean {
  return AUDIO_ONLY.has(s.format)
}

/** Fills gaps and drops values this version doesn't know (settings come from a project file). */
export function normalizeExportSettings(s: Partial<ExportSettings> | undefined): ExportSettings {
  const d = DEFAULT_EXPORT_SETTINGS
  const out: ExportSettings = {
    format: EXPORT_FORMATS.some((f) => f.id === s?.format) ? s!.format! : d.format,
    codec: s?.codec === 'hevc' ? 'hevc' : 'h264',
    quality: s?.quality && ['lower', 'recommended', 'higher', 'custom'].includes(s.quality) ? s.quality : d.quality
  }
  if (EXPORT_RESOLUTIONS.some((r) => r.value === s?.resolution)) out.resolution = s!.resolution
  if (EXPORT_FRAME_RATES.some((f) => f === s?.fps)) out.fps = s!.fps
  const rate = Number(s?.bitrateMbps)
  if (Number.isFinite(rate) && rate > 0) out.bitrateMbps = Math.min(CUSTOM_BITRATE.max, Math.max(CUSTOM_BITRATE.min, rate))
  return out
}

const even = (v: number) => Math.max(2, 2 * Math.round(v / 2))

/** Output size: the project's shape with `resolution` as its short side, in even pixels. */
export function exportSize(canvas: ProjectCanvas, s: ExportSettings): { width: number; height: number } {
  const k = s.resolution ? s.resolution / Math.min(canvas.width, canvas.height) : 1
  return { width: even(canvas.width * k), height: even(canvas.height * k) }
}

export function exportFps(canvas: ProjectCanvas, s: ExportSettings): number {
  return s.fps ?? canvas.fps
}

/** Constant-quality levels. H.264 'recommended' is x264's own default, so it's passed as nothing. */
const CRF = {
  h264: { lower: 28, recommended: null, higher: 18 },
  hevc: { lower: 31, recommended: 26, higher: 21 }
} as const

export interface VideoOutput {
  /** Appended (comma-first, or '') to the final colour conversion of the picture. */
  filter: string
  /** -r / -s for the output. */
  sizeArgs: string[]
  codecArgs: string[]
}

export function videoOutput(canvas: ProjectCanvas, settings: ExportSettings, durationSec: number): VideoOutput {
  const s = normalizeExportSettings(settings)
  const { width, height } = exportSize(canvas, s)
  const fps = exportFps(canvas, s)
  let filter = ''
  if (width !== canvas.width || height !== canvas.height) filter += `,scale=${width}:${height}:flags=lanczos,setsar=1`
  // The repeated last frame marks where the picture ends; without it older ffmpegs' `fps` drops its
  // tail. ffmpeg 9.1 shows the repeat as well, so the count cuts it off.
  if (fps !== canvas.fps) {
    const seconds = Math.max(1, Math.round(durationSec * canvas.fps)) / canvas.fps
    filter += `,tpad=stop_mode=clone:stop=1,fps=${fps},trim=end_frame=${Math.max(1, Math.round(seconds * fps))}`
  }

  const codecArgs = s.codec === 'hevc' ? ['-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=error'] : ['-c:v', 'libx264']
  if (s.quality === 'custom') {
    const rate = s.bitrateMbps ?? CUSTOM_BITRATE.default
    const k = (v: number) => `${Math.round(v * 1000)}k`
    codecArgs.push('-b:v', k(rate), '-maxrate', k(rate * 1.5), '-bufsize', k(rate * 2))
  } else {
    const crf = CRF[s.codec][s.quality]
    if (crf !== null) codecArgs.push('-crf', String(crf))
  }
  return { filter, sizeArgs: ['-r', String(fps), '-s', `${width}x${height}`], codecArgs }
}

/** Audio codec options for an audio-only file. */
export function audioOnlyArgs(format: ExportSettings['format']): string[] {
  if (format === 'mp3') return ['-c:a', 'libmp3lame', '-b:a', '256k']
  if (format === 'wav') return ['-c:a', 'pcm_s16le']
  if (format === 'flac') return ['-c:a', 'flac']
  return ['-c:a', 'aac', '-b:a', '256k']
}

/** Rough file size in bytes. Constant-quality size depends on the footage, so this is a typical value. */
export function estimateExportBytes(canvas: ProjectCanvas, settings: ExportSettings, durationSec: number): number {
  const s = normalizeExportSettings(settings)
  if (isAudioOnly(s)) {
    const bps = { mp3: 256e3, m4a: 256e3, wav: 1536e3, flac: 900e3 }[s.format as 'mp3' | 'm4a' | 'wav' | 'flac']
    return (bps * durationSec) / 8
  }
  let video: number
  if (s.quality === 'custom') video = (s.bitrateMbps ?? CUSTOM_BITRATE.default) * 1e6
  else {
    const { width, height } = exportSize(canvas, s)
    // About 6 Mbit/s for 1080p30 H.264; larger pictures and higher rates compress a little better.
    const base = 6e6 * Math.pow((width * height) / (1920 * 1080), 0.85) * Math.pow(exportFps(canvas, s) / 30, 0.6)
    video = base * { lower: 0.5, recommended: 1, higher: 2 }[s.quality] * (s.codec === 'hevc' ? 0.6 : 1)
  }
  return ((video + 128e3) * durationSec) / 8
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`
  return `${(bytes / 1e9).toFixed(1)} GB`
}

/** A typed file name made safe on every platform, without a (known) extension. */
export function cleanFileName(name: string): string {
  const cleaned = name
    .replace(/\.(mp4|mov|mp3|wav|m4a|flac)$/i, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^[. ]+/, '')
    .slice(0, 120)
    .replace(/[. ]+$/, '')
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned)) return `${cleaned}_`
  return cleaned || 'Untitled'
}

export const NO_SOUND_MESSAGE = 'This project has no sound to export. Add audio, or unmute a clip, then try again.'
