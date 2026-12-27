import type { Clip, Project, Track } from './types'

/**
 * Linkage (CapCut's timeline switch): text, audio and overlay clips belong to the main-track clip
 * they start over. When that clip moves in time, for whatever reason (dragged, or pulled along as
 * the main track closes up), they move with it, and deleting it deletes them. Clips on locked
 * tracks are left alone. Pure and unit-tested.
 */

const EPS = 1e-6

function mainTrackOf(project: Project): Track | undefined {
  return project.tracks.find((t) => t.type === 'video')
}

/** The main-track clip under `time`; in a transition's overlap, the incoming one. */
function hostAt(main: Track, time: number): Clip | undefined {
  let host: Clip | undefined
  for (const c of main.clips) {
    if (time >= c.start - EPS && time < c.start + c.duration - EPS && (!host || c.start > host.start)) host = c
  }
  return host
}

/** Clips linked to any of the given main-track clips. */
export function linkedClipIds(project: Project, mainClipIds: readonly string[]): string[] {
  const main = mainTrackOf(project)
  if (!main || !main.clips.some((c) => mainClipIds.includes(c.id))) return []
  return project.tracks
    .filter((t) => t.id !== main.id && !t.locked)
    .flatMap((t) => t.clips)
    .filter((c) => {
      const host = hostAt(main, c.start)
      return !!host && mainClipIds.includes(host.id)
    })
    .map((c) => c.id)
}

/**
 * Moves linked clips after an edit took the project from `prev` to `next`. Links are read from
 * `base`: `prev` itself, or for a live drag the project as it was when the drag began, so
 * dragging back and forth always returns everything to where it was. Clips the edit itself moved
 * are left where it put them.
 */
export function moveLinkedClips(base: Project, prev: Project, next: Project, repack: (track: Track) => Track): Project {
  const main = mainTrackOf(base)
  const nextMain = main && next.tracks.find((t) => t.id === main.id)
  if (!main || !nextMain) return next
  const newStart = new Map(nextMain.clips.map((c) => [c.id, c.start]))
  const starts = (p: Project) => new Map(p.tracks.flatMap((t) => t.clips.map((c) => [c.id, c.start] as const)))
  const baseStarts = starts(base)
  const prevStarts = starts(prev)

  let changed = false
  const tracks = next.tracks.map((t) => {
    if (t.id === main.id || t.locked) return t
    let moved = false
    const clips = t.clips.map((c) => {
      const from = baseStarts.get(c.id)
      const before = prevStarts.get(c.id)
      if (from === undefined || before === undefined || Math.abs(before - c.start) > EPS) return c
      const host = hostAt(main, from)
      const hostStart = host && newStart.get(host.id)
      if (!host || hostStart === undefined) return c
      const start = Math.max(0, from + hostStart - host.start)
      if (Math.abs(start - c.start) <= EPS) return c
      moved = true
      return { ...c, start } as Clip
    })
    if (!moved) return t
    changed = true
    return repack({ ...t, clips })
  })
  return changed ? { ...next, tracks } : next
}
