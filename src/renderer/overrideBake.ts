/**
 * Runs the bakes behind a clip's source layers (background removal at the bottom, then motion blur
 * and stabilizing in the order they were applied) and swaps the clip's source to the result in one
 * undo step. Changing one layer re-bakes whatever sits on top of it.
 */
import { create } from 'zustand'
import type { SourceOverride } from '@shared/types'
import { overrideForStep, planLayerChange, type BakeStep, type LayerChange } from '@shared/stabilize'
import { useProjectStore } from './state/projectStore'

interface BakeStatus {
  /** The clip being baked, or null. One at a time: bakes use every core. */
  clipId: string | null
  /** Which control started it (it shows the progress and Cancel). */
  owner: SourceOverride['kind'] | null
  progress: number
}
export const useBakeStatus = create<BakeStatus>(() => ({ clipId: null, owner: null, progress: 0 }))

let cancelled = false

export function cancelLayerBake() {
  cancelled = true
  void window.api.cancelMotionBlur()
  void window.api.cancelStabilize()
}

const mediaClip = (id: string) => {
  const c = useProjectStore
    .getState()
    .project.tracks.flatMap((t) => t.clips)
    .find((x) => x.id === id)
  return c?.kind === 'media' ? c : undefined
}

export async function changeLayer(
  clipId: string,
  assetPath: string,
  owner: SourceOverride['kind'],
  change: LayerChange
): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> {
  if (useBakeStatus.getState().clipId) return { ok: false, error: 'Another clip is still being processed.' }
  const start = mediaClip(clipId)
  if (!start) return { ok: false, error: 'The clip is gone.' }
  const plan = planLayerChange(start.sourceOverride, change)
  let override = plan.base
  if (plan.steps.length) {
    cancelled = false
    useBakeStatus.setState({ clipId, owner, progress: 0 })
    let done = 0
    const report = (r: number) => useBakeStatus.setState({ progress: (done + Math.min(1, r)) / plan.steps.length })
    const off = [window.api.onMotionBlurProgress(report), window.api.onStabilizeProgress(report)]
    try {
      for (const step of plan.steps) {
        const res = await bakeStep(step, override?.path ?? assetPath)
        if (cancelled || res.cancelled) return { ok: false, cancelled: true }
        if (!res.ok || !res.outputPath) return { ok: false, error: res.error ?? 'unknown error' }
        override = overrideForStep(step, override, { path: res.outputPath, previewPath: res.previewPath, hasAlpha: !!res.hasAlpha })
        done++
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      off.forEach((f) => f())
      useBakeStatus.setState({ clipId: null, owner: null, progress: 0 })
    }
  }
  // The clip may have been deleted, replaced or undone meanwhile; don't put an old picture on it.
  const now = mediaClip(clipId)
  if (!now) return { ok: false, cancelled: true }
  if (now.assetId !== start.assetId || JSON.stringify(now.sourceOverride) !== JSON.stringify(start.sourceOverride)) {
    return { ok: false, error: 'The clip changed while it was being processed. Try again.' }
  }
  useProjectStore.getState().setClipSourceOverride(clipId, override)
  return { ok: true }
}

function bakeStep(step: BakeStep, path: string) {
  return step.kind === 'motionBlur' ? window.api.motionBlur(path, step.settings) : window.api.stabilize(path, step.level)
}
