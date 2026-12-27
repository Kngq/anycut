import type { Project, Track } from './types'

/**
 * Timeline rows top to bottom, laid out like CapCut: layers that draw on top sit higher.
 * Text and caption tracks first (the last one in the project draws on top, so it is shown
 * highest), then overlay video and effect tracks (same rule), then the main video track, then audio.
 * This only changes how rows are shown. `project.tracks` order still decides compositing
 * (first video track = main track, later tracks of a type draw over earlier ones).
 */
export function displayTracks(project: Pick<Project, 'tracks'>): Track[] {
  const main = project.tracks.find((t) => t.type === 'video')
  const layers = project.tracks.filter((t) => (t.type === 'video' || t.type === 'effect') && t !== main)
  const text = project.tracks.filter((t) => t.type === 'text')
  const audio = project.tracks.filter((t) => t.type === 'audio')
  return [...text.reverse(), ...layers.reverse(), ...(main ? [main] : []), ...audio]
}
