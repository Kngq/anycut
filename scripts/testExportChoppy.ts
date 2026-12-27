import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { choppyHeldFrame, choppySmearFrames } from '../src/shared/choppy'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { createEffect, createEmptyProject, defaultTransform, type MediaAsset, type MediaClip } from '../src/shared/types'

/**
 * Choppy shutter through the real ffmpeg: every source frame has its own brightness, so each
 * exported frame tells which source frame(s) it shows. Checks that against shared/choppy.ts (which
 * the preview follows), and that the length doesn't change.
 */
const FFMPEG = process.env.FFMPEG_BIN || (ffmpegStatic as unknown as string)
const WORKDIR = process.env.ANYCUT_TEST_DIR || path.join(process.cwd(), '.scratch-choppy-export')
fs.mkdirSync(WORKDIR, { recursive: true })
const FPS = 30
const FRAMES = 90
const src = path.join(WORKDIR, 'ramp.mp4')

function ff(args: string[]): Buffer {
  const r = spawnSync(FFMPEG, args, { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(String(r.stderr).split('\n').slice(-20).join('\n'))
  return r.stdout
}
ff(['-y', '-f', 'lavfi', '-i', `color=c=black:s=64x64:r=${FPS}:d=${FRAMES / FPS},format=yuv420p,geq=lum='20+2*N':cb=128:cr=128`, '-c:v', 'libx264', '-qp', '0', src])
const level = (n: number) => 20 + 2 * n

const asset: MediaAsset = { id: 'a', path: src, kind: 'video', name: 'ramp', duration: FRAMES / FPS, width: 64, height: 64, hasAudio: false }

function render(name: string, params: Record<string, number>, overlay: boolean) {
  const project = createEmptyProject('choppy')
  project.canvas = { width: 64, height: 64, fps: FPS }
  project.assets = [asset]
  const main = project.tracks.find((t) => t.type === 'video')!
  const track = overlay ? { ...main, id: 'over', clips: [] as MediaClip[] } : main
  if (overlay) project.tracks.splice(project.tracks.indexOf(main) + 1, 0, track)
  const effect = createEffect('choppy', 'fx')
  effect.params = { ...effect.params, ...params }
  track.clips = [
    { id: 'c', kind: 'media', trackId: track.id, start: 0, duration: FRAMES / FPS, assetId: 'a', trimIn: 0, trimOut: FRAMES / FPS, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), effects: [effect] }
  ]
  const out = path.join(WORKDIR, `${name}.mp4`)
  ff(planToFfmpegArgs(buildFfmpegPlan(project), out))
  const raw = ff(['-v', 'error', '-i', out, '-vf', 'format=gray,crop=1:1:32:32', '-f', 'rawvideo', '-pix_fmt', 'gray', '-fps_mode', 'passthrough', '-'])
  return { effect, levels: [...raw] }
}

/** On an effect layer from 1 s to 2 s, over a plain clip. */
function renderLayer(smear: number) {
  const { effect } = render('plain', { smear }, false)
  const project = createEmptyProject('choppy')
  project.canvas = { width: 64, height: 64, fps: FPS }
  project.assets = [asset]
  const main = project.tracks.find((t) => t.type === 'video')!
  main.clips = [
    { id: 'c', kind: 'media', trackId: main.id, start: 0, duration: FRAMES / FPS, assetId: 'a', trimIn: 0, trimOut: FRAMES / FPS, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform() }
  ]
  project.tracks.push({ id: 'fx', type: 'effect', name: 'Effects', muted: false, hidden: false, clips: [{ id: 'l', kind: 'effect', trackId: 'fx', start: 1, duration: 1, transform: defaultTransform(), effects: [effect] }] })
  const out = path.join(WORKDIR, `layer-smear${smear}.mp4`)
  ff(planToFfmpegArgs(buildFfmpegPlan(project), out))
  return { effect, levels: [...ff(['-v', 'error', '-i', out, '-vf', 'format=gray,crop=1:1:32:32', '-f', 'rawvideo', '-pix_fmt', 'gray', '-fps_mode', 'passthrough', '-'])] }
}

let failures = 0
for (const smear of [0, 0.5]) {
  const { effect, levels } = renderLayer(smear)
  const size = choppySmearFrames(effect, FPS)
  const problems = levels.length === FRAMES ? [] : [`${levels.length} frames, expected ${FRAMES}`]
  levels.forEach((got, n) => {
    const inside = n >= FPS && n < 2 * FPS
    let want = level(n)
    if (inside) {
      const held = choppyHeldFrame(effect, n - FPS, FPS)
      want = 0
      for (let i = 0; i < size; i++) want += level(FPS + Math.max(0, held - i)) / size
    }
    const wantGray = ((want - 16) * 255) / 219
    if (Math.abs(got - wantGray) > 2.1) problems.push(`frame ${n}: ${got}, expected ${wantGray.toFixed(1)}`)
  })
  if (problems.length) failures++
  console.log(`${problems.length ? 'FAIL' : 'OK  '} layer-smear${smear}${problems.length ? `\n  ${problems.slice(0, 8).join('\n  ')}` : ''}`)
}
for (const overlay of [false, true]) {
  for (const smear of [0, 0.5]) {
    const name = `${overlay ? 'overlay' : 'main'}-smear${smear}`
    const { effect, levels } = render(name, { smear }, overlay)
    const size = choppySmearFrames(effect, FPS)
    const problems: string[] = []
    if (levels.length !== FRAMES) problems.push(`${levels.length} frames, expected ${FRAMES}`)
    levels.forEach((got, n) => {
      const held = choppyHeldFrame(effect, n, FPS)
      let want = 0
      for (let i = 0; i < size; i++) want += level(Math.max(0, held - i)) / size
      // `gray` is full range; the ramp is written in limited range.
      const wantGray = ((want - 16) * 255) / 219
      if (Math.abs(got - wantGray) > 2.1) problems.push(`frame ${n} (holds ${held}): ${got}, expected ${wantGray.toFixed(1)}`)
    })
    if (problems.length) failures++
    console.log(`${problems.length ? 'FAIL' : 'OK  '} ${name}${problems.length ? `\n  ${problems.slice(0, 8).join('\n  ')}` : ''}`)
  }
}
process.exit(failures ? 1 : 0)
