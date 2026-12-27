import { v4 as uuid } from 'uuid'
import { beatsOnTimeline } from '@shared/beats'
import * as markers from '@shared/markers'
import type { TimelineMarker } from '@shared/types'
import { editProject, findMediaClip } from './editProject'
import { useProjectStore } from './state/projectStore'
import { pushMediaError, useToastStore } from './state/toastStore'

/** M: add a marker at the playhead, or remove the one that's there. */
export const toggleMarkerAtPlayhead = () => editProject((p) => markers.toggleMarkerAt(p, useProjectStore.getState().playhead, uuid))
export const updateMarker = (id: string, patch: Partial<Pick<TimelineMarker, 'time' | 'label' | 'color'>>, record = true) =>
  editProject((p) => markers.updateMarker(p, id, patch), record)
export const removeMarker = (id: string) => editProject((p) => markers.removeMarker(p, id))
export const clearBeats = () => editProject(markers.clearBeats)

const busy = new Set<string>()

/** "Detect beats": finds the beats in the part of the source the clip plays and marks them on the
 *  ruler, replacing earlier beat markers under the clip. */
export async function detectClipBeats(clipId: string) {
  const toast = useToastStore.getState().push
  const { project } = useProjectStore.getState()
  const clip = findMediaClip(project, clipId)
  const asset = clip && project.assets.find((a) => a.id === clip.assetId)
  if (!clip || !asset || busy.has(clipId)) return
  busy.add(clipId)
  toast('info', 'Detecting beats…', 2500)
  const res = await window.api.detectBeats(asset.path, clip.trimIn, clip.trimOut).catch((err: unknown) => ({ ok: false, error: String(err), beats: undefined, bpm: undefined }))
  busy.delete(clipId)
  if (!res.ok || !res.beats) {
    console.error('[anycut] beat detection failed:', res.error)
    return pushMediaError('Couldn’t detect beats in this clip.')
  }
  // The clip may have moved, been trimmed or been given other media since.
  const now = findMediaClip(useProjectStore.getState().project, clipId)
  if (!now || now.assetId !== clip.assetId) return
  const times = beatsOnTimeline(now, res.beats)
  if (times.length === 0) return toast('info', 'No steady beat found in this clip.')
  editProject((p) => markers.setBeats(p, times, now.start, now.start + now.duration, uuid))
  toast('success', `Marked ${times.length} beats (about ${Math.round(res.bpm ?? 0)} BPM in the original sound).`)
}
