import type { Project, TimelineMarker } from './types'

/** Markers on the timeline ruler (project.markers): pure edits and snapping. Each edit returns the
 *  same project when nothing changes, so no empty undo step is recorded. */

export const MARKER_COLORS = ['#4fd1c5', '#f6c445', '#ff7a59', '#e2559b', '#8f7bff', '#5aa9ff', '#7bd66a']
export const BEAT_COLOR = '#f6c445'

export function markerColor(m: TimelineMarker): string {
  return m.color ?? (m.kind === 'beat' ? BEAT_COLOR : MARKER_COLORS[0])
}

const withMarkers = (project: Project, markers: TimelineMarker[]): Project => ({
  ...project,
  markers: markers.length > 0 ? [...markers].sort((a, b) => a.time - b.time) : undefined
})

/** M: removes the marker(s) on the playhead's frame, or adds one there. */
export function toggleMarkerAt(project: Project, time: number, newId: () => string): Project {
  const markers = project.markers ?? []
  const half = 0.5 / (project.canvas.fps || 30)
  const kept = markers.filter((m) => Math.abs(m.time - time) > half + 1e-6)
  if (kept.length < markers.length) return withMarkers(project, kept)
  return withMarkers(project, [...markers, { id: newId(), time: Math.max(0, time), kind: 'marker' }])
}

export function updateMarker(project: Project, id: string, patch: Partial<Pick<TimelineMarker, 'time' | 'label' | 'color'>>): Project {
  const old = project.markers?.find((m) => m.id === id)
  if (!old) return project
  const next: TimelineMarker = { ...old, ...patch }
  next.time = Math.max(0, next.time)
  if (!next.label?.trim()) delete next.label
  if (!next.color) delete next.color
  if (next.time === old.time && next.label === old.label && next.color === old.color) return project
  return withMarkers(project, project.markers!.map((m) => (m.id === id ? next : m)))
}

export function removeMarker(project: Project, id: string): Project {
  const markers = project.markers ?? []
  return markers.some((m) => m.id === id) ? withMarkers(project, markers.filter((m) => m.id !== id)) : project
}

/** Puts beat markers at `times`, replacing earlier beats in [start, end] (detecting a clip again
 *  doesn't pile them up; another song's beats elsewhere stay). */
export function setBeats(project: Project, times: readonly number[], start: number, end: number, newId: () => string): Project {
  const kept = (project.markers ?? []).filter((m) => m.kind !== 'beat' || m.time < start - 1e-3 || m.time > end + 1e-3)
  return withMarkers(project, [...kept, ...times.map((time): TimelineMarker => ({ id: newId(), time, kind: 'beat' }))])
}

export function clearBeats(project: Project): Project {
  const markers = project.markers ?? []
  return markers.some((m) => m.kind === 'beat') ? withMarkers(project, markers.filter((m) => m.kind !== 'beat')) : project
}

export const markerTimes = (project: Project): number[] => (project.markers ?? []).map((m) => m.time)

/** The nearest of `targets` within `radius` seconds of `time`, or null. */
export function nearestSnap(targets: readonly number[], time: number, radius: number): number | null {
  let best: number | null = null
  let dist = radius
  for (const t of targets) {
    const d = Math.abs(t - time)
    if (d <= dist) {
      dist = d
      best = t
    }
  }
  return best
}
