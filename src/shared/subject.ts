import type { MediaClip, SubjectCutout } from './types'

/**
 * "Click a subject": pick people or things on one frame of a clip and keep only them, or remove
 * them, for the whole clip. Pure parts; electron/main/subject.ts runs the tracker and the bake,
 * SubjectPicker.tsx the preview overlay.
 */

/**
 * One hint about what is meant: a dot on the subject, or a rough outline drawn around it. The
 * tracker works out the whole person or thing from it.
 */
export type SubjectClick = SubjectCutout['clicks'][number]

/** One hint in the tracker helper's format, e.g. "a:0.5,0.25" (see native/subject/main.swift). */
export function clickArg(c: SubjectClick): string {
  const n = (v: number) => String(Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000)
  const points = c.outline ?? [{ x: c.x, y: c.y }]
  return `${c.add ? 'a' : 's'}${c.outline ? 'o' : c.part ? 'p' : ''}:${points.map((p) => `${n(p.x)},${n(p.y)}`).join(',')}`
}

/** A drawn line with the points that hardly change its shape left out (Ramer-Douglas-Peucker). */
export function simplifyOutline(points: { x: number; y: number }[], tolerance = 0.003): { x: number; y: number }[] {
  if (points.length < 3) return points
  const a = points[0]
  const b = points[points.length - 1]
  const len = Math.hypot(b.x - a.x, b.y - a.y)
  let far = 0
  let at = 0
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]
    // A closed outline starts and ends in the same place: measure from that point then.
    const d = len < 1e-6 ? Math.hypot(p.x - a.x, p.y - a.y) : Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / len
    if (d > far) [far, at] = [d, i]
  }
  if (far <= tolerance) return [a, b]
  return [...simplifyOutline(points.slice(0, at + 1), tolerance).slice(0, -1), ...simplifyOutline(points.slice(at), tolerance)]
}

/** Seconds of source on either side of the clip that are cut out too, so small trims later don't
 *  run past the end of it. */
export const CUTOUT_HANDLE = 1

/** Source seconds a clip shows. */
export function clipSourceRange(clip: Pick<MediaClip, 'trimIn' | 'trimOut' | 'frozen'>): { from: number; to: number } {
  return clip.frozen ? { from: clip.trimIn, to: clip.trimIn } : { from: Math.min(clip.trimIn, clip.trimOut), to: Math.max(clip.trimIn, clip.trimOut) }
}

/** The stretch of source to follow the subject through: the clip plus handles, and always the
 *  picked moment. Rounded outwards to half seconds, so nudging a trim reuses the finished bake. */
export function cutoutRange(clip: Pick<MediaClip, 'trimIn' | 'trimOut' | 'frozen'>, pickedAt: number, sourceDuration: number): { from: number; to: number } {
  const { from, to } = clipSourceRange(clip)
  const end = Math.max(sourceDuration, to, pickedAt)
  return {
    from: Math.max(0, Math.floor((Math.min(from, pickedAt) - CUTOUT_HANDLE) * 2) / 2),
    to: Math.min(end, Math.ceil((Math.max(to, pickedAt) + CUTOUT_HANDLE) * 2) / 2)
  }
}

/** Whether the clip was trimmed out past the part that was cut out (it's empty there). */
export function outgrown(cutout: SubjectCutout, clip: Pick<MediaClip, 'trimIn' | 'trimOut' | 'frozen'>): boolean {
  const { from, to } = clipSourceRange(clip)
  return from < cutout.from - 0.05 || to > cutout.to + 0.05
}

/** Frame times from ffmpeg's showinfo lines, in order. Chunks can end mid-line. */
export function showinfoTimes(): { push: (text: string) => number[] } {
  let rest = ''
  return {
    push(text) {
      const lines = (rest + text).split('\n')
      rest = lines.pop()!
      const out: number[] = []
      for (const l of lines) {
        const m = /\bn:\s*\d+ pts:\s*-?\d+ pts_time:\s*(-?[\d.]+(?:e[-+]?\d+)?)/.exec(l)
        if (m) out.push(Number(m[1]))
      }
      return out
    }
  }
}

export interface FramePlan {
  /** First and last frame to follow the subject through (indices, inclusive). */
  first: number
  last: number
  /** The frame that was clicked. */
  picked: number
}

/** Which frames the times mean. `times`: every frame of the source up to at least `to`. */
export function planFrames(times: number[], range: { from: number; to: number }, pickedAt: number): FramePlan | null {
  if (!times.length) return null
  const from = (t: number) => {
    const i = times.findIndex((v) => v >= t - 1e-4)
    return i < 0 ? times.length - 1 : i
  }
  const picked = from(pickedAt)
  let last = times.length - 1
  while (last > 0 && times[last] > range.to + 1e-4) last--
  return { first: Math.min(from(range.from), picked), last: Math.max(last, picked), picked }
}

/** A time between frame i-1 and frame i: seeking there lands exactly on frame i. */
export function seekBefore(times: number[], i: number): number {
  return i <= 0 ? 0 : Math.max(0, (times[i - 1] + times[i]) / 2)
}

/** Frames before the picked one, split into chunks to decode and play backwards, last one first. */
export function backwardChunks(plan: FramePlan, size: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  for (let end = plan.picked; end > plan.first; end -= size) out.push({ start: Math.max(plan.first, end - size), end })
  return out
}
