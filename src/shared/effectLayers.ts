/**
 * Effect layers: effects that sit on their own row above the clips and change everything drawn
 * beneath them for as long as they last. They live on 'effect' tracks among the video tracks, and
 * `project.tracks` order decides what they cover: every video track before them, none after. Text
 * and captions are drawn last, so they are never affected. Pure and unit-tested.
 *
 * Preview: applyEffectLayer in renderer/clipLayer.ts. Export: the same-named step in ffmpegGraph.ts.
 */
import { snapFreeStart } from './mediaDrop'
import { projectDuration, type EffectClip, type Project, type Track } from './types'

/** Length a newly dropped layer gets. */
export const EFFECT_LAYER_SECONDS = 3
/** Shortest layer a drop makes near the end of the video or in a gap between layers. */
const MIN_LAYER_SECONDS = 0.5

/** The visible tracks that make up the picture, in drawing order. */
export function pictureTracks(tracks: Track[]): Track[] {
  return tracks.filter((t) => (t.type === 'video' || t.type === 'effect') && !t.hidden)
}

/** The layers on an effect track showing at time `t`. */
export function activeEffectClips(track: Track, t: number): EffectClip[] {
  return track.clips.filter((c): c is EffectClip => c.kind === 'effect' && !c.disabled && t >= c.start && t < c.start + c.duration)
}

export interface EffectLayerPlace {
  /** The effect track it goes on; null = a new one on top. */
  trackId: string | null
  start: number
  duration: number
}

/** Where a layer dropped at `time` goes, or null when there is no video there to cover. The
 *  hovered effect track is used if it has room, else one that covers every video track. */
export function placeEffectLayer(
  project: Project,
  at: { trackId: string | null; time: number; pxPerSecond: number; playhead: number; snap: boolean }
): EffectLayerPlace | null {
  const end = projectDuration(project)
  if (at.time >= end - 1e-6) return null
  const snapped = at.snap ? snapFreeStart(project, at.time, EFFECT_LAYER_SECONDS, at.pxPerSecond, at.playhead).start : at.time
  const start = Math.max(0, Math.min(snapped, end - MIN_LAYER_SECONDS))

  const lastVideo = project.tracks.reduce((n, t, i) => (t.type === 'video' ? i : n), -1)
  const candidates = project.tracks
    .filter((t, i) => t.type === 'effect' && !t.locked && !t.hidden && (t.id === at.trackId || i > lastVideo))
    .sort((a, b) => Number(b.id === at.trackId) - Number(a.id === at.trackId))
  for (const t of candidates) {
    if (t.clips.some((c) => start >= c.start - 1e-6 && start < c.start + c.duration - 1e-6)) continue
    const next = t.clips.reduce((n, c) => (c.start > start ? Math.min(n, c.start) : n), end)
    if (next - start >= Math.min(MIN_LAYER_SECONDS, end - start)) return { trackId: t.id, start, duration: Math.min(EFFECT_LAYER_SECONDS, next - start) }
  }
  return { trackId: null, start, duration: Math.min(EFFECT_LAYER_SECONDS, end - start) }
}
