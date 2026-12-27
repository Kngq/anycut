import { describe, expect, it } from 'vitest'
import { buildFfmpegPlan, planToFfmpegArgs, REC709_OUTPUT_ARGS } from './ffmpegGraph'
import { cleanFileName, DEFAULT_EXPORT_SETTINGS as D, estimateExportBytes, exportSize, normalizeExportSettings, videoOutput } from './exportSettings'
import { createEmptyProject, defaultTransform, type MediaAsset, type MediaClip } from './types'

const tall = { width: 1080, height: 1920, fps: 30 }

function project(hasAudio = true) {
  const p = createEmptyProject('t')
  const asset: MediaAsset = { id: 'a', path: '/a.mp4', kind: 'video', name: 'a.mp4', duration: 4, width: 320, height: 240, hasAudio }
  const track = p.tracks[0]
  const clip: MediaClip = { id: 'c', kind: 'media', trackId: track.id, start: 0, duration: 4, assetId: 'a', trimIn: 0, trimOut: 4, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform() }
  p.assets = [asset]
  track.clips = [clip]
  return p
}

describe('export settings', () => {
  it('defaults give exactly the arguments exports always used', () => {
    const plan = buildFfmpegPlan(project())
    const expected = [
      '-y', '-i', '/a.mp4', '-filter_complex',
      `${plan.filterComplex};[${plan.videoOutLabel}]scale=in_color_matrix=bt709:in_range=tv:out_color_matrix=bt709:out_range=tv,format=yuv420p[vout709]`,
      '-map', '[vout709]', '-map', `[${plan.audioOutLabel}]`, '-r', '30', '-s', '1080x1920', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...REC709_OUTPUT_ARGS, '-c:a', 'aac', '/o.mp4'
    ]
    expect(planToFfmpegArgs(plan, '/o.mp4')).toEqual(expected)
    expect(planToFfmpegArgs(plan, '/o.mp4', undefined, D)).toEqual(expected)
    const ranged = planToFfmpegArgs(plan, '/o.mp4', { start: 1, end: 2.5 })
    expect(ranged.slice(ranged.indexOf('-ss'), ranged.indexOf('-r'))).toEqual(['-ss', '1.000', '-t', '1.500'])
  })

  it('sizes by the short side, keeps the shape, and is always even', () => {
    expect(exportSize(tall, { ...D, resolution: 720 })).toEqual({ width: 720, height: 1280 })
    expect(exportSize({ width: 1920, height: 1080, fps: 30 }, { ...D, resolution: 2160 })).toEqual({ width: 3840, height: 2160 })
    expect(exportSize({ width: 1920, height: 1080, fps: 30 }, { ...D, resolution: 480 })).toEqual({ width: 854, height: 480 })
    expect(exportSize({ width: 1081, height: 607, fps: 30 }, D)).toEqual({ width: 1082, height: 608 })
  })

  it('resizes and re-times only at the very end of the graph', () => {
    const plan = buildFfmpegPlan(project())
    const args = planToFfmpegArgs(plan, '/o.mov', undefined, { ...D, format: 'mov', codec: 'hevc', resolution: 480, fps: 60 })
    const graph = args[args.indexOf('-filter_complex') + 1]
    expect(graph.startsWith(`${plan.filterComplex};`)).toBe(true)
    expect(graph.endsWith('format=yuv420p,scale=480:854:flags=lanczos,setsar=1,tpad=stop_mode=clone:stop=1,fps=60,trim=end_frame=240[vout709]')).toBe(true)
    expect(args.join(' ')).toContain('-r 60 -s 480x854 -c:v libx265 -tag:v hvc1')
  })

  it('maps quality to CRF, and custom to a bitrate', () => {
    expect(videoOutput(tall, { ...D, quality: 'higher' }, 4).codecArgs).toEqual(['-c:v', 'libx264', '-crf', '18'])
    expect(videoOutput(tall, { ...D, quality: 'custom', bitrateMbps: 12.5 }, 4).codecArgs).toEqual(['-c:v', 'libx264', '-b:v', '12500k', '-maxrate', '18750k', '-bufsize', '25000k'])
  })

  it('audio-only exports leave the picture out and refuse a silent project', () => {
    const plan = buildFfmpegPlan(project())
    const args = planToFfmpegArgs(plan, '/o.mp3', undefined, { ...D, format: 'mp3' })
    const graph = args[args.indexOf('-filter_complex') + 1]
    expect(graph).toBe(`${plan.audioFilterComplex};[${plan.audioOutLabel}]apad[aoutfull]`)
    expect(graph).not.toContain(':v]')
    expect(args).toContain('libmp3lame')
    expect(args.slice(args.indexOf('-t'), args.indexOf('-t') + 2)).toEqual(['-t', '4.000'])
    expect(() => planToFfmpegArgs(buildFfmpegPlan(project(false)), '/o.wav', undefined, { ...D, format: 'wav' })).toThrow(/no sound/)
  })

  it('repairs settings from a project file', () => {
    expect(normalizeExportSettings(undefined)).toEqual(D)
    expect(normalizeExportSettings({ format: 'avi', codec: 'av1', resolution: 999, fps: 23, quality: 'x', bitrateMbps: 1e9 } as never)).toEqual({ ...D, bitrateMbps: 200 })
  })

  it('estimates more for bigger, better pictures and exactly for custom bitrates', () => {
    const est = (s: object) => estimateExportBytes(tall, { ...D, ...s }, 60)
    expect(est({ quality: 'lower' })).toBeLessThan(est({}))
    expect(est({ codec: 'hevc' })).toBeLessThan(est({}))
    expect(est({ resolution: 2160 })).toBeGreaterThan(est({ resolution: 720 }))
    expect(est({ quality: 'custom', bitrateMbps: 8 })).toBeCloseTo(((8e6 + 128e3) * 60) / 8)
  })

  it('makes typed names safe', () => {
    expect(cleanFileName('My/video: "a".mp4')).toBe('My-video- -a-')
    expect(cleanFileName('v1.2 final')).toBe('v1.2 final')
    expect(cleanFileName('  ..  ')).toBe('Untitled')
    expect(cleanFileName('con')).toBe('con_')
  })
})
