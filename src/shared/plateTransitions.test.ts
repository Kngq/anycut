import { describe, expect, it } from 'vitest'
import { frameRuns, framesWhere, stepExpr } from './cutSplice'
import { PLATES, plateFiles, plateStep, type PlateTransitionType } from './plateTransitions'
import { popLook } from './popshots'

describe('plate transitions', () => {
  it('shows every plate once, in order, and has room for them all', () => {
    for (const type of Object.keys(PLATES) as PlateTransitionType[]) {
      const { steps, cols, rows, zoom } = PLATES[type]
      expect(steps).toBeLessThanOrEqual(cols * rows)
      if (zoom) expect(zoom).toHaveLength(steps)
      const seen = Array.from({ length: 1000 }, (_, i) => plateStep(type, i / 1000))
      expect([...new Set(seen)]).toEqual(Array.from({ length: steps }, (_, i) => i))
      expect(plateStep(type, 1)).toBe(steps - 1)
    }
  })

  it('picks the paper drawn for the canvas shape', () => {
    expect(plateFiles('paperBall', 1920, 1080)).toMatchObject({ plate: 'paper-wide.png', transpose: false })
    expect(plateFiles('paperBall', 1080, 1920)).toMatchObject({ plate: 'paper-wide.png', transpose: true })
    expect(plateFiles('paperBall', 1080, 1080)).toMatchObject({ plate: 'paper-square.png', transpose: false })
  })
})

describe('popshots', () => {
  it('goes from the old clip through the cut-out and the flash to the new one', () => {
    const looks = Array.from({ length: 21 }, (_, n) => popLook(n / 21))
    expect([...new Set(looks)]).toEqual(['before', 'white', 'veil', 'blown', 'plain', 'flash', 'after'])
  })
})

describe('frame expressions', () => {
  it('groups frames into runs and lets the last one cover the spare frame', () => {
    expect(frameRuns(4, (p) => p >= 0.5)).toEqual([[0, 1, false], [2, 4, true]])
    expect(framesWhere(4, (p) => p < 0.5)).toBe("'between(n,0,1)'")
    expect(framesWhere(4, () => false)).toBe('0')
    expect(stepExpr(2, (p) => (p < 0.5 ? 3 : 7))).toBe('3*between(n,0,0)+7*between(n,1,2)')
  })
})
