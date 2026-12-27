import { describe, expect, it } from 'vitest'
import { defaultTransitionSeconds } from './dropTargets'
import { SHUTTER_DEFAULT_SECONDS, SHUTTER_ZOOM_PEAK, shutterStep, shutterSubgraph, shutterZoom } from './shutter'

describe('shutter transition', () => {
  it('gives every step of the burst at least one frame at the default length', () => {
    for (const fps of [24, 25, 30, 50, 60]) {
      const n = Math.round(SHUTTER_DEFAULT_SECONDS * fps)
      const looks: string[] = []
      for (let i = 0; i < n; i++) {
        const s = shutterStep(i / n)
        const key = `${s.look}${s.clip}`
        if (looks[looks.length - 1] !== key) looks.push(key)
      }
      expect(looks).toEqual(['clean0', 'add0', 'smear0', 'mono0', 'smear1', 'add1', 'clean1'])
    }
  })

  it('zoom blur starts and ends at nothing and peaks on the cut', () => {
    expect(shutterZoom(0)).toBe(0)
    expect(shutterZoom(1)).toBe(0)
    expect(shutterZoom(0.5)).toBe(SHUTTER_ZOOM_PEAK)
  })

  it('defaults to its own length, others to 0.5 s', () => {
    expect(defaultTransitionSeconds('shutter')).toBe(SHUTTER_DEFAULT_SECONDS)
    expect(defaultTransitionSeconds('crossfade')).toBe(0.5)
  })

  it('uses every intermediate label exactly once as output and once as input', () => {
    let n = 0
    const lines = shutterSubgraph({ a: 'A', b: 'B', out: 'OUT', streaksInput: 3, width: 1080, height: 1920, fps: 30, offset: 2, duration: 0.8, incomingDuration: 3, nextLabel: (p) => `${p}${n++}` })
    const count = new Map<string, number>()
    for (const l of lines.join(';').matchAll(/\[(shut\w+)\]/g)) count.set(l[1], (count.get(l[1]) ?? 0) + 1)
    expect([...count.values()].every((c) => c === 2)).toBe(true)
  })
})
