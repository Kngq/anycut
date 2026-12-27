import type { MediaClip, Project } from '@shared/types'
import { useProjectStore } from './state/projectStore'

/**
 * Applies a pure project edit to the store as one undo step. `fn` returns the same project (or
 * null) for "nothing to do". `record: false` is for the moves of a live drag, whose caller records
 * one step at the end with recordUndoPoint(before). It skips the store's timeline rules (locked
 * tracks, linkage), so `fn` must not change clips on a locked track.
 */
export function editProject(fn: (p: Project) => Project | null, record = true): boolean {
  const s = useProjectStore.getState()
  const before = s.project
  const next = fn(before)
  if (!next || next === before) return false
  useProjectStore.setState({ project: { ...next, updatedAt: Date.now() }, dirty: true })
  if (record) s.recordUndoPoint(before)
  return true
}

export function findMediaClip(project: Project, clipId: string): MediaClip | null {
  for (const t of project.tracks) for (const c of t.clips) if (c.id === clipId) return c.kind === 'media' ? c : null
  return null
}
