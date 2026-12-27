import { describe, expect, it } from 'vitest'
import { cleanedAudioPath, cleanupGraph, cleanupKey, denoiseFilter, dropCleanupFiles, estimateNoise, parseLoudness, withoutMissingCleanup } from './audioCleanup'
import { buildFfmpegPlan } from './ffmpegGraph'
import { createEmptyProject, defaultTransform, type AudioCleanup, type MediaClip, type Project } from './types'

function project(...cleanups: (AudioCleanup | undefined)[]): Project {
  const p = createEmptyProject('t')
  p.assets = [{ id: 'a', path: '/a.mp4', kind: 'video', name: 'a', duration: 10, width: 320, height: 240, hasAudio: true }]
  const track = p.tracks.find((t) => t.type === 'video')!
  track.clips = cleanups.map((audioCleanup, i): MediaClip => ({
    id: `c${i}`, kind: 'media', trackId: track.id, start: i * 2, duration: 2, assetId: 'a', trimIn: 1, trimOut: 3, volume: 1, muted: false, speed: 1,
    reversed: false, frozen: false, transform: defaultTransform(), ...(audioCleanup ? { audioCleanup } : {})
  }))
  return p
}
const media = (p: Project) => p.tracks.flatMap((t) => t.clips) as MediaClip[]

describe('sound clean-up settings', () => {
  it('names bakes by their settings, in 5 % steps', () => {
    expect(cleanupKey({ denoise: 0.52, normalize: true })).toBe('dn50-ln1')
    expect(cleanupKey({ denoise: NaN, normalize: false })).toBe('dn0-ln0')
  })

  it('plays a cleaned file only while a setting is on and the file is known', () => {
    expect(cleanedAudioPath({})).toBeUndefined()
    expect(cleanedAudioPath({ audioCleanup: { denoise: 0.5, normalize: false } })).toBeUndefined()
    expect(cleanedAudioPath({ audioCleanup: { denoise: 0, normalize: false, path: '/x.flac' } })).toBeUndefined()
    expect(cleanedAudioPath({ audioCleanup: { denoise: 0, normalize: true, path: '/x.flac' } })).toBe('/x.flac')
  })
})

describe('export', () => {
  const on: AudioCleanup = { denoise: 0.5, normalize: false, path: '/x.flac' }

  it('reads sound from the cleaned file, once, with the same trim; other clips are untouched', () => {
    const plan = buildFfmpegPlan(project(on, undefined, on))
    expect(plan.inputs).toEqual(['-i', '/a.mp4', '-i', '/x.flac'])
    expect(plan.filterComplex.match(/\[1:a\]atrim=start=1:end=3/g)).toHaveLength(2)
    expect(plan.filterComplex.match(/\[0:a\]atrim=start=1:end=3/g)).toHaveLength(1)
  })

  it('is the same graph as before when nothing is cleaned, or the file is gone', () => {
    const plain = buildFfmpegPlan(project(undefined))
    expect(buildFfmpegPlan(withoutMissingCleanup(project(on), () => false))).toEqual(plain)
    const p = project(on)
    expect(withoutMissingCleanup(p, () => true)).toBe(p)
  })

  it('relinking keeps the settings but drops the file', () => {
    expect(media(dropCleanupFiles(project(on), ['a']))[0].audioCleanup).toEqual({ denoise: 0.5, normalize: false, path: undefined })
    expect(media(dropCleanupFiles(project(on), ['b']))[0].audioCleanup).toEqual(on)
  })
})

describe('bake', () => {
  it('finds the pauses between words, and refuses to profile sound without any', () => {
    const talk = Array.from({ length: 60 }, (_, i) => (i % 12 < 6 ? -18 : -52 + (i % 3)))
    const n = estimateNoise(talk, 0.1)
    expect(n.level).toBeCloseTo(-51, 0)
    expect(talk.slice(Math.round(n.at! * 10), Math.round(n.at! * 10) + 4).every((v) => v < -40)).toBe(true)
    expect(estimateNoise(new Array(50).fill(-20), 0.1)).toEqual({ level: -45, at: null })
    expect(estimateNoise(new Array(50).fill(-120), 0.1).at).toBeNull()
    expect(estimateNoise([], 0.1).at).toBeNull()
  })

  it('keeps afftdn inside its limits', () => {
    expect(denoiseFilter(1, 0, false)).toBe('afftdn=nr=36.0:nf=-20.0')
    expect(denoiseFilter(0, -200, false)).toBe('afftdn=nr=6.0:nf=-80.0')
  })

  it('reads the loudness measurement, and skips silence', () => {
    const log = (i: string) => `x\n[Parsed_loudnorm]\n{\n"input_i" : "${i}",\n"input_tp" : "-3.1",\n"input_lra" : "4.2",\n"input_thresh" : "-33.0",\n"normalization_type" : "dynamic",\n"target_offset" : "0.3"\n}\n`
    expect(parseLoudness(log('-22.5'))).toEqual({ i: -22.5, tp: -3.1, lra: 4.2, thresh: -33, offset: 0.3 })
    expect(parseLoudness(log('-inf'))).toBeNull()
    expect(parseLoudness('nothing')).toBeNull()
  })

  it('pads or cuts the result to the source length', () => {
    expect(cleanupGraph({ settings: { denoise: 0, normalize: false }, noise: null, duration: 2.5, loudness: null })).toContain('apad=whole_len=120000,atrim=end_sample=120000[out]')
  })
})
