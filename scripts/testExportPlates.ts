import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { createEmptyProject, defaultTransform, type MediaClip, type TransitionType } from '../src/shared/types'

/**
 * Exports Popshots, Film flare, Film erase and Paper ball with real ffmpeg and checks what comes
 * out: the exact number of frames (they are spliced in with trims, where an off-by-one would drift
 * sound against picture), and the look of the steps on a red clip cutting to a blue one.
 */
const DIR = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-plates-'))
const ff = process.env.FFMPEG_BIN || (ffmpegPath as unknown as string)
function run(args: string[]): Buffer {
  const res = spawnSync(ff, args, { maxBuffer: 1 << 28 })
  if (res.status !== 0) throw new Error(res.stderr.toString().split('\n').slice(-15).join('\n'))
  return res.stdout
}
const LEN = 1.5
const COLS = 16
const ROWS = 9
for (const [name, color] of [['red', '0xA03018'], ['blue', '0x1838A0']]) {
  run(['-y', '-f', 'lavfi', '-i', `color=${color}:s=320x180:r=30:d=${LEN}`, '-pix_fmt', 'yuv420p', path.join(DIR, `${name}.mp4`)])
}
// A subject filling the middle half of the picture.
run(['-y', '-f', 'lavfi', '-i', 'color=black:s=320x180,drawbox=x=80:y=0:w=160:h=180:color=white:t=fill', '-frames:v', '1', path.join(DIR, 'shape.png')])

type Rgb = [number, number, number]
/** Every exported frame as COLS × ROWS average colours. */
function exportFrames(type: TransitionType, fps: number, durations: number[], transitions: number[], size = [320, 180]): Rgb[][] {
  const project = createEmptyProject('plates')
  project.canvas = { width: size[0], height: size[1], fps }
  project.assets = ['red', 'blue'].map((id) => ({ id, path: path.join(DIR, `${id}.mp4`), kind: 'video' as const, name: id, duration: LEN, width: 320, height: 180, hasAudio: false }))
  const track = project.tracks.find((t) => t.type === 'video')!
  let end = 0
  track.clips = durations.map((duration, i): MediaClip => {
    const d = i > 0 ? transitions[i - 1] : 0
    const start = end - d
    end = start + duration
    return {
      id: `c${i}`, kind: 'media', trackId: track.id, start, duration, assetId: i % 2 ? 'blue' : 'red', trimIn: 0, trimOut: duration,
      volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(),
      transitionIn: d > 0 ? { type, duration: d } : undefined
    }
  })
  const out = path.join(DIR, 'out.mp4')
  const plan = buildFfmpegPlan(project, { effectAssetDir: path.join(process.cwd(), 'resources/effects'), popShapes: { c1: path.join(DIR, 'shape.png') } })
  run(planToFfmpegArgs(plan, out))
  const raw = run(['-v', 'error', '-i', out, '-vf', `scale=${COLS}:${ROWS}:flags=area,format=rgb24`, '-f', 'rawvideo', '-'])
  const cells = COLS * ROWS
  return Array.from({ length: raw.length / 3 / cells }, (_, f) => Array.from({ length: cells }, (_, i) => [0, 1, 2].map((c) => raw[(f * cells + i) * 3 + c]) as Rgb))
}

let failed = 0
function check(ok: boolean, label: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) failed++
}
const TYPES: TransitionType[] = ['popshots', 'filmFlare', 'filmErase', 'paperBall']
for (const type of TYPES) {
  for (const [label, fps, durations, transitions] of [
    ['two in a row, 30 fps', 30, [1.5, 1.5, 1.5], [0.6, 0.4]],
    ['24 fps, length between frames', 24, [1.5, 1.5], [0.37]],
    ['as long as both clips', 30, [0.8, 0.8], [0.8]]
  ] as [string, number, number[], number[]][]) {
    const seconds = durations.reduce((a, b) => a + b, 0) - transitions.reduce((a, b) => a + b, 0)
    const n = exportFrames(type, fps, durations, transitions).length
    check(Math.abs(n - seconds * fps) < 0.95, `${type}, ${label}: ${n} frames for ${(seconds * fps).toFixed(1)}`)
  }
}

const at = (frame: Rgb[], x: number, y: number) => frame[y * COLS + x]
const [centre, side] = [(f: Rgb[]) => at(f, 8, 4), (f: Rgb[]) => at(f, 1, 4)]
const red = (c: Rgb) => c[0] > c[2] + 60
const blue = (c: Rgb) => c[2] > c[0] + 60
const white = (c: Rgb) => Math.min(...c) > 225

// 1 s overlaps, so frame 15 + 30p is progress p.
const show = (type: TransitionType, size?: number[]) => {
  const frames = exportFrames(type, 30, [1.5, 1.5], [1], size)
  return (p: number) => frames[15 + Math.floor(30 * p)]
}
for (const type of TYPES) {
  const f = exportFrames(type, 30, [1.5, 1.5], [1])
  check(f[14].every(red), `${type}: the outgoing clip is untouched before`)
  check(f[45].every(blue), `${type}: the incoming clip is untouched after`)
}
const pop = show('popshots')
check(white(centre(pop(0.22))) && red(side(pop(0.22))), 'popshots: a white shape over the outgoing clip')
check(blue(centre(pop(0.5))) && red(side(pop(0.5))), 'popshots: the cut-out over the outgoing clip')
check(pop(0.67).every(white), 'popshots: a white flash')
const flare = show('filmFlare')
check(centre(flare(0.62)).every((v) => v > 225), 'film flare: burns out to white')
const erase = show('filmErase')
check(centre(erase(0.23)).every((v) => v > 225), 'film erase: burns out to white')
check(at(erase(0.68), 12, 4)[2] > 180 && at(erase(0.4), 12, 6)[0] > 200, 'film erase: orange and blue leader')
for (const size of [[320, 180], [180, 320], [240, 240]]) {
  const paper = show('paperBall', size)
  const name = `paper ball ${size.join('×')}`
  check(Math.min(...centre(paper(0.1))) > 150 && Math.max(...side(paper(0.1))) < 190, `${name}: a ball in the middle`)
  check(centre(paper(0.55))[2] > centre(paper(0.55))[0] + 40, `${name}: the incoming clip through the hole`)
}
process.exit(failed ? 1 : 0)
