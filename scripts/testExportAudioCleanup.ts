/**
 * Sound clean-up through the real bake and export: noise reduction lowers the background and
 * leaves the content alone, loudness lands on -14 LUFS / -1 dBTP, and the cleaned file has the
 * source's exact length and timing, so a trimmed clip still plays the right moment.
 *    npx tsx scripts/testExportAudioCleanup.ts
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { bakeCleanAudio, CANCELLED } from '../electron/main/audioCleanupBake'
import { withoutMissingCleanup } from '../src/shared/audioCleanup'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { createEmptyProject, defaultTransform, type AudioCleanup, type MediaAsset, type MediaClip } from '../src/shared/types'

const ff = ffmpegPath as string
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-cleanup-'))
fs.mkdirSync(dir, { recursive: true })
const RATE = 48000

function run(args: string[]) {
  const r = spawnSync(ff, ['-hide_banner', ...args], { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-15).join('\n'))
  return { log: r.stderr.toString(), out: r.stdout }
}
function pcm(file: string, extra: string[] = []): Float32Array {
  const { out } = run(['-v', 'error', '-i', file, ...extra, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'])
  return new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.length))
}
const db = (x: Float32Array, a: number, b: number) => {
  let s = 0
  for (let i = Math.round(a * RATE); i < Math.round(b * RATE); i++) s += x[i] ** 2
  return 10 * Math.log10(s / ((b - a) * RATE) + 1e-12)
}
/** Samples `b` is late against `a` (best match within ±3000). */
function lag(a: Float32Array, b: Float32Array): number {
  let best = 0
  let top = -Infinity
  const from = 4000
  const n = Math.min(a.length, b.length) - 8000
  for (let k = -3000; k <= 3000; k++) {
    let s = 0
    for (let i = from; i < n; i += 7) s += a[i] * b[i + k]
    if (s > top) {
      top = s
      best = k
    }
  }
  return best
}
const loudness = (file: string) => {
  const { log } = run(['-i', file, '-vn', '-af', 'ebur128=peak=true:dualmono=true', '-f', 'null', '-'])
  const sum = log.slice(log.lastIndexOf('Summary'))
  return { i: Number(/I:\s+(-?[\d.]+) LUFS/.exec(sum)?.[1]), tp: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(sum)?.[1]) }
}

const checks: [string, boolean][] = []

// Speech-like: 0.6 s bursts of a sweeping tone every second, over steady noise. Every second's tone
// differs, so a shift can't hide behind the repetition.
const speech = `if(lt(mod(t,1),0.6),0.12*sin(2*PI*(200+90*floor(t))*t+3*sin(11*t))*(0.6+0.4*sin(7*t)),0)`
const src = path.join(dir, 'src.mp4')
run(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=8', '-f', 'lavfi', '-i', `aevalsrc='${speech}+0.012*(random(0)*2-1)':s=44100:d=8`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-f', 'mov', src])
const original = pcm(src)

async function bake(name: string, input: string, settings: AudioCleanup, duration: number) {
  const out = path.join(dir, `${name}.flac`)
  const progress: number[] = []
  await bakeCleanAudio(input, out, settings, duration, undefined, (r) => progress.push(r))
  if (progress.some((v, i) => v < (progress[i - 1] ?? 0)) || progress[progress.length - 1] !== 1) checks.push([`${name}: progress only goes up, to 1`, false])
  return out
}

async function main() {
  const denoised = await bake('denoised', src, { denoise: 0.6, normalize: false }, 8)
  const both = await bake('both', src, { denoise: 0.6, normalize: true }, 8)
  const loud = await bake('loud', src, { denoise: 0, normalize: true }, 8)
  for (const [name, file] of [['denoised', denoised], ['both', both], ['loud', loud]] as const) {
    const x = pcm(file)
    checks.push([`${name}: same length (${x.length} vs ${8 * RATE} samples)`, x.length === 8 * RATE])
    const l = lag(original, x)
    checks.push([`${name}: in sync (${l} samples off)`, Math.abs(l) <= 2])
  }
  const d = pcm(denoised)
  const q0 = db(original, 2.7, 2.95)
  const q1 = db(d, 2.7, 2.95)
  checks.push([`background ${q0.toFixed(1)} -> ${q1.toFixed(1)} dB`, q1 < q0 - 12])
  const s0 = db(original, 2.1, 2.5)
  const s1 = db(d, 2.1, 2.5)
  checks.push([`content kept: ${s0.toFixed(1)} -> ${s1.toFixed(1)} dB`, Math.abs(s1 - s0) < 1])
  for (const [name, file] of [['both', both], ['loud', loud]] as const) {
    const m = loudness(file)
    checks.push([`${name}: ${m.i} LUFS, ${m.tp} dBTP`, Math.abs(m.i + 14) <= 1 && m.tp <= -0.8])
  }

  // Peaks with no headroom force loudnorm off its constant-gain path (192 kHz inside).
  const spiky = path.join(dir, 'spiky.wav')
  run(['-y', '-v', 'error', '-f', 'lavfi', '-i', `aevalsrc='if(lt(mod(t,1),0.6),0.05*sin(2*PI*(300+130*floor(t))*t),0)+if(lt(mod(t,1.7),0.004),0.9*sin(2*PI*1000*t),0)':s=44100:d=12`, spiky])
  const riding = await bake('riding', spiky, { denoise: 0, normalize: true }, 12)
  const rx = pcm(riding)
  const rl = lag(pcm(spiky), rx)
  const rm = loudness(riding)
  checks.push([`no headroom: length ${rx.length}, ${rl} samples off, ${rm.i} LUFS, ${rm.tp} dBTP`, rx.length === 12 * RATE && Math.abs(rl) <= 2 && Math.abs(rm.i + 14) <= 1.5 && rm.tp <= -0.8])
  checks.push([`baked at 48 kHz`, /flac.*48000 Hz/i.test(run(['-i', riding, '-f', 'null', '-']).log)])

  // Sound that starts 1 s into the file, ends before the picture, and silence.
  const late = path.join(dir, 'late.mkv')
  run(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=5', '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'flac', late])
  const lateX = pcm(await bake('late', late, { denoise: 0.5, normalize: true }, 5))
  checks.push([
    `late sound keeps its place (${db(lateX, 0.1, 0.9).toFixed(0)} / ${db(lateX, 1.2, 2.8).toFixed(0)} / ${db(lateX, 3.2, 4.9).toFixed(0)} dB)`,
    lateX.length === 5 * RATE && db(lateX, 0.1, 0.9) < -70 && db(lateX, 1.2, 2.8) > -25 && db(lateX, 3.2, 4.9) < -70
  ])
  const silent = path.join(dir, 'silent.wav')
  run(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '3', silent])
  const silentX = pcm(await bake('silent', silent, { denoise: 1, normalize: true }, 3))
  checks.push(['silence stays silent', silentX.length === 3 * RATE && db(silentX, 0, 3) < -90])

  // Music (no pauses) must not be taken for noise.
  const music = path.join(dir, 'music.wav')
  run(['-y', '-v', 'error', '-f', 'lavfi', '-i', `aevalsrc='0.1*sin(2*PI*220*t)+0.08*sin(2*PI*331*t)+0.05*sin(2*PI*1200*t)':s=48000:d=5`, music])
  const mx = pcm(await bake('music', music, { denoise: 0.6, normalize: false }, 5))
  const m0 = db(pcm(music), 1, 4)
  checks.push([`music without pauses kept: ${m0.toFixed(1)} -> ${db(mx, 1, 4).toFixed(1)} dB`, Math.abs(db(mx, 1, 4) - m0) < 1])

  const job = { cancelled: false, proc: null as import('node:child_process').ChildProcess | null }
  const cancelOut = path.join(dir, 'cancelled.flac')
  const pending = bakeCleanAudio(src, cancelOut, { denoise: 1, normalize: true }, 8, job).then(() => 'finished', (e: Error) => e.message)
  job.cancelled = true
  job.proc?.kill('SIGKILL')
  checks.push(['cancel stops it and leaves no file', (await pending) === CANCELLED && !fs.existsSync(cancelOut) && !fs.readdirSync(dir).some((f) => f.includes('.tmp'))])

  // Export: a trimmed, moved clip plays the cleaned file at the same moment as the original.
  const project = createEmptyProject('cleanup')
  project.canvas = { width: 320, height: 240, fps: 30 }
  const asset: MediaAsset = { id: 'a', path: src, kind: 'video', name: 'src.mp4', duration: 8, width: 320, height: 240, hasAudio: true }
  project.assets = [asset]
  const track = project.tracks.find((t) => t.type === 'video')!
  const clip: MediaClip = { id: 'c', kind: 'media', trackId: track.id, start: 0, duration: 3, assetId: 'a', trimIn: 2, trimOut: 5, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform() }
  const exportWith = (name: string, audioCleanup?: AudioCleanup) => {
    track.clips = [{ ...clip, audioCleanup }]
    const plan = buildFfmpegPlan(project)
    const out = path.join(dir, `${name}.mov`)
    run(planToFfmpegArgs(plan, out))
    return { plan, x: pcm(out) }
  }
  const plain = exportWith('export-plain')
  const clean = exportWith('export-clean', { denoise: 0.6, normalize: false, path: denoised })
  const el = lag(plain.x, clean.x)
  checks.push([`export in sync with the original (${el} samples off)`, Math.abs(el) <= 2])
  checks.push([`export background ${db(plain.x, 0.7, 0.95).toFixed(1)} -> ${db(clean.x, 0.7, 0.95).toFixed(1)} dB`, db(clean.x, 0.7, 0.95) < db(plain.x, 0.7, 0.95) - 12])
  const gone = withoutMissingCleanup({ ...project, tracks: project.tracks }, () => false)
  checks.push(['a missing cleaned file falls back to the original sound', JSON.stringify(buildFfmpegPlan(gone)) === JSON.stringify(plain.plan)])

  let failed = 0
  for (const [label, ok] of checks) {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
    if (!ok) failed++
  }
  process.exit(failed ? 1 : 0)
}
void main()
