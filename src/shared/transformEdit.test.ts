import { describe, expect, it } from 'vitest'
import { mergeClipKeyframes } from './keyframes'
import { canvasToFrame } from './mask'
import { canvasBoxToFrame, frameToCanvas } from './tracking'
import { dragStretch, offsetTransform, pointInBox, scaleTransform, snapAxis } from './transformEdit'
import { defaultTransform, interpolateTransform, stretchOf, type ClipTransform, type MediaClip } from './types'

const keyed: ClipTransform = {
  ...defaultTransform(),
  keyframes: [
    { time: 0, x: 0.2, y: 0.3, scale: 1, opacity: 1 },
    { time: 2, x: 0.8, y: 0.6, scale: 2, opacity: 0.5 }
  ]
}

describe('offsetTransform', () => {
  it('moves a static transform', () => {
    const t = offsetTransform(defaultTransform(), 0.1, -0.2)
    expect(t.x).toBeCloseTo(0.6)
    expect(t.y).toBeCloseTo(0.3)
    expect(t.keyframes).toBeUndefined()
  })

  it('shifts every keyframe so the motion path is preserved', () => {
    const t = offsetTransform(keyed, 0.1, 0.05)
    for (const time of [0, 0.5, 1, 2]) {
      const a = interpolateTransform(keyed, time)
      const b = interpolateTransform(t, time)
      expect(b.x - a.x).toBeCloseTo(0.1)
      expect(b.y - a.y).toBeCloseTo(0.05)
      expect(b.scale).toBeCloseTo(a.scale)
      expect(b.opacity).toBeCloseTo(a.opacity)
    }
  })
})

describe('scaleTransform', () => {
  it('multiplies static and keyframed scale', () => {
    const t = scaleTransform(keyed, 1.5)
    expect(t.scale).toBeCloseTo(1.5)
    expect(t.keyframes!.map((k) => k.scale)).toEqual([1.5, 3])
    expect(interpolateTransform(t, 1).scale).toBeCloseTo(interpolateTransform(keyed, 1).scale * 1.5)
  })

  it('clamps to a sane range', () => {
    expect(scaleTransform(defaultTransform(), 0).scale).toBeCloseTo(0.05)
    expect(scaleTransform(defaultTransform(), 1000).scale).toBeCloseTo(10)
  })
})

describe('pointInBox / snapAxis', () => {
  it('hit-tests a rotated box', () => {
    const box = { cx: 100, cy: 100, w: 200, h: 20, rot: 90 }
    expect(pointInBox(box, 100, 190)).toBe(true) // the long side now runs vertically
    expect(pointInBox(box, 190, 100)).toBe(false)
  })

  it('snaps within the threshold only', () => {
    expect(snapAxis(537, 540, 5)).toEqual({ value: 540, snapped: true })
    expect(snapAxis(530, 540, 5)).toEqual({ value: 530, snapped: false })
  })
})

describe('stretch', () => {
  const canvas = { width: 1000, height: 500 }
  it('only shows up in values once a clip has one, and defaults to 1', () => {
    expect('stretchX' in interpolateTransform(defaultTransform(), 0)).toBe(false)
    expect(stretchOf(interpolateTransform({ ...defaultTransform(), stretchX: 2 }, 0))).toEqual({ sx: 2, sy: 1 })
  })
  it('runs through keyframes, and ones without it use the static stretch', () => {
    const t = { ...keyed, stretchY: 3, keyframes: [{ ...keyed.keyframes![0], stretchX: 1 }, { ...keyed.keyframes![1], stretchX: 2 }] }
    expect(stretchOf(interpolateTransform(t, 1))).toEqual({ sx: 1.5, sy: 3 })
  })
  it('follows the pulled side, settles on the original proportions and stays in range', () => {
    expect(dragStretch(1, 1, 1, 100, 150)).toEqual({ value: 1.5, snapped: false })
    expect(dragStretch(1, 1.5, 1, 100, 152)).toEqual({ value: 1.5, snapped: true })
    expect(dragStretch(1, 1, 0.5, 100, -40).value).toBeCloseTo(0.1)
  })
  it('keeps each clip’s own stretch when two are merged', () => {
    const base: MediaClip = { id: 'a', kind: 'media', trackId: 't', start: 0, duration: 2, assetId: 'x', trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: { ...keyed, stretchX: 2 } }
    const next: MediaClip = { ...base, id: 'b', start: 2, trimIn: 2, trimOut: 4, transform: keyed }
    const merged = mergeClipKeyframes(base, next, { ...base, duration: 4, trimOut: 4 })
    expect(stretchOf(interpolateTransform(merged.transform, 1)).sx).toBe(2)
    expect(stretchOf(interpolateTransform(merged.transform, 3)).sx).toBe(1)
  })
  it('undoes the stretch when a canvas point is mapped into the frame', () => {
    expect(canvasToFrame({ cx: 100, cy: 100, w: 80, h: 40, rot: 0, flipH: false, sx: 2, sy: 0.5 }, 180, 110)).toEqual({ x: 80, y: 40 })
  })
  it('maps tracked points and boxes through it', () => {
    const c: MediaClip = { id: 'a', kind: 'media', trackId: 't', start: 0, duration: 2, assetId: 'x', trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: { ...defaultTransform(), rotation: 90, stretchX: 2, stretchY: 0.5 } }
    const p = frameToCanvas(c, 100, 50, canvas.width, canvas.height, 0, 0.6, 0.5) // 10 source px right of centre
    expect(p.x).toBeCloseTo(500)
    expect(p.y).toBeCloseTo(250 + 10 * 10 * 2)
    const b = canvasBoxToFrame(c, 100, 50, canvas.width, canvas.height, 0, { cx: p.x, cy: p.y, w: 200, h: 50 })
    expect(b.x + b.w / 2).toBeCloseTo(0.6)
    expect(b.w).toBeCloseTo(0.1)
    expect(b.h).toBeCloseTo(0.2)
  })
})
