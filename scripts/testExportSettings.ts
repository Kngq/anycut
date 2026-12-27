/**
 * Export dialog settings through the real ffmpeg and electron/main/export.ts: size, frame rate,
 * codec tags, quality, text overlay timing after an fps change, audio-only files, cancel, and not
 * writing over the project's own media. Run: npx tsx scripts/testExportSettings.ts
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
// @ts-expect-error - no types published
import ffprobeStatic from 'ffprobe-static'
import { userData } from './mockElectron'
import { DEFAULT_EXPORT_SETTINGS as D } from '../src/shared/exportSettings'
import { createEmptyProject, defaultTransform, type ExportSettings, type MediaAsset, type MediaClip } from '../src/shared/types'

const ff = ffmpegPath as string
fs.mkdirSync(userData, { recursive: true })
const at = (f: string) => path.join(userData, f)
const run = (args: string[]) => {
  const r = spawnSync(ff, ['-hide_banner', '-y', ...args], { maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(r.stderr.toString().split('\n').slice(-12).join('\n'))
  return r
}
function probe(file: string) {
  const r = spawnSync((ffprobeStatic as { path: string }).path, ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' })
  const j = JSON.parse(r.stdout) as { streams: Record<string, string>[]; format: { duration: string } }
  return { v: j.streams.find((s) => s.codec_type === 'video'), a: j.streams.find((s) => s.codec_type === 'audio'), duration: Number(j.format.duration) }
}
/** Mean luma of the top-left corner for each frame. */
const corner = (file: string) => {
  const raw = run(['-v', 'error', '-i', file, '-vf', 'crop=iw/8:ih/8:0:0,scale=8:8,format=gray', '-f', 'rawvideo', '-']).stdout
  return Array.from({ length: raw.length / 64 }, (_, i) => raw.subarray(i * 64, i * 64 + 64).reduce((s, x) => s + x, 0) / 64)
}
let failed = 0
function check(label: string, ok: boolean) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed++
}
const leftovers = () => fs.readdirSync(userData).filter((f) => f.startsWith('.anycut-export'))

async function main() {
  const { exportProject, cancelExport, exportTarget } = await import('../electron/main/export')
  const src = at('src.mp4')
  run(['-f', 'lavfi', '-i', 'color=c=0x303030:s=320x240:r=30:d=2', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-filter_complex', '[0][1]overlay=80:60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src])
  const project = createEmptyProject('p')
  project.canvas = { width: 320, height: 240, fps: 30 }
  const asset: MediaAsset = { id: 'a', path: src, kind: 'video', name: 'src.mp4', duration: 2, width: 320, height: 240, hasAudio: true }
  project.assets = [asset]
  const clip: MediaClip = { id: 'c', kind: 'media', trackId: project.tracks[0].id, start: 0, duration: 2, assetId: 'a', trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform() }
  project.tracks[0].clips = [clip]
  // The renderer's text overlay: a white corner from frame 30 to 44 (1.0 s to 1.5 s) at project fps.
  fs.mkdirSync(at('text'), { recursive: true })
  run(['-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=30:d=2', '-vf', "format=rgba,geq=r=255:g=255:b=255:a='255*lt(X,60)*lt(Y,50)*between(N,30,44)'", '-start_number', '0', at('text/%06d.png')])
  const overlay = { pattern: at('text/%06d.png'), fps: 30 }

  const go = async (name: string, s?: Partial<ExportSettings>, text = false, range?: { start: number; end: number }) => {
    const r = await exportProject(project, at(name), () => {}, text ? overlay : undefined, range, s ? { ...D, ...s } : undefined)
    if (!r.ok) throw new Error(`${name}: ${r.error}`)
    return probe(at(name))
  }

  await go('today.mp4')
  const base = await go('default.mp4', {})
  check('dialog defaults give the same file as an export without settings', fs.readFileSync(at('today.mp4')).equals(fs.readFileSync(at('default.mp4'))))
  check(`default: ${base.v!.codec_name} ${base.v!.width}x${base.v!.height} ${base.v!.nb_read_frames} frames`, base.v!.codec_name === 'h264' && base.v!.nb_read_frames === '60')

  const hevc = await go('hevc.mov', { format: 'mov', codec: 'hevc', resolution: 480 })
  check(`HEVC MOV at 480p: ${hevc.v!.codec_name} ${hevc.v!.codec_tag_string} ${hevc.v!.width}x${hevc.v!.height} ${hevc.v!.color_space}`, hevc.v!.codec_tag_string === 'hvc1' && String(hevc.v!.width) === '640' && String(hevc.v!.height) === '480' && hevc.v!.color_space === 'bt709')

  for (const fps of [24, 25, 50, 60] as const) {
    const p = await go(`fps${fps}.mp4`, { fps }, true)
    const lit = corner(at(`fps${fps}.mp4`)).map((y, i) => (y > 140 ? i / fps : -1)).filter((t) => t >= 0)
    check(`${fps} fps: ${p.v!.nb_read_frames} frames, text on from ${lit[0]?.toFixed(3)} to ${(lit[lit.length - 1] + 1 / fps).toFixed(3)} s`, p.v!.r_frame_rate === `${fps}/1` && Math.abs(Number(p.v!.nb_read_frames) - 2 * fps) <= 1 && Math.abs(lit[0] - 1) <= 1 / fps && Math.abs(lit[lit.length - 1] + 1 / fps - 1.5) <= 1 / fps)
  }

  const bytes = (f: string) => fs.statSync(at(f)).size
  for (const codec of ['h264', 'hevc'] as const) {
    for (const quality of ['lower', 'recommended', 'higher'] as const) await go(`${codec}-${quality}.mp4`, { codec, quality })
    const s = ['lower', 'recommended', 'higher'].map((q) => bytes(`${codec}-${q}.mp4`))
    check(`${codec} quality changes size: ${s.join(' < ')}`, s[0] < s[1] && s[1] < s[2])
  }
  await go('custom.mp4', { quality: 'custom', bitrateMbps: 0.5, resolution: 720 })
  const kbps = (bytes('custom.mp4') * 8) / 2 / 1000
  check(`custom 0.5 Mbit/s gives ${kbps.toFixed(0)} kbit/s in all`, kbps < 1000)

  for (const [format, codec] of [['mp3', 'mp3'], ['wav', 'pcm_s16le'], ['m4a', 'aac'], ['flac', 'flac']] as const) {
    const p = await go(`sound.${format}`, { format })
    check(`${format}: ${p.a?.codec_name}, no picture, ${p.duration.toFixed(2)} s (project 2 s, sound 1.5 s)`, p.a?.codec_name === codec && !p.v && Math.abs(p.duration - 2) < 0.1)
  }
  const part = await go('range.wav', { format: 'wav' }, false, { start: 0.5, end: 1.25 })
  check(`range export: ${part.duration.toFixed(3)} s`, Math.abs(part.duration - 0.75) < 0.01)

  clip.muted = true
  const silent = await exportProject(project, at('silent.mp3'), () => {}, undefined, undefined, { ...D, format: 'mp3' })
  check(`no sound: "${silent.error}"`, !silent.ok && /no sound/.test(silent.error ?? '') && !fs.existsSync(at('silent.mp3')))
  clip.muted = false

  const before = fs.readFileSync(src)
  const self = await exportProject(project, src, () => {})
  check(`won't overwrite its own media: "${self.error}"`, !self.ok && fs.readFileSync(src).equals(before))

  // Cancel: the older file with that name survives and nothing partial is left.
  fs.writeFileSync(at('old.mp4'), 'older export')
  let sawPartial = false
  const running = exportProject(project, at('old.mp4'), () => {}, undefined, undefined, { ...D, codec: 'hevc', resolution: 2160, fps: 60, quality: 'higher' })
  await new Promise((r) => setTimeout(r, 1200))
  sawPartial = leftovers().length > 0
  cancelExport()
  const c = await running
  check(`cancel: stopped (${c.cancelled}), partial file existed (${sawPartial}) and is gone (${leftovers().length === 0}), old file kept`, !!c.cancelled && sawPartial && leftovers().length === 0 && fs.readFileSync(at('old.mp4'), 'utf8') === 'older export')
  check('exporting works again after a cancel', (await exportProject(project, at('after.mp4'), () => {})).ok)

  const t = await exportTarget(userData, 'default.mp4', 'mp4')
  check('a taken name is reported', t.exists && t.path === at('default.mp4'))

  if (!process.env.ANYCUT_KEEP) fs.rmSync(userData, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
void main().catch((e) => {
  console.error(e)
  process.exit(1)
})
