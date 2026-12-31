import { create } from 'zustand'
import type { ExportProgress } from '@shared/ipc'
import type { ExportSettings, Project } from '@shared/types'
import { isAudioOnly } from '@shared/exportSettings'
import { bakeTextOverlay } from './textOverlay'

/** One export at a time; the title bar shows its progress whoever started it. */
interface ExportStatus {
  running: boolean
  progress: ExportProgress | null
  /** What's being exported ("Export", "Exporting selected clips", "Creating compound clip"). */
  label: string
  cancelling: boolean
}

export const useExportStatus = create<ExportStatus>(() => ({ running: false, progress: null, label: '', cancelling: false }))

/** Stops the running export, whichever stage it's in; runExport then resolves with `cancelled`. */
export function cancelRunningExport() {
  if (!useExportStatus.getState().running) return
  useExportStatus.setState({ cancelling: true })
  void window.api.cancelExport()
}

let listening = false
let textShare = 0.3
function ensureProgressListener() {
  if (listening) return
  listening = true
  window.api.onExportProgress((p) => {
    if (!useExportStatus.getState().running) return
    if (useExportStatus.getState().cancelling) return
    // Baking text takes the first 30 % when there is any; ffmpeg reports 0..1 for the encode.
    useExportStatus.setState({ progress: { ratio: textShare + p.ratio * (1 - textShare), message: p.message } })
  })
}

/**
 * Renders `project` (optionally only [range.start, range.end)) to `outputPath`: text is baked
 * by the preview's renderer first, then ffmpeg encodes. Resolves with the result; never throws.
 * `settings` are the export dialog's choices; without them it's an MP4 like the project.
 */
export async function runExport(
  project: Project,
  outputPath: string,
  label: string,
  range?: { start: number; end: number },
  settings?: ExportSettings
): Promise<{ ok: boolean; outputPath?: string; error?: string; cancelled?: boolean }> {
  if (useExportStatus.getState().running) return { ok: false, error: 'Another export is already running.' }
  ensureProgressListener()
  useExportStatus.setState({ running: true, cancelling: false, label, progress: { ratio: 0, message: 'Starting…' } })
  const isCancelled = () => useExportStatus.getState().cancelling
  textShare = 0.3
  try {
    let overlayId: string | null = null
    try {
      // A sound-only file has no picture to draw text on.
      if (!settings || !isAudioOnly(settings)) overlayId = await bakeTextOverlay(project, (r) => useExportStatus.setState({ progress: { ratio: r * 0.3, message: `Rendering text… ${Math.round(r * 100)}%` } }), isCancelled)
    } catch (err) {
      if (isCancelled()) return { ok: false, cancelled: true }
      return { ok: false, error: `rendering text failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (isCancelled()) {
      if (overlayId) void window.api.overlayDiscard(overlayId)
      return { ok: false, cancelled: true }
    }
    if (!overlayId) textShare = 0
    const result = await window.api.exportProject(project, outputPath, overlayId ?? undefined, range, settings)
    return result.ok ? { ok: true, outputPath: result.outputPath ?? outputPath } : { ok: false, error: result.error, cancelled: result.cancelled }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    useExportStatus.setState({ running: false, cancelling: false, progress: null, label: '' })
  }
}
