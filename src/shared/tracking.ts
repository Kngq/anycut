/**
 * Motion tracking for text (Inspector → Tracking on a text clip), modelled on CapCut's:
 *
 * - You place a box over the thing to follow on the frame at the playhead (the reference frame)
 *   and pick a direction (both / forward / backward). The tracker follows the box through the
 *   video clip under the text, frame by frame, from that frame.
 * - CapCut's tracker (Cache/effect/model/single_object_tracking_v1.0 + custom_region_v2.0) is a
 *   Siamese box tracker with a lost-target rule we copy here: a frame with score > 0.9 is good,
 *   < 0.5 bad, and in between it's bad if it overlaps the previous box by < 10% or its area
 *   changes by > 20%; bad frames keep the last good box, and after 10 bad frames in a row the
 *   target is lost and the rest of that direction holds the last good box. The track is then
 *   smoothed (moving average, CapCut's factor 0.75).
 * - The text follows the box centre (no rotation, as in CapCut). "Scale" also scales the text by
 *   √(box area / reference area) (CapCut stores the area ratio), and "Distance" scales the
 *   text's offset from the object by the same factor so it keeps its place relative to it.
 *
 * Boxes are stored in the tracked video's own frame (0..1, top-left origin) against SOURCE time,
 * so speed changes, trims and later moves/scales of the video all carry the text correctly.
 */
import { interpolateTransform, isFullCrop, sourceTimeFor, stretchOf, type ClipTransform, type MediaClip, type Project, type TransformKeyframe } from './types'
import { easedSampleTimes } from './keyframes'
import { animatedTransform, animatedTransformCached } from './animations'

export interface NormBox {
  x: number
  y: number
  w: number
  h: number
}

export interface TrackSample extends NormBox {
  /** Source time of the frame, seconds. */
  s: number
}

export type TrackDirection = 'both' | 'forward' | 'backward'

export interface TextTracking {
  /** The media clip that was tracked. */
  clipId: string
  /** Decoded frame size (display orientation): the box coordinates' aspect. */
  frameW: number
  frameH: number
  /** Reference frame: source time, and clip-local timeline time (where the text was placed). */
  refSource: number
  refLocal: number
  box: NormBox
  samples: TrackSample[]
  direction: TrackDirection
  /** "Scale: follow tracking object". */
  scale: boolean
  /** "Distance: follow tracking object". */
  distance: boolean
}

/** One raw tracker result before clean-up. */
export interface RawTrackFrame extends NormBox {
  s: number
  confidence: number
}

const area = (b: NormBox) => Math.max(1e-9, b.w * b.h)

function overlapArea(a: NormBox, b: NormBox): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

/** CapCut's per-frame quality rule (see the header). */
export function isBadFrame(frame: RawTrackFrame, prevGood: NormBox): boolean {
  if (frame.confidence > 0.9) return false
  if (frame.confidence < 0.5) return true
  if (overlapArea(frame, prevGood) < 0.1 * area(frame)) return true
  return Math.abs(area(frame) / area(prevGood) - 1) > 0.2
}

/** Number of consecutive bad frames after which the target counts as lost. */
export const LOST_AFTER = 10

/**
 * Cleans one direction's raw results (in tracking order, starting next to the reference frame):
 * bad frames hold the last good box, and once the target is lost every later frame holds too.
 */
export function cleanTrack(raw: RawTrackFrame[], start: NormBox): { samples: TrackSample[]; lostAt: number | null } {
  const samples: TrackSample[] = []
  let good: NormBox = start
  let badRun = 0
  let lostAt: number | null = null
  for (const f of raw) {
    if (lostAt === null) {
      if (isBadFrame(f, good)) {
        badRun++
        if (badRun >= LOST_AFTER) lostAt = f.s
      } else {
        badRun = 0
        good = { x: f.x, y: f.y, w: f.w, h: f.h }
      }
    }
    samples.push({ s: f.s, ...good })
  }
  return { samples, lostAt }
}

/** Moving-average smoothing of the box path (radius in frames), blended with the raw path by
 *  CapCut's factor 0.75. Endpoints use a shrunken window so the track isn't pulled inward. */
export function smoothTrack(samples: TrackSample[], radius = 3, factor = 0.75): TrackSample[] {
  if (samples.length < 3 || radius < 1) return samples
  return samples.map((p, i) => {
    const r = Math.min(radius, i, samples.length - 1 - i)
    if (r === 0) return p
    let x = 0
    let y = 0
    let w = 0
    let h = 0
    for (let k = i - r; k <= i + r; k++) {
      x += samples[k].x + samples[k].w / 2
      y += samples[k].y + samples[k].h / 2
      w += samples[k].w
      h += samples[k].h
    }
    const n = 2 * r + 1
    const sw = p.w + (w / n - p.w) * factor
    const sh = p.h + (h / n - p.h) * factor
    const cx = p.x + p.w / 2 + (x / n - (p.x + p.w / 2)) * factor
    const cy = p.y + p.h / 2 + (y / n - (p.y + p.h / 2)) * factor
    return { s: p.s, x: cx - sw / 2, y: cy - sh / 2, w: sw, h: sh }
  })
}

/** The tracked box at source time s: linear between samples, held before the first / after the last. */
export function boxAtSource(samples: TrackSample[], s: number): NormBox | null {
  if (samples.length === 0) return null
  if (s <= samples[0].s) return samples[0]
  const last = samples[samples.length - 1]
  if (s >= last.s) return last
  let lo = 0
  let hi = samples.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (samples[mid].s <= s) lo = mid
    else hi = mid
  }
  const a = samples[lo]
  const b = samples[hi]
  const k = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, w: a.w + (b.w - a.w) * k, h: a.h + (b.h - a.h) * k }
}

/**
 * Maps a point in a media clip's frame (0..1) to canvas px at clip-local time `local`, the way
 * the preview draws it (crop, contain-fit, transform with keyframes/animations, rotation, flip).
 * Returns the point and the frame-to-canvas scale (canvas px per frame-width unit; of a stretched
 * clip, the mean of its two).
 */
export function frameToCanvas(
  clip: MediaClip,
  frameW: number,
  frameH: number,
  canvasW: number,
  canvasH: number,
  local: number,
  u: number,
  v: number
): { x: number; y: number; k: number } {
  const c = clip.crop && !isFullCrop(clip.crop) ? clip.crop : { x: 0, y: 0, w: 1, h: 1 }
  const mw = Math.max(1, frameW * c.w)
  const mh = Math.max(1, frameH * c.h)
  const tf = interpolateTransform(animatedTransformCached(clip), local)
  const fit = Math.min(canvasW / mw, canvasH / mh) * tf.scale
  const { sx, sy } = stretchOf(tf)
  // Offset from the crop window's centre, in source px, then to canvas px.
  let dx = (u * frameW - (c.x + c.w / 2) * frameW) * fit * sx
  const dy = (v * frameH - (c.y + c.h / 2) * frameH) * fit * sy
  if (clip.transform.flipH) dx = -dx
  const rot = ((tf.rotation ?? clip.transform.rotation ?? 0) * Math.PI) / 180
  const rx = dx * Math.cos(rot) - dy * Math.sin(rot)
  const ry = dx * Math.sin(rot) + dy * Math.cos(rot)
  return { x: canvasW * tf.x + rx, y: canvasH * tf.y + ry, k: frameW * fit * Math.sqrt(sx * sy) }
}

/** The inverse of frameToCanvas for a box drawn on the canvas (used to start tracking). */
export function canvasBoxToFrame(
  clip: MediaClip,
  frameW: number,
  frameH: number,
  canvasW: number,
  canvasH: number,
  local: number,
  box: { cx: number; cy: number; w: number; h: number }
): NormBox {
  const o = frameToCanvas(clip, frameW, frameH, canvasW, canvasH, local, 0.5, 0.5)
  const ux = frameToCanvas(clip, frameW, frameH, canvasW, canvasH, local, 0.5 + 1 / frameW, 0.5)
  const uy = frameToCanvas(clip, frameW, frameH, canvasW, canvasH, local, 0.5, 0.5 + 1 / frameH)
  // Solve the 2x2 linear map (frame px → canvas px) for the box centre.
  const a = ux.x - o.x
  const b = uy.x - o.x
  const c = ux.y - o.y
  const d = uy.y - o.y
  const det = a * d - b * c || 1
  const px = box.cx - o.x
  const py = box.cy - o.y
  const fx = (d * px - b * py) / det
  const fy = (-c * px + a * py) / det
  // Canvas px per frame px, across and down.
  const w = box.w / (Math.hypot(a, c) || 1) / frameW
  const h = box.h / (Math.hypot(b, d) || 1) / frameH
  const cx = 0.5 + fx / frameW
  const cy = 0.5 + fy / frameH
  return { x: cx - w / 2, y: cy - h / 2, w, h }
}

export function findMediaClip(project: Project, clipId: string): MediaClip | null {
  for (const t of project.tracks) {
    for (const c of t.clips) if (c.id === clipId && c.kind === 'media') return c
  }
  return null
}

/** Where the tracked object is at timeline time t (and at the reference), for a tracked text or
 *  image clip. */
export function trackedObjectAt(
  project: Project,
  follower: { tracking?: TextTracking },
  t: number
): { ref: { x: number; y: number }; cur: { x: number; y: number }; scale: number } | null {
  const tr = follower.tracking
  if (!tr || tr.samples.length === 0) return null
  const video = findMediaClip(project, tr.clipId)
  if (!video) return null
  const { width: W, height: H } = project.canvas
  // Outside the video clip the text holds its first / last tracked position (CapCut).
  const local = Math.min(Math.max(t - video.start, 0), Math.max(0, video.duration - 1e-4))
  const s = sourceTimeFor(video, local)
  const box = boxAtSource(tr.samples, s)
  if (!box) return null
  const ref = frameToCanvas(video, tr.frameW, tr.frameH, W, H, tr.refLocal, tr.box.x + tr.box.w / 2, tr.box.y + tr.box.h / 2)
  const cur = frameToCanvas(video, tr.frameW, tr.frameH, W, H, local, box.x + box.w / 2, box.y + box.h / 2)
  const scale = Math.sqrt(area(box) / area(tr.box)) * (cur.k / Math.max(1e-6, ref.k))
  return { ref, cur, scale }
}

const r6 = (v: number) => Math.round(v * 1e6) / 1e6

/** Ramer–Douglas–Peucker on keyframes over x / y / scale, so a tracked path stays a short
 *  ffmpeg expression. `tol` is in canvas fractions (and scale units). */
function simplifyPath(kfs: TransformKeyframe[], tol: number): TransformKeyframe[] {
  if (kfs.length <= 2) return kfs
  const keep = new Uint8Array(kfs.length)
  keep[0] = 1
  keep[kfs.length - 1] = 1
  const stack: [number, number][] = [[0, kfs.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop()!
    const A = kfs[a]
    const B = kfs[b]
    const span = B.time - A.time
    let worst = -1
    let worstErr = tol
    for (let i = a + 1; i < b; i++) {
      const P = kfs[i]
      const k = span > 0 ? (P.time - A.time) / span : 0
      const err = Math.max(
        Math.abs(A.x + (B.x - A.x) * k - P.x),
        Math.abs(A.y + (B.y - A.y) * k - P.y),
        Math.abs(A.scale + (B.scale - A.scale) * k - P.scale) * 0.5,
        Math.abs((A.stretchX ?? 1) + ((B.stretchX ?? 1) - (A.stretchX ?? 1)) * k - (P.stretchX ?? 1)) * 0.5,
        Math.abs((A.stretchY ?? 1) + ((B.stretchY ?? 1) - (A.stretchY ?? 1)) * k - (P.stretchY ?? 1)) * 0.5,
        Math.abs(A.opacity + (B.opacity - A.opacity) * k - P.opacity) * 0.1,
        // 0.1 degree of rotation counts like a quarter pixel at 1080p.
        Math.abs((A.rotation ?? 0) + ((B.rotation ?? 0) - (A.rotation ?? 0)) * k - (P.rotation ?? 0)) * 0.001
      )
      if (err > worstErr) {
        worstErr = err
        worst = i
      }
    }
    if (worst >= 0) {
      keep[worst] = 1
      stack.push([a, worst], [worst, b])
    }
  }
  return kfs.filter((_, i) => keep[i])
}

/**
 * A tracked image's transform with the tracking baked in as keyframes (clip-local seconds), the
 * way animations are baked (shared/animations.ts): the clip centre keeps its offset from the
 * object (scaled with it when Distance is on) and its scale follows the object's size when Scale
 * is on. Preview and export both use this, so they agree. Untracked clips get their animated
 * transform unchanged.
 */
export function trackedTransform(project: Project, clip: MediaClip): ClipTransform {
  const base = animatedTransform(clip)
  const tr = clip.tracking
  if (!tr || tr.samples.length === 0 || !findMediaClip(project, tr.clipId)) return base
  const { width: W, height: H, fps } = project.canvas
  const D = clip.duration
  const step = 1 / Math.max(1, Math.min(60, fps || 30))
  const times = new Set<number>([0, D])
  for (let t = step; t < D; t += step) times.add(r6(t))
  for (const k of base.keyframes ?? []) if (k.time >= 0 && k.time <= D) times.add(r6(k.time))
  for (const t of easedSampleTimes(base.keyframes, D)) times.add(r6(t))
  const keyframes: TransformKeyframe[] = []
  for (const time of [...times].sort((a, b) => a - b)) {
    const b = interpolateTransform(base, time)
    const turn = {
      ...(b.rotation !== undefined ? { rotation: r6(b.rotation) } : {}),
      ...(b.stretchX !== undefined ? { stretchX: r6(b.stretchX) } : {}),
      ...(b.stretchY !== undefined ? { stretchY: r6(b.stretchY) } : {})
    }
    const obj = trackedObjectAt(project, clip, clip.start + Math.min(time, Math.max(0, D - 1e-4)))
    if (!obj) {
      keyframes.push({ time, x: b.x, y: b.y, scale: b.scale, opacity: b.opacity, ...turn })
      continue
    }
    const k = tr.distance ? obj.scale : 1
    keyframes.push({
      time,
      x: r6((obj.cur.x + (b.x * W - obj.ref.x) * k) / W),
      y: r6((obj.cur.y + (b.y * H - obj.ref.y) * k) / H),
      scale: r6(Math.max(0.02, b.scale * (tr.scale ? obj.scale : 1))),
      opacity: r6(b.opacity),
      ...turn
    })
  }
  return { ...clip.transform, keyframes: simplifyPath(keyframes, 0.25 / Math.max(W, H)) }
}

const trackedCache = new WeakMap<MediaClip, { video: MediaClip | null; W: number; H: number; fps: number; tf: ClipTransform }>()

/** The transform a media clip is drawn with: animations baked in, plus motion tracking. Memoized
 *  per clip object and the tracked video clip (both immutable in the store). */
export function clipTransform(project: Project, clip: MediaClip): ClipTransform {
  if (!clip.tracking) return animatedTransformCached(clip)
  const video = findMediaClip(project, clip.tracking.clipId)
  const { width: W, height: H, fps } = project.canvas
  const hit = trackedCache.get(clip)
  if (hit && hit.video === video && hit.W === W && hit.H === H && hit.fps === fps) return hit.tf
  const tf = trackedTransform(project, clip)
  trackedCache.set(clip, { video, W, H, fps, tf })
  return tf
}
