import type { Clip, Project, Track } from './types'

/**
 * The main (first) video track with the "Main track magnet" switched off: clips keep their own
 * start, so gaps are allowed (they play and export as black). Pure and unit-tested.
 *
 * Transitions still work as they do on the magnetic roll: a clip with a `transitionIn` is joined
 * to the clip before it, overlapping its end by the transition's length, and follows that clip
 * wherever it goes. A clip whose left neighbour is taken away loses its transition.
 */

const EPS = 1e-3

/** The main track is the first video track. */
export function isMainVideoTrack(project: Project, trackId: string): boolean {
  return project.tracks.find((t) => t.type === 'video')?.id === trackId
}

/** The main track while its magnet is on: gap-free, starts derived from clip order. */
export function isMagneticTrack(project: Project, trackId: string): boolean {
  return !project.mainMagnetOff && isMainVideoTrack(project, trackId)
}

const isJoined = (c: Clip) => (c.transitionIn?.duration ?? 0) > 0

/** Lays out the main track without the magnet. `before` is the track before the edit (to tell
 *  which clips lost the neighbour their transition blended with). Clips must carry their final
 *  `duration`. Clips never overlap except under a transition: later ones are pushed right. */
export function layoutFreeMainTrack(before: Track | undefined, clips: Clip[]): Clip[] {
  const present = new Set(clips.map((c) => c.id))
  const oldLeft = new Map<string, string>()
  before?.clips.forEach((c, i) => i > 0 && oldLeft.set(c.id, before.clips[i - 1].id))

  // Units: a clip plus the clips joined to it by transitions. A unit moves as one.
  const units: Clip[][] = []
  clips.forEach((c, i) => {
    let joined = isJoined(c) && i > 0
    const left = oldLeft.get(c.id)
    if (joined && left && !present.has(left)) {
      // The old neighbour is gone. Stay joined only if the new one ends in the same place (e.g.
      // two halves merged back into one clip).
      const prev = clips[i - 1]
      const d = Math.min(c.transitionIn!.duration, prev.duration, c.duration)
      joined = Math.abs(prev.start + prev.duration - d - c.start) <= EPS
    }
    if (joined) units[units.length - 1].push(c)
    else units.push([c.transitionIn ? ({ ...c, transitionIn: undefined } as Clip) : c])
  })
  units.sort((a, b) => a[0].start - b[0].start)

  const out: Clip[] = []
  let end = 0
  for (const unit of units) {
    unit.forEach((c, i) => {
      const prev = out[out.length - 1]
      const start = i === 0 ? Math.max(c.start, end) : end - Math.min(c.transitionIn!.duration, prev.duration, c.duration)
      out.push(start === c.start ? c : ({ ...c, start } as Clip))
      end = start + c.duration
    })
  }
  return out
}

/** Adding or lengthening a transition pulls `clipId` left. Pulls the clips that were touching it
 *  along, so no gap opens behind it; clips past an existing gap stay where they are. */
export function closeUpAfter(before: Track, after: Track, clipId: string): Track {
  const from = before.clips.findIndex((c) => c.id === clipId)
  if (from === -1) return after
  const clips = [...after.clips]
  for (let i = from + 1; i < clips.length; i++) {
    const oldPrev = before.clips[i - 1]
    const prev = clips[i - 1]
    const shift = prev.start + prev.duration - (oldPrev.start + oldPrev.duration)
    if (shift >= 0) break
    if (!isJoined(clips[i]) && before.clips[i].start - (oldPrev.start + oldPrev.duration) > EPS) break
    clips[i] = { ...clips[i], start: before.clips[i].start + shift } as Clip
  }
  return { ...after, clips }
}

/** Latest time `clips[index]` can end without running into the next clip it isn't joined to. */
export function endLimit(clips: Clip[], index: number): number {
  const own = clips[index].start + clips[index].duration
  let end = own
  let i = index + 1
  for (; i < clips.length && isJoined(clips[i]); i++) end = clips[i].start + clips[i].duration
  return i < clips.length ? clips[i].start - (end - own) : Infinity
}

/** Whether the clip starts where the one before it ends (or already overlaps it), so the two can
 *  carry a transition. */
export function touchesPrevious(track: Track, clipId: string): boolean {
  const i = track.clips.findIndex((c) => c.id === clipId)
  if (i <= 0) return false
  const prev = track.clips[i - 1]
  return track.clips[i].start <= prev.start + prev.duration + EPS
}
