import fs from 'node:fs/promises'
import path from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import { SUBTITLE_EXTENSIONS, type SubtitleFormat } from '@shared/subtitles'

/** Open and save dialogs for caption files. The renderer decodes, parses and formats them
 *  (shared/subtitles.ts); this only moves bytes. */

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

export async function openSubtitleFile(win: BrowserWindow): Promise<{ name: string; data: Uint8Array } | { error: string } | null> {
  const picked = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Caption files', extensions: SUBTITLE_EXTENSIONS }]
  })
  const file = picked.filePaths[0]
  if (picked.canceled || !file) return null
  try {
    return { name: path.basename(file), data: await fs.readFile(file) }
  } catch (err) {
    return { error: reason(err) }
  }
}

export async function saveSubtitleFile(win: BrowserWindow, defaultName: string, format: SubtitleFormat, content: string): Promise<{ path: string } | { error: string } | null> {
  const picked = await dialog.showSaveDialog(win, {
    defaultPath: `${defaultName}.${format}`,
    filters: [format === 'srt' ? { name: 'SubRip captions', extensions: ['srt'] } : { name: 'Plain text', extensions: ['txt'] }]
  })
  if (picked.canceled || !picked.filePath) return null
  try {
    await fs.writeFile(picked.filePath, content, 'utf8')
    return { path: picked.filePath }
  } catch (err) {
    return { error: reason(err) }
  }
}
