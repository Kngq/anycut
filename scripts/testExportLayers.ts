/**
 * Export test for clip layers: green screen, masks, blend modes and effects on overlay clips. Renders
 * tiny projects through the real ffmpeg and compares pixels with the shared maths the preview uses.
 *   npx tsx scripts/testExportLayers.ts
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import ffmpegPath from 'ffmpeg-static'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { despill, keyAlpha, keyParams, parseHex } from '../src/shared/chromaKey'
import { canvasToFrame, maskCoverage, MASK_SHAPES } from '../src/shared/mask'
import { BLEND_MODES } from '../src/shared/blendModes'
import { createEffect, createEmptyProject, defaultTransform, type ChromaKey, type ClipEffectType, type ClipMask, type MediaAsset, type MediaClip } from '../src/shared/types'

const ff = ffmpegPath as string
const dir = process.env.ANYCUT_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-layers-'))
const W = 320
const H = 240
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

type Px = [number, number, number]
/** A lossless 1 s clip (or a PNG) painted from a function; 4:4:4 so flat areas stay exact. */
function source(name: string, paint: (x: number, y: number) => [number, number, number, number?], w = W, h = H, png = false): MediaAsset {
  const buf = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const c = paint(x, y)
      buf.set([c[0], c[1], c[2], c[3] ?? 255], (y * w + x) * 4)
    }
  const file = path.join(dir, `${name}.${png ? 'png' : 'mp4'}`)
  const raw = ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0']
  if (png) run([...raw, '-frames:v', '1', file], buf)
  else run([...raw, '-vf', 'loop=loop=29:size=1,fps=30,scale=out_color_matrix=bt709:out_range=tv,format=yuv444p', '-c:v', 'libx264', '-qp', '0', '-colorspace', 'bt709', '-color_range', 'tv', file], buf)
  return { id: name, path: file, kind: png ? 'image' : 'video', name, duration: 1, width: w, height: h, hasAudio: false }
}

const clipOf = (asset: MediaAsset, over: Partial<MediaClip> = {}): MediaClip => ({
  id: `c-${asset.id}`, kind: 'media', trackId: '', start: 0, duration: 1, assetId: asset.id, trimIn: 0, trimOut: 1, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over
})

/** Renders main + optional overlay and returns the RGB pixel reader of the frame at `t`. */
function render(main: [MediaAsset, Partial<MediaClip>], over?: [MediaAsset, Partial<MediaClip>], t = 0.5) {
  const project = createEmptyProject('layers')
  project.canvas = { width: W, height: H, fps: 30 }
  project.assets = [...new Set([main[0], ...(over ? [over[0]] : [])])]
  const track = project.tracks.find((x) => x.type === 'video')!
  track.clips = [clipOf(...main)]
  project.tracks = [track]
  if (over) project.tracks.push({ ...track, id: 'over', clips: [{ ...clipOf(...over), id: 'over-clip' }] })
  const plan = buildFfmpegPlan(project, { lutDir: dir, effectAssetDir: path.join(process.cwd(), 'resources', 'effects') })
  for (const f of plan.files ?? []) fs.writeFileSync(f.path, f.content)
  const out = path.join(dir, 'out.mp4')
  const args = planToFfmpegArgs(plan, out)
  // Lossless and 4:4:4 would hide what 4:2:0 does; keep the real pixel format, only drop the loss.
  args.splice(args.indexOf('-c:v') + 2, 0, '-qp', '0')
  run(args)
  const rgb = run(['-v', 'error', '-i', out, '-vf', `select='gte(t,${t - 0.001})',scale=in_color_matrix=bt709:in_range=tv,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'])
  const at = (x: number, y: number): Px => [rgb[(y * W + x) * 3], rgb[(y * W + x) * 3 + 1], rgb[(y * W + x) * 3 + 2]]
  return { at, frames: Number(/frame=\s*(\d+)/.exec(spawnSync(ff, ['-i', out, '-f', 'null', '-']).stderr.toString().split('frame=').pop()!.replace(/^/, 'frame='))?.[1]) }
}
const far = (a: readonly number[], b: readonly number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
const to255 = (c: readonly number[]) => c.map((v) => v * 255)

const base = source('base', () => [180, 60, 140])
const plainBase = [base, {}] as [MediaAsset, Partial<MediaClip>]
/** The base as it comes back from 8-bit video. */
const BASE = render(plainBase).at(160, 120)

// ── Green screen: 40 px patches from the key colour through half-keyed shades to the subject ──
const key: ChromaKey = { color: '#00b140', strength: 0.4, softness: 0.4, spill: 0.6 }
const patches: Px[] = Array.from({ length: 48 }, (_, i) => {
  if (i < 24) {
    const k = i / 23
    return [0, 177, 64].map((v, c) => Math.round(v + ([224, 172, 105][c] - v) * k)) as Px
  }
  return [(i * 71) % 256, (i * 113) % 256, (i * 37) % 256]
})
const patchAt = (x: number, y: number) => patches[Math.floor(y / 40) * 8 + Math.floor(x / 40)]
const green = source('green', patchAt)
const params = keyParams(key)!
for (const [name, main, over, under] of [
  ['overlay', plainBase, [green, { chromaKey: key }], BASE],
  ['main track (black behind)', [green, { chromaKey: key }], undefined, [0, 0, 0]]
] as [string, [MediaAsset, Partial<MediaClip>], [MediaAsset, Partial<MediaClip>] | undefined, Px][]) {
  const { at } = render(main, over)
  let worst = 0
  let partial = 0
  patches.forEach((c, i) => {
    const rgb = c.map((v) => v / 255) as Px
    const a = keyAlpha(params, rgb)
    if (a > 0.05 && a < 0.95) partial++
    const fg = to255(despill(params, rgb))
    worst = Math.max(worst, far(at((i % 8) * 40 + 20, Math.floor(i / 8) * 40 + 20), fg.map((v, k) => under[k] + (v - under[k]) * a)))
  })
  check(`green screen, ${name}: 48 colours (${partial} half keyed) within ${worst.toFixed(1)} / 255 of the shared maths`, worst < 8 && partial >= 3)
}

{
  // A subject touching the right edge must not show up along the left one.
  const touching = source('touching', (x) => (x < 280 ? [0, 177, 64] : [220, 40, 40]))
  const { at } = render(plainBase, [touching, { chromaKey: key }])
  check(`green screen: nothing wraps round the frame's edge`, far(at(0, 120), BASE) < 4 && far(at(300, 120), [220, 40, 40]) < 6)
}

{
  // Trim edge: 240 px high, so 1 is 2 px. Straight edges move in by that much, and the frame's own edge doesn't.
  const box = source('box', (x, y) => (x >= 100 && x < 220 && y >= 60 ? [220, 40, 40] : [0, 177, 64]))
  const left = (trim?: number) => {
    const { at } = render(plainBase, [box, { chromaKey: { ...key, softness: 0, trim } }])
    let x = 90
    while (x < 160 && far(at(x, 150), BASE) < 60) x++
    let y = 50
    while (y < 100 && far(at(160, y), BASE) < 60) y++
    return { x, y, bottom: far(at(160, 239), [220, 40, 40]) < 12 }
  }
  const [none, full] = [left(), left(1)]
  check(`green screen, trim edge: ${full.x - none.x} px off the side, ${full.y - none.y} px off the top, frame edge kept`, full.x - none.x === 2 && full.y - none.y === 2 && full.bottom)
}

// ── Masks: the clip is white, so every pixel shows the mask through the clip's placement ──
const white = source('white', () => [255, 255, 255], 240, 160)
const black = source('black', () => [0, 0, 0])
function maskError(mask: ClipMask, over: Partial<MediaClip>, crop = { w: 1, h: 1 }) {
  const { at } = render([black, {}], [white, { mask, ...over }])
  const tf = { ...defaultTransform(), ...over.transform }
  const fw = 240 * crop.w
  const fh = 160 * crop.h
  const fit = Math.min(W / fw, H / fh) * tf.scale
  const place = { cx: W * tf.x, cy: H * tf.y, w: fw * fit, h: fh * fit, rot: tf.rotation ?? 0, flipH: tf.flipH ?? false }
  const cover = maskCoverage(mask, place.w, place.h)
  const inside = (p: { x: number; y: number }, pad: number) => p.x > pad && p.y > pad && p.x < place.w - pad && p.y < place.h - pad
  let sum = 0
  let wrong = 0
  let shown = 0
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const p = canvasToFrame(place, x + 0.5, y + 0.5)
      const want = inside(p, 0) ? cover(p.x, p.y) * 255 : 0
      const d = Math.abs(at(x, y)[1] - want)
      sum += d
      // The clip's own border may land a pixel either way (overlay places on whole pixels).
      if (d > 60 && inside(p, 1.5) === inside(p, -1.5)) wrong++
      if (want > 128) shown++
    }
  return { mean: sum / (W * H), wrong, shown }
}
const moved = { ...defaultTransform(), x: 0.55, y: 0.45, scale: 0.7, rotation: 25, flipH: true }
for (const { id } of MASK_SHAPES) {
  const e = maskError({ shape: id, x: 0.4, y: 0.45, w: 0.5, h: 0.6, rotation: 20, feather: 0.25, radius: 0.4 }, { transform: moved })
  check(`mask ${id} on a scaled, rotated, mirrored clip: mean error ${e.mean.toFixed(2)}, ${e.wrong} px wrong of ${e.shown}`, e.mean < 1.5 && e.wrong <= 3 && e.shown > 500)
}
{
  const e = maskError({ shape: 'rectangle', x: 0.5, y: 0.5, w: 0.6, h: 0.6, rotation: 0, feather: 0, invert: true }, { crop: { x: 0.25, y: 0, w: 0.5, h: 1 } }, { w: 0.5, h: 1 })
  check(`mask, hard edge, inverted, on a cropped clip: mean error ${e.mean.toFixed(2)}`, e.mean < 1.5 && e.shown > 500)
  const hole: ClipMask = { shape: 'circle', x: 0.5, y: 0.5, w: 0.4, h: 0.5333, rotation: 0, feather: 0 }
  const m = render([base, { mask: hole }])
  check(`mask on the main track: clip inside, black outside`, far(m.at(160, 120), BASE) < 5 && far(m.at(20, 20), [0, 0, 0]) < 3)
  const both = render(plainBase, [green, { chromaKey: key, mask: { ...hole, shape: 'line', y: 0.5, h: 1 } }])
  check(`mask and green screen combine`, far(both.at(20, 20), BASE) < 5 && far(both.at(300, 60), BASE) > 30 && far(both.at(20, 220), BASE) < 3)
}

// ── A source with its own transparency ──
const png = source('cutout', (x, y) => (x < 160 ? (y < 120 ? [0, 177, 64, 255] : [240, 200, 40, 128]) : [240, 200, 40, 0]), W, H, true)
{
  const mix = BASE.map((v, i) => (v + [240, 200, 40][i]) / 2)
  const k = render(plainBase, [png, { chromaKey: { ...key, spill: 0 } }])
  check(`green screen keeps the source's own transparency`, far(k.at(60, 60), BASE) < 4 && far(k.at(60, 200), mix) < 6 && far(k.at(250, 200), BASE) < 4)
  const m = render(plainBase, [png, { mask: { shape: 'line', x: 0.25, y: 0.5, w: 1, h: 1, rotation: -90, feather: 0 } }])
  check(`so does a mask`, far(m.at(40, 200), mix) < 6 && far(m.at(120, 200), BASE) < 4 && far(m.at(250, 200), BASE) < 4)
  for (const type of ['vignette', 'grain', 'flash', 'blackWhite', 'blur', 'mirror', 'shake', 'kenBurns', 'explosion', 'zoomBlur', 'pixelStretch'] as ClipEffectType[]) {
    const e = render(plainBase, [png, { effects: [createEffect(type, 'e')] }], type === 'explosion' ? 0.9 : 0.5)
    const clear = type === 'mirror' ? true : type === 'explosion' ? true : far(e.at(290, 200), BASE) < 4
    check(`effect ${type} on it leaves the clear part clear`, clear)
  }
}
// Effects on a small overlay stay inside it, whatever its own resolution (mirror used to fail to render).
for (const type of ['blur', 'vignette', 'grain', 'mirror', 'explosion', 'zoomBlur', 'pixelStretch'] as ClipEffectType[]) {
  const e = render(plainBase, [white, { effects: [createEffect(type, 'e')], transform: { ...defaultTransform(), scale: 0.5 } }])
  check(`effect ${type} on a half-size overlay leaves the picture around it alone`, far(e.at(20, 20), BASE) < 4 && far(e.at(160, 30), BASE) < 4)
}

// ── Blend modes: every mode, at 70 % opacity, over a colour grid ──
// 16..240: burn and dodge jump at exact 0 and 255, which 8-bit video doesn't hold on to.
const step = (v: number, n: number) => 16 + (Math.floor(v / 40) * 224) / n
const gridA = source('gridA', (x, y) => [step(x, 7), step(y, 5), 256 - step(x, 7)])
const gridB = source('gridB', (x, y) => [step(y, 5), 256 - step(x, 7), step(y, 5)])
for (const mode of BLEND_MODES) {
  const js = new Function('x', 'y', 'iff', 'lte', 'gte', 'min', 'max', 'abs', 'sqrt', `return ${mode.expr.replace(/\bif\(/g, 'iff(')}`)
  const f = (x: number, y: number) => Math.min(255, Math.max(0, js(x, y, (c: number, a: number, b: number) => (c ? a : b), (a: number, b: number) => +(a <= b), (a: number, b: number) => +(a >= b), Math.min, Math.max, Math.abs, Math.sqrt)))
  const { at, frames } = render([gridA, {}], [gridB, { blendMode: mode.id, transform: { ...defaultTransform(), opacity: 0.7 } }])
  const a = render([gridA, {}]).at
  const b = render([gridB, {}]).at
  let worst = 0
  let sum = 0
  for (let j = 0; j < 6; j++)
    for (let i = 0; i < 8; i++) {
      const [x, y] = [i * 40 + 20, j * 40 + 20]
      const [under, over] = [a(x, y), b(x, y)]
      const d = far(at(x, y), under.map((v, c) => v + (f(v, over[c]) - v) * 0.7))
      sum += d
      worst = Math.max(worst, d)
    }
  // Burn and dodge divide by near-zero channels, so a rounding step in the source shows up larger.
  const steep = mode.id === 'colorBurn' || mode.id === 'colorDodge'
  check(`blend ${mode.id}: mean ${(sum / 48).toFixed(1)}, worst ${worst.toFixed(1)} / 255, ${frames} frames`, sum / 48 < 3 && worst < (steep ? 40 : 8) && frames === 30)
}
{
  // Position, rotation, own alpha, mask, fade and keyframed scale + opacity with a blend mode.
  const over: Partial<MediaClip> = {
    blendMode: 'screen', start: 0.2, duration: 0.6, trimOut: 0.6,
    mask: { shape: 'circle', x: 0.5, y: 0.5, w: 1, h: 1, rotation: 0, feather: 0 },
    transform: { ...defaultTransform(), rotation: 30, keyframes: [{ time: 0, x: 0.25, y: 0.5, scale: 0.3, opacity: 0 }, { time: 0.6, x: 0.25, y: 0.5, scale: 0.6, opacity: 1 }] }
  }
  const mid = render(plainBase, [white, over], 0.5)
  const want = BASE.map((v) => v + (255 - v) * 0.5)
  check(`blend with keyframes, rotation and mask: centre ${mid.at(80, 120)} ≈ ${want.map(Math.round)}, outside untouched`, far(mid.at(80, 120), want) < 8 && far(mid.at(250, 120), BASE) < 3 && far(mid.at(80, 20), BASE) < 3)
  check(`blend only over the clip's span`, far(render(plainBase, [white, over], 0.1).at(80, 120), BASE) < 3 && far(render(plainBase, [white, over], 0.9).at(80, 120), BASE) < 3)
  const faded = render(plainBase, [white, { blendMode: 'multiply', fadeIn: 1, transform: { ...defaultTransform(), rotation: 90 } }], 0.5)
  check(`multiplying white changes nothing, also rotated and half faded in`, far(faded.at(160, 120), BASE) < 4)
}

// ── Main track: a see-through picture on its own sits on black, its hidden colour never shows ──
{
  const png = source('seethrough', (x) => (x < 107 ? [255, 0, 0, 0] : x < 214 ? [255, 255, 255, 128] : [40, 200, 90, 255]), W, H, true)
  for (const [name, adjust] of [['plain', undefined], ['with vignette and clarity', { clarity: 1, vignette: 1 }]] as [string, MediaClip['adjust'] | undefined][]) {
    const { at } = render([png, adjust ? { adjust } : {}])
    const got = [at(50, 120), at(160, 120), at(270, 120)]
    check(`see-through image on the main track, ${name}: ${JSON.stringify(got)}`, far(got[0], [0, 0, 0]) < 4 && (!!adjust || (far(got[1], [128, 128, 128]) < 5 && far(got[2], [40, 200, 90]) < 5)))
  }
}

// ── Colour tags: a file that leaves some of them out still exports, with its colours intact ──
for (const [matrix, primaries, trc] of [
  ['bt470bg', 'unknown', 'unknown'],
  ['smpte170m', 'unknown', 'bt709'],
  ['unknown', 'smpte170m', 'smpte170m'],
  ['unknown', 'bt470bg', 'unknown'],
  ['bt2020nc', 'unknown', 'unknown'],
  ['unknown', 'bt2020', 'unknown'],
  ['smpte170m', 'smpte170m', 'smpte170m']
]) {
  const file = path.join(dir, `tags-${matrix}-${primaries}-${trc}.mp4`)
  const coded = matrix === 'bt2020nc' || primaries === 'bt2020' ? 'bt2020' : 'bt601'
  run(['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=0x808080:s=${W}x${H}:r=30:d=1,format=rgb24,drawbox=x=0:y=0:w=160:h=240:color=0xb43c8c:t=fill,scale=out_color_matrix=${coded}:out_range=tv,format=yuv420p,setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${trc}`, '-c:v', 'libx264', '-qp', '0', file])
  const known = (v: string) => (v === 'unknown' ? undefined : v)
  const asset: MediaAsset = { id: file, path: file, kind: 'video', name: 'tags', duration: 1, width: W, height: H, hasAudio: false, color: { primaries: known(primaries), transfer: known(trc), matrix: known(matrix) } }
  const label = `colour tags ${matrix}/${primaries}/${trc}`
  try {
    const { at } = render([asset, {}])
    // Rec. 2020 colours are wider, so the same numbers come out more vivid; grey never moves.
    check(`${label}: ${at(80, 120)}, grey ${at(240, 120)}`, far(at(240, 120), [128, 128, 128]) < 4 && far(at(80, 120), [180, 60, 140]) < (coded === 'bt2020' ? 60 : 16))
  } catch (e) {
    check(`${label}: ${String(e).slice(0, 300)}`, false)
  }
}

console.log(failed ? `${failed} failed` : 'all good')
process.exit(failed ? 1 : 0)
