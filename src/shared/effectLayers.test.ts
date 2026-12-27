import { describe, expect, it } from 'vitest'
import { activeEffectClips, pictureTracks, placeEffectLayer } from './effectLayers'
import { createEffect, createEmptyProject, defaultTransform, projectDuration, type EffectClip, type MediaClip, type Project, type Track } from './types'

const layer = (id: string, start: number, duration: number, extra: Partial<EffectClip> = {}): EffectClip => ({
  id, kind: 'effect', trackId: 'fx', start, duration, transform: defaultTransform(), effects: [createEffect('blur', `${id}-e`)], ...extra
})
const track = (id: string, type: Track['type'], clips: Track['clips'] = [], extra: Partial<Track> = {}): Track => ({ id, type, name: id, clips, muted: false, hidden: false, ...extra })
const video = (duration: number): MediaClip => ({
  id: 'c', kind: 'media', trackId: 'v', start: 0, duration, assetId: 'a', trimIn: 0, trimOut: duration, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform()
})
const project = (...tracks: Track[]): Project => ({ ...createEmptyProject('p'), tracks: [track('v', 'video', [video(10)]), ...tracks] })
const at = (time: number, trackId: string | null = null, snap = false) => ({ trackId, time, pxPerSecond: 100, playhead: 0, snap })

describe('placeEffectLayer', () => {
  it('makes a new row, or uses one with room', () => {
    expect(placeEffectLayer(project(), at(2))).toEqual({ trackId: null, start: 2, duration: 3 })
    const p = project(track('fx', 'effect', [layer('l', 0, 2)]))
    expect(placeEffectLayer(p, at(4))).toEqual({ trackId: 'fx', start: 4, duration: 3 })
    expect(placeEffectLayer(p, at(1))).toEqual({ trackId: null, start: 1, duration: 3 })
  })
  it('stays inside the video, and shortens to fit before the next layer', () => {
    expect(placeEffectLayer(project(), at(9))).toEqual({ trackId: null, start: 9, duration: 1 })
    expect(placeEffectLayer(project(), at(9.9))).toEqual({ trackId: null, start: 9.5, duration: 0.5 })
    expect(placeEffectLayer(project(), at(10))).toBeNull()
    expect(placeEffectLayer(project(track('fx', 'effect', [layer('l', 5, 2)])), at(4))).toEqual({ trackId: 'fx', start: 4, duration: 1 })
  })
  it('only picks a row that covers every video, unless that row was pointed at', () => {
    const p = project(track('fx', 'effect', [layer('l', 0, 1)]), track('v2', 'video'))
    expect(placeEffectLayer(p, at(4))?.trackId).toBeNull()
    expect(placeEffectLayer(p, at(4, 'fx'))?.trackId).toBe('fx')
  })
  it('skips locked and hidden rows, and snaps', () => {
    expect(placeEffectLayer(project(track('fx', 'effect', [layer('l', 0, 1)], { locked: true })), at(4))?.trackId).toBeNull()
    expect(placeEffectLayer(project(track('fx', 'effect', [layer('l', 0, 1)], { hidden: true })), at(4))?.trackId).toBeNull()
    expect(placeEffectLayer(project(), at(0.03, null, true))?.start).toBe(0)
  })
})

describe('effect layers in a project', () => {
  it('show from their first moment up to their end, unless deactivated', () => {
    const t = track('fx', 'effect', [layer('a', 1, 2), layer('b', 3, 1, { disabled: true })])
    expect([0.9, 1, 2.9, 3].map((s) => activeEffectClips(t, s).map((c) => c.id).join())).toEqual(['', 'a', 'a', ''])
  })
  it('do not make the video longer, and are left out when hidden', () => {
    expect(projectDuration(project(track('fx', 'effect', [layer('l', 8, 9)])))).toBe(10)
    expect(pictureTracks([track('v', 'video'), track('fx', 'effect', [], { hidden: true }), track('t', 'text'), track('f2', 'effect')]).map((t) => t.id)).toEqual(['v', 'f2'])
  })
})
