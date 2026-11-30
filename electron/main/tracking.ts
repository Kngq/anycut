/**
 * Text motion tracking, main-process side (see shared/tracking.ts for the model).
 *
 * ffmpeg decodes the tracked clip's source at 30 fps, long side 640 px, as raw BGRA. Forward
 * tracking reads one stream from the reference frame to the end of the clip. Backward tracking
 * decodes 2 s chunks walking back from the reference frame and feeds each chunk to the tracker in
 * reverse, so memory stays bounded however long the clip is.
 *
 * Tracker: Apple Vision's VNTrackObjectRequest via the bundled anycut-track helper on macOS (runs
 * on the Neural Engine / GPU); elsewhere a template-matching tracker (normalized cross-correlation
 * over a search window, at three scales) written here. One tracker per direction, both starting
 * from the box on the reference frame.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fsSync from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { ffmpegPath } from './binaries'
import { cleanTrack, smoothTrack, type NormBox, type RawTrackFrame } from '@shared/tracking'
import type { TrackRequest, TrackResult } from '@shared/ipc'
import { nccTracker, type Tracker } from './nccTracker'

export type { TrackRequest, TrackResult }

const FPS = 30
const LONG_SIDE = 640
const CHUNK_S = 2

let cancelled = false
const live = new Set<ChildProcess>()

export function cancelTracking() {
  cancelled = true
  for (const p of live) p.kill('SIGKILL')
}

function trackerHelperPath(): string | null {
  if (process.platform !== 'darwin') return null
  const p = app.isPackaged ? path.join(process.resourcesPath, 'anycut-track') : path.join(app.getAppPath(), 'native-bin', 'anycut-track')
  return fsSync.existsSync(p) ? p : null
}

function run(args: string[], onStdout?: (chunk: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('ffmpeg not available'))
    const proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    live.add(proc)
    let stderr = ''
    proc.stdout!.on('data', (c: Buffer) => onStdout?.(c))
    proc.stderr!.on('data', (c) => (stderr = (stderr + c).slice(-1500)))
    proc.on('error', reject)
    proc.on('close', (code) => {
      live.delete(proc)
      if (cancelled) reject(new Error('cancelled'))
      else if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(-300)}`))
    })
  })
}

/** Decoded frame size: the source's display size (after rotation) scaled to LONG_SIDE. */
async function frameSize(file: string, at: number): Promise<{ w: number; h: number }> {
  let buf: Buffer = Buffer.alloc(0)
  // One frame as PPM: its header carries the size ffmpeg will decode to after autorotation.
  await run(['-ss', String(at), '-i', file, '-frames:v', '1', '-vf', scaleFilter(), '-f', 'image2pipe', '-vcodec', 'ppm', '-'], (c) => (buf = Buffer.concat([buf, c])))
  const m = /^P6\s+(\d+)\s+(\d+)\s+/.exec(buf.subarray(0, 64).toString('latin1'))
  if (!m) throw new Error('could not read a frame from the video')
  return { w: Number(m[1]), h: Number(m[2]) }
}

function scaleFilter(): string {
  // Long side LONG_SIDE (never upscaled), even sides.
  return `scale='if(gte(iw,ih),min(${LONG_SIDE},iw),-2)':'if(gte(iw,ih),-2,min(${LONG_SIDE},ih))'`
}

/** Decodes [from, from + dur) at FPS as BGRA frames, calling onFrame in order. */
async function decode(file: string, from: number, dur: number, size: { w: number; h: number }, onFrame: (f: Buffer) => Promise<void> | void): Promise<void> {
  const frameBytes = size.w * size.h * 4
  let pending: Buffer = Buffer.alloc(0)
  let chain = Promise.resolve()
  await run(
    ['-ss', from.toFixed(4), '-i', file, '-t', dur.toFixed(4), '-an', '-vf', `${scaleFilter()},fps=${FPS}`, '-pix_fmt', 'bgra', '-s', `${size.w}x${size.h}`, '-f', 'rawvideo', '-'],
    (c) => {
      pending = pending.length ? Buffer.concat([pending, c]) : c
      while (pending.length >= frameBytes) {
        const f = Buffer.from(pending.subarray(0, frameBytes))
        pending = pending.subarray(frameBytes)
        chain = chain.then(() => onFrame(f))
      }
    }
  )
  await chain
}

/** Collects a whole short range in memory (for the backward chunks). */
async function decodeAll(file: string, from: number, dur: number, size: { w: number; h: number }): Promise<Buffer[]> {
  const frames: Buffer[] = []
  await decode(file, from, dur, size, (f) => void frames.push(f))
  return frames
}


/** Apple Vision tracker in the anycut-track helper: one frame in, one line out. */
function visionTracker(helper: string, size: { w: number; h: number }, box: NormBox): Tracker {
  const proc = spawn(helper, [String(size.w), String(size.h), String(box.x), String(box.y), String(box.w), String(box.h)], { stdio: ['pipe', 'pipe', 'pipe'] })
  live.add(proc)
  proc.on('close', () => live.delete(proc))
  const waiting: ((line: string) => void)[] = []
  let failed: Error | null = null
  let out = ''
  let stderr = ''
  proc.stderr!.on('data', (c) => (stderr = (stderr + c).slice(-500)))
  proc.stdout!.on('data', (c) => {
    out += c
    let nl: number
    while ((nl = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, nl)
      out = out.slice(nl + 1)
      waiting.shift()?.(line)
    }
  })
  proc.on('error', (e) => (failed = e))
  proc.on('close', (code) => {
    if (code) failed = new Error(`tracker exited ${code}: ${stderr.trim()}`)
    for (const w of waiting.splice(0)) w('')
  })
  proc.stdin!.on('error', () => undefined)
  return {
    next(frame) {
      return new Promise((resolve, reject) => {
        if (failed) return reject(failed)
        waiting.push((line) => {
          const v = line.trim().split(/\s+/).map(Number)
          if (v.length < 5 || v.some((n) => !Number.isFinite(n))) return reject(failed ?? new Error('tracker stopped'))
          resolve({ box: { x: v[0], y: v[1], w: v[2], h: v[3] }, confidence: v[4] })
        })
        proc.stdin!.write(frame)
      })
    },
    close() {
      proc.stdin!.end()
      setTimeout(() => proc.kill(), 1000)
    }
  }
}

let running = false

export async function trackRegion(req: TrackRequest, onProgress: (ratio: number) => void): Promise<TrackResult> {
  if (running) return { ok: false, error: 'Tracking is already running.' }
  running = true
  cancelled = false
  try {
    const ref = Math.min(Math.max(req.refSource, req.rangeStart), req.rangeEnd)
    const size = await frameSize(req.path, ref)
    const helper = trackerHelperPath()
    const makeTracker = () => (helper ? visionTracker(helper, size, req.box) : nccTracker(size, req.box))
    const doForward = req.direction !== 'backward'
    const doBackward = req.direction !== 'forward'
    const fwdFrames = doForward ? Math.max(1, Math.ceil((req.rangeEnd - ref) * FPS)) : 0
    const bwdFrames = doBackward ? Math.max(0, Math.ceil((ref - req.rangeStart) * FPS)) : 0
    const total = Math.max(1, fwdFrames + bwdFrames)
    let done = 0
    const tick = () => {
      done++
      if (done % 5 === 0) onProgress(Math.min(0.99, done / total))
    }

    // ---- Forward: reference frame → end of the clip. ----
    const fwdRaw: RawTrackFrame[] = []
    if (doForward) {
      const tracker = makeTracker()
      try {
        let k = 0
        await decode(req.path, ref, req.rangeEnd - ref, size, async (f) => {
          if (cancelled) throw new Error('cancelled')
          const r = await tracker.next(f)
          fwdRaw.push({ s: ref + k++ / FPS, ...r.box, confidence: r.confidence })
          tick()
        })
      } finally {
        tracker.close()
      }
    }

    // ---- Backward: 2 s chunks walking back from the reference frame, each fed in reverse. ----
    const bwdRaw: RawTrackFrame[] = []
    if (doBackward && ref - req.rangeStart > 1 / FPS) {
      const tracker = makeTracker()
      try {
        // The tracker's first frame is the reference frame itself (the box was drawn on it).
        const first = await decodeAll(req.path, ref, 0.5 / FPS, size)
        if (first[0]) await tracker.next(first[0])
        let chunkEnd = ref // exclusive
        while (chunkEnd - req.rangeStart > 0.5 / FPS) {
          if (cancelled) throw new Error('cancelled')
          const n = Math.min(Math.round(CHUNK_S * FPS), Math.round((chunkEnd - req.rangeStart) * FPS))
          if (n <= 0) break
          const chunkStart = chunkEnd - n / FPS
          const frames = (await decodeAll(req.path, Math.max(0, chunkStart), n / FPS - 0.25 / FPS, size)).slice(0, n)
          for (let i = frames.length - 1; i >= 0; i--) {
            if (cancelled) throw new Error('cancelled')
            const r = await tracker.next(frames[i])
            bwdRaw.push({ s: chunkStart + i / FPS, ...r.box, confidence: r.confidence })
            tick()
          }
          chunkEnd = chunkStart
        }
      } finally {
        tracker.close()
      }
    }

    const fwd = cleanTrack(fwdRaw, req.box)
    const bwd = cleanTrack(bwdRaw, req.box)
    const merged = [...bwd.samples.reverse(), ...(fwd.samples.length ? fwd.samples : [{ s: ref, ...req.box }])]
    onProgress(1)
    return { ok: true, samples: smoothTrack(merged), frameW: size.w, frameH: size.h, lostForward: fwd.lostAt, lostBackward: bwd.lostAt }
  } catch (err) {
    if (cancelled) return { ok: false, cancelled: true }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    running = false
  }
}
