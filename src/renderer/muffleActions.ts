import type { Project } from '@shared/types'
import { findMediaClip } from './editProject'
import { useProjectStore } from './state/projectStore'
import { applyInGesture } from './undoGesture'

export function hasSoundToMuffle(project: Project, clipId: string): boolean {
  const clip = findMediaClip(project, clipId)
  return !!clip && !clip.frozen && !!project.assets.find((a) => a.id === clip.assetId)?.hasAudio
}

/** Muffles clips at `strength` (0..1), or stops muffling them (undefined). One undo step. */
export function muffleClips(clipIds: readonly string[], strength: number | undefined) {
  applyInGesture(() => {
    for (const id of clipIds) useProjectStore.getState().updateMediaClipProps(id, { muffle: strength })
  })
}
