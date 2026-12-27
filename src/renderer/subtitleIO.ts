import { captionCues, cuesToCaptionLines, decodeSubtitleBytes, formatPlainText, formatSrt, isSubtitleFile, parseSubtitles, type SubtitleFormat } from '@shared/subtitles'
import { useProjectStore } from './state/projectStore'
import { useToastStore } from './state/toastStore'

/**
 * Importing and exporting caption files (.srt / .vtt / .txt). An import goes through
 * setAutoCaptions, like generated captions: it replaces the current captions, keeps their style,
 * and is one undo step.
 */

const toast: ReturnType<typeof useToastStore.getState>['push'] = (...args) => useToastStore.getState().push(...args)
const count = (n: number) => `${n} caption${n === 1 ? '' : 's'}`

/** Puts a caption file's cues on the Captions track. `templateId` styles them if the project has
 *  no captions yet. */
export function importSubtitles(name: string, data: Uint8Array, templateId?: string): void {
  const lines = cuesToCaptionLines(parseSubtitles(decodeSubtitleBytes(data)))
  if (lines.length === 0) return toast('error', `No captions were found in "${name}".`)
  const replaced = captionCount()
  useProjectStore.getState().setAutoCaptions(lines, templateId)
  toast('info', `Imported ${count(lines.length)} from "${name}".${replaced > 0 ? ` They replaced the ${count(replaced)} you had; undo brings those back.` : ''}`)
}

function captionCount(): number {
  return useProjectStore.getState().project.tracks.flatMap((t) => t.clips).filter((c) => c.kind === 'text' && c.caption).length
}

export async function pickAndImportSubtitles(templateId?: string): Promise<void> {
  const file = await window.api.openSubtitleFile()
  if (!file) return
  if ('error' in file) return toast('error', `Couldn't open the caption file: ${file.error}`)
  importSubtitles(file.name, file.data, templateId)
}

/** Imports the caption file in a drop, if there is one. Returns whether there was. Call it during
 *  the event: the dropped files can't be read from it later. */
export function importDroppedSubtitles(dataTransfer: DataTransfer): boolean {
  const files = Array.from(dataTransfer.files).filter((f) => isSubtitleFile(f.name))
  const file = files[0]
  if (!file) return false
  if (files.length > 1) toast('info', `Only "${file.name}" was imported: each caption file replaces the one before.`)
  file.arrayBuffer().then(
    (data) => importSubtitles(file.name, new Uint8Array(data)),
    () => toast('error', `Couldn't read "${file.name}".`)
  )
  return true
}

export async function exportSubtitles(format: SubtitleFormat): Promise<void> {
  const { project } = useProjectStore.getState()
  const cues = captionCues(project)
  if (cues.length === 0) return toast('info', 'There are no captions to export. Generate or import some first.')
  const saved = await window.api.saveSubtitleFile(project.name, format, format === 'srt' ? formatSrt(cues) : formatPlainText(cues))
  if (!saved) return
  if ('error' in saved) return toast('error', `Couldn't save the captions: ${saved.error}`)
  const { path } = saved
  const where = navigator.platform.toLowerCase().includes('mac') ? 'Show in Finder' : 'Show in folder'
  toast('success', `Exported ${count(cues.length)}.`, undefined, { label: where, run: () => void window.api.showInFolder(path) })
}
