/**
 * Export test for effect layers (src/shared/effectLayers.ts): which frames and which tracks a layer
 * changes, and that every effect works as one; and for split screens (src/shared/splitScreen.ts): both
 * sides are filled right up to the divider. Renders tiny projects through the real ffmpeg.
 *   npx tsx scripts/testExportEffectLayers.ts
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { editSplit, settleSplits } from '../src/shared/splitScreen'
import { EFFECT_CATALOG, createEffect, createEmptyProject, defaultTransform, type ClipEffectType, type EffectClip, type MediaAsset, type MediaClip, type Track } from '../src/shared/types'

const ff = process.env.FFMPEG_BIN || (ffmpegStatic as string)
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-effect-layers-'))
const [W, H, FPS] = [320, 240, 30]
const run = (args: string[]) => {
  const r = spawnSync(ff, args, { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-12).join('\n').slice(0, 4000))
  return r.stdout
}
let failed = 0
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}

function flat(name: string, color: string, W = 320, H = 240): MediaAsset {
  const file = path.join(dir, `${name}.mp4`)
  run(['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${FPS}:d=2`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-qp', '0', file])
  return { id: name, path: file, kind: 'video', name, duration: 2, width: W, height: H, hasAudio: false }
}
const clip = (asset: MediaAsset, start: number, duration: number, over: Partial<MediaClip> = {}): MediaClip => ({
  id: `${asset.id}-${start}`, kind: 'media', trackId: '', start, duration, assetId: asset.id, trimIn: 0, trimOut: duration, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over
})
const layer = (types: ClipEffectType[], start: number, duration: number, over: Partial<EffectClip> = {}): EffectClip => ({
  id: `l-${start}`, kind: 'effect', trackId: '', start, duration, transform: defaultTransform(), effects: types.map((t, i) => createEffect(t, `e${i}`)), ...over
})
const track = (id: string, type: Track['type'], clips: Track['clips'], over: Partial<Track> = {}): Track => ({ id, type, name: id, clips, muted: false, hidden: false, ...over })

/** Every frame of the export as rgb24. */
function render(assets: MediaAsset[], tracks: Track[]): Buffer[] {
  const project = { ...createEmptyProject('layers'), assets, tracks }
  project.canvas = { width: W, height: H, fps: FPS }
  const plan = buildFfmpegPlan(project, { lutDir: dir, effectAssetDir: path.join(process.cwd(), 'resources', 'effects') })
  for (const f of plan.files ?? []) fs.writeFileSync(f.path, f.content)
  const out = path.join(dir, 'out.mp4')
  run(planToFfmpegArgs(plan, out))
  const raw = run(['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  return Array.from({ length: raw.length / (W * H * 3) }, (_, i) => raw.subarray(i * W * H * 3, (i + 1) * W * H * 3))
}
const px = (f: Buffer, x: number, y: number) => [...f.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)]
const grey = (p: number[]) => Math.max(...p) - Math.min(...p) < 12
/** Frame numbers whose pixel at (x, y) is grey, as "first-last (count)". */
const greyFrames = (frames: Buffer[], x: number, y: number) => {
  const hit = frames.flatMap((f, i) => (grey(px(f, x, y)) ? [i] : []))
  return hit.length ? `${hit[0]}-${hit[hit.length - 1]} (${hit.length})` : 'none'
}

const red = flat('red', '0xb43c3c')
const blue = flat('blue', '0x3c50b4')
const green = flat('green', '0x3cb450')
const roll = track('v', 'video', [clip(red, 0, 1), clip(blue, 1, 1)])
const small = { transform: { ...defaultTransform(), x: 0.8, y: 0.8, scale: 0.25 } }

{
  const under = track('v2', 'video', [clip(green, 0, 2, small)])
  const over = track('v3', 'video', [clip(green, 0, 2, { transform: { ...small.transform, x: 0.2 } })])
  const f = render([red, blue, green], [roll, under, track('fx', 'effect', [layer(['blackWhite'], 0.5, 1)]), over])
  check(`60 frames come out (${f.length})`, f.length === 60)
  check(`a layer over a cut changes exactly its own frames: ${greyFrames(f, 160, 60)}`, greyFrames(f, 160, 60) === '15-44 (30)')
  check(`and the overlay beneath it: ${greyFrames(f, 256, 192)}`, greyFrames(f, 256, 192) === '15-44 (30)')
  check(`but not the overlay above it: ${greyFrames(f, 64, 192)}`, greyFrames(f, 64, 192) === 'none')
}
{
  const f = render([red, blue], [roll, track('fx', 'effect', [layer(['blackWhite'], 0, 0.5), layer(['blackWhite'], 1.71, 3)])])
  check(`layers at the very start and past the end: ${greyFrames(f, 160, 60)} of ${f.length}`, greyFrames(f, 160, 60) === '0-59 (23)' && f.length === 60)
}
for (const [name, tr] of [
  ['hidden row', track('fx', 'effect', [layer(['blackWhite'], 0, 2)], { hidden: true })],
  ['deactivated layer', track('fx', 'effect', [layer(['blackWhite'], 0, 2, { disabled: true })])],
  ['layer after the video', track('fx', 'effect', [layer(['blackWhite'], 2, 1)])]
] as [string, Track][]) check(`${name}: nothing changes`, greyFrames(render([red, blue], [roll, tr]), 160, 60) === 'none')

for (const { type } of EFFECT_CATALOG) {
  const f = render([red, blue], [roll, track('fx', 'effect', [layer([type, 'blackWhite'], 0.5, 1)])])
  check(`${type} works as a layer, stacked with another`, f.length === 60 && !grey(px(f[14], 160, 120)) && !grey(px(f[45], 160, 120)) && grey(px(f[20], 160, 120)))
}

// Odd source sizes and dividers, so rounding has every chance to leave a gap.
const [top, bottom] = [flat('tall', '0xb43c3c', 182, 326), flat('wide', '0x3c50b4', 854, 480)]
for (const layout of ['rows', 'columns'] as const)
  for (const ratio of [0.337, 0.5, 0.81]) {
    const pane = (a: MediaAsset, slot: 0 | 1) => clip(a, 0, 0.2, { split: { id: 's', slot, ratio, layout, zoom: 1, fx: 1, fy: 0, before: { transform: defaultTransform() } } })
    const base = { ...createEmptyProject('split'), assets: [top, bottom], tracks: [track('v', 'video', [pane(bottom, 1)]), track('o', 'video', [pane(top, 0)])], canvas: { width: W, height: H, fps: FPS } }
    const p = settleSplits(editSplit(base, 's', {}))
    const f = render(p.assets, p.tracks)[3]
    let wrong = 0
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const d = layout === 'rows' ? y + 0.5 - H * ratio : x + 0.5 - W * ratio
        if (Math.abs(d) < 9) {
          if (Math.max(...px(f, x, y)) < 100) wrong++ // at the divider: either side, but no gap
        } else if (Math.max(...px(f, x, y).map((v, c) => Math.abs(v - (d < 0 ? [180, 60, 60] : [60, 80, 180])[c]))) > 20) wrong++
      }
    check(`split screen, ${layout} at ${ratio}: ${wrong} pixels wrong`, wrong === 0)
  }

console.log(failed ? `\n${failed} checks failed` : '\nAll effect layer and split screen checks passed')
process.exit(failed ? 1 : 0)
