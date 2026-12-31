/**
 * Move Track through the app's own export (electron/main/export.ts), so the run that finds movement is
 * included: boxes must sit on the one moving thing, on a clip, on an overlay with transparency and on
 * an effect layer that starts later, and the length must not change.
 *   npx tsx scripts/testExportMoveTrack.ts
 */
import './mockElectron'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { createEffect, createEmptyProject, defaultTransform, type ClipEffect, type EffectClip, type MediaAsset, type MediaClip, type Project, type TransitionType } from '../src/shared/types'

const { exportProject } = await import('../electron/main/export')
const ff = process.env.FFMPEG_BIN || (ffmpegStatic as unknown as string)
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-movetrack-'))
const [W, H, FPS, SECONDS] = [640, 360, 30, 2]
const run = (args: string[]) => {
  const r = spawnSync(ff, ['-v', 'error', ...args], { maxBuffer: 1 << 29 })
  if (r.status !== 0) throw new Error(String(r.stderr).slice(-3000))
  return r.stdout
}
let failed = 0
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}

// A bright square crossing a dark picture from left to right.
const square = (t: number) => 60 + 220 * t
const movingFile = path.join(dir, 'moving.mp4')
run(['-y', '-f', 'lavfi', '-i', `color=0x303030:s=${W}x${H}:r=${FPS}:d=${SECONDS}`, '-f', 'lavfi', '-i', `color=0xb0b0b0:s=60x60:r=${FPS}:d=${SECONDS}`, '-filter_complex', "[0][1]overlay=x='60+220*t':y=150", '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-qp', '4', movingFile])
const alphaFile = path.join(dir, 'moving.mov')
run(['-y', '-f', 'lavfi', '-i', `color=black@0:s=${W}x${H}:r=${FPS}:d=${SECONDS},format=yuva444p10le`, '-f', 'lavfi', '-i', `color=0xb0b0b0:s=60x60:r=${FPS}:d=${SECONDS}`, '-filter_complex', "[0][1]overlay=x='60+220*t':y=150:format=auto", '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', alphaFile])
const asset = (id: string, file: string): MediaAsset => ({ id, path: file, kind: 'video', name: id, duration: SECONDS, width: W, height: H, hasAudio: false })
const moving = asset('moving', movingFile)
const clip = (a: MediaAsset, id: string, over: Partial<MediaClip> = {}): MediaClip => ({ id, kind: 'media', trackId: '', start: 0, duration: SECONDS, assetId: a.id, trimIn: 0, trimOut: SECONDS, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over })

/** Green boxes, so they can be told from the picture. */
const effect = (params: Record<string, number> = {}): ClipEffect => {
  const e = createEffect('moveTrack', 'fx')
  e.params = { ...e.params, color: 0.95 / 3, speed: 1, ...params }
  return e
}

async function render(name: string, fill: (p: Project) => void) {
  const project = createEmptyProject(name)
  project.canvas = { width: W, height: H, fps: FPS }
  project.assets = [moving]
  fill(project)
  const out = path.join(dir, `${name}.mp4`)
  const res = await exportProject(project, out, () => {})
  if (!res.ok) throw new Error(`${name}: ${res.error}`)
  const raw = run(['-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  return Array.from({ length: raw.length / (W * H * 3) }, (_, i) => raw.subarray(i * W * H * 3, (i + 1) * W * H * 3))
}
const main = (p: Project) => p.tracks.find((t) => t.type === 'video')!

/** Where the green is: [left, right, top, bottom], or null. */
function green(f: Buffer): number[] | null {
  let [l, r, t, b] = [W, -1, H, -1]
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3
      if (f[i + 1] - Math.max(f[i], f[i + 2]) < 60) continue
      l = Math.min(l, x)
      r = Math.max(r, x)
      t = Math.min(t, y)
      b = Math.max(b, y)
    }
  return r < 0 ? null : [l, r, t, b]
}
/** Frames `from`..`to` whose green isn't around the square (with room for the hold). */
const strays = (frames: Buffer[], from: number, to: number) => {
  const bad: string[] = []
  for (let n = from; n < to; n++) {
    const g = green(frames[n])
    const x = square(n / FPS)
    if (!g || g[0] < x - 70 || g[1] > x + 130 || g[2] < 100 || g[3] > 260) bad.push(`${n}: ${g}`)
  }
  return bad
}

{
  const f = await render('clip', (p) => (main(p).clips = [clip(moving, 'c', { effects: [effect()] })]))
  const bad = strays(f, 0, f.length)
  check(`on a clip: ${f.length} frames, boxes on the square in all of them ${bad.slice(0, 4).join('; ')}`, f.length === 60 && bad.length === 0)
}
{
  const f = await render('layer', (p) => {
    main(p).clips = [clip(moving, 'c')]
    const layer: EffectClip = { id: 'l', kind: 'effect', trackId: 'fx', start: 1, duration: 0.5, transform: defaultTransform(), effects: [effect(), createEffect('vignette', 'v')] }
    p.tracks.push({ id: 'fx', type: 'effect', name: 'fx', muted: false, hidden: false, clips: [layer] })
  })
  const bad = strays(f, 30, 45)
  const outside = f.filter((x, n) => (n < 30 || n >= 45) && green(x)).length
  check(`on a layer from 1 s to 1.5 s: ${f.length} frames, ${outside} outside it changed ${bad.slice(0, 4).join('; ')}`, f.length === 60 && !bad.length && outside === 0)
}
{
  const f = await render('two', (p) => {
    main(p).clips = [clip(moving, 'a', { duration: 1, trimOut: 1, effects: [effect()] }), clip(moving, 'b', { start: 1, duration: 1, trimIn: 1, effects: [effect({ count: 0 })] })]
  })
  check('two clips keep their own settings', strays(f, 0, 30).length === 0 && f.slice(31).every((x) => !green(x)))
}
for (const type of ['crossfade', 'shutter', 'popshots', 'filmFlare', 'filmErase', 'paperBall'] as TransitionType[]) {
  const f = await render(type, (p) => {
    const second = clip(moving, 'b', { start: 1, duration: 1, trimIn: 1, effects: [effect()], transitionIn: { type, duration: 0.4 } })
    main(p).clips = [clip(moving, 'a', { duration: 1, trimOut: 1 }), second]
  })
  // The square in the second clip is where it was in the first one's file at that moment.
  const late = f.slice(-12)
  check(`with ${type} into the clip: ${f.length} frames, boxes at the end`, late.length === 12 && late.every((x) => green(x)))
}
{
  const f = await render('overlay', (p) => {
    main(p).clips = [clip(moving, 'c', { frozen: true })]
    p.tracks.splice(p.tracks.indexOf(main(p)) + 1, 0, { ...main(p), id: 'over', clips: [clip(moving, 'o', { sourceOverride: { path: alphaFile, kind: 'backgroundRemoved', hasAlpha: true }, effects: [effect()] })] })
  })
  const at = (n: number, x: number, y: number) => [...f[n].subarray((y * W + x) * 3, (y * W + x) * 3 + 3)]
  check(`an overlay stays see-through: ${at(30, 600, 20)}`, f.length === 60 && at(30, 600, 20).every((v) => Math.abs(v - 0x30) < 6))
}
{
  // Nothing but the boxes may change: away from the square the picture stays as it was.
  const bare = await render('bare', (p) => (main(p).clips = [clip(moving, 'c')]))
  const f = await render('looks', (p) => (main(p).clips = [clip(moving, 'c', { effects: [createEffect('moveTrack', 'fx')] })]))
  let worst = 0
  for (let n = 0; n < f.length; n++) for (let i = 0; i < W * 90 * 3; i++) worst = Math.max(worst, Math.abs(f[n][i] - bare[n][i]))
  check(`the default look leaves the rest of the picture alone: ${f.length} frames, largest difference ${worst}`, f.length === 60 && worst < 6)
}
console.log(failed ? `\n${failed} checks failed` : '\nAll Move Track checks passed')
process.exit(failed ? 1 : 0)
