import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { app } from 'electron'
import { ffmpegPath } from './binaries'
import { buildFfmpegPlan, planToFfmpegArgs } from '@shared/ffmpegGraph'
import { projectDuration, type ExportSettings, type Project } from '@shared/types'
import { cleanFileName, isAudioOnly, normalizeExportSettings } from '@shared/exportSettings'
import { moveTrackProbeArgs } from '@shared/moveTrack'
import { sourceOverrideFiles } from '@shared/motionBlur'
import type { ExportProgress, ExportResult, ExportTarget } from '@shared/ipc'
import { popShapesFor } from './background'
import type { TextOverlayInput } from '@shared/ffmpegGraph'
import { parseLutFile, type ParsedLut } from '@shared/adjust'
import { withoutMissingCleanup } from '@shared/audioCleanup'

/** Parses every Adjust → LUT file the project uses. A missing or unreadable file is left out
 *  (the clip exports without that LUT, as the preview shows it). */
function loadUserLuts(project: Project): Record<string, ParsedLut> {
  const out: Record<string, ParsedLut> = {}
  for (const track of project.tracks)
    for (const clip of track.clips) {
      const p = clip.kind === 'media' ? clip.adjust?.lut?.path : undefined
      if (!p || out[p]) continue
      try {
        out[p] = parseLutFile(p, readFileSync(p, 'utf8'))
      } catch (err) {
        console.warn('[export] skipping LUT', p, err)
      }
    }
  return out
}

interface ExportJob {
  cancelled: boolean
  proc?: ChildProcess
  partial?: string
}
/** The running export, so Cancel can stop it. */
let current: ExportJob | null = null

export function cancelExport(): void {
  if (!current) return
  current.cancelled = true
  current.proc?.kill('SIGKILL')
}

/** Quitting mid-export: stop ffmpeg and don't leave half a file behind. */
export function abortExportOnQuit(): void {
  const partial = current?.partial
  cancelExport()
  if (partial) {
    try {
      rmSync(partial, { force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  }
}

/** Where an export with this name would go: a safe file name in `folder`, and whether it's taken. */
export async function exportTarget(folder: string, name: string, ext: string): Promise<ExportTarget> {
  const file = path.join(folder, `${cleanFileName(name)}.${ext}`)
  return { path: file, exists: await fs.access(file).then(() => true, () => false) }
}

/** Is `file` one of the project's own media files? Exporting there would destroy the original. */
async function isProjectMedia(project: Project, file: string): Promise<boolean> {
  const target = await fs.stat(file).catch(() => null)
  if (!target) return false
  const sources = new Set<string>(project.assets.map((a) => a.path))
  for (const t of project.tracks) for (const c of t.clips) if (c.kind === 'media') for (const f of sourceOverrideFiles(c.sourceOverride)) sources.add(f)
  for (const s of sources) {
    if (path.resolve(s) === path.resolve(file)) return true
    const st = await fs.stat(s).catch(() => null)
    if (st && st.ino !== 0 && st.ino === target.ino && st.dev === target.dev) return true
  }
  return false
}

/**
 * Renders the project with ffmpeg. The file is written beside its destination under a temporary
 * name and only takes the real name when it's complete, so a failed or cancelled export leaves
 * nothing behind and an older file with the same name survives it.
 */
export async function exportProject(
  project: Project,
  outputPath: string,
  onProgress: (p: ExportProgress) => void,
  textOverlay?: TextOverlayInput,
  range?: { start: number; end: number },
  settings?: ExportSettings
): Promise<ExportResult> {
  if (current) return { ok: false, error: 'Another export is already running.' }
  const job: ExportJob = { cancelled: false }
  current = job
  const partial = path.join(path.dirname(outputPath), `.anycut-export-${process.pid}-${Date.now()}${path.extname(outputPath)}`)
  job.partial = partial
  try {
    if (await isProjectMedia(project, outputPath)) {
      return { ok: false, error: 'That file is used in this project. Choose another name or folder so the original isn’t overwritten.' }
    }
    const popShapes = await popShapesFor(project)
    const res = await render(job, project, partial, onProgress, popShapes, textOverlay, range, settings ? normalizeExportSettings(settings) : undefined)
    if (job.cancelled) return { ok: false, cancelled: true, error: 'Export canceled' }
    if (!res.ok) return res
    await fs.rename(partial, outputPath)
    onProgress({ ratio: 1, message: 'Done' })
    return { ok: true, outputPath }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    await fs.rm(partial, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    current = null
  }
}

/** The small gray frames each Move Track finds its boxes in (shared/moveTrack.ts), from a first run
 *  over the picture beneath them. Undefined when the project has none. */
async function moveTrackFrames(job: ExportJob, project: Project, opts: NonNullable<Parameters<typeof buildFfmpegPlan>[1]>): Promise<Uint8Array[] | undefined> {
  if (!ffmpegPath || !project.tracks.some((t) => t.clips.some((c) => c.effects?.some((e) => e.type === 'moveTrack')))) return undefined
  const plan = buildFfmpegPlan(project, { ...opts, moveTracks: 'probe' })
  const probe = plan.moveTrackProbe
  if (!probe) return undefined
  writePlanFiles(plan.files)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anycut-movetrack-'))
  try {
    const files = probe.probes.map((_, i) => path.join(dir, `${i}.gray`))
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath as string, ['-v', 'error', ...moveTrackProbeArgs(probe, files)], { stdio: ['ignore', 'ignore', 'pipe'] })
      job.proc = proc
      let stderr = ''
      proc.stderr.on('data', (c: Buffer) => (stderr = (stderr + c.toString()).slice(-4000)))
      proc.on('error', reject)
      proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`finding movement failed (code ${code})\n${stderr}`))))
    })
    return await Promise.all(files.map((f) => fs.readFile(f)))
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function writePlanFiles(files: ReturnType<typeof buildFfmpegPlan>['files']) {
  for (const f of files ?? []) {
    mkdirSync(path.dirname(f.path), { recursive: true })
    writeFileSync(f.path, f.content)
  }
}

async function render(
  job: ExportJob,
  project: Project,
  outputPath: string,
  onProgress: (p: ExportProgress) => void,
  popShapes: Record<string, string>,
  textOverlay?: TextOverlayInput,
  range?: { start: number; end: number },
  settings?: ExportSettings
): Promise<ExportResult> {
  const totalDuration = Math.max(range ? range.end - range.start : projectDuration(project), 0.1)

  let args: string[]
  try {
    const ready = withoutMissingCleanup(project, existsSync)
    const opts = {
      textOverlay,
      userLuts: loadUserLuts(project),
      popShapes,
      lutDir: path.join(app.getPath('userData'), 'Cache', 'luts'),
      // Effect sprites ship unpacked next to the app (ffmpeg can't read inside app.asar).
      effectAssetDir: app.isPackaged ? path.join(process.resourcesPath, 'effects') : path.join(app.getAppPath(), 'resources', 'effects')
    }
    let moveTracks: Uint8Array[] | undefined
    if (!settings || !isAudioOnly(settings)) {
      onProgress({ ratio: 0, message: 'Preparing…' })
      moveTracks = await moveTrackFrames(job, ready, opts)
    }
    if (job.cancelled) return { ok: false, cancelled: true }
    const plan = buildFfmpegPlan(ready, { ...opts, moveTracks })
    writePlanFiles(plan.files)
    args = planToFfmpegArgs(plan, outputPath, range, settings)
  } catch (err) {
    return Promise.resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }

  if (!ffmpegPath) {
    return Promise.resolve({ ok: false, error: 'ffmpeg binary not found (ffmpeg-static did not resolve a path)' })
  }
  const resolvedFfmpegPath: string = ffmpegPath

  if (job.cancelled) return Promise.resolve({ ok: false, cancelled: true })

  return new Promise((resolve) => {
    onProgress({ ratio: 0, message: 'Starting ffmpeg…' })
    const proc = spawn(resolvedFfmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    job.proc = proc
    let stderr = ''

    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderr += text
      const match = text.match(/time=(\d+):(\d+):(\d+\.\d+)/)
      if (match) {
        const [, h, m, s] = match
        const seconds = Number(h) * 3600 + Number(m) * 60 + Number(s)
        const ratio = Math.min(seconds / totalDuration, 0.99)
        onProgress({ ratio, message: `Encoding… ${Math.round(ratio * 100)}%` })
      }
    })

    proc.on('error', (err) => {
      resolve({ ok: false, error: err.message })
    })

    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ ok: true, outputPath })
      } else if (/Unknown encoder/.test(stderr)) {
        resolve({ ok: false, error: 'This copy of ffmpeg can’t write that format. Choose another format or codec.' })
      } else {
        const tail = stderr.split('\n').slice(-20).join('\n')
        resolve({ ok: false, error: `ffmpeg exited with code ${code}\n${tail}` })
      }
    })
  })
}

/**
 * "Extract audio": copies a file's audio into `<userData>/Extracted audio/<name> (audio).m4a`
 * (AAC; stream-copied when it already is AAC, so it's instant and lossless). Returns the path.
 */
export async function extractAudio(inputPath: string): Promise<{ ok: boolean; outputPath?: string; error?: string }> {
  if (!ffmpegPath) return { ok: false, error: 'ffmpeg not available' }
  const dir = path.join(app.getPath('userData'), 'Extracted audio')
  await fs.mkdir(dir, { recursive: true })
  const base = path.basename(inputPath, path.extname(inputPath))
  let out = path.join(dir, `${base} (audio).m4a`)
  for (let i = 2; await fs.access(out).then(() => true, () => false); i++) out = path.join(dir, `${base} (audio ${i}).m4a`)
  const run = (codecArgs: string[]) =>
    new Promise<boolean>((resolve) => {
      const proc = spawn(ffmpegPath as string, ['-y', '-v', 'error', '-i', inputPath, '-vn', '-map', '0:a:0', ...codecArgs, out])
      proc.on('error', () => resolve(false))
      proc.on('close', (code) => resolve(code === 0))
    })
  if ((await run(['-c:a', 'copy'])) || (await run(['-c:a', 'aac', '-b:a', '256k']))) return { ok: true, outputPath: out }
  await fs.unlink(out).catch(() => {})
  return { ok: false, error: "the file has no audio track ffmpeg can read" }
}
