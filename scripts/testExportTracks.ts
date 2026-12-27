/**
 * Export smoke test for the track buttons and the main track magnet: gaps render black with the
 * right length, a muted video track is silent, and hiding the main track keeps overlays on time.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { createEmptyProject, defaultTransform, type MediaAsset, type MediaClip, type Project, type Track } from '../src/shared/types'

const ff = ffmpegPath as string
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-tracks-'))
const run = (args: string[]) => {
  const r = spawnSync(ff, args, { encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(r.stderr.split('\n').slice(-15).join('\n'))
  return r
}
const src = path.join(dir, 'src.mp4')
run(['-y', '-f', 'lavfi', '-i', 'color=c=white:size=320x240:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src])

const asset: MediaAsset = { id: 'a', path: src, kind: 'video', name: 'src.mp4', duration: 4, width: 320, height: 240, hasAudio: true }
const clip = (id: string, start: number, duration: number): MediaClip => ({ id, kind: 'media', trackId: '', start, duration, assetId: 'a', trimIn: 0, trimOut: duration, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform() })
const track = (id: string, clips: MediaClip[], patch: Partial<Track> = {}): Track => ({ id, type: 'video', name: id, clips, muted: false, hidden: false, ...patch })
const make = (tracks: Track[]): Project => ({ ...createEmptyProject('tracks'), canvas: { width: 320, height: 240, fps: 30 }, assets: [asset], tracks, mainMagnetOff: true })

function render(name: string, project: Project) {
  const out = path.join(dir, `${name}.mp4`)
  run(planToFfmpegArgs(buildFfmpegPlan(project), out))
  const log = run(['-i', out, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-']).stderr
  const luma = [...log.matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]))
  return { luma, bright: (s: number) => luma[Math.round(s * 30)] > 150, hasAudio: /Audio:/.test(log) }
}

const gap = render('gap', make([track('main', [clip('a', 1, 2), clip('b', 4, 2)])]))
const muted = render('muted', make([track('main', [clip('a', 0, 2)], { muted: true })]))
const hidden = render('hidden', make([track('main', [clip('a', 0, 4)], { hidden: true }), track('over', [clip('b', 1, 2)])]))
const checks: [string, boolean][] = [
  [`gap: ${gap.luma.length} frames ≈ 180`, Math.abs(gap.luma.length - 180) <= 2],
  ['gap: black, clip, black, clip', !gap.bright(0.5) && gap.bright(2) && !gap.bright(3.5) && gap.bright(5)],
  ['muted: picture stays, no sound', muted.bright(1) && !muted.hasAudio],
  [`hidden main: ${hidden.luma.length} frames ≈ 120`, Math.abs(hidden.luma.length - 120) <= 2],
  ['hidden main: overlay only at its own time', !hidden.bright(0.5) && hidden.bright(2) && !hidden.bright(3.5)]
]
let failed = 0
for (const [label, ok] of checks) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}
process.exit(failed ? 1 : 0)
