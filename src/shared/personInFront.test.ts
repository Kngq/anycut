import { describe, expect, it } from 'vitest'
import { addPersonInFront, hasPersonInFront, personSource } from './personInFront'
import { createEffect, createEmptyProject, defaultTransform, type EffectClip, type MediaClip, type Project, type SourceOverride, type Track } from './types'

const cutout: SourceOverride = { path: '/m.mov', kind: 'backgroundRemoved', hasAlpha: true }
const media = (over: Partial<MediaClip> = {}): MediaClip => ({
  id: 'c', kind: 'media', trackId: 'v', start: 2, duration: 3, assetId: 'a', trimIn: 1, trimOut: 4, volume: 1, muted: false,
  speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over
})
const layer: EffectClip = { id: 'fx', kind: 'effect', trackId: 'e', start: 2, duration: 2, transform: defaultTransform(), effects: [createEffect('pixelStretch', 'p')] }
const track = (id: string, type: Track['type'], clips: Track['clips']): Track => ({ id, type, name: id, clips, muted: false, hidden: false })
const project = (...tracks: Track[]): Project => ({ ...createEmptyProject('t'), tracks })

describe('personInFront', () => {
  it('puts a silent, unstretched copy right above the clip', () => {
    const clip = media({ effects: [createEffect('pixelStretch', 'p'), createEffect('shake', 's')] })
    const before = project(track('v', 'video', [clip]), track('v2', 'video', []))
    expect(hasPersonInFront(before, 'c', clip)).toBe(false)
    const after = addPersonInFront(before, 'c', clip, cutout, 'pixelStretch', { track: 'n', clip: 'copy' })
    expect(after.tracks.map((t) => t.id)).toEqual(['v', 'n', 'v2'])
    const copy = after.tracks[1].clips[0] as MediaClip
    expect(copy).toMatchObject({ id: 'copy', trackId: 'n', start: 2, trimIn: 1, muted: true, sourceOverride: cutout })
    expect(copy.effects?.map((e) => e.type)).toEqual(['shake'])
    expect(hasPersonInFront(after, 'c', clip)).toBe(true)
  })

  it('finds the clip beneath an effect layer and puts the copy above the layer', () => {
    const clip = media()
    const p = project(track('v', 'video', [clip]), track('e', 'effect', [layer]))
    expect(personSource(p, 'fx', 0)?.id).toBe('c')
    expect(addPersonInFront(p, 'fx', clip, cutout, 'pixelStretch', { track: 'n', clip: 'copy' }).tracks.map((t) => t.id)).toEqual(['v', 'e', 'n'])
    expect(personSource(project(track('e', 'effect', [layer])), 'fx', 0)).toBeNull()
  })
})
