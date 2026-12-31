/**
 * Export test for stretching a clip along one axis (transform.stretchX / stretchY): on the main track
 * and on overlays, still and keyframed, straight, turned and turning, with a mask and a blend mode.
 * Every sampled frame is compared, pixel by pixel, with the shape the preview's shared maths
 * (transformAt, the way drawContain uses it) puts on the canvas.
 *
 *   npx tsx scripts/testExportStretch.ts
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { transformAt } from '../src/shared/keyframes'
import { clipTransform } from '../src/shared/tracking'
import { createEmptyProject, defaultTransform, stretchOf, type ClipTransform, type MediaAsset, type MediaClip, type TransformKeyframe } from '../src/shared/types'

const ff = ffmpegPath as string
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-stretch-'))
const [W, H, FPS, SECONDS] = [320, 240, 30, 2]
const [SW, SH] = [160, 80] // the red clip's own size
const run = (args: string[]) => {
  const r = spawnSync(ff, args, { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-15).join('\n'))
  return r.stdout as Buffer
}
const source = (name: string, color: string, w: number, h: number): MediaAsset => {
  const file = path.join(dir, `${name}.mp4`)
  run(['-y', '-f', 'lavfi', '-i', `color=c=${color}:size=${w}x${h}:rate=${FPS}:duration=${SECONDS}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file])
  return { id: name, path: file, kind: 'video', name, duration: SECONDS, width: w, height: h, hasAudio: false }
}
const assets = [source('red', '0xE00000', SW, SH), source('dark', 'black', W, H)]
const clip = (assetId: string, patch: Partial<MediaClip> = {}): MediaClip => ({
  id: assetId, kind: 'media', trackId: 't', start: 0, duration: SECONDS, assetId, trimIn: 0, trimOut: SECONDS, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...patch
})

let failed = 0
function test(name: string, transform: Partial<ClipTransform>, on: 'main' | 'overlay', patch: Partial<MediaClip> = {}, ellipse = false) {
  const c = clip('red', { transform: { ...defaultTransform(), ...transform }, ...patch })
  const project = createEmptyProject('stretch')
  project.canvas = { width: W, height: H, fps: FPS }
  project.assets = assets
  const main = project.tracks.find((t) => t.type === 'video')!
  main.clips = [on === 'main' ? c : clip('dark')]
  if (on === 'overlay') project.tracks.push({ ...main, id: 'ov', clips: [c] })
  const work = fs.mkdtempSync(path.join(dir, 'plan-'))
  const plan = buildFfmpegPlan(project, { lutDir: work })
  for (const { path: file, content } of plan.files ?? []) fs.writeFileSync(file, content)
  const out = path.join(work, 'out.mp4')
  run(planToFfmpegArgs(plan, out))
  const buf = run(['-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
  const count = buf.length / (W * H * 3)
  const tf = clipTransform(project, c)
  let worst = 0
  for (let f = 1; f < count; f += 7) {
    const v = transformAt(tf, f / FPS)
    const { sx, sy } = stretchOf(v)
    const fit = Math.min(W / SW, H / SH) * v.scale
    const [hw, hh] = [(SW * fit * sx) / 2, (SH * fit * sy) / 2]
    const a = (-v.rotation * Math.PI) / 180
    let off = 0
    let area = 0
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const [dx, dy] = [x + 0.5 - v.x * W, y + 0.5 - v.y * H]
        const [lx, ly] = [(dx * Math.cos(a) - dy * Math.sin(a)) / hw, (dx * Math.sin(a) + dy * Math.cos(a)) / hh]
        const want = ellipse ? lx * lx + ly * ly < 1 : Math.abs(lx) < 1 && Math.abs(ly) < 1
        if (want) area++
        if (want !== buf[(f * W * H + y * W + x) * 3] > 112) off++
      }
    // As a border: how many pixels the outline is off by, on average. Keyframed sizes step by two whole
    // pixels and off-centre ones land on whole pixels, so up to about 1.2 is normal, stretched or not.
    const outline = 4 * (Math.min(hw, W) + Math.min(hh, H))
    worst = Math.max(worst, area < 200 ? 99 : off / outline)
  }
  const ok = count === FPS * SECONDS && worst < 1.5
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${on}, ${name}: ${count} frames, outline within ${worst.toFixed(2)} px`)
  if (!ok) failed++
}

const kf = (time: number, patch: Partial<TransformKeyframe>): TransformKeyframe => ({ time, x: 0.5, y: 0.5, scale: 0.4, opacity: 1, ...patch })
const growing = [kf(0, { stretchX: 0.6, stretchY: 1.4, easing: 'easeInOut' }), kf(1, { x: 0.6, scale: 0.5, stretchX: 1.5, stretchY: 0.8 }), kf(1.9, { stretchX: 0.5, stretchY: 1.8 })]
for (const on of ['main', 'overlay'] as const) {
  test('wider', { scale: 0.5, stretchX: 1.6 }, on)
  test('taller and off centre', { scale: 0.4, x: 0.35, stretchX: 0.5, stretchY: 2 }, on)
  test('turned 30 degrees', { scale: 0.4, rotation: 30, stretchX: 1.7, stretchY: 0.6 }, on)
  test('keyframed, no stretch', { keyframes: growing.map(({ stretchX: _x, stretchY: _y, ...k }) => k) }, on)
  test('keyframed', { keyframes: growing }, on)
  test('keyframed, turned 30 degrees', { rotation: 30, keyframes: growing }, on)
  test('keyframed, turning', { keyframes: growing.map((k, i) => ({ ...k, rotation: i * 80 })) }, on)
  test('turning, one steady stretch', { stretchX: 1.6, keyframes: [kf(0, { rotation: 0 }), kf(1.9, { rotation: 120 })] }, on)
  test('with an In animation', { scale: 0.4, rotation: 20, stretchY: 1.8 }, on, { animations: { in: { id: 'mini_zoom_in', duration: 0.5 } } })
  test('far past the size limit', { scale: 0.05, rotation: 45, stretchX: 20, stretchY: 6 }, on)
  test('round mask, turned', { scale: 0.45, rotation: 30, stretchX: 0.6, stretchY: 1.8 }, on, { mask: { shape: 'circle', x: 0.5, y: 0.5, w: 1, h: 1, rotation: 0, feather: 0 } }, true)
}
test('blend mode, keyframed and turning', { keyframes: growing.map((k, i) => ({ ...k, rotation: i * 80 })) }, 'overlay', { blendMode: 'screen' })
process.exit(failed ? 1 : 0)
