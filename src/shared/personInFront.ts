/**
 * "Keep person in front": an effect that would run over the person in the shot leaves them alone
 * when a copy of the clip, with its background removed, lies right above it. Pure and unit-tested;
 * renderer/personInFront.ts makes the cutout.
 */
import type { ClipEffectType, MediaClip, Project, SourceOverride, Track } from './types'

/** The clip the person comes from, for an effect on clip `clipId`: that clip itself, or for an
 *  effect layer the topmost clip showing beneath it at `time` (or where the layer starts). */
export function personSource(project: Project, clipId: string, time: number): MediaClip | null {
  const at = project.tracks.findIndex((t) => t.clips.some((c) => c.id === clipId))
  const clip = project.tracks[at]?.clips.find((c) => c.id === clipId)
  if (!clip) return null
  if (clip.kind === 'media') return clip
  if (clip.kind !== 'effect') return null
  const t = time >= clip.start && time < clip.start + clip.duration ? time : clip.start
  for (const track of project.tracks.slice(0, at).reverse()) {
    if (track.type !== 'video' || track.hidden) continue
    const under = track.clips.find((c): c is MediaClip => c.kind === 'media' && !c.disabled && t >= c.start - 1e-6 && t < c.start + c.duration)
    if (under) return under
  }
  return null
}

/** Whether the person already lies above the effect on `clipId`. */
export function hasPersonInFront(project: Project, clipId: string, source: MediaClip): boolean {
  const at = project.tracks.findIndex((t) => t.clips.some((c) => c.id === clipId))
  return project.tracks.slice(at + 1).some((t) =>
    t.clips.some((c) => c.kind === 'media' && c.assetId === source.assetId && !!c.sourceOverride?.hasAlpha && Math.abs(c.start - source.start) < 0.01)
  )
}

/** Adds the cut-out copy of `source` on a new track right above the effect on `clipId`. `without`:
 *  the effect it is to be spared. */
export function addPersonInFront(project: Project, clipId: string, source: MediaClip, cutout: SourceOverride, without: ClipEffectType, ids: { track: string; clip: string }): Project {
  const at = project.tracks.findIndex((t) => t.clips.some((c) => c.id === clipId))
  if (at < 0) return project
  const effects = source.effects?.filter((e) => e.type !== without)
  const copy: MediaClip = {
    ...source,
    id: ids.clip,
    trackId: ids.track,
    sourceOverride: cutout,
    muted: true,
    transitionIn: undefined,
    groupId: undefined,
    // Its crop and place stay as the split screen set them.
    split: undefined,
    effects: effects?.length ? effects : undefined
  }
  const count = project.tracks.filter((t) => t.type === 'video').length + 1
  const track: Track = { id: ids.track, type: 'video', name: `Video ${count}`, clips: [copy], muted: false, hidden: false }
  return { ...project, tracks: [...project.tracks.slice(0, at + 1), track, ...project.tracks.slice(at + 1)] }
}
