/**
 * Keyframe editing: pure operations on a clip's transform keyframes and volume keyframes, used by
 * the Inspector, the preview's drag handles, the timeline's diamonds and the store.
 *
 * Times are clip-local timeline seconds. Keyframes belong to the picture they were set on, so
 * trims, splits and speed changes move them with the source (retimeClipKeyframes). Ones that end
 * up outside the clip are kept: the motion between them still plays, and it comes back in full if
 * the clip is extended again. Removing the last keyframe the user can see removes those too.
 */
import {
  clipSpeedSegments,
  effectiveDuration,
  HOLD_SLACK,
  interpolateTransform,
  type ClipTransform,
  type KeyframeEasing,
  type MediaClip,
  type TransformKeyframe,
  type VolumeKeyframe
} from './types'

export const KEYFRAME_EASINGS: { id: KeyframeEasing; label: string }[] = [
  { id: 'linear', label: 'Linear' },
  { id: 'easeIn', label: 'Ease in' },
  { id: 'easeOut', label: 'Ease out' },
  { id: 'easeInOut', label: 'Ease in and out' },
  { id: 'hold', label: 'Hold' }
]

/** Volume range of a keyframe, like the volume slider (200% = 2). */
export const MAX_VOLUME = 2

/** The properties one transform keyframe holds. The stretch only when the clip has one. */
export type TransformValues = Required<Pick<ClipTransform, 'x' | 'y' | 'scale' | 'opacity' | 'rotation'>> & Pick<ClipTransform, 'stretchX' | 'stretchY'>

interface Timed {
  time: number
  easing?: KeyframeEasing
}

const EPS = 1e-6
const byTime = <K extends Timed>(kfs: readonly K[]): K[] => [...kfs].sort((a, b) => a.time - b.time)
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi))

/** Two times within half a frame are the same keyframe. */
export const keyframeTolerance = (fps: number) => 0.5 / Math.max(1, fps || 30)

export const isInClip = (time: number, duration: number) => time >= -EPS && time <= duration + EPS

/** Index of the keyframe at `time` (nearest within `tol`), or -1. */
export function keyframeIndexAt(kfs: readonly Timed[] | undefined, time: number, tol: number): number {
  let best = -1
  let bestDist = tol + EPS
  ;(kfs ?? []).forEach((k, i) => {
    const d = Math.abs(k.time - time)
    if (d <= bestDist) {
      best = i
      bestDist = d
    }
  })
  return best
}

/** The transform's full value at a clip-local time, rotation included. */
export function transformAt(t: ClipTransform, localT: number): TransformValues {
  return { rotation: t.rotation ?? 0, ...interpolateTransform(t, localT) }
}

/** The clip's volume (0..2) at a clip-local time: its keyframes when it has any, else `volume`. */
export function clipVolumeAt(clip: Pick<MediaClip, 'volume' | 'volumeKeyframes'>, localT: number): number {
  const kfs = clip.volumeKeyframes
  if (!kfs || kfs.length === 0) return clip.volume
  const sorted = byTime(kfs)
  if (localT <= sorted[0].time) return sorted[0].volume
  for (let i = 1; i < sorted.length; i++) {
    const [a, b] = [sorted[i - 1], sorted[i]]
    if (localT < b.time) return a.volume + ((b.volume - a.volume) * (localT - a.time)) / (b.time - a.time)
  }
  return sorted[sorted.length - 1].volume
}

/** True when the clip can't be heard at any time. */
export function isClipSilent(clip: Pick<MediaClip, 'volume' | 'volumeKeyframes'>): boolean {
  return clip.volumeKeyframes?.length ? clip.volumeKeyframes.every((k) => k.volume <= 0) : clip.volume <= 0
}

/* ---- Editing at the playhead ---- */

/** What a span's easing becomes on each side of a keyframe added inside it, so it keeps moving
 *  as close to the way it did as the presets allow. */
function splitEasing(e: KeyframeEasing | undefined): [KeyframeEasing | undefined, KeyframeEasing | undefined] {
  if (e === 'easeIn') return ['easeIn', undefined]
  if (e === 'easeOut') return [undefined, 'easeOut']
  if (e === 'easeInOut') return ['easeIn', 'easeOut']
  return [e, e]
}

function withEasing<K extends Timed>(kf: K, easing: KeyframeEasing | undefined): K {
  const { easing: _old, ...rest } = kf
  return (easing && easing !== 'linear' ? { ...rest, easing } : rest) as K
}

function insertSorted<K extends Timed>(kfs: readonly K[], kf: K): K[] {
  const list = byTime(kfs)
  const at = list.findIndex((k) => k.time > kf.time)
  if (at <= 0) return at === 0 ? [kf, ...list] : [...list, kf]
  const [before, after] = splitEasing(list[at - 1].easing)
  return [...list.slice(0, at - 1), withEasing(list[at - 1], before), withEasing(kf, after), ...list.slice(at)]
}

/** Where an edit made at `localT` lands. With the playhead off the clip that's the end keyframe
 *  whose held value is showing. */
function editTime(kfs: readonly Timed[], localT: number, duration: number): number {
  const times = kfs.map((k) => k.time)
  if (localT < 0) return clamp(Math.min(...times), 0, duration)
  if (localT > duration) return clamp(Math.max(...times), 0, duration)
  return localT
}

/** Changes transform values as the user sees them at the playhead: the static values, or, once
 *  the clip has keyframes, the keyframe there (created if there is none). */
export function editTransformAt(t: ClipTransform, localT: number, duration: number, fps: number, patch: Partial<TransformValues>): ClipTransform {
  if (!t.keyframes?.length) return { ...t, ...patch }
  const time = editTime(t.keyframes, localT, duration)
  const i = keyframeIndexAt(t.keyframes, time, keyframeTolerance(fps))
  if (i >= 0) {
    // A legacy keyframe without its own rotation shows the static one; keep that when it's edited.
    return { ...t, keyframes: t.keyframes.map((k, j) => (j === i ? { ...k, ...patch } : k)) }
  }
  return { ...t, keyframes: insertSorted<TransformKeyframe>(t.keyframes, { time, ...transformAt(t, time), ...patch }) }
}

/** Adds a transform keyframe with the current value at `localT`, or removes the one there. */
export function toggleTransformKeyframe(t: ClipTransform, localT: number, duration: number, fps: number): ClipTransform {
  const i = keyframeIndexAt(t.keyframes, localT, keyframeTolerance(fps))
  if (i >= 0) return removeTransformKeyframe(t, i, duration)
  const time = clamp(localT, 0, duration)
  return { ...t, keyframes: insertSorted<TransformKeyframe>(t.keyframes ?? [], { time, ...transformAt(t, time) }) }
}

/** Removes one keyframe. After the last visible one the clip is static at that value. */
export function removeTransformKeyframe(t: ClipTransform, index: number, duration: number): ClipTransform {
  const kf = t.keyframes?.[index]
  if (!kf) return t
  const rest = t.keyframes!.filter((_, i) => i !== index)
  return rest.some((k) => isInClip(k.time, duration)) ? { ...t, keyframes: rest } : clearTransformKeyframes(t, kf.time)
}

/** Drops every keyframe, keeping what shows at `localT` as the static transform. */
export function clearTransformKeyframes(t: ClipTransform, localT: number): ClipTransform {
  const { keyframes: _drop, ...rest } = t
  return { ...rest, ...transformAt(t, localT) }
}

export function setTransformKeyframeEasing(t: ClipTransform, index: number, easing: KeyframeEasing): ClipTransform {
  return { ...t, keyframes: t.keyframes?.map((k, i) => (i === index ? withEasing(k, easing) : k)) }
}

/** One keyframe alone is a constant: the same transform without keyframes. */
export function flattenSingleKeyframe(t: ClipTransform): ClipTransform {
  return t.keyframes?.length === 1 ? clearTransformKeyframes(t, t.keyframes[0].time) : t
}

type VolumeFields = Pick<MediaClip, 'volume' | 'volumeKeyframes'>

export function editVolumeAt(clip: VolumeFields, localT: number, duration: number, fps: number, volume: number): VolumeFields {
  const kfs = clip.volumeKeyframes
  if (!kfs?.length) return { volume, volumeKeyframes: undefined }
  const time = editTime(kfs, localT, duration)
  const i = keyframeIndexAt(kfs, time, keyframeTolerance(fps))
  return { volume: clip.volume, volumeKeyframes: i >= 0 ? kfs.map((k, j) => (j === i ? { ...k, volume } : k)) : insertSorted(kfs, { time, volume }) }
}

export function toggleVolumeKeyframe(clip: VolumeFields, localT: number, duration: number, fps: number): VolumeFields {
  const i = keyframeIndexAt(clip.volumeKeyframes, localT, keyframeTolerance(fps))
  if (i >= 0) return removeVolumeKeyframe(clip, i, duration)
  const time = clamp(localT, 0, duration)
  return { volume: clip.volume, volumeKeyframes: insertSorted(clip.volumeKeyframes ?? [], { time, volume: clipVolumeAt(clip, time) }) }
}

export function removeVolumeKeyframe(clip: VolumeFields, index: number, duration: number): VolumeFields {
  const kf = clip.volumeKeyframes?.[index]
  if (!kf) return { volume: clip.volume, volumeKeyframes: clip.volumeKeyframes }
  const rest = clip.volumeKeyframes!.filter((_, i) => i !== index)
  return rest.some((k) => isInClip(k.time, duration)) ? { volume: clip.volume, volumeKeyframes: rest } : { volume: kf.volume, volumeKeyframes: undefined }
}

/** Raises or lowers the whole volume line by `delta` (dragging it on the timeline). */
export function offsetVolume(clip: VolumeFields, delta: number): VolumeFields {
  const shift = (v: number) => Math.round(clamp(v + delta, 0, MAX_VOLUME) * 100) / 100
  if (!clip.volumeKeyframes?.length) return { volume: shift(clip.volume), volumeKeyframes: undefined }
  return { volume: clip.volume, volumeKeyframes: clip.volumeKeyframes.map((k) => ({ ...k, volume: shift(k.volume) })) }
}

/** Moves one keyframe in time. It stays inside the clip and at least a frame from its neighbours. */
export function moveKeyframe<K extends Timed>(kfs: readonly K[], index: number, time: number, duration: number, fps: number): K[] {
  const frame = 1 / Math.max(1, fps || 30)
  const self = kfs[index]
  if (!self) return [...kfs]
  const others = kfs.filter((_, i) => i !== index)
  const prev = Math.max(-Infinity, ...others.filter((k) => k.time <= self.time).map((k) => k.time))
  const next = Math.min(Infinity, ...others.filter((k) => k.time > self.time).map((k) => k.time))
  const lo = Math.max(0, prev + frame)
  const hi = Math.min(duration, next - frame)
  if (hi < lo) return [...kfs]
  return kfs.map((k, i) => (i === index ? { ...k, time: clamp(time, lo, hi) } : k))
}

/* ---- Export / baking ---- */

/** Extra clip-local times at which to sample a track with curves or holds, so a bake into
 *  straight segments (animations.ts, tracking.ts) follows them. Empty for a linear track. */
export function easedSampleTimes(kfs: readonly TransformKeyframe[] | undefined, duration: number): number[] {
  const out: number[] = []
  const sorted = byTime(kfs ?? [])
  for (let i = 0; i < sorted.length - 1; i++) {
    const { time: a, easing } = sorted[i]
    const b = sorted[i + 1].time
    if (!easing || easing === 'linear' || b <= a) continue
    if (easing === 'hold') out.push(b - 2 * HOLD_SLACK, b - HOLD_SLACK)
    else {
      const n = Math.max(8, Math.min(120, Math.ceil((b - a) * 60)))
      for (let j = 1; j < n; j++) out.push(a + ((b - a) * j) / n)
    }
  }
  return out.filter((t) => t > 0 && t < duration)
}

/* ---- Clip edits ---- */

/** Clip-local time -> source time, continued past both ends at the end speeds. */
function toSource(clip: MediaClip, localT: number): number {
  const segs = clipSpeedSegments(clip)
  let t = clip.reversed ? effectiveDuration(clip) - localT : localT
  for (let i = 0; i < segs.length; i++) {
    const len = (segs[i].end - segs[i].start) / segs[i].speed
    if (t <= len || i === segs.length - 1) return segs[i].start + t * segs[i].speed
    t -= len
  }
  return clip.trimOut
}

function fromSource(clip: MediaClip, source: number): number {
  const segs = clipSpeedSegments(clip)
  let t = 0
  for (let i = 0; i < segs.length; i++) {
    if (source <= segs[i].end || i === segs.length - 1) {
      t += (source - segs[i].start) / segs[i].speed
      break
    }
    t += (segs[i].end - segs[i].start) / segs[i].speed
  }
  return clip.reversed ? effectiveDuration(clip) - t : t
}

/** The same track played backwards; `mirror` maps old times to new ones. */
function reverseTrack<K extends Timed>(kfs: readonly K[], mirror: (t: number) => number): K[] {
  const sorted = byTime(kfs)
  const out: K[] = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const kf = sorted[i]
    const time = mirror(kf.time)
    const span = i > 0 ? sorted[i - 1].easing : undefined // the span that now follows this point
    if (span === 'hold') {
      // Backwards, a hold shows this value up to here and then jumps to the held one.
      if (out[out.length - 1]?.easing !== 'hold') out.push({ ...kf, time: time - 1e-3, easing: 'hold' })
      out.push({ ...sorted[i - 1], time, easing: 'hold' })
    } else out.push(withEasing({ ...kf, time }, span === 'easeIn' ? 'easeOut' : span === 'easeOut' ? 'easeIn' : span))
  }
  return out
}

type KeyframedClip = { transform: ClipTransform; volumeKeyframes?: VolumeKeyframe[] }

function mapTracks<C extends KeyframedClip>(clip: C, fn: <K extends Timed>(kfs: K[]) => K[]): C {
  if (!clip.transform.keyframes?.length && !clip.volumeKeyframes?.length) return clip
  return {
    ...clip,
    ...(clip.transform.keyframes?.length ? { transform: { ...clip.transform, keyframes: fn(clip.transform.keyframes) } } : {}),
    ...(clip.volumeKeyframes?.length ? { volumeKeyframes: fn(clip.volumeKeyframes) } : {})
  }
}

/** Moves every keyframe by `delta` seconds (text and freeze frames, which have no source time). */
export function shiftClipKeyframes<C extends KeyframedClip>(clip: C, delta: number): C {
  return mapTracks(clip, (kfs) => kfs.map((k) => ({ ...k, time: k.time + delta })))
}

/** `next` is `prev` after a trim, split, speed or reverse change: its keyframes stay on the
 *  source frames they were on. */
export function retimeClipKeyframes(prev: MediaClip, next: MediaClip): MediaClip {
  if (prev.frozen || next.frozen) return next
  const map = (t: number) => Math.round(fromSource(next, toSource(prev, t)) * 1e9) / 1e9
  return mapTracks(next, (kfs) => (prev.reversed !== next.reversed ? reverseTrack(kfs, map) : kfs.map((k) => ({ ...k, time: map(k.time) }))))
}

/** One property set's track on one side of a merge. */
interface Side<K> {
  kfs: K[]
  at: (time: number) => K
}

/** Joins two tracks at `cut`, keeping what each side showed. */
function joinTracks<K extends Timed>(left: Side<K>, right: Side<K>, cut: number): K[] {
  const same = (a: K, b: K) =>
    Object.keys({ ...a, ...b }).every((key) => {
      const [x, y] = [a[key as keyof K], b[key as keyof K]] as unknown[]
      return typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) < 1e-5 : x === y
    })
  // Untouched halves of a split still carry the same track: the join is just that track.
  if (left.kfs.length === right.kfs.length && left.kfs.every((k, i) => same(k, right.kfs[i]))) return left.kfs
  const pinned = (s: Side<K>) => (keyframeIndexAt(s.kfs, cut, 1e-4) >= 0 ? byTime(s.kfs) : insertSorted(s.kfs, s.at(cut)))
  const a = pinned(left).filter((k) => k.time <= cut + 1e-4)
  const b = pinned(right).filter((k) => k.time >= cut - 1e-4)
  if (same(left.at(cut), right.at(cut))) return [...a.slice(0, -1), ...b]
  const end = a[a.length - 1]
  return [...a.slice(0, -1), { ...end, time: cut - 1e-3, easing: 'hold' }, ...b]
}

/** `merged` spans `a` and the clip after it, `b`: both clips' keyframes, in place. */
export function mergeClipKeyframes(a: MediaClip, b: MediaClip, merged: MediaClip): MediaClip {
  const [ma, mb] = [
    retimeClipKeyframes(a, { ...merged, transform: a.transform, volumeKeyframes: a.volumeKeyframes }),
    retimeClipKeyframes(b, { ...merged, transform: b.transform, volume: b.volume, volumeKeyframes: b.volumeKeyframes })
  ]
  // A reversed pair plays the later source first.
  const [l, r] = merged.reversed ? [mb, ma] : [ma, mb]
  const cut = effectiveDuration(merged.reversed ? b : a)
  const out = { ...merged }
  if (a.transform.keyframes?.length || b.transform.keyframes?.length) {
    // Each clip's static stretch goes onto its keyframes: the merged clip has only one of its own.
    const stretched = [a, b].some(({ transform: t }) => [t, ...(t.keyframes ?? [])].some((v) => v.stretchX !== undefined || v.stretchY !== undefined))
    const pin = (c: MediaClip, k: TransformKeyframe): TransformKeyframe =>
      stretched ? { ...k, stretchX: k.stretchX ?? c.transform.stretchX ?? 1, stretchY: k.stretchY ?? c.transform.stretchY ?? 1 } : k
    const side = (c: MediaClip): Side<TransformKeyframe> => ({ kfs: (c.transform.keyframes ?? []).map((k) => pin(c, k)), at: (time) => pin(c, { time, ...transformAt(c.transform, time) }) })
    out.transform = { ...merged.transform, keyframes: joinTracks(side(l), side(r), cut) }
  }
  if (a.volumeKeyframes?.length || b.volumeKeyframes?.length) {
    const side = (c: MediaClip): Side<VolumeKeyframe> => ({ kfs: c.volumeKeyframes ?? [], at: (time) => ({ time, volume: clipVolumeAt(c, time) }) })
    // The volume keyframe has no easing field, and a step 1 ms wide is inaudible.
    out.volumeKeyframes = joinTracks(side(l), side(r), cut).map(({ time, volume }) => ({ time, volume }))
  }
  return out
}
