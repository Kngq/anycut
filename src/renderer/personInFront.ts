/** The "Keep person in front" button of effects: cuts the person out of the clip and lays them over
 *  the effect (shared/personInFront.ts). One undo step. */
import { create } from 'zustand'
import type { ClipEffectType, SourceOverride } from '@shared/types'
import { hasPersonInFront, personSource } from '@shared/personInFront'
import { overrideForStep, planLayerChange } from '@shared/stabilize'
import { useProjectStore } from './state/projectStore'
import { pushMediaError, useToastStore } from './state/toastStore'

/** The effect whose person is being cut out, or null. */
export const usePersonBusy = create<{ clipId: string | null; progress: number }>(() => ({ clipId: null, progress: 0 }))

export async function keepPersonInFront(clipId: string, effect: ClipEffectType) {
  if (usePersonBusy.getState().clipId) return
  const { project, playhead } = useProjectStore.getState()
  const source = personSource(project, clipId, playhead)
  const asset = project.assets.find((a) => a.id === source?.assetId)
  if (!source || !asset) return useToastStore.getState().push('info', 'There is no video under this effect.')
  if (hasPersonInFront(project, clipId, source)) return
  usePersonBusy.setState({ clipId, progress: 0 })
  // Stabilizing and motion blur are baked again over the cutout, so the copy moves like the clip.
  const off = window.api.onBackgroundProgress((progress) => usePersonBusy.setState({ progress }))
  try {
    const res = await window.api.removeBackground(asset.path, 'person')
    if (!res.ok || !res.outputPath) return pushMediaError(`Couldn't cut out the person: ${res.error ?? 'unknown error'}`)
    const background: SourceOverride = { path: res.outputPath, previewPath: res.previewPath, kind: 'backgroundRemoved', hasAlpha: true }
    const plan = planLayerChange(source.sourceOverride, { background })
    let cutout = plan.base ?? background
    for (const step of plan.steps) {
      const baked = step.kind === 'motionBlur' ? await window.api.motionBlur(cutout.path, step.settings) : await window.api.stabilize(cutout.path, step.level)
      if (!baked.ok || !baked.outputPath) return pushMediaError(`Couldn't cut out the person: ${baked.error ?? 'unknown error'}`)
      cutout = overrideForStep(step, cutout, { path: baked.outputPath, previewPath: baked.previewPath, hasAlpha: !!baked.hasAlpha })
    }
    useProjectStore.getState().addPersonInFront(clipId, source.id, cutout, effect)
  } finally {
    off()
    usePersonBusy.setState({ clipId: null, progress: 0 })
  }
}
