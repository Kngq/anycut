import { useProjectStore } from './state/projectStore'

/** Effects → None: removes every effect from a clip, as one undo step. */
export function clearClipEffects(clipId: string) {
  const { project, removeClipEffect } = useProjectStore.getState()
  const effects = project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)?.effects ?? []
  if (effects.length === 0) return
  removeClipEffect(clipId, effects[0].id)
  // Each removal records its own undo step; keep only the first one.
  const { past } = useProjectStore.getState()
  for (const fx of effects.slice(1)) removeClipEffect(clipId, fx.id)
  useProjectStore.setState({ past })
}
