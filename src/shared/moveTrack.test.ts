import { describe, expect, it } from 'vitest'
import { boxShapes, detectBoxes, gridSize, moveTrackAss, moveTrackProbeArgs, sliderColor } from './moveTrack'
import { createEffect } from './types'

const { w, h } = gridSize(1920, 1080)
const frame = (sx: number) => Uint8Array.from({ length: w * h }, (_, i) => (i % w >= sx && i % w < sx + 12 && Math.floor(i / w) >= 20 && Math.floor(i / w) < 32 ? 220 : 40))
const opts = { count: 0.7, size: 0.3, bucket: 1 }

describe('move track', () => {
  it('puts boxes on the moving part only', () => {
    const boxes = detectBoxes(frame(50), frame(44), w, h, opts)
    expect(boxes.length).toBeGreaterThan(0)
    for (const b of boxes) {
      expect((b.x + b.w / 2) * w).toBeGreaterThan(36)
      expect((b.x + b.w / 2) * w).toBeLessThan(70)
    }
  })
  it('finds nothing in a flat picture and respects the count', () => {
    expect(detectBoxes(new Uint8Array(w * h), null, w, h, opts)).toEqual([])
    const noise = Uint8Array.from({ length: w * h }, (_, i) => (i * 7919) % 256)
    const some = detectBoxes(noise, null, w, h, { ...opts, count: 0.1 })
    expect(some).toHaveLength(3)
    expect(detectBoxes(noise, null, w, h, opts).length).toBeGreaterThan(3)
    expect(detectBoxes(noise, null, w, h, { ...opts, count: 0 })).toEqual([])
  })
  it('does not pile boxes on each other', () => {
    const noise = Uint8Array.from({ length: w * h }, (_, i) => (i * 7919) % 256)
    const boxes = detectBoxes(noise, null, w, h, { ...opts, count: 1 })
    boxes.forEach((a, i) => {
      for (const b of boxes.slice(i + 1)) {
        const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        expect(Math.max(0, x) * Math.max(0, y)).toBeLessThanOrEqual(0.36 * Math.min(a.w * a.h, b.w * b.h))
      }
    })
  })
  it('colours: white at the end, red at the start', () => {
    expect(sliderColor(0.98)).toBe('#ffffff')
    expect(sliderColor(0)).toBe('#ff0000')
  })
  it('draws only the four sides of each box', () => {
    const [shape, ...rest] = boxShapes([{ x: 0.2, y: 0.3, w: 0.1, h: 0.1 }], 1000, 1000, { color: 1, opacity: 1 })
    expect(rest).toEqual([])
    expect(shape.polys).toHaveLength(4)
    const [xs, ys] = [0, 1].map((o) => shape.polys.flat().filter((_, i) => i % 2 === o))
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([200, 300, 300, 400])
  })
  it('the probe run keeps only the filters it needs', () => {
    const args = moveTrackProbeArgs({ inputs: ['-i', 'a'], filters: ['[0:v]scale=2:2[a]', '[a]split[on][c]', '[c]format=gray[p]', '[on]hue[v]', '[0:a]anull[s]'], probes: [{ label: 'p' }] }, ['/x'])
    expect(args[args.indexOf('-filter_complex') + 1]).toBe('[0:v]scale=2:2[a];[a]split[on][c];[on]nullsink;[c]format=gray[p]')
  })
  it('the export file is valid but draws nothing when there are no frames to look at', () => {
    const ass = moveTrackAss(createEffect('moveTrack', 'e'), 320, 240, 30, 30, undefined)
    expect(ass).toContain('PlayResX: 320')
    expect(ass).not.toContain('Dialogue:')
  })
})
