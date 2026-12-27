import { describe, expect, it } from 'vitest'
import { animatedTransform } from './animations'
import { pasteAttributes, copyAttributes } from './clipOps'
import {
  clearTransformKeyframes,
  clipVolumeAt,
  editTransformAt,
  editVolumeAt,
  mergeClipKeyframes,
  moveKeyframe,
  offsetVolume,
  removeTransformKeyframe,
  retimeClipKeyframes,
  toggleTransformKeyframe,
  toggleVolumeKeyframe,
  transformAt
} from './keyframes'
import { createEmptyProject, defaultTransform, effectiveDuration, interpolateTransform, type ClipTransform, type KeyframeEasing, type MediaClip } from './types'

const kf = (time: number, x: number, extra: object = {}) => ({ time, x, y: 0.5, scale: 1, opacity: 1, ...extra })
const tf = (...keyframes: ReturnType<typeof kf>[]): ClipTransform => ({ ...defaultTransform(), keyframes })
const clipOf = (patch: Partial<MediaClip> = {}): MediaClip => {
  const c: MediaClip = { id: 'c', kind: 'media', trackId: 't', start: 0, duration: 4, assetId: 'a', trimIn: 0, trimOut: 4, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...patch }
  return { ...c, duration: effectiveDuration(c) }
}
const grid = (d: number) => Array.from({ length: 41 }, (_, i) => (d * i) / 40)

describe('eased interpolation', () => {
  const x = (easing: KeyframeEasing | undefined, t: number) => interpolateTransform(tf(kf(0, 0, { easing }), kf(1, 1)), t).x

  it('follows each easing between the keyframes', () => {
    expect(x('linear', 0.25)).toBeCloseTo(0.25)
    expect(x('easeIn', 0.25)).toBeCloseTo(0.0625)
    expect(x('easeOut', 0.25)).toBeCloseTo(0.4375)
    expect(x('easeInOut', 0.25)).toBeCloseTo(0.15625)
    expect(x('hold', 0.99)).toBe(0)
    for (const e of ['linear', 'easeIn', 'easeOut', 'easeInOut', 'hold'] as const) {
      expect(x(e, 0)).toBe(0)
      expect(x(e, 1)).toBe(1)
    }
  })

  it('holds a single keyframe for the whole clip', () => {
    const t = tf(kf(2, 0.9))
    expect([0, 2, 4].map((s) => interpolateTransform(t, s).x)).toEqual([0.9, 0.9, 0.9])
  })

  it('interpolates rotation, and keyframes without one use the static rotation', () => {
    const t = { ...tf(kf(0, 0), kf(2, 0, { rotation: 90 })), rotation: 30 }
    expect(interpolateTransform(t, 1).rotation).toBeCloseTo(60)
    expect(interpolateTransform(tf(kf(0, 0), kf(1, 1)), 0.5).rotation).toBeUndefined()
  })

  it('survives an animation preset being baked on top', () => {
    const transform = tf(kf(0, 0, { easing: 'easeInOut', rotation: 0 }), kf(2, 1, { easing: 'hold', rotation: 90 }), kf(3, 0.2, { rotation: 10 }))
    const baked = animatedTransform({ transform, duration: 4, animations: { out: { id: 'fadeOut', duration: 0.5 } } })
    const plain = animatedTransform({ transform, duration: 4 })
    expect(plain).toBe(transform)
    for (const t of grid(3.4)) {
      if (Math.abs(t - 3) < 0.01) continue
      expect(transformAt(baked, t).x).toBeCloseTo(transformAt(transform, t).x, 3)
      expect(transformAt(baked, t).rotation).toBeCloseTo(transformAt(transform, t).rotation, 1)
    }
  })
})

describe('editing at the playhead', () => {
  it('edits the static values without keyframes', () => {
    expect(editTransformAt(defaultTransform(), 1, 4, 30, { scale: 2 })).toEqual({ ...defaultTransform(), scale: 2 })
  })

  it('updates the keyframe there, or adds one with the interpolated values', () => {
    const t = tf(kf(0, 0), kf(2, 1))
    const updated = editTransformAt(t, 2.01, 4, 30, { scale: 3 })
    expect(updated.keyframes).toHaveLength(2)
    expect(updated.keyframes![1]).toMatchObject({ x: 1, scale: 3 })
    const added = editTransformAt(t, 1, 4, 30, { scale: 3 })
    expect(added.keyframes!.map((k) => k.time)).toEqual([0, 1, 2])
    expect(added.keyframes![1]).toMatchObject({ x: 0.5, scale: 3 })
  })

  it('with the playhead off the clip, edits the end keyframe that is showing', () => {
    const t = tf(kf(1, 0), kf(2, 1))
    expect(editTransformAt(t, 9, 4, 30, { x: 0.3 }).keyframes).toMatchObject([{ x: 0 }, { time: 2, x: 0.3 }])
    expect(editTransformAt(t, -9, 4, 30, { x: 0.3 }).keyframes).toMatchObject([{ time: 1, x: 0.3 }, { x: 1 }])
  })

  it('the diamond adds without changing linear motion, then removes', () => {
    const t = tf(kf(0, 0), kf(2, 1))
    const on = toggleTransformKeyframe(t, 0.5, 4, 30)
    for (const s of grid(4)) expect(transformAt(on, s).x).toBeCloseTo(transformAt(t, s).x)
    expect(toggleTransformKeyframe(on, 0.5, 4, 30).keyframes).toEqual(t.keyframes)
  })

  it('a keyframe added inside a hold keeps holding', () => {
    const on = toggleTransformKeyframe(tf(kf(0, 0, { easing: 'hold' }), kf(2, 1)), 1, 4, 30)
    expect(transformAt(on, 1.9).x).toBe(0)
  })

  it('removing the last keyframe keeps its value', () => {
    const t = removeTransformKeyframe(tf(kf(1, 0.8, { rotation: 20 })), 0, 4)
    expect(t.keyframes).toBeUndefined()
    expect(t).toMatchObject({ x: 0.8, rotation: 20 })
  })

  it('removing the last visible keyframe drops ones left outside by a trim', () => {
    const t = removeTransformKeyframe(tf(kf(-1, 0), kf(1, 0.8), kf(9, 0)), 1, 4)
    expect(t.keyframes).toBeUndefined()
    expect(t.x).toBe(0.8)
  })

  it('clear keeps the look at the playhead', () => {
    expect(clearTransformKeyframes(tf(kf(0, 0), kf(2, 1)), 1)).toMatchObject({ x: 0.5 })
  })

  it('a moved keyframe stays in the clip and between its neighbours', () => {
    const list = [kf(0, 0), kf(1, 1), kf(2, 0)]
    expect(moveKeyframe(list, 1, 1.5, 4, 10)[1].time).toBe(1.5)
    expect(moveKeyframe(list, 1, 5, 4, 10)[1].time).toBeCloseTo(1.9)
    expect(moveKeyframe(list, 2, 50, 4, 10)[2].time).toBe(4)
  })
})

describe('volume keyframes', () => {
  it('replace the volume, up to 200%', () => {
    let c = { volume: 0.5, volumeKeyframes: undefined } as Pick<MediaClip, 'volume' | 'volumeKeyframes'>
    c = toggleVolumeKeyframe(c, 1, 4, 30)
    expect([0, 1, 4].map((t) => clipVolumeAt(c, t))).toEqual([0.5, 0.5, 0.5])
    c = editVolumeAt(c, 3, 4, 30, 2)
    expect([0, 1, 2, 3, 4].map((t) => clipVolumeAt(c, t))).toEqual([0.5, 0.5, 1.25, 2, 2])
    expect(offsetVolume(c, 0.25).volumeKeyframes!.map((k) => k.volume)).toEqual([0.75, 2])
    c = toggleVolumeKeyframe(toggleVolumeKeyframe(c, 1, 4, 30), 3, 4, 30)
    expect(c).toEqual({ volume: 2, volumeKeyframes: undefined })
  })
})

describe('keyframes follow clip edits', () => {
  const base = clipOf({
    transform: tf(kf(0, 0, { easing: 'easeIn' }), kf(1, 1, { easing: 'hold' }), kf(3, 0.4, { rotation: 45 })),
    volumeKeyframes: [{ time: 0, volume: 0 }, { time: 4, volume: 2 }]
  })
  /** At every moment `next` shows what `prev` showed on the same picture. */
  const sameOnSource = (prev: MediaClip, next: MediaClip, toPrev: (t: number) => number, skip = [] as number[]) => {
    for (const t of grid(next.duration)) {
      if (skip.some((s) => Math.abs(toPrev(t) - s) < 0.02)) continue
      expect(transformAt(next.transform, t).x).toBeCloseTo(transformAt(prev.transform, toPrev(t)).x, 5)
      expect(clipVolumeAt(next, t)).toBeCloseTo(clipVolumeAt(prev, toPrev(t)), 5)
    }
  }

  it('speed', () => {
    const next = retimeClipKeyframes(base, clipOf({ ...base, speed: 2 }))
    expect(next.transform.keyframes!.map((k) => k.time)).toEqual([0, 0.5, 1.5])
    sameOnSource(base, next, (t) => t * 2)
  })

  it('speed curve and back', () => {
    const curved = retimeClipKeyframes(base, clipOf({ ...base, speedKeyframes: [{ time: 0, speed: 2 }, { time: 2, speed: 0.5 }] }))
    expect(curved.transform.keyframes!.map((k) => k.time)).toEqual([0, 0.5, 3])
    expect(retimeClipKeyframes(curved, clipOf({ ...curved, speedKeyframes: undefined })).transform).toEqual(base.transform)
  })

  it('reverse plays the motion backwards, holds included', () => {
    const next = retimeClipKeyframes(base, clipOf({ ...base, reversed: true }))
    sameOnSource(base, next, (t) => 4 - t, [3])
  })

  it('merging untouched halves restores the original keyframes', () => {
    const a = retimeClipKeyframes(base, clipOf({ ...base, trimOut: 1.5 }))
    const b = retimeClipKeyframes(base, clipOf({ ...base, trimIn: 1.5 }))
    sameOnSource(base, a, (t) => t)
    sameOnSource(base, b, (t) => t + 1.5)
    const merged = mergeClipKeyframes(a, b, clipOf({ ...a, trimOut: b.trimOut }))
    expect(merged.transform).toEqual(base.transform)
    expect(merged.volumeKeyframes).toEqual(base.volumeKeyframes)
  })

  it('merging clips edited separately keeps both, each in its place', () => {
    const a = clipOf({ trimOut: 2, transform: { ...defaultTransform(), x: 0.2 } })
    const b = clipOf({ trimIn: 2, transform: tf(kf(0, 0.6), kf(1, 0.9)), volume: 0.5 })
    const m = mergeClipKeyframes(a, b, clipOf({ ...a, trimOut: 4 }))
    expect([0, 1.9, 2, 2.5, 3, 4].map((t) => +transformAt(m.transform, t).x.toFixed(3))).toEqual([0.2, 0.2, 0.6, 0.75, 0.9, 0.9])
  })

  it('attributes carry volume keyframes, and clear them when the source has none', () => {
    const project = createEmptyProject('p')
    const track = project.tracks[0]
    const paste = (from: MediaClip, onto: MediaClip) => {
      track.clips = [onto]
      return pasteAttributes(project, [onto.id], copyAttributes(from), (t) => t).tracks[0].clips[0] as MediaClip
    }
    const on = paste(base, clipOf())
    expect(on.volumeKeyframes).toEqual(base.volumeKeyframes)
    expect(on.transform).toEqual(JSON.parse(JSON.stringify(base.transform)))
    expect(paste(clipOf(), base).volumeKeyframes).toBeUndefined()
  })
})
