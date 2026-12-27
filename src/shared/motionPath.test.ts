import { describe, expect, it } from 'vitest'
import { centreOnCanvas, motionPath } from './motionPath'
import { defaultTransform, type KeyframeEasing } from './types'

const canvas = { width: 1000, height: 500 }
const block = { w: 200, h: 100 }
const clip = (kfs: { time: number; x: number; y?: number; easing?: KeyframeEasing }[], kind: 'media' | 'text' = 'media') => ({
  kind,
  duration: 4,
  transform: { ...defaultTransform(), keyframes: kfs.map((k) => ({ y: 0.5, scale: 1, opacity: 1, ...k })) }
})

describe('motionPath', () => {
  it('puts a point at each keyframe, in time order', () => {
    const p = motionPath(clip([{ time: 2, x: 0.8 }, { time: 0, x: 0.2 }]), canvas, block)!
    expect(p.keyframes.map((k) => [k.index, k.x, k.y])).toEqual([[1, 200, 250], [0, 800, 250]])
    expect(p.steps).toHaveLength(19)
  })
  it('bunches the steps up where the clip moves slowly', () => {
    const { steps } = motionPath(clip([{ time: 0, x: 0, easing: 'easeIn' }, { time: 2, x: 1 }]), canvas, block)!
    expect(steps[1].x - steps[0].x).toBeLessThan((steps[18].x - steps[17].x) / 5)
  })
  it('shows nothing for one keyframe, a zoom in place, or keyframes trimmed off', () => {
    expect(motionPath(clip([{ time: 1, x: 0.2 }]), canvas, block)).toBeNull()
    expect(motionPath(clip([{ time: 0, x: 0.5 }, { time: 2, x: 0.5 }]), canvas, block)).toBeNull()
    expect(motionPath(clip([{ time: -1, x: 0.1 }, { time: 2, x: 0.5 }]), canvas, block)).toBeNull()
  })
  it('places text by its block', () => {
    expect(centreOnCanvas('text', { x: 0, y: 1, scale: 2 }, canvas, block)).toEqual({ x: 200, y: 400 })
  })
})
