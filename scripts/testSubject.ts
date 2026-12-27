/**
 * "Click a subject" through the real helper, model and ffmpeg (macOS 15+; downloads the 54 MB
 * model into ANYCUT_USER_DATA, or a temp folder, unless it's there already). A disc slides over a
 * busy background: picked in the middle of the clip, it must be cut out on exactly the right
 * frames in both directions, for "keep" and "remove", with the rest of the source left empty.
 * Run: npx tsx scripts/testSubject.ts
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { userData } from './mockElectron'

const dir = path.join(userData, `it's a subject test ${process.pid}`)
fs.mkdirSync(dir, { recursive: true })
const W = 640
const H = 360
const run = (args: string[]) => {
  const r = spawnSync(ffmpegPath as string, ['-hide_banner', '-v', 'error', '-y', ...args], { maxBuffer: 1 << 30 })
  if (r.status !== 0) throw new Error(r.stderr.toString().slice(-800))
  return r.stdout
}
let failed = 0
const check = (label: string, ok: boolean, note = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${note ? ` (${note})` : ''}`)
  if (!ok) failed++
}

const { cancelSubject, cutOutSubject, downloadSubjectModel, endSubjectPick, pickSubject, subjectStatus } = await import('../electron/main/subject')
const status = await subjectStatus()
if (!status.supported) {
  console.log(`skipped: ${status.reason}`)
  process.exit(0)
}
if (!status.downloaded) {
  const res = await downloadSubjectModel()
  check('model downloads and is prepared', res.ok && (await subjectStatus()).downloaded, res.error)
  if (!res.ok) process.exit(1)
}

// 4 s at 30 fps. The disc's centre is at x = 80 + 4n.
const file = path.join(dir, 'disc.mp4')
const cx = (n: number) => 80 + 4 * n
const inDisc = `lt(hypot(X-(80+4*N),Y-180),46)`
run([
  '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30:d=4,hue=s=0.3,format=gbrp,geq=r='if(${inDisc},235,r(X,Y)*0.4)':g='if(${inDisc},70,g(X,Y)*0.4)':b='if(${inDisc},20,b(X,Y)*0.4)'`,
  '-f', 'lavfi', '-i', 'sine=d=4', '-pix_fmt', 'yuv420p', '-crf', '12', '-c:a', 'aac', file
])
const frames = 120

const at = 2 // frame 60
const click = { x: cx(60) / W, y: 0.5, add: true }
const opened = await pickSubject(file, at, [])
check('opens the frame', opened.ok && opened.frame?.length === W * H * 4, opened.error)
const pick = await pickSubject(file, at, [click])
const area = (m: Uint8Array) => m.reduce((n, v) => n + (v > 127 ? 1 : 0), 0)
const disc = Math.PI * 46 * 46
check('a click selects the disc', !!pick.mask && Math.abs(area(pick.mask) / disc - 1) < 0.15, `${pick.mask ? (area(pick.mask) / disc).toFixed(2) : pick.error}`)
const two = await pickSubject(file, at, [click, { ...click, x: click.x + 0.03 }])
check('a second dot on it changes nothing', !!two.mask && Math.abs(area(two.mask) / disc - 1) < 0.15)
const off = await pickSubject(file, at, [click, { ...click, add: false }])
check('taking it away leaves nothing', !!off.mask && area(off.mask) < disc * 0.05)
const [l, r, t, b] = [click.x - 0.12, click.x + 0.12, 0.28, 0.72]
const drawn = await pickSubject(file, at, [{ x: l, y: t, add: true, outline: [{ x: l, y: t }, { x: r, y: t }, { x: r, y: b }, { x: l, y: b }] }])
check('drawing roughly around it finds its edges', !!drawn.mask && Math.abs(area(drawn.mask) / disc - 1) < 0.15, `${drawn.mask ? (area(drawn.mask) / disc).toFixed(2) : drawn.error}`)
endSubjectPick()

/** Where the disc is in each frame's alpha: centre x and area. */
const alphaOf = (f: string, decoder: string[] = []) => {
  const raw = run([...decoder, '-i', f, '-vf', 'alphaextract,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'])
  return Array.from({ length: raw.length / (W * H) }, (_, n) => {
    let sum = 0
    let x = 0
    for (let i = 0; i < W * H; i++) if (raw[n * W * H + i] > 127) (sum++, (x += i % W))
    return { area: sum, x: sum ? x / sum : -1 }
  })
}

const cut = { time: at, clicks: [click], mode: 'keep' as const, from: 1, to: 3 }
let last = 0
let backwards = false
const keep = await cutOutSubject(file, cut, (r) => {
  if (r < last - 1e-9) backwards = true
  last = r
})
check('cut-out finishes', keep.ok, keep.error)
if (keep.ok) {
  check('progress only goes up', !backwards && last === 1)
  for (const [name, f, dec] of [['export', keep.outputPath!, []], ['preview', keep.previewPath!, ['-c:v', 'libvpx-vp9']]] as [string, string, string[]][]) {
    const a = alphaOf(f, dec)
    check(`${name}: same number of frames`, a.length === frames, String(a.length))
    const inside = a.slice(30, 91)
    const worst = Math.max(...inside.map((v, i) => Math.abs(v.x - cx(30 + i))))
    check(`${name}: the mask is on the right frame both ways`, worst < 2, `furthest off ${worst.toFixed(1)} px; one frame is 4 px`)
    check(`${name}: the whole disc, nothing else`, inside.every((v) => Math.abs(v.area / disc - 1) < 0.15))
    check(`${name}: empty outside the clip`, [...a.slice(0, 30), ...a.slice(91)].every((v) => v.area === 0))
  }
  const sound = run(['-i', keep.outputPath!, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', '-'])
  check('keeps its sound', Math.abs(sound.length / 16000 - 4) < 0.1)
  const t0 = Date.now()
  check('the same cut-out again is instant', (await cutOutSubject(file, cut)).ok && Date.now() - t0 < 500)
}
const remove = await cutOutSubject(file, { ...cut, mode: 'remove', from: 1.5, to: 2.5 })
if (remove.ok) {
  const a = alphaOf(remove.outputPath!)
  check('remove: everything but the disc', a.slice(45, 76).every((v) => Math.abs((W * H - v.area) / disc - 1) < 0.15))
} else check('remove finishes', false, remove.error)

const stopping = cutOutSubject(file, { ...cut, to: 3.5 })
setTimeout(cancelSubject, 1500)
const stopped = await stopping
check('Cancel stops it', !stopped.ok && !!stopped.cancelled)
check('and leaves nothing behind', !fs.readdirSync(path.join(userData, 'Cache/mattes')).some((f) => f.includes('.tmp')))

fs.rmSync(dir, { recursive: true, force: true })
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
