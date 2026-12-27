import { describe, expect, it } from 'vitest'
import { boxAtSource, canvasBoxToFrame, cleanTrack, frameToCanvas, isBadFrame, LOST_AFTER, trackedTransform, type RawTrackFrame } from './tracking'
import { defaultTransform, interpolateTransform, type MediaClip, type Project } from './types'
import { buildFfmpegPlan } from './ffmpegGraph'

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

describe('image motion tracking', () => {
  // A 16:9 video filling a 1920x1080 canvas; the object moves from x 0.2 → 0.6 over 2 s and doubles
  // in size. The image was placed 100 px right of the object on the reference frame (t = 0).
  const media = (o: Partial<MediaClip> & Pick<MediaClip, 'id' | 'trackId' | 'assetId'>): MediaClip => ({
    kind: 'media', start: 0, duration: 2, trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false,
    transform: defaultTransform(),
    ...o
  })
  const project = (scale: boolean, distance: boolean): Project => ({
    id: 'p', name: 't', createdAt: 0, updatedAt: 0,
    canvas: { width: 1920, height: 1080, fps: 30 },
    assets: [
      { id: 'v', path: '/tmp/v.mp4', kind: 'video', name: 'v', duration: 2, hasAudio: false, width: 1920, height: 1080 },
      { id: 'i', path: '/tmp/i.png', kind: 'image', name: 'i', duration: 5, hasAudio: false, width: 200, height: 200 }
    ],
    tracks: [
      { id: 'main', type: 'video', name: 'Main', muted: false, hidden: false, clips: [media({ id: 'vc', trackId: 'main', assetId: 'v' })] },
      {
        id: 'ov', type: 'video', name: 'Overlay', muted: false, hidden: false,
        clips: [
          media({
            id: 'ic', trackId: 'ov', assetId: 'i',
            transform: { ...defaultTransform(), x: (0.25 * 1920 + 100) / 1920, y: 0.5, scale: 0.3 },
            tracking: {
              clipId: 'vc', frameW: 1920, frameH: 1080, refSource: 0, refLocal: 0,
              box: { x: 0.2, y: 0.45, w: 0.1, h: 0.1 },
              samples: [
                { s: 0, x: 0.2, y: 0.45, w: 0.1, h: 0.1 },
                { s: 2, x: 0.6, y: 0.4, w: 0.2, h: 0.2 }
              ],
              direction: 'forward', scale, distance
            }
          })
        ]
      }
    ]
  })
  const image = (p: Project) => p.tracks[1].clips[0] as MediaClip

  it('keeps its offset from the object; Scale and Distance follow its size', () => {
    const p = project(false, false)
    const tf = trackedTransform(p, image(p))
    const at = (t: number) => interpolateTransform(tf, t)
    expect(at(0).x * 1920).toBeCloseTo(0.25 * 1920 + 100, 0)
    expect(at(1).x * 1920).toBeCloseTo(0.475 * 1920 + 100, 0)
    expect(at(2).x * 1920).toBeCloseTo(0.7 * 1920 + 100, 0)
    expect(at(2).scale).toBeCloseTo(0.3, 5)
    const q = project(true, true)
    const end = interpolateTransform(trackedTransform(q, image(q)), 2)
    expect(end.scale).toBeCloseTo(0.6, 3)
    expect(end.x * 1920).toBeCloseTo(0.7 * 1920 + 200, 0)
    // A linear path collapses to a handful of keyframes.
    expect(tf.keyframes!.length).toBeLessThan(6)
  })

  it('export overlays the image along the tracked path', () => {
    const plan = buildFfmpegPlan(project(false, false))
    expect(plan.filterComplex).toMatch(/overlay=x='1920\*\(if\(lt\(/)
  })
})
