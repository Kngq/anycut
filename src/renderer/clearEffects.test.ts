import { describe, expect, it } from 'vitest'
import { createEmptyProject, type MediaAsset } from '@shared/types'
import { clearClipEffects } from './clearEffects'
import { useProjectStore as store } from './state/projectStore'

describe('Effects → None', () => {
  it('clears every effect in one undo step, and does nothing on a clean clip', () => {
    store.getState().setProject(createEmptyProject('test'))
    const asset: MediaAsset = { id: 'a', path: '/tmp/a.mp4', kind: 'video', name: 'a.mp4', duration: 10, width: 1920, height: 1080, hasAudio: false }
    store.getState().addAsset(asset)
    store.getState().addMediaClipToTrack(store.getState().project.tracks.find((t) => t.type === 'video')!.id, asset, 0)
    const id = store.getState().selectedClipId!
    const effects = () => store.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === id)!.effects
    for (const type of ['blur', 'shake', 'grain'] as const) store.getState().addClipEffect(id, type)
    const before = store.getState().past.length

    clearClipEffects(id)
    expect(effects()).toBeUndefined()
    expect(store.getState().past.length).toBe(before + 1)
    clearClipEffects(id)
    expect(store.getState().past.length).toBe(before + 1)

    store.getState().undo()
    expect(effects()).toHaveLength(3)
  })
})

describe('switching effects off', () => {
  it('works one at a time or all at once, in one undo step, and adding an effect switches them back on', () => {
    store.getState().setProject(createEmptyProject('test'))
    const asset: MediaAsset = { id: 'a', path: '/tmp/a.mp4', kind: 'video', name: 'a.mp4', duration: 10, width: 1920, height: 1080, hasAudio: false }
    store.getState().addAsset(asset)
    store.getState().addMediaClipToTrack(store.getState().project.tracks.find((t) => t.type === 'video')!.id, asset, 0)
    const id = store.getState().selectedClipId!
    const clip = () => store.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === id)!
    const { addClipEffect, setClipEffectEnabled, removeClipEffect, undo } = store.getState()
    addClipEffect(id, 'blur')
    addClipEffect(id, 'grain')

    setClipEffectEnabled(id, clip().effects![0].id, false)
    expect(clip().effects!.map((e) => !!e.disabled)).toEqual([true, false])
    undo()
    expect(clip().effects!.map((e) => !!e.disabled)).toEqual([false, false])

    setClipEffectEnabled(id, null, false)
    expect(clip().effectsDisabled).toBe(true)
    addClipEffect(id, 'shake')
    expect(clip().effectsDisabled).toBeUndefined()

    setClipEffectEnabled(id, null, false)
    for (const e of clip().effects!) removeClipEffect(id, e.id)
    expect(clip().effectsDisabled).toBeUndefined()
  })
})
