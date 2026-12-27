import { describe, expect, it } from 'vitest'
import { clearBeats, markerTimes, nearestSnap, removeMarker, setBeats, toggleMarkerAt, updateMarker } from './markers'
import { snapFreeStart } from './mediaDrop'
import { placeVoiceover } from './voiceover'
import { createEmptyProject, type MediaAsset } from './types'

let n = 0
const id = () => `m${n++}`

describe('markers', () => {
  it('M adds a marker and, on the same frame, removes it', () => {
    const p0 = createEmptyProject('t')
    const p1 = toggleMarkerAt(p0, 2, id)
    expect(p1.markers).toMatchObject([{ time: 2, kind: 'marker' }])
    expect(toggleMarkerAt(p1, 2 + 1 / 30, id).markers).toHaveLength(2) // the next frame is another place
    expect(toggleMarkerAt(p1, 2.01, id).markers).toBeUndefined()
  })

  it('moves, renames, recolours and deletes, keeping them in time order', () => {
    let p = toggleMarkerAt(toggleMarkerAt(createEmptyProject('t'), 1, id), 3, id)
    const first = p.markers![0].id
    p = updateMarker(p, first, { time: 5, label: 'Drop', color: '#ff7a59' })
    expect(p.markers!.map((m) => [m.time, m.label])).toEqual([[3, undefined], [5, 'Drop']])
    expect(updateMarker(p, first, { time: -4 }).markers![0].time).toBe(0)
    expect(updateMarker(p, first, { label: '  ' }).markers![1]).not.toHaveProperty('label')
    expect(updateMarker(p, first, { time: 5 })).toBe(p)
    expect(removeMarker(p, first).markers).toHaveLength(1)
    expect(removeMarker(p, 'nope')).toBe(p)
  })

  it('beats replace beats in their own range and clear together, leaving markers alone', () => {
    let p = toggleMarkerAt(createEmptyProject('t'), 1, id)
    p = setBeats(p, [0.5, 1, 1.5], 0, 2, id)
    p = setBeats(p, [10, 11], 9, 12, id)
    p = setBeats(p, [0.7, 1.7], 0, 2, id)
    expect(markerTimes(p)).toEqual([0.7, 1, 1.7, 10, 11])
    expect(clearBeats(p).markers).toMatchObject([{ time: 1, kind: 'marker' }])
    expect(clearBeats(clearBeats(p)).markers).toHaveLength(1)
  })

  it('snaps to the nearest one in reach; clips snap to markers by either edge', () => {
    expect(nearestSnap([1, 1.2, 5], 1.15, 0.2)).toBe(1.2)
    expect(nearestSnap([1], 1.3, 0.2)).toBeNull()
    const p = toggleMarkerAt(createEmptyProject('t'), 4, id)
    expect(snapFreeStart(p, 3.95, 2, 100, 0)).toMatchObject({ start: 4, snapTime: 4 })
    expect(snapFreeStart(p, 2.05, 2, 100, 0)).toMatchObject({ start: 2, snapTime: 4 })
  })
})

describe('placeVoiceover', () => {
  const asset: MediaAsset = { id: 'v', path: '/v.wav', kind: 'audio', name: 'Voiceover 1.wav', duration: 3, hasAudio: true }

  it('uses the audio track when there is room, else adds one', () => {
    const p = createEmptyProject('t')
    const a = placeVoiceover(p, asset, 2, id)
    expect(a.project.tracks).toHaveLength(p.tracks.length)
    expect(a.project.assets).toHaveLength(1)
    const b = placeVoiceover(a.project, { ...asset, id: 'v2' }, 4, id)
    expect(b.project.tracks).toHaveLength(p.tracks.length + 1)
    expect(b.project.tracks[b.project.tracks.length - 1]).toMatchObject({ type: 'audio', name: 'Audio 2', clips: [{ start: 4, trimOut: 3 }] })
    expect(placeVoiceover(a.project, asset, 5, id).project.tracks).toHaveLength(p.tracks.length)
  })

  it('does not put it on a muted track', () => {
    const p = createEmptyProject('t')
    p.tracks = p.tracks.map((t) => (t.type === 'audio' ? { ...t, muted: true } : t))
    expect(placeVoiceover(p, asset, 0, id).project.tracks).toHaveLength(p.tracks.length + 1)
  })
})
