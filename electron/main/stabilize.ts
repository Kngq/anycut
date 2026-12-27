import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ffmpegPath } from './binaries'
import { runFfmpeg, sourceInfo } from './motionBlur'
import { cacheKey, dedupe, entryPath, fileExists, stampSource, touchEntry, writeMeta } from './cache'
import type { MotionBlurResult, StabilizeEngine } from '@shared/ipc'
import type { StabilizeLevel } from '@shared/types'
import { colorConversionFilters, REC709_OUTPUT_ARGS } from '@shared/ffmpegGraph'
import { rationalValue } from '@shared/motionBlur'
import { detectFilter, normalizeLevel, stabilizeGraph } from '@shared/stabilize'

/**
 * Video > Stabilize, baked offline like motion blur (motionBlur.ts):
 *
 *   1. detect     ffmpeg vidstabdetect writes the camera's frame-to-frame movement to a file
 *   2. transform  vidstabtransform smooths that path, shifts/turns each frame onto it and zooms in
 *                 just enough to hide the moving edges → H.264 (or, when the input has alpha:
 *                 ProRes 4444 + a VP9-alpha WebM for the preview).
 *
 * Every frame keeps its timestamp, so the clip's trimIn/trimOut stay valid; sound is copied. The
 * bake is Rec. 709 SDR (HDR is tone-mapped). An ffmpeg built without vidstab falls back to the
 * simpler one-pass `deshake`.
 */
interface Job {
  cancelled: boolean
  procs: Set<ChildProcess>
}
const running = new Set<Job>()
/** Counts cancels, so one that arrives before the job is in `running` still stops it. */
let cancels = 0

export function cancelStabilize(): void {
  cancels++
  for (const job of running) {
    job.cancelled = true
    for (const p of job.procs) p.kill('SIGKILL')
  }
}

let support: Promise<StabilizeEngine> | null = null

/** Which stabilizing filters the bundled ffmpeg has (it differs per platform). */
export function stabilizeSupport(): Promise<StabilizeEngine> {
  support ??= new Promise<StabilizeEngine>((resolve) => {
    if (!ffmpegPath) return resolve(null)
    const proc = spawn(ffmpegPath, ['-hide_banner', '-filters'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    proc.stdout.on('data', (c) => (out += c))
    proc.on('error', () => resolve(null))
    proc.on('close', () => {
      const has = (name: string) => new RegExp(`\\s${name}\\s`).test(out)
      resolve(has('vidstabdetect') && has('vidstabtransform') ? 'vidstab' : has('deshake') ? 'deshake' : null)
    })
  })
  return support
}

export async function stabilize(inputPath: string, levelIn: StabilizeLevel, onProgress?: (ratio: number) => void): Promise<MotionBlurResult> {
  if (!ffmpegPath) return { ok: false, error: 'ffmpeg not available' }
  const cancelsAtStart = cancels
  const engine = await stabilizeSupport()
  if (!engine) return { ok: false, error: 'this copy of ffmpeg has no stabilizing filter' }
  const level = normalizeLevel(levelIn)
  const src = await stampSource(inputPath)
  if (!src) return { ok: false, error: 'source file is missing' }
  if (cancels !== cancelsAtStart) return { ok: false, cancelled: true, error: 'cancelled' }
  const key = `${cacheKey('stabilized', src)}-${engine}-${level}`
  return dedupe(`stabilized:${key}`, () => bake(inputPath, engine, level, key, src, onProgress))
}

async function bake(
  inputPath: string,
  engine: NonNullable<StabilizeEngine>,
  level: StabilizeLevel,
  key: string,
  src: NonNullable<Awaited<ReturnType<typeof stampSource>>>,
  onProgress?: (ratio: number) => void
): Promise<MotionBlurResult> {
  const job: Job = { cancelled: false, procs: new Set() }
  running.add(job)
  const temps: string[] = []
  try {
    const info = await sourceInfo(inputPath)
    if (!info) return { ok: false, error: 'no video stream' }
    const outPath = await entryPath('stabilized', key, info.alpha ? '.mov' : '.mp4')
    const previewPath = info.alpha ? await entryPath('stabilized', key, '.webm') : undefined
    const done: MotionBlurResult = { ok: true, outputPath: outPath, previewPath, hasAlpha: info.alpha }
    if ((await fileExists(outPath)) && (!previewPath || (await fileExists(previewPath)))) {
      void touchEntry(outPath)
      onProgress?.(1)
      return done
    }

    // ffmpeg runs inside this folder and names the movement file relatively: a path inside a
    // filter option would need escaping for Windows drive colons, quotes and commas.
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'anycut-stabilize-'))
    temps.push(work)
    const moves = 'moves.trf'
    const colorFilters = colorConversionFilters(info.color)
    const fps = rationalValue(info.fps)
    const total = Math.max(0.1, info.durationSec)
    const W_DETECT = engine === 'vidstab' ? 0.4 : 0
    const run = (args: string[], from: number, span: number) => runFfmpeg(job, args, (t) => onProgress?.(Math.min(0.99, from + span * Math.min(1, t / total))), undefined, work)

    if (engine === 'vidstab') {
      await run(
        ['-y', '-i', inputPath, '-map', '0:v:0', '-vf', `${colorFilters}format=yuv420p,${detectFilter(moves)}`, '-an', '-fps_mode', 'passthrough', '-f', 'null', '-'],
        0,
        W_DETECT
      )
    }

    const graph = stabilizeGraph({ engine, level, file: moves, fps, width: info.width, height: info.height, alpha: info.alpha, colorFilters })
    const tmpOut = `${outPath}.tmp${path.extname(outPath)}`
    temps.push(tmpOut)
    const timing = ['-fps_mode', 'passthrough', '-enc_time_base', '1:90000']
    const gop = ['-g', String(Math.max(1, Math.round(fps)))] // a keyframe a second, for quick scrubbing
    const audioCopyOk = !info.audioCodec || ['aac', 'mp3', 'alac'].includes(info.audioCodec)
    let outputs: string[]
    if (previewPath) {
      const tmpPreview = `${previewPath}.tmp.webm`
      temps.push(tmpPreview)
      outputs = [
        '-filter_complex', `${graph};[out]split[mov][web]`,
        '-map', '[mov]', '-map', '0:a:0?', ...timing, '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', ...REC709_OUTPUT_ARGS, '-c:a', 'pcm_s16le', tmpOut,
        '-map', '[web]', '-map', '0:a:0?', ...timing, '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '30', ...gop,
        '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', ...REC709_OUTPUT_ARGS, '-c:a', 'libopus', tmpPreview
      ]
      await run(['-y', '-i', inputPath, ...outputs], W_DETECT, 1 - W_DETECT)
      if (job.cancelled) throw new Error('cancelled')
      await fs.rename(tmpPreview, previewPath)
    } else {
      outputs = [
        '-filter_complex', graph,
        '-map', '[out]', '-map', '0:a:0?', ...timing, '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', ...gop, ...REC709_OUTPUT_ARGS,
        ...(audioCopyOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
        '-movflags', '+faststart', tmpOut
      ]
      await run(['-y', '-i', inputPath, ...outputs], W_DETECT, 1 - W_DETECT)
      if (job.cancelled) throw new Error('cancelled')
    }
    await fs.rename(tmpOut, outPath)
    await writeMeta('stabilized', key, src)
    onProgress?.(1)
    return done
  } catch (err) {
    if (job.cancelled) return { ok: false, cancelled: true, error: 'cancelled' }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    running.delete(job)
    for (const t of temps) await fs.rm(t, { recursive: true, force: true }).catch(() => {})
  }
}
