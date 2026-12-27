import { describe, expect, it } from 'vitest'
import { pixelStretchSubgraph, stretchLayout, stretchSource } from './pixelStretch'
import { createEffect, type ClipEffect } from './types'

const effect = (params: Record<string, number>): ClipEffect => ({ ...createEffect('pixelStretch', 'p'), params })
const labels = () => {
  let n = 0
  return (p: string) => `${p}${n++}`
}

describe('pixelStretch', () => {
  it('covers the whole length in every direction', () => {
    for (let direction = 0; direction < 4; direction++)
      for (const position of [0, 0.01, 0.6, 0.99, 1]) {
        const l = stretchLayout(effect({ direction, position }), 1080, 1920)
        expect(l.keep + l.ramp + l.smear).toBe(direction % 2 ? 1920 : 1080)
        expect(Math.min(l.keep, l.ramp, l.smear)).toBeGreaterThanOrEqual(0)
      }
  })

  it('leaves the line where it is when the streaks turn around', () => {
    const right = stretchLayout(effect({ direction: 0, position: 0.6 }), 1000, 500)
    const left = stretchLayout(effect({ direction: 2, position: 0.6 }), 1000, 500)
    expect([right.line, right.keep]).toEqual([600, 600])
    expect([left.line, left.keep]).toEqual([600, 400])
  })

  it('slows from full speed to a stop over the lead-in', () => {
    expect(stretchSource(0.01, 40)).toBeCloseTo(0.01, 3)
    expect(stretchSource(40, 40)).toBe(20)
    expect(stretchSource(500, 40)).toBe(20)
  })

  it('does nothing when the line is at the far edge', () => {
    expect(pixelStretchSubgraph(effect({ direction: 0, position: 1 }), 640, 360, false, 'in', labels())).toEqual({ lines: [], out: 'in' })
    expect(pixelStretchSubgraph(effect({ direction: 3, position: 0 }), 640, 360, false, 'in', labels()).out).toBe('in')
  })
})
