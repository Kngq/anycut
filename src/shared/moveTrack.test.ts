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
    expect(detectBoxes(noise, null, w, h, opts)).toHaveLength(21)
    expect(detectBoxes(noise, null, w, h, { ...opts, count: 0 })).toEqual([])
  })
  it('colours: white at the end, red at the start', () => {
    expect(sliderColor(0.98)).toBe('#ffffff')
    expect(sliderColor(0)).toBe('#ff0000')
  })
  it('draws finite shapes', () => {
    const shapes = boxShapes([{ x: 0.2, y: 0.3, w: 0.1, h: 0.1 }], 1920, 1080, { color: 1, labelColor: 0.24, opacity: 1 })
    expect(shapes).toHaveLength(2)
    expect(shapes.every((s) => s.polys.flat().every(Number.isFinite))).toBe(true)
  })
  it('the probe run keeps only the filters it needs', () => {
    const args = moveTrackProbeArgs({ inputs: ['-i', 'a'], filters: ['[0:v]scale=2:2[a]', '[a]split[on][c]', '[c]format=gray[p]', '[on]hue[v]', '[0:a]anull[s]'], probes: [{ label: 'p' }] }, ['/x'])
    expect(args[args.indexOf('-filter_complex') + 1]).toBe('[0:v]scale=2:2[a];[a]split[on][c];[on]nullsink;[c]format=gray[p]')
  })
  it('the export file covers every frame without boxes when there are no frames to look at', () => {
    const ass = moveTrackAss(createEffect('moveTrack', 'e'), 320, 240, 30, 30, undefined)
    expect(ass).toContain('PlayResX: 320')
    expect(ass).toMatch(/Dialogue: 0,0:00:00\.00,0:00:01\.05/)
    expect(ass).not.toContain('Dialogue: 20,')
  })
})
