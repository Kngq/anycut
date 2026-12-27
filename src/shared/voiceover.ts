import { defaultTransform, type MediaAsset, type MediaClip, type Project, type Track } from './types'

/**
 * Puts a finished recording on the timeline at `start`: on the first audible, unlocked audio track with room
 * for it, else on a new audio track, so it never covers or cuts what's already there. The asset
 * and the clip arrive together (one undo step).
 */
export function placeVoiceover(project: Project, asset: MediaAsset, start: number, newId: () => string): { project: Project; clipId: string } {
  const from = Math.max(0, start)
  const to = from + asset.duration
  const audio = project.tracks.filter((t) => t.type === 'audio')
  const free = audio.find((t) => !t.muted && !t.locked && !t.clips.some((c) => c.start < to - 1e-6 && c.start + c.duration > from + 1e-6))
  const track: Track = free ?? { id: newId(), type: 'audio', name: `Audio ${audio.length + 1}`, clips: [], muted: false, hidden: false }
  const clip: MediaClip = {
    id: newId(),
    kind: 'media',
    trackId: track.id,
    start: from,
    duration: asset.duration,
    assetId: asset.id,
    trimIn: 0,
    trimOut: asset.duration,
    volume: 1,
    muted: false,
    speed: 1,
    reversed: false,
    frozen: false,
    transform: defaultTransform()
  }
  const placed = { ...track, clips: [...track.clips, clip] }
  return {
    project: { ...project, assets: [...project.assets, asset], tracks: free ? project.tracks.map((t) => (t.id === track.id ? placed : t)) : [...project.tracks, placed] },
    clipId: clip.id
  }
}
