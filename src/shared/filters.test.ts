import { describe, expect, it } from 'vitest'
import { CLARITY_SIGMA } from './adjust'
import { GLOW_SIGMA, buildLut, FILTER_CATALOG, FILTER_CATEGORIES, gradeColor, LUT_SIZE, lutToCube, filterFinish, washLight } from './filters'

const NEGATIVES = ['negative', 'film_negative', 'bw_negative']
const luma = (c: number[]) => (c[0] + c[1] + c[2]) / 3

describe('filters', () => {
  it('Negative turns every colour into its opposite', () => {
    const def = FILTER_CATALOG.find((f) => f.id === 'negative')!
    gradeColor(def, [0, 0.25, 1], 1).forEach((v, i) => expect(v).toBeCloseTo([1, 0.75, 0][i]))
  })
  it('Rio de Janeiro goes from purple at the top left to orange at the bottom right', () => {
    const def = FILTER_CATALOG.find((f) => f.id === 'rio_de_janeiro')!
    const [tl, br] = [washLight(def.wash!, 0, 0), washLight(def.wash!, 1, 1)]
    expect(tl[2]).toBeGreaterThan(tl[0])
    expect(br[0]).toBeGreaterThan(br[2] * 2)
    expect(filterFinish(def, 0).wash!.flat().every((v) => v === 0)).toBe(true)
    expect(filterFinish(def, 0.5).wash![1][0]).toBeCloseTo(def.wash![1][0] / 2)
  })
  it('preview shares one blur between glow and clarity, so their sigmas must match', () => {
    expect(GLOW_SIGMA).toBe(CLARITY_SIGMA)
  })
  it('intensity 0 is the identity LUT', () => {
    const lut = buildLut(FILTER_CATALOG[0], 0)
    const n = LUT_SIZE - 1
    // cell (r=5, g=7, b=11)
    const i = ((11 * LUT_SIZE + 7) * LUT_SIZE + 5) * 3
    expect(lut[i]).toBeCloseTo(5 / n, 6)
    expect(lut[i + 1]).toBeCloseTo(7 / n, 6)
    expect(lut[i + 2]).toBeCloseTo(11 / n, 6)
  })
  it('every filter changes colour, stays in range and keeps black/white sane', () => {
    for (const f of FILTER_CATALOG) {
      const mid = gradeColor(f, [0.6, 0.45, 0.35], 1)
      expect(mid.some((v, i) => Math.abs(v - [0.6, 0.45, 0.35][i]) > 0.01)).toBe(true)
      for (const v of [...gradeColor(f, [0, 0, 0], 1), ...gradeColor(f, [1, 1, 1], 1)]) {
        expect(v).toBeGreaterThanOrEqual(0)
        expect(v).toBeLessThanOrEqual(1)
      }
      if (NEGATIVES.includes(f.id)) {
        expect(luma(gradeColor(f, [0, 0, 0], 1))).toBeGreaterThan(luma(gradeColor(f, [1, 1, 1], 1)) + 0.8)
        continue
      }
      // No other filter inverts: white stays brighter than black.
      const w = gradeColor(f, [1, 1, 1], 1).reduce((a, b) => a + b)
      const k = gradeColor(f, [0, 0, 0], 1).reduce((a, b) => a + b)
      expect(w - k).toBeGreaterThan(1.2)
    }
  })
  it('ids and labels are unique, and every category has filters', () => {
    expect(new Set(FILTER_CATALOG.map((f) => f.id)).size).toBe(FILTER_CATALOG.length)
    expect(new Set(FILTER_CATALOG.map((f) => f.label)).size).toBe(FILTER_CATALOG.length)
    for (const c of FILTER_CATEGORIES) expect(FILTER_CATALOG.some((f) => f.category === c)).toBe(true)
  })
  it('greys never get darker as the input gets brighter (except negatives)', () => {
    for (const f of FILTER_CATALOG.filter((x) => !NEGATIVES.includes(x.id))) {
      let prev = -1
      for (let i = 0; i <= 32; i++) {
        const y = gradeColor(f, [i / 32, i / 32, i / 32], 1).reduce((a, b) => a + b)
        expect(y, `${f.id} at ${i}`).toBeGreaterThanOrEqual(prev - 1e-6)
        prev = y
      }
    }
  })
  it('B&W filters leave no colour differences between hues', () => {
    for (const f of FILTER_CATALOG.filter((x) => x.category === 'B&W')) {
      // Any tint is a function of brightness only: same direction for red, green and blue.
      for (const c of [[0.8, 0.3, 0.2], [0.2, 0.7, 0.3], [0.2, 0.3, 0.8]] as const) {
        const o = gradeColor(f, [...c], 1)
        expect(Math.max(...o) - Math.min(...o), f.id).toBeLessThan(0.2)
      }
    }
  })
  it('writes a .cube with the right header and row count', () => {
    const cube = lutToCube(buildLut(FILTER_CATALOG[1], 0.5))
    const lines = cube.trim().split('\n')
    expect(lines[1]).toBe(`LUT_3D_SIZE ${LUT_SIZE}`)
    expect(lines.length).toBe(2 + LUT_SIZE ** 3)
  })
})
