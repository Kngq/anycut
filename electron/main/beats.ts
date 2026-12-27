import { spawn } from 'node:child_process'
import type { BeatsResult } from '@shared/ipc'
import { BEAT_SAMPLE_RATE, beatsFromOnsets, OnsetAnalyzer } from '@shared/beats'
import { ffmpegPath } from './binaries'

/**
 * Beat times (source seconds) in [start, end) of a file's sound. ffmpeg decodes to mono PCM and the
 * onset analysis runs on each chunk as it arrives, off the UI thread and with room for other main
 * process work in between.
 */
export function detectBeatsInFile(input: string, start: number, end: number): Promise<BeatsResult> {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve({ ok: false, error: 'ffmpeg not available' })
    // Trimmed by a filter, like export does, so the times are exact for every container.
    const filter = `aresample=${BEAT_SAMPLE_RATE}:async=1:first_pts=0,atrim=start=${start}:end=${end}`
    const proc = spawn(ffmpegPath, ['-v', 'error', '-i', input, '-map', '0:a:0', '-af', filter, '-ac', '1', '-f', 'f32le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const analyzer = new OnsetAnalyzer()
    let rest: Buffer = Buffer.alloc(0)
    let log = ''
    proc.stdout.on('data', (chunk: Buffer) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk
      const n = buf.length >> 2
      // Copied: a Float32Array view needs 4-byte alignment, which pooled chunks don't promise.
      const pcm = new Float32Array(n)
      for (let i = 0; i < n; i++) pcm[i] = buf.readFloatLE(i * 4)
      rest = buf.subarray(n * 4)
      analyzer.push(pcm)
    })
    proc.stderr.on('data', (c: Buffer) => (log = (log + c).slice(-1000)))
    proc.on('error', (err) => resolve({ ok: false, error: err.message }))
    proc.on('close', (code) => {
      if (code !== 0) return resolve({ ok: false, error: `ffmpeg exited ${code}: ${log.trim().slice(-300)}` })
      const { beats, bpm } = beatsFromOnsets(analyzer.finish())
      resolve({ ok: true, beats: beats.map((b) => b + start), bpm })
    })
  })
}
