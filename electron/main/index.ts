import { app, BrowserWindow, dialog, ipcMain, protocol, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import { fileURLToPath } from 'node:url'
import { probeMedia } from './probe'
import { ensurePreviewProxy } from './proxy'
import { ensureVideoCover } from './thumbnails'
import { ensureWaveform } from './waveform'
import { cancelCaptions, captionStatus, stopCaptionWorker, transcribeSources } from './captions'
import type { CaptionSource } from '@shared/captions'
import { openSubtitleFile, saveSubtitleFile } from './subtitleFiles'
import type { SubtitleFormat } from '@shared/subtitles'
import { backgroundStatus, downloadBackgroundModel, popCutout, removeBackground } from './background'
import { cancelSubject, cutOutSubject, downloadSubjectModel, endSubjectPick, pickSubject, subjectStatus } from './subject'
import type { SubjectClick } from '@shared/subject'
import { cancelMotionBlur, motionBlur } from './motionBlur'
import { cancelStabilize, stabilize, stabilizeSupport } from './stabilize'
import { cancelTracking, trackRegion, type TrackRequest } from './tracking'
import type { ExportSettings, MediaAsset, MotionBlurSettings, StabilizeLevel, SubjectCutout } from '@shared/types'
import type { MattingModelId } from '@shared/ipc'
import { cacheRoot, cacheUsage, cleanCache, protectedSourcesFor } from './cache'
import { autoRelink, findMissing } from './relink'
import { abortExportOnQuit, cancelExport, exportProject, exportTarget, extractAudio } from './export'
import { cancelCleanAudio, cleanAudio } from './audioCleanup'
import { detectBeatsInFile } from './beats'
import { installMicPermission, microphoneAccess, saveVoiceover } from './voiceover'
import { installMenu } from './menu'
import type { CleanupSettings } from '@shared/audioCleanup'
import { overlayBegin, overlayBlank, overlayDiscard, overlayFrame, overlayPattern } from './textOverlay'
import { handleMediaRequest } from './mediaProtocol'
import { FILE_EXTENSION, type Project } from '@shared/types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// anycut was called freecut: move the old data folder (media cache, settings, recent projects)
// over to the new app name on first launch. Runs before anything touches userData.
{
  const oldDir = path.join(app.getPath('appData'), 'freecut-editor')
  const newDir = app.getPath('userData')
  if (newDir !== oldDir && fsSync.existsSync(oldDir) && !fsSync.existsSync(newDir)) {
    try {
      fsSync.renameSync(oldDir, newDir)
    } catch (err) {
      console.warn('[anycut] could not migrate the freecut data folder', err)
    }
  }
}

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

/**
 * The renderer loads from http://localhost:5173 in dev, so <video>/<audio> elements can't
 * load file:// sources directly — Chromium's media URL safety check rejects the cross-scheme
 * load. Serving local media through this privileged custom scheme instead (handled by
 * handleMediaRequest, which reads the file with Node fs directly — see that file for why not
 * net.fetch) works from both the dev server origin and the packaged file:// origin.
 */
const MEDIA_SCHEME = 'anycut-media'

protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
])

let win: BrowserWindow | null = null
let menu: ReturnType<typeof installMenu> | null = null

// In development the window must never steal focus from whatever the developer (or an agent's
// user) is working in: it is created hidden and shown inactive. Packaged builds behave normally.
// ANYCUT_SHOW_INACTIVE=1 gives a packaged build the same treatment, for agents smoke-testing a
// release build while the user keeps working.
const IS_DEV = !app.isPackaged || process.env.ANYCUT_SHOW_INACTIVE === '1'

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    // The app draws its own title bar there (components/TitleBar.tsx). Elsewhere the system's stays,
    // because the menus live in it.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 14, y: 13 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  win.on('closed', () => {
    win = null
    menu?.windowClosed()
  })

  // A file dropped outside a drop zone would otherwise replace the editor with that file.
  win.webContents.on('will-navigate', (e) => e.preventDefault())

  win.once('ready-to-show', () => {
    if (IS_DEV) win?.showInactive()
    else win?.show()
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(__dirname, '../../dist/index.html'))
  }
}

app.whenReady().then(() => {
  protocol.handle(MEDIA_SCHEME, handleMediaRequest)
  installMicPermission({ devServerUrl: VITE_DEV_SERVER_URL, indexFile: path.join(__dirname, '../../dist/index.html') })
  menu = installMenu(() => win, createWindow)
  createWindow()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

const VIDEO_FILTERS = [
  { name: 'Media', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'mp3', 'wav', 'aac', 'm4a', 'png', 'jpg', 'jpeg', 'webp', 'gif'] }
]

ipcMain.handle('media:openDialog', async () => {
  if (!win) return []
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: VIDEO_FILTERS
  })
  return result.canceled ? [] : result.filePaths
})

/** Adjust → LUT → Import: .cube / .3dl colour lookup tables. */
ipcMain.handle('lut:openDialog', async () => {
  if (!win) return []
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'LUT', extensions: ['cube', '3dl'] }]
  })
  return result.canceled ? [] : result.filePaths
})

/** Reveals a media file in Finder ("Open file location"). */
ipcMain.handle('media:showInFolder', async (_e, filePath: string) => {
  shell.showItemInFolder(filePath)
})

/** A fresh path for a rendered compound clip. These are user media (the timeline points at them),
 *  so they live beside the app's data, not in the auto-cleaned cache. */
ipcMain.handle('media:compoundPath', async () => {
  const dir = path.join(app.getPath('userData'), 'Compound clips')
  await fs.mkdir(dir, { recursive: true })
  return path.join(dir, `compound-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`)
})

/** "Create compound clip" on a text: the text rendered to a transparent PNG (by the renderer),
 *  saved beside the other compound clips. */
ipcMain.handle('media:saveCompoundImage', async (_e, data: Uint8Array) => {
  const dir = path.join(app.getPath('userData'), 'Compound clips')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `text-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
  await fs.writeFile(file, Buffer.from(data))
  return file
})

/** "Extract audio": the file's audio track as a standalone .m4a, for the media bin. */
ipcMain.handle('media:extractAudio', async (_e, filePath: string) => extractAudio(filePath))

ipcMain.handle('media:probe', async (_e, filePath: string) => {
  return probeMedia(filePath)
})

ipcMain.handle('media:ensureProxy', async (_e, filePath: string, videoCodec?: string, audioCodec?: string) => {
  return ensurePreviewProxy(filePath, videoCodec, audioCodec)
})

ipcMain.handle('media:thumbnails', async (_e, filePath: string, duration?: number) => {
  return ensureVideoCover(filePath, duration)
})

ipcMain.handle('media:waveform', async (_e, filePath: string) => {
  return ensureWaveform(filePath)
})

ipcMain.handle('cache:usage', async () => {
  return cacheUsage()
})

/** Age-based cleanup (CapCut-style `cacheDate`): drop entries unused for `maxAgeDays`, keeping
 *  anything built from media in the currently open project or in `recentProjectPaths`.
 *  `maxAgeDays = 0` is "Clear cache" (still protected). */
ipcMain.handle('cache:clean', async (_e, maxAgeDays: number, recentProjectPaths: string[], openAssetPaths: string[]) => {
  const fromRecents = await protectedSourcesFor(recentProjectPaths ?? [])
  return cleanCache(maxAgeDays, [...fromRecents, ...(openAssetPaths ?? [])])
})

ipcMain.handle('cache:reveal', async () => {
  await fs.mkdir(cacheRoot(), { recursive: true })
  await shell.openPath(cacheRoot())
  return true
})

ipcMain.handle('caption:status', async () => {
  return captionStatus()
})

ipcMain.handle('caption:transcribe', async (e, sources: CaptionSource[], language: string, model: string) => {
  return transcribeSources(sources, language, model, (p) => {
    if (!e.sender.isDestroyed()) e.sender.send('caption:progress', p)
  })
})

ipcMain.handle('subtitles:open', async () => (win ? openSubtitleFile(win) : null))
ipcMain.handle('subtitles:save', async (_e, defaultName: string, format: SubtitleFormat, content: string) => (win ? saveSubtitleFile(win, defaultName, format, content) : null))

ipcMain.handle('caption:cancel', async () => {
  cancelCaptions()
})

// Text motion tracking (tracking.ts): Vision on macOS, template matching elsewhere.
ipcMain.handle('tracking:run', async (e, req: TrackRequest) => {
  return trackRegion(req, (ratio) => {
    if (!e.sender.isDestroyed()) e.sender.send('tracking:progress', ratio)
  })
})

ipcMain.handle('tracking:cancel', async () => {
  cancelTracking()
})

app.on('will-quit', () => stopCaptionWorker())
app.on('will-quit', abortExportOnQuit)

ipcMain.handle('background:status', async () => {
  return backgroundStatus()
})

ipcMain.handle('background:download', async (_e, model: MattingModelId) => {
  return downloadBackgroundModel(model, (ratio) => win?.webContents.send('background:progress', ratio))
})

ipcMain.handle('background:popCutout', async (_e, filePath: string, time: number, color?: MediaAsset['color']) => popCutout(filePath, time, color))

ipcMain.handle('background:remove', async (_e, filePath: string, model: MattingModelId) => {
  return removeBackground(filePath, model, (ratio) => win?.webContents.send('background:progress', ratio))
})

// Click a subject to keep or remove it (subject.ts).
const subjectProgress = (e: Electron.IpcMainInvokeEvent) => (ratio: number) => {
  if (!e.sender.isDestroyed()) e.sender.send('subject:progress', ratio)
}
ipcMain.handle('subject:status', async () => subjectStatus())
ipcMain.handle('subject:download', async (e) => downloadSubjectModel(subjectProgress(e)))
ipcMain.handle('subject:pick', async (_e, filePath: string, time: number, clicks: SubjectClick[]) => pickSubject(filePath, time, clicks))
ipcMain.handle('subject:endPick', async () => endSubjectPick())
ipcMain.handle('subject:cutOut', async (e, filePath: string, cutout: SubjectCutout) => cutOutSubject(filePath, cutout, subjectProgress(e)))
ipcMain.handle('subject:cancel', async () => cancelSubject())
app.on('will-quit', () => {
  endSubjectPick()
  cancelSubject()
})

ipcMain.handle('motionBlur:run', async (_e, filePath: string, settings: MotionBlurSettings) => {
  return motionBlur(filePath, settings, (ratio) => win?.webContents.send('motionBlur:progress', ratio))
})

ipcMain.handle('motionBlur:cancel', async () => {
  cancelMotionBlur()
})

// Sound clean-up bakes (audioCleanup.ts), beat detection (beats.ts) and voiceovers (voiceover.ts).
ipcMain.handle('audio:clean', async (e, jobId: string, filePath: string, settings: CleanupSettings) => {
  return cleanAudio(jobId, filePath, settings, (ratio) => {
    if (!e.sender.isDestroyed()) e.sender.send('audio:cleanProgress', jobId, ratio)
  })
})
ipcMain.handle('audio:cancelClean', async (_e, jobId: string) => cancelCleanAudio(jobId))
ipcMain.handle('audio:beats', async (_e, filePath: string, start: number, end: number) => detectBeatsInFile(filePath, start, end))
ipcMain.handle('voiceover:access', async () => microphoneAccess())
ipcMain.handle('voiceover:save', async (_e, data: Uint8Array) => saveVoiceover(data))

ipcMain.handle('stabilize:support', async () => stabilizeSupport())
ipcMain.handle('stabilize:run', async (e, filePath: string, level: StabilizeLevel) => {
  return stabilize(filePath, level, (ratio) => {
    if (!e.sender.isDestroyed()) e.sender.send('stabilize:progress', ratio)
  })
})
ipcMain.handle('stabilize:cancel', async () => cancelStabilize())

ipcMain.handle('project:saveDialog', async (_e, defaultName: string) => {
  if (!win) return null
  const result = await dialog.showSaveDialog(win, {
    defaultPath: defaultName.endsWith(FILE_EXTENSION) ? defaultName : `${defaultName}${FILE_EXTENSION}`,
    filters: [{ name: 'anycut project', extensions: ['fcproj'] }]
  })
  return result.canceled || !result.filePath ? null : result.filePath
})

/** Reads a project, falling back to the `.bak` written by the previous save if the main file is
 *  missing or corrupt. `recoveredFromBackup` lets the UI tell the user. */
async function readProjectFile(filePath: string): Promise<{ path: string; project: Project; recoveredFromBackup?: boolean; lockedBy?: number } | null> {
  const parse = async (p: string) => JSON.parse(await fs.readFile(p, 'utf-8')) as Project
  let project: Project | null = null
  let recoveredFromBackup = false
  try {
    project = await parse(filePath)
  } catch {
    try {
      project = await parse(`${filePath}.bak`)
      recoveredFromBackup = true
    } catch {
      return null
    }
  }
  const lockedBy = await acquireProjectLock(filePath)
  return { path: filePath, project, recoveredFromBackup: recoveredFromBackup || undefined, lockedBy }
}

/* ── Project lock (CapCut's `.locked`) ─────────────────────────────────────────────
   `<project>.lock` holds the PID of the anycut process that has the project open. Opening a
   project that's locked by a DIFFERENT live process reports that PID so the UI can warn (two
   windows saving the same file would clobber each other). Advisory, never blocking: a lock left by
   a crashed process has a dead PID and is silently taken over. */
let heldLock: string | null = null

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Takes the lock for `projectPath`; returns the other live PID if someone else holds it. */
async function acquireProjectLock(projectPath: string): Promise<number | undefined> {
  const lockPath = `${projectPath}.lock`
  let otherPid: number | undefined
  try {
    const pid = Number((await fs.readFile(lockPath, 'utf-8')).trim())
    if (pid && pid !== process.pid && pidAlive(pid)) otherPid = pid
  } catch {
    // no lock file
  }
  await releaseProjectLock()
  if (otherPid === undefined) {
    await fs.writeFile(lockPath, String(process.pid), 'utf-8').catch(() => {})
    heldLock = lockPath
  }
  return otherPid
}

async function releaseProjectLock() {
  if (!heldLock) return
  const lock = heldLock
  heldLock = null
  try {
    if (Number((await fs.readFile(lock, 'utf-8')).trim()) === process.pid) await fs.unlink(lock)
  } catch {
    // already gone
  }
}

app.on('before-quit', () => {
  // Synchronous best-effort so the lock is gone even though the process is exiting.
  if (!heldLock) return
  try {
    if (Number(fsSync.readFileSync(heldLock, 'utf-8').trim()) === process.pid) fsSync.unlinkSync(heldLock)
  } catch {
    // ignore
  }
})

/** Which of these asset paths are missing on disk (moved/renamed/unplugged). */
ipcMain.handle('media:findMissing', async (_e, paths: string[]) => {
  return findMissing(paths ?? [])
})

/** Opens a file picker for one missing asset (pre-filtered to the same extension), then looks for
 *  the project's other missing files in the folder the user picked. Returns oldPath → newPath. */
ipcMain.handle('media:locate', async (_e, missingPath: string, otherMissing: string[]) => {
  if (!win) return null
  const ext = path.extname(missingPath).slice(1)
  const result = await dialog.showOpenDialog(win, {
    title: `Locate "${path.basename(missingPath)}"`,
    defaultPath: path.dirname(missingPath),
    properties: ['openFile'],
    filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: 'All files', extensions: ['*'] }] : undefined
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const picked = result.filePaths[0]
  const siblings = await autoRelink(
    (otherMissing ?? []).filter((p) => p !== missingPath),
    path.dirname(picked)
  )
  return { [missingPath]: picked, ...siblings } as Record<string, string>
})

/** The renderer saved under a new path (Save As / first save): move the lock to it. */
ipcMain.handle('project:lock', async (_e, filePath: string | null) => {
  if (!filePath) {
    await releaseProjectLock()
    return undefined
  }
  return acquireProjectLock(filePath)
})

ipcMain.handle('project:openDialog', async () => {
  if (!win) return null
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'anycut project', extensions: ['fcproj'] }]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return readProjectFile(result.filePaths[0])
})

ipcMain.handle('project:open', async (_e, filePath: string) => {
  return readProjectFile(filePath)
})

ipcMain.handle('project:write', async (_e, filePath: string, project: Project) => {
  // Atomic save, CapCut-style: write a sibling tmp file then rename over the target (never a
  // half-written project after a crash or full disk), keeping the previous version as `.bak`.
  const data = JSON.stringify(project, null, 2)
  const tmp = `${filePath}.tmp`
  await fs.writeFile(tmp, data, 'utf-8')
  const existed = await fs.access(filePath).then(
    () => true,
    () => false
  )
  if (existed) await fs.copyFile(filePath, `${filePath}.bak`).catch(() => {})
  await fs.rename(tmp, filePath)
  return true
})

ipcMain.handle('export:dialog', async (_e, defaultName: string) => {
  if (!win) return null
  const result = await dialog.showSaveDialog(win, {
    defaultPath: defaultName.endsWith('.mp4') ? defaultName : `${defaultName}.mp4`,
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }]
  })
  return result.canceled || !result.filePath ? null : result.filePath
})

// Export dialog: folder choice, name check and Cancel.
ipcMain.handle('export:defaultFolder', async () => {
  for (const name of ['videos', 'documents', 'home'] as const) {
    const dir = app.getPath(name)
    if (fsSync.existsSync(dir)) return dir
  }
  return app.getPath('home')
})
ipcMain.handle('export:chooseFolder', async (_e, current: string) => {
  if (!win) return null
  const result = await dialog.showOpenDialog(win, { defaultPath: current || undefined, buttonLabel: 'Choose', properties: ['openDirectory', 'createDirectory'] })
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
})
ipcMain.handle('export:target', async (_e, folder: string, name: string, ext: string) => exportTarget(folder, name, ext))
ipcMain.handle('export:cancel', async () => cancelExport())

ipcMain.handle('export:run', async (_e, project: Project, outputPath: string, overlayId?: string, range?: { start: number; end: number }, settings?: ExportSettings) => {
  const pattern = overlayId ? overlayPattern(overlayId) : null
  try {
    return await exportProject(
      project,
      outputPath,
      (progress) => {
        win?.webContents.send('export:progress', progress)
      },
      pattern ? { pattern, fps: project.canvas.fps } : undefined,
      range,
      settings
    )
  } finally {
    if (overlayId) void overlayDiscard(overlayId)
  }
})

// Text overlay bake (renderer draws captions/text frames; see textOverlay.ts).
ipcMain.handle('overlay:begin', async () => overlayBegin())
ipcMain.handle('overlay:blank', async (_e, id: string, data: Uint8Array) => overlayBlank(id, data))
ipcMain.handle('overlay:frame', async (_e, id: string, index: number, data: Uint8Array | 'blank' | 'same') => overlayFrame(id, index, data))
ipcMain.handle('overlay:discard', async (_e, id: string) => overlayDiscard(id))
