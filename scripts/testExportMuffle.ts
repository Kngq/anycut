/**
 * Muffle through the real export: high sounds go, low ones stay, by the amounts a 12 dB/octave
 * low-pass should give, at normal speed, sped up with and without the pitch change, and in reverse.
 * A cut inside muffled sound must leave no trace (no click, no gap).
 *    npx tsx scripts/testExportMuffle.ts
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { DEFAULT_EXPORT_SETTINGS } from '../src/shared/exportSettings'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { DEFAULT_MUFFLE, muffleCutoff } from '../src/shared/muffle'
import { createEmptyProject, defaultTransform, type MediaClip } from '../src/shared/types'

const ff = process.env.FFMPEG_BIN || (ffmpegPath as string)
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-muffle-'))
fs.mkdirSync(dir, { recursive: true })
const RATE = 48000

function run(args: string[]): Buffer {
  const r = spawnSync(ff, ['-hide_banner', '-v', 'error', ...args], { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-15).join('\n'))
  return r.stdout
}

// One tone below, one at, and three above the default cutoff (400 Hz).
const TONES = [100, 400, 800, 1600, 3200]
const source = path.join(dir, 'tones.wav')
run(['-y', '-f', 'lavfi', '-i', `aevalsrc='${TONES.map((f) => `0.12*sin(2*PI*${f}*t)`).join('+')}':s=44100:d=6`, source])

function exportSound(name: string, clips: Partial<MediaClip>[]): Float32Array {
  const project = createEmptyProject(name)
  project.canvas = { width: 160, height: 120, fps: 30 }
  project.assets = [{ id: 'a', path: source, kind: 'audio', name: 'tones', duration: 6, width: 0, height: 0, hasAudio: true }]
  const track = project.tracks.find((t) => t.type === 'audio')!
  track.clips = clips.map((c, i): MediaClip => ({ id: `c${i}`, kind: 'media', trackId: track.id, start: 0, duration: 4, assetId: 'a', trimIn: 1, trimOut: 5, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...c }))
  const out = path.join(dir, `${name}.wav`)
  run(planToFfmpegArgs(buildFfmpegPlan(project), out, undefined, { ...DEFAULT_EXPORT_SETTINGS, format: 'wav' }))
  const pcm = run(['-i', out, '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'])
  return new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length))
}

/** Level (dB) of one frequency between `a` and `b` seconds. */
function level(x: Float32Array, hz: number, a: number, b: number): number {
  let re = 0
  let im = 0
  const from = Math.round(a * RATE)
  const n = Math.round((b - a) * RATE)
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n)
    const p = (2 * Math.PI * hz * i) / RATE
    re += w * x[from + i] * Math.cos(p)
    im += w * x[from + i] * Math.sin(p)
  }
  return 20 * Math.log10((4 * Math.hypot(re, im)) / n + 1e-9)
}

let failed = 0
function check(name: string, ok: boolean, detail: string) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`)
  if (!ok) failed++
}

const cutoff = muffleCutoff({ muffle: DEFAULT_MUFFLE })!
const expected = (hz: number) => -10 * Math.log10(1 + (hz / cutoff) ** 4)

const cases: [string, Partial<MediaClip>, number][] = [
  ['plain', {}, 1],
  ['speed2', { speed: 2, duration: 2 }, 1],
  ['speed2pitch', { speed: 2, duration: 2, changeAudioPitch: true }, 2],
  ['reversed', { reversed: true }, 1]
]
for (const [name, patch, shift] of cases) {
  const clear = exportSound(`${name}-clear`, [patch])
  const muffled = exportSound(`${name}-muffled`, [{ ...patch, muffle: DEFAULT_MUFFLE }])
  const drops = TONES.map((f) => level(muffled, f * shift, 0.5, 1.5) - level(clear, f * shift, 0.5, 1.5))
  // Time-stretching (atempo) smears a little, which shows in tones already 30 dB down.
  const off = drops.map((d, i) => Math.abs(d - expected(TONES[i] * shift)))
  check(name, off.every((d, i) => d < (expected(TONES[i] * shift) < -30 ? 5 : 1.5)), `${TONES.map((f, i) => `${f * shift} Hz ${drops[i].toFixed(1)}`).join(', ')} dB; at most ${Math.max(...off).toFixed(2)} dB from the filter's own curve`)
  check(`${name} length`, Math.abs(muffled.length - clear.length) < RATE * 0.01, `${(muffled.length / RATE).toFixed(3)} s`)
}

const whole = exportSound('whole', [{ muffle: DEFAULT_MUFFLE }])
const cut = exportSound('cut', [
  { muffle: DEFAULT_MUFFLE, duration: 2, trimOut: 3 },
  { muffle: DEFAULT_MUFFLE, start: 2, duration: 2, trimIn: 3 }
])
let worst = 0
for (let i = Math.round(1.9 * RATE); i < 2.1 * RATE; i++) worst = Math.max(worst, Math.abs(whole[i] - cut[i]))
check('cut inside muffled sound', worst < 0.002, `largest difference from the uncut sound ${worst.toFixed(5)}`)

console.log(failed ? `${failed} checks failed` : 'PASS')
process.exit(failed ? 1 : 0)
