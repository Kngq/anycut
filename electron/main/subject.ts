import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { app } from 'electron'
import { ffmpegPath } from './binaries'
import { cacheKey, dedupe, entryPath, fileExists, stampSource, touchEntry, writeMeta } from './cache'
import { sourceInfo } from './motionBlur'
import type { BackgroundResult, SubjectPick, SubjectStatus } from '@shared/ipc'
import type { SubjectCutout } from '@shared/types'
import { smoothMatte } from '@shared/matte'
import { rationalStr, rationalValue } from '@shared/motionBlur'
import { backwardChunks, clickArg, planFrames, seekBefore, showinfoTimes, type SubjectClick } from '@shared/subject'

/**
 * Click a subject to keep only it, or to remove it: all local, macOS 15+.
 *
 * The bundled `anycut-subject` helper (native/subject/main.swift) does the looking: Apple's Vision
 * masks for whole people and objects, and EdgeTAM (Apache-2.0, 54 MB, downloaded once) to follow
 * them. Picking keeps one helper open on one frame, so each click answers in about 0.1 s.
 *
 * The cut-out follows the subject from the picked frame backwards to the start of the clip and
 * forwards to its end, and writes the same pair of files as Remove background (ProRes 4444 for
 * export, VP9 with alpha for the preview). The files cover the whole source, so the clip's trims
 * stay valid, but only the clip's part is worked on; the rest is empty.
 */

// ── Model ────────────────────────────────────────────────────────────────────────

const REPO = 'AhmadYarAI/EdgeTAM-CoreML-Video'
const REVISION = '6bfdd4765e42508c7707566fff52e65add8b8e3a'
/** package → [Manifest.json, model.mlmodel, weight.bin] as [bytes, sha256]. */
const PACKAGES: Record<string, [number, string][]> = {
  EdgeTAMVideoImageEncoder: [
    [617, 'cdddef0d344d201c580392f3721c606c7a777267d281c7a6775bacffcfc9d680'],
    [206807, '3f2ae60d50317272cddcd2f0332822d41feafa675f2ff8b785000248ca05c571'],
    [9818944, 'f7ada643c1a6e6620c0aeb4721c7b9359f2bee46c3ef9b96aebae91e86c15d23']
  ],
  EdgeTAMVideoInitializer: [
    [617, 'fb5bab877951c4adf5c231edae0b62d8be5d75ba7219555db45aa071cb4c91f7'],
    [118000, '9f3d8a15689bb26aa66f1df60f945e64c405dea8c50fc178ebfe8a6fd062119d'],
    [12983104, '43a41f814b013eef963ecc20db7f42015496ad4cf8ebeb13986c4a2e53350345']
  ],
  EdgeTAMVideoMemoryEncoder: [
    [617, 'c61f3a11f60fedc7d40b843b9993fbec23458073e398401240fc7612b5c555e5'],
    [99581, 'b563553e5148ba8eb75012ea807a18ea809e1399108efd7834fe57f2fb0130dd'],
    [3890432, 'c8a7cda81c1cd0c4fafc94fd14d755d306fa50750dd8d022f974239601dc6f1d']
  ],
  EdgeTAMVideoPropagator: [
    [617, '1d6038954a84dceaa571a4a7444ab3aa85a58dfbd66dd2e841c910105977b23e'],
    [281206, '2818760b9a5e08a9a551dfd077384001d50311f59c09b199d49045e613491671'],
    [27328768, '02d87590e86910e597a8e26713dc32fc4e3a063bbb054f85b2220600f9d38a71']
  ]
}
const PARTS = ['Manifest.json', 'Data/com.apple.CoreML/model.mlmodel', 'Data/com.apple.CoreML/weights/weight.bin']
const FILES = Object.entries(PACKAGES).flatMap(([name, parts]) => parts.map(([size, sha], i) => ({ file: `${name}.mlpackage/${PARTS[i]}`, size, sha })))
const TOTAL_BYTES = FILES.reduce((n, f) => n + f.size, 0)

const modelDir = () => path.join(app.getPath('userData'), 'models', 'edgetam')
/** Written last, so a folder without it is an unfinished download. */
const readyFile = () => path.join(modelDir(), 'ready.json')

function helperPath(): string | null {
  if (process.platform !== 'darwin') return null
  const p = app.isPackaged ? path.join(process.resourcesPath, 'anycut-subject') : path.join(app.getAppPath(), 'native-bin', 'anycut-subject')
  return fsSync.existsSync(p) ? p : null
}

async function modelReady(): Promise<boolean> {
  try {
    return (JSON.parse(await fs.readFile(readyFile(), 'utf8')) as { revision?: string }).revision === REVISION
  } catch {
    return false
  }
}

export async function subjectStatus(): Promise<SubjectStatus> {
  const base = { downloaded: await modelReady(), sizeMB: Math.round(TOTAL_BYTES / 1e6) }
  if (process.platform !== 'darwin') return { ...base, supported: false, reason: 'Clicking a subject only works on a Mac for now.' }
  // Darwin 24 = macOS 15.
  if (Number(os.release().split('.')[0]) < 24) return { ...base, supported: false, reason: 'Clicking a subject needs macOS 15 or later.' }
  if (!helperPath()) return { ...base, supported: false, reason: 'The subject tracker is missing from this copy of anycut.' }
  return { ...base, supported: true }
}

export async function downloadSubjectModel(onProgress?: (ratio: number) => void): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> {
  return dedupe('subject-model', async () => {
    if (await modelReady()) return { ok: true }
    const helper = helperPath()
    if (!helper) return { ok: false, error: 'the subject tracker is missing' }
    const job = newJob()
    try {
      let done = 0
      for (const f of FILES) {
        const dest = path.join(modelDir(), f.file)
        // A file kept from an interrupted download counts if it's the right one.
        const have = await fs.readFile(dest).catch(() => null)
        if (have && have.length === f.size && sha256(have) === f.sha) {
          done += f.size
          continue
        }
        const res = await fetch(`https://huggingface.co/${REPO}/resolve/${REVISION}/models/${f.file}`, { signal: job.abort.signal })
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        const chunks: Uint8Array[] = []
        for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
          chunks.push(c)
          done += c.length
          onProgress?.(Math.min(0.97, done / TOTAL_BYTES))
        }
        const data = Buffer.concat(chunks)
        if (data.length !== f.size || sha256(data) !== f.sha) throw new Error('the download was incomplete or changed on the way. Try again.')
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.writeFile(dest, data)
      }
      // Core ML compiles the packages for this Mac; only the compiled ones are used after that.
      await finished(job, start(job, helper, ['prepare', modelDir()], 'ignore'))
      for (const name of Object.keys(PACKAGES)) await fs.rm(path.join(modelDir(), `${name}.mlpackage`), { recursive: true, force: true })
      await fs.writeFile(readyFile(), JSON.stringify({ repo: REPO, revision: REVISION, license: 'Apache-2.0' }))
      onProgress?.(1)
      return { ok: true }
    } catch (err) {
      return job.cancelled ? { ok: false, cancelled: true } : { ok: false, error: message(err) }
    } finally {
      jobs.delete(job)
    }
  })
}

const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex')
const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

// ── Processes ────────────────────────────────────────────────────────────────────

interface Job {
  cancelled: boolean
  abort: AbortController
  procs: Set<ChildProcess>
}
const jobs = new Set<Job>()

function newJob(): Job {
  const job: Job = { cancelled: false, abort: new AbortController(), procs: new Set() }
  jobs.add(job)
  return job
}

function stopJob(job: Job) {
  job.cancelled = true
  job.abort.abort()
  for (const p of job.procs) p.kill('SIGKILL')
}

export function cancelSubject(): void {
  jobs.forEach(stopJob)
}

interface Running {
  proc: ChildProcess
  done: Promise<void>
}

/** Starts a child that belongs to the job. It runs below normal priority so the Mac stays usable. */
function start(job: Job, command: string, args: string[], stdin: 'pipe' | 'ignore', onStderr?: (text: string) => void): Running {
  if (job.cancelled) throw new Error('cancelled')
  const proc = spawn(command, args, { stdio: [stdin, 'pipe', 'pipe'] })
  job.procs.add(proc)
  try {
    if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // It may already be gone; only a nicety anyway.
  }
  let stderr = ''
  proc.stderr!.setEncoding('utf8').on('data', (c: string) => {
    stderr = (stderr + c).slice(-4000)
    onStderr?.(c)
  })
  proc.stdin?.on('error', () => {}) // surfaces as the exit code
  const done = new Promise<void>((resolve, reject) => {
    proc.on('error', reject)
    proc.on('close', (code) => {
      job.procs.delete(proc)
      if (code === 0) resolve()
      else reject(new Error(code === 5 ? 'nothing is selected on that frame' : lastWords(stderr) || `${path.basename(command)} stopped (${code})`))
    })
  })
  done.catch(() => {})
  return { proc, done }
}

/** The end of a child's error output, without the diagnostics Core ML prints on every run. */
function lastWords(stderr: string): string {
  return stderr
    .replace(/E5RT encountered an STL exception[\s\S]*?with caution\.*/g, '')
    .trim()
    .slice(-300)
}

/** Waits for a child whose output doesn't matter. */
function finished(_job: Job, r: Running): Promise<void> {
  r.proc.stdout?.resume()
  return r.done
}

const ffmpeg = (job: Job, args: string[], stdin: 'pipe' | 'ignore' = 'ignore', onStderr?: (t: string) => void, level = 'error') =>
  start(job, ffmpegPath!, ['-hide_banner', '-nostdin', '-loglevel', level, ...args], stdin, onStderr)

function write(stream: NodeJS.WritableStream, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => reject(err)
    stream.once('error', fail)
    const ok = () => {
      stream.removeListener('error', fail)
      resolve()
    }
    if (stream.write(chunk)) ok()
    else stream.once('drain', ok)
  })
}

/** Splits a stream into blocks of exactly `size` bytes. */
async function* blocks(stream: NodeJS.ReadableStream, size: number): AsyncGenerator<Buffer> {
  let parts: Buffer[] = []
  let have = 0
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    parts.push(chunk)
    have += chunk.length
    if (have < size) continue
    const all = Buffer.concat(parts, have)
    let at = 0
    for (; have - at >= size; at += size) yield all.subarray(at, at + size)
    parts = at < have ? [all.subarray(at)] : []
    have -= at
  }
}

// ── Frames ───────────────────────────────────────────────────────────────────────

/** Long side of the frames the subject is looked for in; its mask is scaled up to the source. */
const LOOK_SIZE = 1280

function lookSize(w: number, h: number): { w: number; h: number } {
  const k = Math.min(1, LOOK_SIZE / Math.max(w, h))
  const even = (v: number) => Math.max(2, Math.round((v * k) / 2) * 2)
  return { w: even(w), h: even(h) }
}

/** Reads `count` frames from `seek` (seconds) as raw BGRA. */
const readFrames = (job: Job, file: string, size: { w: number; h: number }, seek: number, count: number, backwards = false) =>
  ffmpeg(job, [
    '-ss', seek.toFixed(6), '-i', file, '-map', '0:v:0', '-frames:v', String(count),
    // Scaled first, so turning a chunk round holds small frames in memory. trim: reverse needs an end.
    '-vf', `scale=${size.w}:${size.h}${backwards ? `,trim=end_frame=${count},reverse` : ''}`,
    '-fps_mode', 'passthrough', '-pix_fmt', 'bgra', '-f', 'rawvideo', 'pipe:1'
  ])

/** The nearest frame to a source time starts after this moment. */
const seekFor = (time: number, fps: number) => Math.max(0, time - 0.5 / fps)

// ── Picking ──────────────────────────────────────────────────────────────────────

interface Session {
  key: string
  job: Job
  size: { w: number; h: number }
  frame: Buffer
  helper: Running & { proc: ChildProcessWithoutNullStreams }
  masks: AsyncGenerator<Buffer>
}
let session: Session | null = null
/** Requests run one after the other: the helper answers in order. */
let queue: Promise<unknown> = Promise.resolve()

export function endSubjectPick(): void {
  if (session) stopJob(session.job), jobs.delete(session.job)
  session = null
}

export function pickSubject(file: string, time: number, clicks: SubjectClick[]): Promise<SubjectPick> {
  const run = queue.then(() => pick(file, time, clicks))
  queue = run.catch(() => {})
  return run
}

async function pick(file: string, time: number, clicks: SubjectClick[]): Promise<SubjectPick> {
  try {
    const key = `${file}|${time}`
    let opened = false
    if (session?.key !== key) {
      endSubjectPick()
      session = await openFrame(key, file, time)
      opened = true
    }
    const s = session!
    const { w: width, h: height } = s.size
    const base: SubjectPick = { ok: true, width, height }
    if (opened || !clicks.length) base.frame = rgba(s.frame)
    if (!clicks.length) return base
    s.helper.proc.stdin.write(clicks.map(clickArg).join(' ') + '\n')
    const mask = await s.masks.next()
    if (mask.done) {
      await s.helper.done
      throw new Error('the subject tracker stopped')
    }
    return { ...base, mask: new Uint8Array(mask.value) }
  } catch (err) {
    endSubjectPick()
    return { ok: false, error: message(err) }
  }
}

async function openFrame(key: string, file: string, time: number): Promise<Session> {
  const helper = helperPath()
  if (!helper || !ffmpegPath) throw new Error('the subject tracker is missing')
  const info = await sourceInfo(file)
  if (!info?.width) throw new Error('this clip has no picture')
  const size = lookSize(info.width, info.height)
  const job = newJob()
  try {
    let frame: Buffer | null = null
    // At the very end of a file the seek can land past the last frame.
    for (const back of [0, 0.1, 0.5]) {
      const r = readFrames(job, file, size, Math.max(0, seekFor(time, rationalValue(info.fps)) - back), 1)
      for await (const b of blocks(r.proc.stdout!, size.w * size.h * 4)) frame = Buffer.from(b)
      await r.done
      if (frame) break
    }
    if (!frame) throw new Error('that frame could not be read')
    const h = start(job, helper, ['pick', modelDir(), String(size.w), String(size.h)], 'pipe') as Session['helper']
    h.proc.stdin.write(frame)
    return { key, job, size, frame, helper: h, masks: blocks(h.proc.stdout, size.w * size.h) }
  } catch (err) {
    stopJob(job)
    jobs.delete(job)
    throw err
  }
}

function rgba(bgra: Buffer): Uint8Array {
  const out = new Uint8Array(bgra)
  for (let i = 0; i < out.length; i += 4) {
    const b = out[i]
    out[i] = out[i + 2]
    out[i + 2] = b
    out[i + 3] = 255
  }
  return out
}

// ── The cut-out ──────────────────────────────────────────────────────────────────

/** Frames decoded at a time while going backwards (each ~3.7 MB until it's handed on). */
const BACK_CHUNK = 48

export async function cutOutSubject(file: string, cutout: SubjectCutout, onProgress?: (ratio: number) => void): Promise<BackgroundResult & { cancelled?: boolean }> {
  const status = await subjectStatus()
  if (!status.supported) return { ok: false, error: status.reason }
  if (!status.downloaded) return { ok: false, error: 'the subject model isn’t downloaded yet' }
  const src = await stampSource(file)
  if (!src) return { ok: false, error: 'source file is missing' }
  const { time, clicks, mode, from, to } = cutout
  const what = crypto.createHash('sha1').update(JSON.stringify([REVISION, time, clicks.map(clickArg), mode, from, to])).digest('hex').slice(0, 16)
  const key = `${cacheKey('mattes', src)}-subject-${what}`
  return dedupe(`subject:${key}`, async () => {
    const outputPath = await entryPath('mattes', key, '.mov')
    const previewPath = await entryPath('mattes', key, '.webm')
    if ((await fileExists(outputPath)) && (await fileExists(previewPath))) {
      void touchEntry(outputPath)
      void touchEntry(previewPath)
      return { ok: true, outputPath, previewPath }
    }
    endSubjectPick() // frees its memory; the bake loads the model itself
    const job = newJob()
    const tmp = { mov: `${outputPath}.tmp.mov`, web: `${previewPath}.tmp.webm` }
    try {
      await bake(job, file, cutout, tmp, onProgress)
      if (job.cancelled) return { ok: false, cancelled: true }
      await fs.rename(tmp.mov, outputPath)
      await fs.rename(tmp.web, previewPath)
      await writeMeta('mattes', key, src)
      onProgress?.(1)
      return { ok: true, outputPath, previewPath }
    } catch (err) {
      const cancelled = job.cancelled
      stopJob(job)
      await Promise.all([fs.unlink(tmp.mov).catch(() => {}), fs.unlink(tmp.web).catch(() => {})])
      return cancelled ? { ok: false, cancelled: true } : { ok: false, error: message(err) }
    } finally {
      jobs.delete(job)
    }
  })
}

async function bake(job: Job, file: string, cutout: SubjectCutout, out: { mov: string; web: string }, onProgress?: (ratio: number) => void) {
  const info = await sourceInfo(file)
  if (!info?.width) throw new Error('this clip has no picture')
  const fps = rationalValue(info.fps)
  const size = lookSize(info.width, info.height)
  const pixels = size.w * size.h

  // Every frame's time up to the end of the clip, to know exactly which frames are where.
  const times: number[] = []
  const parser = showinfoTimes()
  const span = Math.max(cutout.to, cutout.time) + 1
  await finished(
    job,
    ffmpeg(job, ['-t', span.toFixed(3), '-i', file, '-map', '0:v:0', '-vf', 'showinfo=checksum=0', '-fps_mode', 'passthrough', '-f', 'null', '-'], 'ignore', (t) => times.push(...parser.push(t)), 'info')
  )
  const plan = planFrames(times, cutout, seekFor(cutout.time, fps))
  if (!plan) throw new Error('no frames could be read')

  // Encoding is lighter than following, and runs over the whole source.
  const total = Math.max(times.length, Math.round(info.durationSec * fps))
  const ENCODE = 0.25
  let followed = 0
  let encoded = 0
  const report = () => onProgress?.(Math.min(0.99, (followed + encoded * ENCODE) / (plan.last - plan.first + 1 + total * ENCODE)))

  /** Runs frames through a tracker that starts at the picked frame; one mask per frame. */
  const follow = async (sources: (() => Running)[], onMask: (mask: Buffer, i: number) => Promise<void> | void) => {
    const h = start(job, helperPath()!, ['follow', modelDir(), String(size.w), String(size.h), ...cutout.clicks.map(clickArg)], 'pipe')
    const feed = (async () => {
      for (const open of sources) {
        const r = open()
        await new Promise<void>((resolve, reject) => {
          r.proc.stdout!.pipe(h.proc.stdin!, { end: false })
          r.proc.stdout!.once('end', resolve)
          h.done.then(resolve, reject)
        })
        await r.done
      }
      h.proc.stdin!.end()
    })()
    feed.catch(() => h.proc.kill('SIGKILL'))
    let i = 0
    for await (const mask of blocks(h.proc.stdout!, pixels)) {
      await onMask(mask, i++)
      report()
    }
    await feed
    await h.done
  }

  // Backwards first; those masks have to wait for the ones before them. Packed they're a few kB.
  const before: Buffer[] = []
  if (plan.picked > plan.first) {
    const sources = [() => readFrames(job, file, size, seekBefore(times, plan.picked), 1)]
    for (const c of backwardChunks(plan, BACK_CHUNK)) sources.push(() => readFrames(job, file, size, seekBefore(times, c.start), c.end - c.start, true))
    await follow(sources, (mask, i) => {
      if (i === 0) return // the picked frame, which the forward run starts with
      before.push(deflateRawSync(mask, { level: 1 }))
      followed++
    })
  }

  const encoder = ffmpeg(job, ['-progress', 'pipe:1', ...encodeArgs(file, { ...info, fps: rationalStr(info.fps) }, size, plan, times.length > plan.last + 1 || total > plan.last + 1, out)], 'pipe')
  encoder.proc.stdout!.setEncoding('utf8').on('data', (t: string) => {
    const m = [...t.matchAll(/^frame=\s*(\d+)/gm)].pop()
    if (m) encoded = Number(m[1])
    report()
  })
  const sink = encoder.proc.stdin!
  let previous: Uint8Array | null = null
  const emit = async (raw: Uint8Array) => {
    const smooth = smoothMatte(raw, previous)
    previous = smooth
    await Promise.race([write(sink, cutout.mode === 'remove' ? smooth.map((v) => 255 - v) : smooth), encoder.done])
  }
  try {
    const empty = new Uint8Array(pixels)
    for (let i = 0; i < plan.first; i++) await Promise.race([write(sink, empty), encoder.done])
    // Frames that could not be read again are left empty rather than shifting everything after.
    for (let i = plan.first; i < plan.picked; i++) {
      const packed = before[plan.picked - 1 - i]
      await emit(packed ? new Uint8Array(inflateRawSync(packed)) : new Uint8Array(pixels))
    }
    await follow([() => readFrames(job, file, size, seekBefore(times, plan.picked), plan.last - plan.picked + 1)], async (mask) => {
      await emit(new Uint8Array(mask))
      followed++
    })
    sink.end()
    await encoder.done
  } catch (err) {
    // A failed encoder shows up as a broken pipe; its own message says more.
    const own = await Promise.race([encoder.done.then(() => null, (e: Error) => e), new Promise<null>((r) => setTimeout(() => r(null), 200))])
    throw own ?? err
  }
}

/** Masks on stdin + the source → ProRes 4444 for export and VP9 for the preview, both with alpha. */
function encodeArgs(file: string, info: { fps: string; width: number; height: number }, size: { w: number; h: number }, plan: { first: number; last: number }, tail: boolean, out: { mov: string; web: string }): string[] {
  // Both sides are timed by frame number, so mask N always meets source frame N.
  const retime = `setpts=N/(${info.fps})/TB`
  // Outside the followed part the picture is empty: black costs next to nothing to store.
  const blank = `${plan.first > 0 ? `,fade=t=in:s=${plan.first}:n=1` : ''}${tail ? `,fade=t=out:s=${plan.last + 1}:n=1` : ''}`
  const graph =
    `[0:v:0]${retime}${blank}[rgb];[1:v]${retime},scale=${info.width}:${info.height}:flags=bicubic,tpad=stop=-1:color=black[a];` +
    `[rgb][a]alphamerge=shortest=1,split[mov][web]`
  return [
    '-y', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${size.w}x${size.h}`, '-framerate', info.fps, '-i', 'pipe:0',
    '-filter_complex', graph,
    '-map', '[mov]', '-map', '0:a?', '-fps_mode', 'passthrough', '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-c:a', 'pcm_s16le', out.mov,
    '-map', '[web]', '-map', '0:a?', '-fps_mode', 'passthrough', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '34', '-g', '30',
    '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-c:a', 'libopus', out.web
  ]
}
