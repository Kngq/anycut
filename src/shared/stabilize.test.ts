import { describe, expect, it } from 'vitest'
import { sourceOverrideFiles } from './motionBlur'
import { findLayer, overrideForStep, overrideLayers, planLayerChange, stabilizeGraph, transformFilter, type BakeStep } from './stabilize'
import { createEmptyProject, defaultTransform, resolveSourceOverrides, type MediaClip, type SourceOverride } from './types'

const blur = { blur: 50, blend: 0, direction: 'both', times: 1 } as const
const stab: BakeStep = { kind: 'stabilized', level: 'recommended' }
const mb: BakeStep = { kind: 'motionBlur', settings: blur }
const bg: SourceOverride = { path: '/m.mov', previewPath: '/m.webm', kind: 'backgroundRemoved', hasAlpha: true }
const over = (step: BakeStep, base: SourceOverride | undefined, path: string) => overrideForStep(step, base, { path, hasAlpha: !!base?.hasAlpha })

describe('baked layers', () => {
  const stabOverBg = over(stab, bg, '/s.mov')
  const all = over(mb, stabOverBg, '/b.mov')

  it('lists layers bottom first and every file they keep', () => {
    expect(overrideLayers(all).map((l) => l.kind)).toEqual(['backgroundRemoved', 'stabilized', 'motionBlur'])
    expect(findLayer(all, 'stabilized')).toBe(stabOverBg)
    expect(sourceOverrideFiles(all)).toEqual(['/b.mov', '/s.mov', '/m.mov', '/m.webm'])
  })
  it('adds a new layer on top', () => {
    expect(planLayerChange(undefined, { set: stab })).toEqual({ base: undefined, steps: [stab] })
    expect(planLayerChange(bg, { set: stab })).toEqual({ base: bg, steps: [stab] })
    const blurred = over(mb, undefined, '/b.mp4')
    expect(planLayerChange(blurred, { set: stab })).toEqual({ base: blurred, steps: [stab] })
  })
  it('changing or removing a lower layer re-bakes the ones above it', () => {
    const most: BakeStep = { kind: 'stabilized', level: 'mostStable' }
    expect(planLayerChange(all, { set: most })).toEqual({ base: bg, steps: [most, mb] })
    expect(planLayerChange(all, { remove: 'stabilized' })).toEqual({ base: bg, steps: [mb] })
    expect(planLayerChange(all, { remove: 'motionBlur' })).toEqual({ base: stabOverBg, steps: [] })
    expect(planLayerChange(all, { remove: 'backgroundRemoved' })).toEqual({ base: undefined, steps: [stab, mb] })
  })
  it('puts background removal underneath what is already there', () => {
    expect(planLayerChange(over(stab, undefined, '/s.mp4'), { background: bg })).toEqual({ base: bg, steps: [stab] })
  })
})

describe('stabilized bakes in export', () => {
  it('uses the baked file without converting its colours again', () => {
    const p = createEmptyProject('t')
    p.assets = [{ id: 'a', path: '/a.mov', kind: 'video', name: 'a', duration: 2, hasAudio: true, color: { transfer: 'arib-std-b67', primaries: 'bt2020' } }]
    const clip: MediaClip = { id: 'c', kind: 'media', trackId: p.tracks[0].id, start: 0, duration: 2, assetId: 'a', trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform() }
    clip.sourceOverride = over(stab, undefined, '/s.mp4')
    p.tracks[0].clips = [clip]
    const asset = resolveSourceOverrides(p).assets.find((a) => a.path === '/s.mp4')
    expect(asset).toBeTruthy()
    expect(asset!.color).toBeUndefined()
  })
})

describe('filters', () => {
  const size = { fps: 30, width: 1920, height: 1080 }
  it('smooths over longer stretches at higher levels, whatever the frame rate', () => {
    const n = (l: 'minimumCut' | 'recommended' | 'mostStable', fps = 30) => Number(/smoothing=(\d+)/.exec(transformFilter('m', l, { ...size, fps }))![1])
    expect(n('minimumCut')).toBeLessThan(n('recommended'))
    expect(n('recommended')).toBeLessThan(n('mostStable'))
    expect(n('mostStable', 60)).toBe(2 * n('mostStable'))
  })
  it('converts colour once and moves alpha with the same movement file', () => {
    const g = stabilizeGraph({ engine: 'vidstab', level: 'recommended', file: 'moves.trf', ...size, alpha: true, colorFilters: 'zscale=x,' })
    expect(g.match(/zscale=x/g)).toHaveLength(1)
    expect(g.match(/input=moves\.trf/g)).toHaveLength(2)
  })
})
