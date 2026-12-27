import { describe, expect, it } from 'vitest'
import { backwardChunks, clickArg, cutoutRange, outgrown, planFrames, seekBefore, showinfoTimes, simplifyOutline } from './subject'

const times = Array.from({ length: 100 }, (_, i) => i / 10)

describe('clickArg', () => {
  it('writes what the helper reads', () => {
    expect(clickArg({ x: 0.5, y: 0.123456, add: true })).toBe('a:0.5,0.1235')
    expect(clickArg({ x: -1, y: 2, add: false })).toBe('s:0,1')
    expect(clickArg({ x: 0.5, y: 0.5, add: true, part: true })).toBe('ap:0.5,0.5')
    expect(clickArg({ x: 0.00001, y: 1e-9, add: true })).toBe('a:0,0')
  })
})

describe('simplifyOutline', () => {
  it('keeps the corners of a drawn square', () => {
    const side = (x0: number, y0: number, x1: number, y1: number) => Array.from({ length: 20 }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / 20, y: y0 + ((y1 - y0) * i) / 20 }))
    const drawn = [...side(0, 0, 1, 0), ...side(1, 0, 1, 1), ...side(1, 1, 0, 1), ...side(0, 1, 0, 0), { x: 0, y: 0 }]
    const out = simplifyOutline(drawn)
    expect(out.length).toBeLessThanOrEqual(6)
    for (const p of [[1, 0], [1, 1], [0, 1]]) expect(out.some((q) => Math.hypot(q.x - p[0], q.y - p[1]) < 0.06)).toBe(true)
  })
  it('writes an outline', () => {
    expect(clickArg({ x: 0, y: 0, add: true, outline: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0.5, y: 1 }] })).toBe('ao:0,0,1,0,0.5,1')
  })
})

describe('cutoutRange', () => {
  const clip = { trimIn: 4.2, trimOut: 7.1, frozen: false }
  it('adds handles, rounded outwards, inside the source', () => {
    expect(cutoutRange(clip, 5, 60)).toEqual({ from: 3, to: 8.5 })
    expect(cutoutRange({ ...clip, trimIn: 0.3 }, 5, 7.6)).toEqual({ from: 0, to: 7.6 })
  })
  it('covers a freeze frame and the picked moment', () => {
    expect(cutoutRange({ trimIn: 5, trimOut: 5, frozen: true }, 5, 60)).toEqual({ from: 4, to: 6 })
    expect(cutoutRange(clip, 10, 60).to).toBe(11)
  })
  it('knows when the clip was trimmed out past it', () => {
    const cutout = { time: 5, clicks: [], mode: 'keep' as const, from: 3, to: 8.5 }
    expect(outgrown(cutout, clip)).toBe(false)
    expect(outgrown(cutout, { ...clip, trimOut: 9 })).toBe(true)
    expect(outgrown(cutout, { ...clip, trimIn: 2 })).toBe(true)
  })
})

describe('showinfoTimes', () => {
  it('reads frame times across chunk borders', () => {
    const p = showinfoTimes()
    expect(p.push('[Parsed_showinfo_0 @ 0x1] config in time_base: 1/600\n[Parsed_showinfo_0 @ 0x1] n:   0 pts:      0 pts_time:0       dur')).toEqual([])
    expect(p.push('ation:20\n[Parsed_showinfo_0 @ 0x1] n:   1 pts:     20 pts_time:0.0333333 duration: 20\n')).toEqual([0, 0.0333333])
  })
})

describe('planFrames', () => {
  it('finds the first, last and picked frame', () => {
    expect(planFrames(times, { from: 1, to: 3 }, 1.95)).toEqual({ first: 10, last: 30, picked: 20 })
  })
  it('stays inside the file, with the picked frame inside the range', () => {
    expect(planFrames(times, { from: 0, to: 99 }, 99)).toEqual({ first: 0, last: 99, picked: 99 })
    expect(planFrames(times, { from: 5, to: 6 }, 2)).toEqual({ first: 20, last: 60, picked: 20 })
    expect(planFrames([], { from: 0, to: 1 }, 0)).toBeNull()
  })
  it('seeks between two frames', () => {
    expect(seekBefore(times, 0)).toBe(0)
    expect(seekBefore(times, 20)).toBeCloseTo(1.95)
  })
  it('chunks cover every earlier frame once, latest first', () => {
    const plan = { first: 10, last: 90, picked: 60 }
    expect(backwardChunks(plan, 20)).toEqual([{ start: 40, end: 60 }, { start: 20, end: 40 }, { start: 10, end: 20 }])
    expect(backwardChunks({ ...plan, first: 60 }, 20)).toEqual([])
  })
})
