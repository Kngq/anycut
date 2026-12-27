import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { createEmptyProject, defaultTransform, type MediaClip } from '../src/shared/types'

/**
 * Exports the Shutter transition with real ffmpeg and checks what comes out: the exact number of
 * frames (it is spliced in with trims, where an off-by-one would drift sound against picture), and
 * the look of each step (plain clip, bright hit, black and white, plain clip).
 */
const DIR = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-shutter-'))
const ff = ffmpegPath as unknown as string
function run(args: string[]): Buffer {
  const res = spawnSync(ff, args, { maxBuffer: 1 << 28 })
  if (res.status !== 0) throw new Error(res.stderr.toString().split('\n').slice(-15).join('\n'))
  return res.stdout
}
const LEN = 1.5
for (const [name, color] of [['red', '0xA03018'], ['blue', '0x1838A0']]) {
  run(['-y', '-f', 'lavfi', '-i', `color=${color}:s=320x180:r=30:d=${LEN}`, '-pix_fmt', 'yuv420p', path.join(DIR, `${name}.mp4`)])
}

type Rgb = [number, number, number]
function exportFrames(fps: number, durations: number[], transitions: number[]): Rgb[] {
  const project = createEmptyProject('shutter')
  project.canvas = { width: 320, height: 180, fps }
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
      transitionIn: d > 0 ? { type: 'shutter', duration: d } : undefined
    }
  })
  const out = path.join(DIR, 'out.mp4')
  run(planToFfmpegArgs(buildFfmpegPlan(project, { effectAssetDir: path.join(process.cwd(), 'resources/effects') }), out))
  const raw = run(['-v', 'error', '-i', out, '-vf', 'scale=1:1:flags=area,format=rgb24', '-f', 'rawvideo', '-'])
  return Array.from({ length: raw.length / 3 }, (_, i) => [raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]])
}

let failed = 0
function check(ok: boolean, label: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) failed++
}
for (const [label, fps, durations, transitions] of [
  ['two in a row, 30 fps', 30, [1.5, 1.5, 1.5], [0.8, 0.5]],
  ['24 fps', 24, [1.5, 1.5], [0.8]],
  ['60 fps', 60, [1.5, 1.5], [0.5]],
  ['length between frames', 30, [1.5, 1.5], [0.37]],
  ['as long as the first clip', 30, [0.8, 1.5], [0.8]],
  ['as long as the second clip', 30, [1.5, 0.8], [0.8]],
  ['as long as both clips', 30, [0.8, 0.8], [0.8]]
] as [string, number, number[], number[]][]) {
  const seconds = durations.reduce((a, b) => a + b, 0) - transitions.reduce((a, b) => a + b, 0)
  const n = exportFrames(fps, durations, transitions).length
  check(Math.abs(n - seconds * fps) < 0.95, `${label}: ${n} frames for ${(seconds * fps).toFixed(1)}`)
}

const px = exportFrames(30, [1.5, 1.5], [0.8]) // overlap = frames 21..44
const sum = (c: Rgb) => c[0] + c[1] + c[2]
const spread = (c: Rgb) => Math.max(...c) - Math.min(...c)
check(px[22][0] > px[22][2] + 60, 'starts on the outgoing clip')
check(sum(px[30]) > sum(px[22]) * 1.4, 'bright hit as the smear is added')
check(spread(px[33]) < 12, 'black and white frame at the cut')
check(px[35][2] > px[35][0] + 20, 'second smear takes the incoming clip’s colour')
check(px[43][2] > px[43][0] + 60, 'ends on the incoming clip')
process.exit(failed ? 1 : 0)
