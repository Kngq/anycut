import { describe, expect, it } from 'vitest'
import { copyAttributes, pasteAttributes } from './clipOps'
import { buildFfmpegPlan } from './ffmpegGraph'
import { activeEffects, createEffect, createEmptyProject, defaultTransform, type EffectClip, type MediaClip, type Project } from './types'

const vignette = createEffect('vignette', 'v')
const grain = createEffect('grain', 'g')
const media = (id: string, over: Partial<MediaClip>): MediaClip => ({
  id, kind: 'media', trackId: 'v', start: 0, duration: 2, assetId: 'a', trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over
})
const project = (clip: MediaClip, layer?: Partial<EffectClip>): Project => ({
  ...createEmptyProject('effects'),
  assets: [{ id: 'a', path: '/tmp/a.mp4', kind: 'video', name: 'a', duration: 2, width: 1920, height: 1080, hasAudio: false }],
  tracks: [
    { id: 'v', type: 'video', name: 'v', clips: [clip], muted: false, hidden: false },
    ...(layer ? [{ id: 'fx', type: 'effect' as const, name: 'fx', clips: [{ id: 'l', kind: 'effect' as const, trackId: 'fx', start: 0, duration: 1, transform: defaultTransform(), ...layer }], muted: false, hidden: false }] : [])
  ]
})
const graph = (clip: MediaClip, layer?: Partial<EffectClip>) => buildFfmpegPlan(project(clip, layer)).filterComplex

describe('effects switched off', () => {
  it('leaves out one, or all of them', () => {
    expect(activeEffects({})).toBeUndefined()
    expect(activeEffects({ effects: [vignette, grain] })).toEqual([vignette, grain])
    expect(activeEffects({ effects: [{ ...vignette, disabled: true }, grain] })).toEqual([grain])
    expect(activeEffects({ effects: [{ ...vignette, disabled: true }] })).toBeUndefined()
    expect(activeEffects({ effects: [vignette], effectsDisabled: true })).toBeUndefined()
  })

  it('exports as if they were not there, on clips and on layers', () => {
    const plain = graph(media('c', {}))
    expect(graph(media('c', { effects: [vignette] }))).not.toBe(plain)
    expect(graph(media('c', { effects: [{ ...vignette, disabled: true }] }))).toBe(plain)
    expect(graph(media('c', { effects: [vignette, grain], effectsDisabled: true }))).toBe(plain)
    expect(graph(media('c', { effects: [{ ...vignette, disabled: true }, grain] }))).toBe(graph(media('c', { effects: [grain] })))
    expect(graph(media('c', {}), { effects: [vignette] })).not.toBe(plain)
    expect(graph(media('c', {}), { effects: [{ ...vignette, disabled: true }] })).toBe(plain)
  })

  it('pastes the switches along with the effects', () => {
    const from = media('from', { effects: [{ ...vignette, disabled: true }], effectsDisabled: true })
    const paste = (source: MediaClip, onto: MediaClip) => pasteAttributes(project(onto), [onto.id], copyAttributes(source), (t) => t).tracks[0].clips[0]
    expect(paste(from, media('to', {}))).toMatchObject({ effects: [{ type: 'vignette', disabled: true }], effectsDisabled: true })
    expect(paste(media('from', { effects: [grain] }), { ...from, id: 'to' }).effectsDisabled).toBeUndefined()
  })
})
