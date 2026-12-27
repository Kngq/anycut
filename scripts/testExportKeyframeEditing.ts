/**
 * Export test for keyframe editing: eased moves, zooms, turns and fades on the main track and on
 * an overlay, and volume keyframes. Renders through the real ffmpeg and compares each sampled
 * frame / moment with what the preview's shared maths (transformAt, clipVolumeAt) says.
 *
 *   npx tsx scripts/testExportKeyframeEditing.ts
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { clipVolumeAt, retimeClipKeyframes, transformAt } from '../src/shared/keyframes'
import { clipTransform } from '../src/shared/tracking'
import { createEmptyProject, defaultTransform, effectiveDuration, type KeyframeEasing, type MediaAsset, type MediaClip, type TransformKeyframe } from '../src/shared/types'

const ff = ffmpegPath as string
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-kfedit-'))
const W = 320
const H = 240
const FPS = 30
const run = (args: string[]) => {
  const r = spawnSync(ff, args, { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-15).join('\n'))
  return r
}
let failed = 0
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}

const red = path.join(dir, 'red.mp4') // a wide solid red clip with a constant tone
const grey = path.join(dir, 'grey.mp4')
run(['-y', '-f', 'lavfi', '-i', `color=c=0xE00000:size=160x80:rate=${FPS}:duration=4`, '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-vf', 'scale=out_color_matrix=bt709', '-c:a', 'pcm_s16le', '-f', 'mov', red])
run(['-y', '-f', 'lavfi', '-i', `color=c=black:size=${W}x${H}:rate=${FPS}:duration=5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', grey])
const assets: MediaAsset[] = [
  { id: 'red', path: red, kind: 'video', name: 'red', duration: 4, width: 160, height: 80, hasAudio: true },
  { id: 'grey', path: grey, kind: 'video', name: 'grey', duration: 5, width: W, height: H, hasAudio: false }
]
const clip = (assetId: string, patch: Partial<MediaClip>): MediaClip => {
  const c: MediaClip = { id: assetId, kind: 'media', trackId: 't', start: 0, duration: 4, assetId, trimIn: 0, trimOut: 4, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...patch }
  return { ...c, duration: effectiveDuration(c) }
}

function render(name: string, main: MediaClip, overlay?: MediaClip) {
  const project = createEmptyProject(name)
  project.canvas = { width: W, height: H, fps: FPS }
  project.assets = assets
  const track = project.tracks.find((t) => t.type === 'video')!
  track.clips = [main]
  if (overlay) project.tracks.push({ ...track, id: 'ov', clips: [overlay] })
  const out = path.join(dir, `${name}.mov`)
  const plan = buildFfmpegPlan(project)
  const args = planToFfmpegArgs(plan, out).map((a) => (a === 'aac' ? 'pcm_s16le' : a))
  run(args)
  return { out, project }
}
const frames = (file: string) => run(['-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout as Buffer

/** Centre, area and angle of the red shape in a frame, and its brightness. */
function measure(buf: Buffer, frame: number) {
  const at = frame * W * H * 3
  let n = 0, sx = 0, sy = 0, peak = 0, edge = false
  for (let i = 0; i < W * H; i++) peak = Math.max(peak, buf[at + i * 3])
  const cut = peak / 2
  const pts: [number, number][] = []
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (peak < 20 || buf[at + (y * W + x) * 3] < cut) continue
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1) edge = true
    n++; sx += x + 0.5; sy += y + 0.5; pts.push([x + 0.5, y + 0.5])
  }
  const [cx, cy] = [sx / n, sy / n]
  let xx = 0, yy = 0, xy = 0
  for (const [x, y] of pts) { xx += (x - cx) ** 2; yy += (y - cy) ** 2; xy += (x - cx) * (y - cy) }
  // Red channel at the shape's centre: its opacity.
  const c = n ? buf[at + (Math.floor(cy) * W + Math.floor(cx)) * 3] : 0
  return { cx, cy, area: n, angle: (Math.atan2(2 * xy, xx - yy) * 90) / Math.PI, red: c, edge }
}

const kf = (time: number, x: number, y: number, scale: number, opacity: number, rotation: number, easing?: KeyframeEasing): TransformKeyframe => ({ time, x, y, scale, opacity, rotation, ...(easing ? { easing } : {}) })
const motion = [
  kf(0, 0.3, 0.35, 0.25, 1, 0, 'easeIn'),
  kf(1, 0.65, 0.6, 0.45, 1, 70, 'easeOut'),
  kf(2, 0.4, 0.5, 0.3, 0.4, 40, 'hold'),
  kf(2.5, 0.6, 0.4, 0.3, 1, 20, 'easeInOut'),
  kf(3.5, 0.35, 0.6, 0.4, 0.6, -60)
]

/** Every third frame: position, size, angle and opacity against the preview's maths. */
function compare(name: string, res: { out: string; project: ReturnType<typeof createEmptyProject> }, c: MediaClip) {
  const buf = frames(res.out)
  const tf = clipTransform(res.project, c)
  // Full red as this path renders it (YUV conversions move it a few levels from the source's 224).
  const full = measure(buf, Math.ceil(c.start * FPS) + (c.animations ? 20 : 3)).red
  const worst = { pos: 0, area: 0, angle: 0, opacity: 0 }
  let seen = 0
  for (let f = Math.ceil(c.start * FPS) + 1; f / FPS < c.start + c.duration - 0.04; f += 3) {
    const want = transformAt(tf, f / FPS - c.start)
    const got = measure(buf, f)
    if (!got.area || got.edge) { console.log(`     frame ${f}: shape not measurable`); failed++; continue }
    seen++
    worst.pos = Math.max(worst.pos, Math.abs(got.cx - want.x * W), Math.abs(got.cy - want.y * H))
    worst.area = Math.max(worst.area, Math.abs(got.area / (W * (W / 2) * want.scale ** 2) - 1))
    const d = ((((got.angle - want.rotation) % 180) + 270) % 180) - 90
    worst.angle = Math.max(worst.angle, Math.abs(d))
    worst.opacity = Math.max(worst.opacity, Math.abs(got.red / full - want.opacity))
  }
  check(`${name}: ${seen} frames, position within ${worst.pos.toFixed(2)} px`, seen > 15 && worst.pos < 2.1)
  check(`${name}: size within ${(worst.area * 100).toFixed(1)} %`, worst.area < 0.06)
  // Near 0 degrees a shape this small steps by whole pixels, which reads as up to 1.8 degrees on some
  // ffmpeg builds. One frame of timing error would be over 3 degrees while it turns.
  check(`${name}: angle within ${worst.angle.toFixed(2)} degrees`, worst.angle < 2.1)
  // The main track's geq also scales the 16-level black offset, so a dim clip is a little darker.
  check(`${name}: opacity within ${worst.opacity.toFixed(3)}`, worst.opacity < 0.08)
}

const transform = { ...defaultTransform(), keyframes: motion }
{
  const c = clip('red', { transform })
  compare('main track', render('main', c), c)
}
{
  const c = clip('red', { transform, start: 0.5 })
  compare('overlay', render('overlay', clip('grey', { trimOut: 5 }), c), c)
}
{
  // The second half of a split: a curve is entered midway, from a keyframe before the clip.
  const c = retimeClipKeyframes(clip('red', { transform }), clip('red', { transform, trimIn: 0.7 }))
  compare('trimmed head', render('trimmed', c), c)
}
{
  const c = clip('red', { transform: { ...transform, keyframes: motion.map((k) => ({ ...k, opacity: 1 })) }, animations: { in: { id: 'fadeIn', duration: 0.5 } } })
  compare('with an animation preset', render('animated', c), c)
}
{
  // Only the last keyframe is dimmed: the fade must run from the first, and hold to the end.
  const buf = frames(render('fadeout', clip('red', { transform: { ...defaultTransform(), keyframes: [kf(0, 0.5, 0.5, 0.5, 1, 0), kf(2, 0.5, 0.5, 0.5, 0, 0)] } })).out)
  const r = [1, 30, 90].map((f) => buf[(f * W * H + (H / 2) * W + W / 2) * 3])
  check(`main track fade: red ${r.join(' / ')} at start / half-way / after`, r[0] > 200 && Math.abs(r[1] - r[0] / 2) < 16 && r[2] < 10)
}

/** RMS of the exported tone around `t`, relative to the source's own level. */
function levels(file: string) {
  const pcm = run(['-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']).stdout as Buffer
  const s = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength))
  return (t: number) => {
    let sum = 0
    const from = Math.round((t - 0.01) * 48000)
    for (let i = from; i < from + 960; i++) sum += (s[i] ?? 0) ** 2
    return Math.sqrt(sum / 960)
  }
}
const volumeKeyframes = [{ time: 0.5, volume: 0.2 }, { time: 1.5, volume: 2 }, { time: 3, volume: 0 }]
const source = levels(red)(2)
for (const [name, patch] of [
  ['volume', {}],
  ['volume, clip at 1 s', { start: 1 }],
  ['volume at 2x speed', { speed: 2, start: 1 }],
  ['volume reversed', { reversed: true }]
] as [string, Partial<MediaClip>][]) {
  const from = clip('red', { volumeKeyframes })
  const c = retimeClipKeyframes(from, clip('red', { ...patch, volumeKeyframes }))
  const at = levels(c.start ? render(name.replace(/\W/g, ''), clip('grey', { trimOut: 5 }), c).out : render(name.replace(/\W/g, ''), c).out)
  let worst = 0
  for (let t = 0.1; t < c.duration - 0.1; t += 0.1) worst = Math.max(worst, Math.abs(at(c.start + t) / source - clipVolumeAt(c, t)))
  check(`${name}: level within ${worst.toFixed(3)} of the keyframes (0..2)`, worst < 0.08)
}
process.exit(failed ? 1 : 0)
