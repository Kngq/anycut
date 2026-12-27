import { describe, expect, it } from 'vitest'
import { buildFfmpegPlan } from './ffmpegGraph'
import { linkedClipIds, moveLinkedClips } from './linkage'
import { closeUpAfter, endLimit, layoutFreeMainTrack } from './mainTrack'
import { createEmptyProject, defaultTransform, type Clip, type MediaClip, type Project, type TextClip, type Track } from './types'

const media = (id: string, start: number, duration: number, patch: Partial<MediaClip> = {}): MediaClip => ({
  id, kind: 'media', trackId: '', start, duration, assetId: 'a', trimIn: 0, trimOut: duration, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...patch
})
const text = (id: string, start: number): TextClip => ({ id, kind: 'text', trackId: '', start, duration: 1, text: id, fontSize: 40, color: 'white', bold: false, transform: defaultTransform() })
const fade = (duration: number) => ({ transitionIn: { type: 'crossfade' as const, duration } })

function project(main: Clip[], texts: Clip[] = [], patch: Partial<Track>[] = []): Project {
  const p = createEmptyProject('t')
  p.assets = [{ id: 'a', path: '/a.mp4', kind: 'video', name: 'a', duration: 60, width: 100, height: 100, hasAudio: true }]
  p.tracks = p.tracks.map((t, i) => ({ ...t, ...patch[i], clips: t.type === 'video' ? main : t.type === 'text' ? texts : [] }))
  return p
}
const starts = (clips: Clip[]) => Object.fromEntries(clips.map((c) => [c.id, c.start]))

describe('main track without the magnet', () => {
  const track = (clips: Clip[]): Track => ({ id: 'v', type: 'video', name: '', clips, muted: false, hidden: false })

  it('keeps gaps and pushes overlapping clips right', () => {
    expect(starts(layoutFreeMainTrack(undefined, [media('a', 1, 3), media('b', 6, 2), media('c', 7, 2)]))).toEqual({ a: 1, b: 6, c: 8 })
  })
  it('a clip joined by a transition follows its left neighbour', () => {
    const before = track([media('a', 0, 4), media('b', 3, 4, fade(1)), media('c', 10, 1)])
    const out = layoutFreeMainTrack(before, [media('a', 0, 2), before.clips[1], before.clips[2]])
    expect(starts(out)).toEqual({ a: 0, b: 1, c: 10 })
  })
  it('drops the transition when the neighbour is removed, and stays put', () => {
    const before = track([media('x', 0, 1), media('a', 2, 4), media('b', 5, 4, fade(1))])
    const out = layoutFreeMainTrack(before, [before.clips[0], before.clips[2]])
    expect(starts(out)).toEqual({ x: 0, b: 5 })
    expect(out[1].transitionIn).toBeUndefined()
  })
  it('adding a transition closes up the touching clips but not a later gap', () => {
    const before = track([media('a', 0, 4), media('b', 4, 4), media('c', 8, 2), media('d', 15, 2)])
    const after = track([before.clips[0], { ...before.clips[1], start: 3, ...fade(1) }, before.clips[2], before.clips[3]])
    expect(starts(closeUpAfter(before, after, 'b').clips)).toEqual({ a: 0, b: 3, c: 7, d: 15 })
  })
  it('an edge stops before the next free clip, counting joined clips in between', () => {
    const clips = [media('a', 0, 4), media('b', 3, 4, fade(1)), media('c', 10, 1)]
    expect(endLimit(clips, 0)).toBe(7) // a may grow by 3: b then ends at 10
    expect(endLimit(clips, 2)).toBe(Infinity)
  })
})

describe('linkage', () => {
  const same = (t: Track) => t
  it('moves clips with the main clip they start over', () => {
    const prev = project([media('a', 0, 4), media('b', 4, 4)], [text('ta', 1), text('tb', 5)])
    const next = { ...prev, tracks: prev.tracks.map((t) => (t.type === 'video' ? { ...t, clips: [media('b', 0, 4), media('a', 4, 4)] } : t)) }
    const out = moveLinkedClips(prev, prev, next, same)
    expect(starts(out.tracks[2].clips)).toEqual({ ta: 5, tb: 1 })
  })
  it('skips locked tracks', () => {
    const prev = project([media('a', 0, 4), media('b', 4, 4)], [text('tb', 5)], [{}, {}, { locked: true }])
    const next = { ...prev, tracks: prev.tracks.map((t) => (t.type === 'video' ? { ...t, clips: [media('b', 0, 4)] } : t)) }
    expect(moveLinkedClips(prev, prev, next, same)).toBe(next)
    expect(linkedClipIds(prev, ['b'])).toEqual([])
  })
  it('finds what a delete takes along', () => {
    const p = project([media('a', 0, 4), media('b', 4, 4)], [text('ta', 1), text('tb', 5), text('after', 9)])
    expect(linkedClipIds(p, ['b'])).toEqual(['tb'])
    expect(linkedClipIds(p, ['ta'])).toEqual([])
  })
})

describe('export honours track buttons and gaps', () => {
  it('renders main-track gaps as black', () => {
    const p = { ...project([media('a', 1, 2), media('b', 5, 2)]), mainMagnetOff: true }
    const f = buildFfmpegPlan(p).filterComplex
    expect(f.match(/color=c=black[^;]*:d=1,/g)).toHaveLength(1)
    expect(f.match(/color=c=black[^;]*:d=2,/g)).toHaveLength(1)
    expect(f.match(/concat=n=2:v=1/g)).toHaveLength(3)
  })
  it('leaves out the sound of a muted video track', () => {
    expect(buildFfmpegPlan(project([media('a', 0, 2)])).audioOutLabel).not.toBeNull()
    expect(buildFfmpegPlan(project([media('a', 0, 2)], [], [{ muted: true }])).audioOutLabel).toBeNull()
  })
  it('keeps overlays at their own time when the main track is hidden', () => {
    const p = project([media('a', 0, 9)], [], [{ hidden: true }])
    p.tracks.push({ id: 'ov', type: 'video', name: '', clips: [media('o', 3, 2)], muted: false, hidden: false })
    const f = buildFfmpegPlan(p).filterComplex
    expect(f).toContain(':d=9[')
    expect(f).toContain('setpts=PTS+3/TB')
  })
})
