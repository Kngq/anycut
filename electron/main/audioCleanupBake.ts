import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import { cleanupGraph, estimateNoise, normalizeCleanup, parseLoudness, NOISE_PROFILE_SECONDS, type CleanupSettings, type LoudnessMeasure, type NoiseEstimate } from '@shared/audioCleanup'
import { parseProgressSeconds } from '@shared/motionBlur'
import { ffmpegPath } from './binaries'

/**
 * Runs the sound clean-up passes with ffmpeg (no Electron in here, so scripts can test it):
 *   1. noise     find a stretch of plain background and how loud it is
 *   2. loudness  loudnorm's measuring pass, over the already denoised sound
 *   3. bake      both applied, to a 48 kHz FLAC covering 0..duration of the source
 */
export interface CleanupJob {
  cancelled: boolean
  proc: ChildProcess | null
}

export const CANCELLED = 'cancelled'

export async function bakeCleanAudio(
  input: string,
  output: string,
  settings: CleanupSettings,
  duration: number,
  job: CleanupJob = { cancelled: false, proc: null },
  onProgress?: (ratio: number) => void
): Promise<void> {
  const s = normalizeCleanup(settings)
  const passes = 1 + (s.denoise > 0 ? 1 : 0) + (s.normalize ? 1 : 0)
  let done = 0
  const report = (seconds: number) => onProgress?.(Math.min(0.99, (done + Math.min(1, seconds / Math.max(0.1, duration))) / passes))

  let noise: NoiseEstimate | null = null
  if (s.denoise > 0) {
    noise = await measureNoise(job, input, report)
    done++
  }
  const inputs = ['-i', input]
  if (noise && noise.at !== null) inputs.push('-ss', noise.at.toFixed(3), '-t', String(NOISE_PROFILE_SECONDS + 0.1), '-i', input)

  let loudness: LoudnessMeasure | null = null
  if (s.normalize) {
    const log = await run(job, [...inputs, '-filter_complex', cleanupGraph({ settings: s, noise, duration, loudness: 'measure' }), '-map', '[out]', '-f', 'null', '-'], report)
    loudness = parseLoudness(log)
    done++
  }
  const tmp = `${output}.${process.pid}.${Date.now()}.tmp.flac`
  try {
    await run(
      job,
      ['-y', ...inputs, '-filter_complex', cleanupGraph({ settings: s, noise, duration, loudness }), '-map', '[out]', '-map_metadata', '-1', '-c:a', 'flac', '-sample_fmt', 's16', tmp],
      report
    )
    await fs.rename(tmp, output)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
  onProgress?.(1)
}

function start(job: CleanupJob, args: string[]): ChildProcess {
  if (job.cancelled) throw new Error(CANCELLED)
  if (!ffmpegPath) throw new Error('ffmpeg not available')
  const proc = spawn(ffmpegPath, ['-hide_banner', '-nostats', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  job.proc = proc
  return proc
}

/** Settles with ffmpeg's log when it exits. */
function finished(job: CleanupJob, proc: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let log = ''
    proc.stderr!.on('data', (c: Buffer) => (log = (log + c).slice(-8000)))
    proc.on('error', reject)
    proc.on('close', (code) => {
      job.proc = null
      if (job.cancelled) reject(new Error(CANCELLED))
      else if (code === 0) resolve(log)
      else reject(new Error(`ffmpeg exited ${code}: ${log.trim().slice(-400)}`))
    })
  })
}

async function run(job: CleanupJob, args: string[], onTime: (sec: number) => void): Promise<string> {
  const proc = start(job, ['-progress', 'pipe:1', ...args])
  proc.stdout!.on('data', (c: Buffer) => {
    const t = parseProgressSeconds(c.toString())
    if (t !== null) onTime(t)
  })
  return finished(job, proc)
}

const NOISE_RATE = 16000
const NOISE_BLOCK = 0.1

/** Loudness of every 0.1 s of the sound, decoded as a stream so long files stay out of memory. */
async function measureNoise(job: CleanupJob, input: string, onTime: (sec: number) => void): Promise<NoiseEstimate> {
  const proc = start(job, ['-loglevel', 'error', '-i', input, '-map', '0:a:0', '-af', `aresample=${NOISE_RATE}:async=1:first_pts=0`, '-ac', '1', '-f', 's16le', '-'])
  const per = NOISE_RATE * NOISE_BLOCK
  const blocks: number[] = []
  let rest: Buffer = Buffer.alloc(0)
  let sum = 0
  let count = 0
  proc.stdout!.on('data', (chunk: Buffer) => {
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk
    const n = buf.length >> 1
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(i * 2) / 32768
      sum += v * v
      if (++count === per) {
        blocks.push(10 * Math.log10(sum / per + 1e-12))
        sum = 0
        count = 0
      }
    }
    rest = buf.subarray(n * 2)
    onTime(blocks.length * NOISE_BLOCK)
  })
  await finished(job, proc)
  return estimateNoise(blocks, NOISE_BLOCK)
}
