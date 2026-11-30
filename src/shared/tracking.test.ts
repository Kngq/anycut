import { describe, expect, it } from 'vitest'
import { boxAtSource, canvasBoxToFrame, cleanTrack, frameToCanvas, isBadFrame, LOST_AFTER, type RawTrackFrame } from './tracking'
import { defaultTransform, type MediaClip } from './types'

const box = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }
const frame = (s: number, confidence: number, dx = 0): RawTrackFrame => ({ s, x: box.x + dx, y: box.y, w: box.w, h: box.h, confidence })

describe('CapCut lost-target rule', () => {
  it('trusts high scores and rejects low ones', () => {
    expect(isBadFrame(frame(0, 0.95, 0.5), box)).toBe(false)
    expect(isBadFrame(frame(0, 0.4), box)).toBe(true)
  })
  it('in the middle band, rejects jumps and big size changes', () => {
    expect(isBadFrame(frame(0, 0.7), box)).toBe(false)
    expect(isBadFrame(frame(0, 0.7, 0.3), box)).toBe(true) // no overlap
    expect(isBadFrame({ ...frame(0, 0.7), w: 0.3 }, box)).toBe(true) // +50% area
  })
  it('holds the last good box over bad frames and stops after LOST_AFTER in a row', () => {
    const raw = [frame(0, 1, 0.01), ...Array.from({ length: LOST_AFTER }, (_, i) => frame(i + 1, 0.1)), frame(99, 1, 0.02)]
    const { samples, lostAt } = cleanTrack(raw, box)
    expect(lostAt).toBe(LOST_AFTER)
    expect(samples[samples.length - 1].x).toBeCloseTo(box.x + 0.01) // held, not the late good frame
  })
})

describe('boxAtSource', () => {
  it('interpolates and holds at the ends', () => {
    const s = [
      { s: 0, x: 0, y: 0, w: 0.1, h: 0.1 },
      { s: 1, x: 0.5, y: 0, w: 0.1, h: 0.1 }
    ]
    expect(boxAtSource(s, 0.5)!.x).toBeCloseTo(0.25)
    expect(boxAtSource(s, -1)!.x).toBe(0)
    expect(boxAtSource(s, 5)!.x).toBe(0.5)
  })
})

describe('frame ↔ canvas mapping', () => {
  const clip = {
    kind: 'media',
    id: 'v',
    trackId: 't',
    start: 0,
    duration: 4,
    assetId: 'a',
    trimIn: 0,
    trimOut: 4,
    volume: 1,
    muted: false,
    speed: 1,
    reversed: false,
    frozen: false,
    transform: { ...defaultTransform(), x: 0.4, y: 0.6, scale: 1.3, rotation: 30, flipH: true },
    crop: { x: 0.1, y: 0.05, w: 0.8, h: 0.9 }
  } as MediaClip

  it('maps the crop centre to the transform position', () => {
    const p = frameToCanvas(clip, 1280, 720, 1080, 1920, 0, 0.5, 0.5)
    expect(p.x).toBeCloseTo(1080 * 0.4)
    expect(p.y).toBeCloseTo(1920 * 0.6)
  })

  it('canvasBoxToFrame inverts frameToCanvas (rotated, flipped, cropped)', () => {
    const c = frameToCanvas(clip, 1280, 720, 1080, 1920, 0, 0.3, 0.7)
    const k = frameToCanvas(clip, 1280, 720, 1080, 1920, 0, 0.3, 0.7).k
    const b = canvasBoxToFrame(clip, 1280, 720, 1080, 1920, 0, { cx: c.x, cy: c.y, w: 0.1 * k, h: 0.1 * k * (720 / 1280) })
    expect(b.x + b.w / 2).toBeCloseTo(0.3, 4)
    expect(b.y + b.h / 2).toBeCloseTo(0.7, 4)
    expect(b.w).toBeCloseTo(0.1, 4)
  })
})
