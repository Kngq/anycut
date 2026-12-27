import { describe, expect, it } from 'vitest'
import { copyAttributes, pasteAttributes } from './clipOps'
import { buildFfmpegPlan } from './ffmpegGraph'
import { DEFAULT_MUFFLE, muffleCutoff, muffleFilter } from './muffle'
import { createEmptyProject, defaultTransform, type MediaClip } from './types'

function projectWith(...patches: Partial<MediaClip>[]) {
  const project = createEmptyProject('p')
  project.assets = [{ id: 'a', path: '/a.mp4', kind: 'video', name: 'a', duration: 4, width: 320, height: 240, hasAudio: true }]
  const track = project.tracks.find((t) => t.type === 'video')!
  track.clips = patches.map((p, i): MediaClip => ({ id: `c${i}`, kind: 'media', trackId: track.id, start: i * 4, duration: 4, assetId: 'a', trimIn: 0, trimOut: 4, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...p }))
  return project
}
const graph = (p: Partial<MediaClip>) => buildFfmpegPlan(projectWith(p)).audioFilterComplex

describe('muffle', () => {
  it('is off without a strength', () => {
    for (const muffle of [undefined, 0, NaN]) expect(muffleCutoff({ muffle })).toBeNull()
    expect(graph({ muffle: 0 })).toBe(graph({}))
  })

  it('goes from 1600 Hz down to 100 Hz, 400 Hz by default', () => {
    expect(muffleCutoff({ muffle: DEFAULT_MUFFLE })).toBeCloseTo(400)
    expect(muffleCutoff({ muffle: 1 })).toBeCloseTo(100)
    expect(muffleCutoff({ muffle: 0.05 })!).toBeGreaterThan(1300)
  })

  it('is applied before the trim, so cuts do not restart the filter', () => {
    const g = graph({ muffle: 0.5 })
    expect(g).toContain('lowpass=f=400.00')
    expect(g.indexOf('lowpass')).toBeLessThan(g.indexOf('atrim'))
  })

  it('keeps its cutoff when speed also shifts the pitch, within what the sample rate allows', () => {
    expect(muffleFilter({ muffle: 0.5, changeAudioPitch: true }, 2)).toContain('f=200.00')
    expect(muffleFilter({ muffle: 0.5 }, 2)).toContain('f=400.00')
    expect(muffleFilter({ muffle: 0.05, changeAudioPitch: true }, 0.05)).toContain('f=21600.00')
  })

  it('is copied, and cleared, by paste attributes', () => {
    const p = projectWith({ muffle: 0.7 }, {})
    const [on, off] = p.tracks.find((t) => t.type === 'video')!.clips
    const paste = (from: typeof on, to: typeof on) => pasteAttributes(p, [to.id], copyAttributes(from), (t) => t).tracks.flatMap((t) => t.clips).find((c) => c.id === to.id) as MediaClip
    expect(paste(on, off).muffle).toBe(0.7)
    expect(paste(off, on).muffle).toBeUndefined()
  })
})
