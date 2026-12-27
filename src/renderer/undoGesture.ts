/**
 * One undo step per user gesture for controls that apply every change live (sliders, number
 * boxes). A press of the pointer or of a key starts a gesture; the first change made during it
 * records the undo step, and the rest of the drag (or key repeat) joins that step.
 */
import { useProjectStore } from './state/projectStore'

let gesture = 0
let recorded = -1

if (typeof window !== 'undefined') {
  const next = () => gesture++
  window.addEventListener('pointerdown', next, true)
  window.addEventListener('keydown', (e) => !e.repeat && next(), true)
}

export function applyInGesture(change: () => void) {
  const before = useProjectStore.getState().project
  change()
  if (recorded === gesture) return
  if (useProjectStore.getState().project === before) return
  recorded = gesture
  useProjectStore.getState().recordUndoPoint(before)
}
