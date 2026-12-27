import { describe, expect, it } from 'vitest'
import { choppyCuts, choppyHeldFrame, choppySmearFilters, choppySmearFrames } from './choppy'
import { createEffect } from './types'

const fx = (params: Record<string, number> = {}) => {
  const e = createEffect('choppy', 'c')
  return { ...e, params: { ...e.params, ...params } }
}
const holds = (cuts: number[]) => cuts.slice(1).map((c, i) => c - cuts[i])

describe('choppy shutter', () => {
  it('mixes long holds with bursts of short ones', () => {
    const h = holds(choppyCuts(fx(), 30))
    expect(h.some((x) => x <= 2)).toBe(true)
    expect(h.some((x) => x >= 5)).toBe(true)
    expect(Math.min(...h)).toBeGreaterThanOrEqual(1)
    expect(Math.max(...h)).toBeLessThanOrEqual(12)
  })

  it('is steady without randomness', () => {
    expect(new Set(holds(choppyCuts(fx({ random: 0, hold: 0.44 }), 30))).size).toBeLessThanOrEqual(2)
  })

  it('changes with the seed and repeats for the same one', () => {
    expect(choppyCuts(fx({ seed: 1 }), 30)).not.toEqual(choppyCuts(fx({ seed: 2 }), 30))
    expect(choppyCuts(fx({ seed: 1 }), 24)).toEqual(choppyCuts(fx({ seed: 1 }), 24))
  })

  it('holds the latest cut, also past the end of the pattern', () => {
    const e = fx()
    const cuts = choppyCuts(e, 30)
    expect(choppyHeldFrame(e, 0, 30)).toBe(0)
    for (let n = 0; n < 1500; n++) {
      const start = Math.floor(n / 600) * 600
      expect(choppyHeldFrame(e, n, 30)).toBe(start + Math.max(...cuts.filter((c) => c <= n - start)))
    }
  })

  it('smears over the same time at any frame rate', () => {
    expect(choppySmearFrames(fx({ smear: 0.5 }), 30)).toBe(4)
    expect(choppySmearFrames(fx({ smear: 0.5 }), 60)).toBe(7)
    expect(choppySmearFilters(fx({ smear: 0 }), 30)).toEqual([])
  })
})
