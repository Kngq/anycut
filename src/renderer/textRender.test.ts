import { describe, expect, it } from 'vitest'
import { animationScale, clipWords, drawTextClip, pageAt, textBlockBounds } from './textRender'
import { defaultTransform, type TextClip } from '@shared/types'

function clip(text: string, words?: [string, number, number][]): TextClip {
  return {
    id: 'c', kind: 'text', trackId: 't', start: 10, duration: 3, text, fontSize: 60, color: 'white', bold: true, transform: defaultTransform(),
    ...(words ? { caption: { words: words.map(([t, s, e]) => ({ text: t, start: s, end: e })) } } : {})
  }
}

describe('clipWords', () => {
  it('uses recognised timing, packed so a word stays lit until the next (splitPage(0, 1))', () => {
    const ws = clipWords(clip('one two', [['one', 0, 0.4], ['two', 0.9, 1.2]]))
    expect(ws[0].packEnd).toBeCloseTo(0.9)
    expect(ws[1].packStart).toBeCloseTo(0.9)
  })

  it('keeps timing when a word is respelled, spreads evenly when the word count changes', () => {
    expect(clipWords(clip('One Too', [['one', 0, 0.4], ['two', 0.9, 1.2]])).map((w) => [w.text, w.start])).toEqual([['One', 0], ['Too', 0.9]])
    const even = clipWords(clip('a b c', [['ab', 0, 1]]))
    expect(even.map((w) => w.start)).toEqual([0, 1, 2])
  })
})

describe('pageAt', () => {
  const ws = clipWords(clip('a b c d e', [['a', 0, 0.2], ['b', 0.3, 0.5], ['c', 0.6, 0.8], ['d', 1, 1.2], ['e', 1.4, 1.6]]))
  it('shows N words at a time, switching when the next page is spoken', () => {
    expect(pageAt(ws, 2, 0).words.map((w) => w.text)).toEqual(['a', 'b'])
    expect(pageAt(ws, 2, 0.65).words.map((w) => w.text)).toEqual(['c', 'd'])
    expect(pageAt(ws, 2, 1.5)).toMatchObject({ index: 2, start: 1.4 })
  })
  it('0 = the whole caption', () => {
    expect(pageAt(ws, 0, 1).words).toHaveLength(5)
  })
})

describe('animationScale', () => {
  it('pop is CapCut’s damped spring: 0 at the start, overshoots, settles at 1', () => {
    expect(animationScale('pop', 0)[0]).toBeCloseTo(0)
    const peak = Math.max(...Array.from({ length: 50 }, (_, i) => animationScale('pop', i * 0.01)[0]))
    expect(peak).toBeGreaterThan(1.2)
    expect(animationScale('pop', 0.5)).toEqual([1, 1])
  })
  it('overshoot hits 120% at frame 6.45 and settles at frame 12.1', () => {
    expect(animationScale('overshoot', 6.451172 / 30)[0]).toBeCloseTo(1.2)
    expect(animationScale('overshoot', 0.41)).toEqual([1, 1])
  })
  it('squash scales x only', () => {
    expect(animationScale('squash', 0)).toEqual([0.8, 1])
    expect(animationScale('squash', 0.2)).toEqual([1, 1])
  })
})

describe('drawTextClip rotation', () => {
  /** Records ctx.rotate calls; everything else is a no-op. */
  const turns = (c: TextClip, t: number) => {
    const out: number[] = []
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (o, key) => (key in o ? o[key as string] : key === 'measureText' ? () => ({ width: 50 }) : key === 'rotate' ? (r: number) => out.push((r * 180) / Math.PI) : () => undefined)
    })
    drawTextClip(ctx as unknown as CanvasRenderingContext2D, c, t, 320, 240)
    return out
  }
  it('turns by the static rotation, or the keyframed one at that time', () => {
    const c = clip('hi')
    expect(turns(c, 11)).toEqual([])
    expect(turns({ ...c, transform: { ...c.transform, rotation: 30 } }, 11)[0]).toBeCloseTo(30)
    const kf = (time: number, rotation: number) => ({ time, x: 0.5, y: 0.5, scale: 1, opacity: 1, rotation })
    expect(turns({ ...c, transform: { ...c.transform, keyframes: [kf(0, 0), kf(2, 90)] } }, 11)[0]).toBeCloseTo(45)
  })
})

describe('plain caption wrapping', () => {
  // Every character is 10 px wide, whatever the font.
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (o, k: string) => (k === 'measureText' ? (s: string) => ({ width: s.length * 10 }) : k in o ? o[k] : () => undefined)
  }) as unknown as CanvasRenderingContext2D
  const heightOf = (c: TextClip, canvasWidth: number) => {
    drawTextClip(ctx, c, 10.5, canvasWidth, 1000)
    return textBlockBounds.get('c')!
  }
  it('a caption wider than the canvas wraps; one that fits, and other text, stay on one line', () => {
    const text = 'aaaa bbbb cccc dddd' // 190 px
    const caption = clip(text, [])
    expect(heightOf(caption, 190)).toMatchObject({ w: 190, h: 72 })
    expect(heightOf(caption, 160)).toMatchObject({ w: 140, h: 144 })
    expect(heightOf(clip(text), 160)).toMatchObject({ w: 190, h: 72 })
  })
})
