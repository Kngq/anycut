/**
 * Stabilize test through the real ffmpeg and electron/main/stabilize.ts: a synthetic shaky clip
 * must measurably shake less at each level, keep its frames, timing, size and sound; clips with
 * alpha keep it; HDR comes out as Rec. 709; Cancel leaves nothing behind.
 * Run: npx tsx scripts/testStabilize.ts
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { userData } from './mockElectron'
import { buildFfmpegPlan, planToFfmpegArgs } from '../src/shared/ffmpegGraph'
import { createEmptyProject, defaultTransform } from '../src/shared/types'
import { stabilizeGraph, STABILIZE_LEVELS } from '../src/shared/stabilize'

const ff = ffmpegPath as string
const W = 320
const H = 240
const dir = path.join(userData, "it's a test, [1]")
fs.mkdirSync(dir, { recursive: true })
function run(args: string[], cwd?: string): Buffer {
  const r = spawnSync(ff, ['-hide_banner', '-y', ...args], { maxBuffer: 1 << 29, cwd })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-12).join('\n'))
  return r.stdout
}
const stderrOf = (args: string[]) => spawnSync(ff, ['-hide_banner', ...args], { encoding: 'utf8', maxBuffer: 1 << 29 }).stderr
let failed = 0
function check(label: string, ok: boolean) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}

/** Frame-to-frame movement by block matching on the middle of the picture, then its jerkiness
 *  (RMS change of movement between frames): a smooth pan scores 0, shake scores high. `sway` is
 *  how much the speed wanders overall, which also catches slow drifting. */
function shake(file: string, pix = 'gray'): { rms: number; sway: number; frames: number } {
  const raw = run(['-v', 'error', '-i', file, '-vf', pix === 'alpha' ? 'alphaextract,format=gray' : 'format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'])
  const n = Math.floor(raw.length / (W * H))
  const R = 20
  const moves: [number, number][] = []
  const sad = (a: number, b: number, dx: number, dy: number) => {
    let s = 0
    for (let y = 60; y < 180; y += 3) for (let x = 60; x < 260; x += 3) s += Math.abs(raw[a + y * W + x] - raw[b + (y + dy) * W + x + dx])
    return s
  }
  for (let i = 1; i < n; i++) {
    const a = (i - 1) * W * H
    const b = i * W * H
    let best = [0, 0]
    let min = Infinity
    for (let dy = -R; dy <= R; dy++)
      for (let dx = -R; dx <= R; dx++) {
        const s = sad(a, b, dx, dy)
        if (s < min) [min, best] = [s, [dx, dy]]
      }
    const sub = (l: number, r: number) => (l + r - 2 * min > 0 ? (l - r) / (2 * (l + r - 2 * min)) : 0)
    const [x, y] = best
    moves.push([x + sub(sad(a, b, x - 1, y), sad(a, b, x + 1, y)), y + sub(sad(a, b, x, y - 1), sad(a, b, x, y + 1))])
  }
  let sum = 0
  for (let i = 1; i < moves.length; i++) sum += (moves[i][0] - moves[i - 1][0]) ** 2 + (moves[i][1] - moves[i - 1][1]) ** 2
  const mean = [0, 1].map((k) => moves.reduce((t, m) => t + m[k], 0) / moves.length)
  const sway = Math.sqrt(moves.reduce((t, m) => t + (m[0] - mean[0]) ** 2 + (m[1] - mean[1]) ** 2, 0) / moves.length)
  return { rms: Math.sqrt(sum / (moves.length - 1)), sway, frames: n }
}
const pts = (file: string) => [...stderrOf(['-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-fps_mode', 'passthrough', '-f', 'null', '-']).matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]))
const meanVolume = (file: string) => Number(/mean_volume: (-?[\d.]+)/.exec(stderrOf(['-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-']))?.[1])

async function main() {
  const { stabilize, stabilizeSupport, cancelStabilize } = await import('../electron/main/stabilize')
  // The bundled ffmpeg differs per platform: the Mac one has no vidstab, so stabilize() uses the
  // simpler deshake there. deshake must steady every clip too, but its levels only differ in how
  // much they crop, and it gains less on footage that already has motion blur.
  const engine = await stabilizeSupport()
  const vidstab = engine === 'vidstab'
  console.log('engine:', engine)

  // A detailed still, slowly panned, with hand-like jitter.
  const still = path.join(dir, 'still.png')
  run(['-f', 'lavfi', '-i', 'mandelbrot=size=640x480:rate=1:start_scale=0.02', '-frames:v', '1', '-vf', 'noise=alls=60:allf=u,gblur=sigma=1.6,eq=contrast=1.6', still])
  const x = "150+n*0.4+5*sin(n*1.3)+4*sin(n*2.3+1)+9*sin(n*0.12)"
  const y = "110+5*sin(n*1.7+2)+4*sin(n*2.9)+7*sin(n*0.1+1)"
  const crop = `crop=${W}:${H}:x='${x}':y='${y}'`
  const src = path.join(dir, "shaky, clip's [take 1].mp4")
  run(['-loop', '1', '-framerate', '30', '-t', '3', '-i', still, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-vf', `${crop},format=yuv420p`, '-c:v', 'libx264', '-crf', '12', '-c:a', 'aac', src])
  const before = shake(src)
  console.log(`source: shake ${before.rms.toFixed(2)} px, ${before.frames} frames`)

  const scores: number[] = []
  const srcPts = pts(src)
  for (const { id } of STABILIZE_LEVELS) {
    let last = 0
    const r = await stabilize(src, id, (p) => (last = p))
    if (!r.ok) throw new Error(r.error)
    const s = shake(r.outputPath!)
    scores.push(s.sway)
    check(`${id}: shake ${before.rms.toFixed(2)} → ${s.rms.toFixed(2)} px, sway ${before.sway.toFixed(2)} → ${s.sway.toFixed(2)}`, s.rms < before.rms * 0.6)
    check(`${id}: ${s.frames} frames, same as the source; progress ended at ${last}`, s.frames === before.frames && last === 1)
    const p = pts(r.outputPath!)
    check(`${id}: same timestamps`, p.length === srcPts.length && p.every((t, i) => Math.abs(t - srcPts[i]) < 0.002))
    check(`${id}: sound kept (${meanVolume(r.outputPath!)} dB)`, Math.abs(meanVolume(r.outputPath!) - meanVolume(src)) < 0.5)
  }
  if (vidstab) check(`each level is steadier than the one before: ${scores.map((v) => v.toFixed(2)).join(' > ')}`, scores[0] > scores[1] && scores[1] > scores[2])

  // Variable frame rate: timestamps still match.
  const vfr = path.join(dir, 'vfr.mp4')
  run(['-i', src, '-an', '-vf', "select='not(eq(mod(n,7),3))'", '-fps_mode', 'passthrough', '-c:v', 'libx264', vfr])
  const v = await stabilize(vfr, 'recommended')
  const [a, b] = [pts(vfr), pts(v.outputPath!)]
  check(`variable frame rate keeps every timestamp (${b.length})`, a.length === b.length && a.every((t, i) => Math.abs(t - b[i]) < 0.003))

  // Alpha: a shaky matte (white disc) over the same footage moves with the picture.
  const alphaSrc = path.join(dir, 'alpha.mov')
  const disc = `color=c=black:s=640x480:r=30:d=2,format=gray,geq=lum='255*lt(hypot(X-320,Y-230),70)',${crop}`
  run(['-loop', '1', '-framerate', '30', '-t', '2', '-i', still, '-filter_complex', `[0:v]${crop},format=yuv444p[c];${disc}[a];[c][a]alphamerge[o]`, '-map', '[o]', '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', alphaSrc])
  const al = await stabilize(alphaSrc, 'recommended')
  if (!al.ok) throw new Error(al.error)
  const [a0, a1, c1] = [shake(alphaSrc, 'alpha'), shake(al.outputPath!, 'alpha'), shake(al.outputPath!)]
  check(`alpha source: bake has alpha + a WebM preview`, !!al.hasAlpha && al.outputPath!.endsWith('.mov') && fs.existsSync(al.previewPath!))
  check(`alpha steadied with the picture: ${a0.rms.toFixed(2)} → ${a1.rms.toFixed(2)} px (picture ${c1.rms.toFixed(2)})`, a1.rms < a0.rms * 0.6 && c1.rms < a0.rms * 0.6)

  // The deshake fallback, run directly so it's also covered where ffmpeg has vidstab.
  for (const alpha of [false, true]) {
    const out = path.join(dir, alpha ? 'deshake.mov' : 'deshake.mp4')
    const graph = stabilizeGraph({ engine: 'deshake', level: 'recommended', file: '', fps: 30, width: W, height: H, alpha, colorFilters: '' })
    run(['-i', alpha ? alphaSrc : src, '-filter_complex', graph, '-map', '[out]', '-fps_mode', 'passthrough', ...(alpha ? ['-c:v', 'prores_ks', '-pix_fmt', 'yuva444p10le'] : ['-crf', '12']), out])
    const s = shake(out)
    check(`deshake fallback${alpha ? ' (alpha)' : ''}: shake ${before.rms.toFixed(2)} → ${s.rms.toFixed(2)} px`, s.rms < before.rms * 0.75)
    if (alpha) {
      const m = shake(out, 'alpha')
      check(`deshake fallback moves alpha with the picture (${m.rms.toFixed(2)} px)`, m.rms < a0.rms * 0.75)
    }
  }

  // HDR (HLG) source: tone-mapped once and tagged Rec. 709.
  const hdr = path.join(dir, 'hdr.mp4')
  run(['-i', src, '-t', '1', '-an', '-vf', 'format=yuv420p10le', '-c:v', 'libx265', '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', hdr])
  const h = await stabilize(hdr, 'minimumCut')
  if (!h.ok) throw new Error(h.error)
  check('HDR source comes out as 8-bit Rec. 709', /yuv420p\(tv, bt709/.test(stderrOf(['-i', h.outputPath!])))

  // Odd-sized source (H.264 4:2:0 output needs even sizes).
  const odd = path.join(dir, 'odd.mkv')
  run(['-i', src, '-t', '1', '-vf', 'crop=301:201,format=yuv444p', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', odd])
  const o = await stabilize(odd, 'recommended')
  check(`odd-sized source works (${o.error ?? 'ok'})`, o.ok && /300x200/.test(stderrOf(['-i', o.outputPath!])))

  // Stacked with motion blur, both ways round, and on a background-removed (alpha) source.
  const { motionBlur } = await import('../electron/main/motionBlur')
  const blur = { blur: 60, blend: 0, direction: 'both', times: 1 } as const
  const short = path.join(dir, 'short.mp4')
  run(['-i', src, '-t', '1', '-c:v', 'libx264', '-crf', '12', '-c:a', 'aac', short])
  const rough = shake(short)
  const steady = await stabilize(short, 'recommended')
  const blurOnSteady = await motionBlur(steady.outputPath!, blur)
  const blurred = await motionBlur(short, blur)
  const steadyOnBlur = await stabilize(blurred.outputPath!, 'recommended')
  for (const [label, r, limit] of [['motion blur over stabilized', blurOnSteady, 0.6], ['stabilized over motion blur', steadyOnBlur, vidstab ? 0.6 : 1]] as const) {
    if (!r.ok) throw new Error(`${label}: ${r.error}`)
    const s = shake(r.outputPath!)
    check(`${label}: ${rough.rms.toFixed(2)} → ${s.rms.toFixed(2)} px, ${s.frames} frames, sound kept`, s.rms < rough.rms * limit && s.frames === rough.frames && meanVolume(r.outputPath!) > -30)
  }

  // Export plays the stabilized picture for the clip's own range, with the original sound.
  const project = createEmptyProject('stabilized')
  project.canvas = { width: W, height: H, fps: 30 }
  project.assets = [{ id: 'a', path: src, kind: 'video', name: 'src', duration: 3, width: W, height: H, hasAudio: true }]
  const cached = await stabilize(src, 'recommended')
  project.tracks[0].clips = [
    {
      id: 'c', kind: 'media', trackId: project.tracks[0].id, start: 0, duration: 2, assetId: 'a', trimIn: 0.5, trimOut: 2.5, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(),
      sourceOverride: { path: cached.outputPath!, kind: 'stabilized', hasAlpha: false, stabilize: { level: 'recommended' } }
    }
  ]
  const exported = path.join(dir, 'export.mp4')
  run(planToFfmpegArgs(buildFfmpegPlan(project), exported))
  const e = shake(exported)
  check(`export: shake ${e.rms.toFixed(2)} px, ${e.frames} frames, sound ${meanVolume(exported)} dB`, e.rms < before.rms * 0.3 && e.frames === 60 && meanVolume(exported) > -30)

  // Cached second run, and cancel.
  const t0 = Date.now()
  await stabilize(src, 'recommended')
  check(`second run comes from the cache (${Date.now() - t0} ms)`, Date.now() - t0 < 1000)
  // Cancel a long clip as soon as its partial file appears, however fast this machine is.
  const other = path.join(dir, 'other.mp4')
  run(['-stream_loop', '19', '-i', src, '-c', 'copy', other])
  const partials = () => fs.readdirSync(path.join(userData, 'Cache', 'stabilized')).filter((f) => f.includes('.tmp'))
  let finished = false
  const p = stabilize(other, 'mostStable').finally(() => (finished = true))
  while (!finished && partials().length === 0) await new Promise((r) => setTimeout(r, 5))
  const sawPartial = partials().length > 0
  cancelStabilize()
  const c = await p
  check(`cancel stops it mid-way (${sawPartial}) and leaves no partial files (${partials().length})`, sawPartial && !c.ok && !!c.cancelled && partials().length === 0)
  // Cancel pressed at once, before ffmpeg has started.
  const early = path.join(dir, 'early.mp4')
  fs.copyFileSync(other, early)
  const e0 = stabilize(early, 'mostStable')
  cancelStabilize()
  const ec = await e0
  check(`cancel at the very start stops it too (${partials().length} partial files)`, !ec.ok && !!ec.cancelled && partials().length === 0)

  if (!process.env.ANYCUT_KEEP) fs.rmSync(userData, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
void main().catch((e) => {
  console.error(e)
  process.exit(1)
})
