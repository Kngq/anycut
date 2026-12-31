/**
 * Export test for the effects written once for preview and export (shared/fx): right length, a visible
 * change, nothing drawn outside an overlay clip or on its clear parts, and the skeleton pull-down.
 *   npx tsx scripts/testExportFx.ts
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { RECIPES } from '../src/shared/fx'
import { pullEdge } from '../src/shared/fx/skeletonPull'
import { createEffect, createEmptyProject, defaultTransform, EFFECT_CATALOG, type MediaAsset, type MediaClip } from '../src/shared/types'

const ff = process.env.FFMPEG_BIN || (ffmpegPath as string)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-fx-'))
const [W, H, FRAMES] = [320, 240, 30]
const BASE = [180, 60, 140]
const run = (args: string[], input?: Buffer) => {
  const r = spawnSync(ff, args, { input, maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-12).join('\n').slice(0, 4000))
  return r.stdout
}
let failed = 0
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}

/** A 1 s clip (or an image) painted from a function. */
function source(name: string, paint: (x: number, y: number) => number[], png = false): MediaAsset {
  const buf = Buffer.alloc(W * H * 4)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) buf.set([...paint(x, y), 255].slice(0, 4), (y * W + x) * 4)
  const file = path.join(dir, `${name}.${png ? 'png' : 'mp4'}`)
  const raw = ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-i', 'pipe:0']
  if (png) run([...raw, '-frames:v', '1', file], buf)
  else run([...raw, '-vf', `loop=loop=${FRAMES - 1}:size=1,fps=30,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`, '-c:v', 'libx264', '-qp', '0', '-colorspace', 'bt709', '-color_range', 'tv', file], buf)
  return { id: name, path: file, kind: png ? 'image' : 'video', name, duration: 1, width: W, height: H, hasAudio: false }
}

const clipOf = (asset: MediaAsset, over: Partial<MediaClip> = {}): MediaClip => ({
  id: `c-${asset.id}`, kind: 'media', trackId: '', start: 0, duration: 1, assetId: asset.id, trimIn: 0, trimOut: 1, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over
})

/** Every exported frame of a main clip and an optional clip above it, as RGB. */
function render(main: [MediaAsset, Partial<MediaClip>], over?: [MediaAsset, Partial<MediaClip>]) {
  const project = createEmptyProject('fx')
  project.canvas = { width: W, height: H, fps: 30 }
  project.assets = [...new Set([main[0], ...(over ? [over[0]] : [])])]
  const track = project.tracks.find((x) => x.type === 'video')!
  track.clips = [clipOf(...main)]
  project.tracks = over ? [track, { ...track, id: 'over', clips: [{ ...clipOf(...over), id: 'over-clip' }] }] : [track]
  const plan = buildFfmpegPlan(project, { lutDir: dir, effectAssetDir: path.join(process.cwd(), 'resources', 'effects') })
  for (const f of plan.files ?? []) fs.writeFileSync(f.path, f.content)
  const out = path.join(dir, 'out.mp4')
  const args = planToFfmpegArgs(plan, out)
  args.splice(args.indexOf('-c:v') + 2, 0, '-qp', '0', '-preset', 'ultrafast')
  run(args)
  const rgb = run(['-v', 'error', '-i', out, '-vf', 'scale=in_color_matrix=bt709:in_range=tv,format=rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'])
  const size = W * H * 3
  return { frames: rgb.length / size, at: (n: number, x: number, y: number) => [...rgb.subarray(n * size + (y * W + x) * 3, n * size + (y * W + x) * 3 + 3)] }
}
type Shot = ReturnType<typeof render>
const far = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
/** Largest change between two renders on a coarse grid, over a few frames. */
const change = (a: Shot, b: Shot) => {
  let most = 0
  for (const n of [5, 15, 25]) for (let y = 4; y < H; y += 8) for (let x = 4; x < W; x += 8) most = Math.max(most, far(a.at(n, x, y), b.at(n, x, y)))
  return most
}

const plain = source('plain', () => BASE)
const scene = source('scene', (x, y) => (Math.hypot(x - 90, y - 70) < 18 ? [250, 250, 245] : (x >> 4) % 2 ? [40, 60, 90] : [120, 110, 70]))
const cutout = source('cutout', (x, y) => (x < 160 ? [240, 200, 40, 255] : [y, 200, 40, 0]), true)

const before = render([scene, {}])
const types = EFFECT_CATALOG.map((e) => e.type).filter((t) => RECIPES[t])
check('there are effects to test', types.length > 0)
for (const type of types) {
  const effects = [createEffect(type, 'e')]
  const after = render([scene, { effects }])
  check(`${type}: ${after.frames} frames, changes the picture by ${change(before, after)}`, after.frames === FRAMES && change(before, after) > 20)
  const small = render([plain, {}], [scene, { effects, transform: { ...defaultTransform(), scale: 0.5 } }])
  check(`${type} on a half-size overlay leaves the picture around it alone`, small.frames === FRAMES && [[20, 20], [300, 120], [160, 30]].every(([x, y]) => far(small.at(15, x, y), BASE) < 4))
  const clear = render([plain, {}], [cutout, { effects }])
  check(`${type} leaves the clear part of a cut-out clear`, far(clear.at(15, 280, 120), BASE) < 4 && far(clear.at(15, 60, 120), BASE) > 20)
}

// ── Skeleton pull-down over the clip's last 0.8 s ──
const animations = { out: { id: 'skeleton_pull', duration: 0.8 } }
const edgeAt = (n: number) => Math.round(pullEdge(((n / 30 - 0.2) / 0.8) * 45) * H)
const bony = (s: Shot, n: number, bg: number[]) => {
  let count = 0
  for (let y = edgeAt(n) + 3; y < H; y += 2) for (let x = 0; x < W; x += 2) if (far(s.at(n, x, y), bg) > 60) count++
  return count
}
const GREEN = [40, 160, 70]
const top = source('top', () => GREEN)
const main = render([top, { animations }])
check('skeleton: the clip keeps its length and starts untouched', main.frames === FRAMES && bony(main, 3, GREEN) === 0)
check('skeleton: it walks in', bony(main, 15, GREEN) > 150)
check('skeleton: black above the edge on the main track', edgeAt(26) > 40 && far(main.at(26, 8, edgeAt(26) - 4), [0, 0, 0]) < 4 && far(main.at(26, 8, edgeAt(26) + 4), GREEN) < 6)
for (const [label, over] of [['', {}], [' with a mask', { mask: { shape: 'rectangle', x: 0.5, y: 0.5, w: 1, h: 1, rotation: 0, feather: 0 } }], [' with a blend mode', { blendMode: 'normal' }]] as [string, Partial<MediaClip>][]) {
  const above = render([plain, {}], [top, { animations, ...over }])
  check(`skeleton on an overlay${label}: the picture beneath shows above the edge`, above.frames === FRAMES && far(above.at(26, 8, edgeAt(26) - 4), BASE) < 6 && far(above.at(26, 8, edgeAt(26) + 6), GREEN) < 8 && bony(above, 15, GREEN) > 150)
}
const image = render([plain, {}], [cutout, { animations }])
check('skeleton on a cut-out image: clear stays clear', far(image.at(10, 280, 200), BASE) < 4 && far(image.at(26, 40, edgeAt(26) - 4), BASE) < 6 && far(image.at(26, 40, edgeAt(26) + 6), BASE) > 40)

fs.rmSync(dir, { recursive: true, force: true })
console.log(failed ? `${failed} failed` : 'all good')
process.exit(failed ? 1 : 0)
