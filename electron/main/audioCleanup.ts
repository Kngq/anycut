import type { AudioCleanupResult } from '@shared/ipc'
import { cleanupActive, cleanupKey, normalizeCleanup, type CleanupSettings } from '@shared/audioCleanup'
import { bakeCleanAudio, type CleanupJob } from './audioCleanupBake'
import { cacheKey, entryPath, fileExists, stampSource, touchEntry, writeMeta } from './cache'
import { probeMedia } from './probe'

/**
 * Sound clean-up bakes, cached in `<userData>/Cache/audio/` by source + settings. Two requests for
 * the same bake (a split clip's halves) share one ffmpeg run, which stops only once every request
 * for it has been cancelled.
 */
interface Shared {
  job: CleanupJob
  listeners: Map<string, (ratio: number) => void>
  done: Promise<AudioCleanupResult>
}
const running = new Map<string, Shared>()
const cancelledIds = new Set<string>()

export async function cleanAudio(jobId: string, input: string, settings: CleanupSettings, onProgress: (ratio: number) => void): Promise<AudioCleanupResult> {
  const s = normalizeCleanup(settings)
  if (!cleanupActive(s)) return { ok: false, error: 'nothing to do' }
  const src = await stampSource(input)
  if (!src) return { ok: false, error: 'source file is missing' }
  const key = `${cacheKey('audio', src)}-${cleanupKey(s)}`
  try {
    let shared = running.get(key)
    if (!shared) {
      const job: CleanupJob = { cancelled: false, proc: null }
      const listeners: Shared['listeners'] = new Map()
      const done = bake(job, input, s, key, src, (r) => listeners.forEach((cb) => cb(r))).finally(() => {
        if (running.get(key)?.job === job) running.delete(key)
      })
      shared = { job, listeners, done }
      running.set(key, shared)
    }
    // The cancel may have arrived while the source was being looked up.
    shared.listeners.set(jobId, onProgress)
    if (cancelledIds.has(jobId)) cancelCleanAudio(jobId)
    const result = await shared.done
    return cancelledIds.has(jobId) ? { ok: false, cancelled: true } : result
  } finally {
    cancelledIds.delete(jobId)
  }
}

export function cancelCleanAudio(jobId: string): void {
  cancelledIds.add(jobId)
  for (const [key, shared] of running) {
    if (!shared.listeners.delete(jobId) || shared.listeners.size > 0) continue
    shared.job.cancelled = true
    shared.job.proc?.kill('SIGKILL')
    // A new request for the same bake starts over instead of joining the dying one.
    running.delete(key)
  }
}

async function bake(
  job: CleanupJob,
  input: string,
  settings: CleanupSettings,
  key: string,
  src: NonNullable<Awaited<ReturnType<typeof stampSource>>>,
  onProgress: (ratio: number) => void
): Promise<AudioCleanupResult> {
  try {
    const outputPath = await entryPath('audio', key, '.flac')
    if (await fileExists(outputPath)) {
      void touchEntry(outputPath)
      return { ok: true, outputPath }
    }
    const probe = await probeMedia(input)
    if (!probe?.hasAudio || !(probe.duration > 0)) return { ok: false, error: 'the file has no sound' }
    await bakeCleanAudio(input, outputPath, settings, probe.duration, job, onProgress)
    await writeMeta('audio', key, src)
    return { ok: true, outputPath }
  } catch (err) {
    if (job.cancelled) return { ok: false, cancelled: true }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
