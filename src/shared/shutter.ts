/**
 * The Shutter transition: a burst of slow-shutter camera smear between two clips.
 *
 * What an editor would otherwise layer by hand (slow-shutter footage, add blending on both ends, a
 * one-frame black and white hit, a keyframed zoom blur over the lot) is generated from the two
 * clips themselves. Over the transition's progress p in 0..1:
 *
 *   zoom blur ramps up ──────────────── peaks ──────────────── ramps back down
 *   outgoing clip │ outgoing + smear │ smear │ smear, B&W │ smear 2 │ incoming + smear 2 │ incoming
 *
 * This file holds the numbers and the ffmpeg form (export); renderer/shutterTransition.ts draws the
 * same steps with Canvas 2D (preview). Change them together.
 */

import { zoomPassLines, zoomPassScale } from './zoomBlur'

/** The burst: five equal steps centred on the cut. */
export const SHUTTER_BURST_START = 0.36
export const SHUTTER_BURST_END = 0.64
/** Long enough that each step lasts a frame at 24 fps. */
export const SHUTTER_DEFAULT_SECONDS = 0.8
/** How far the zoom blur reaches at its peak (0.16 = smeared out to 116 %). */
export const SHUTTER_ZOOM_PEAK = 0.16
/** The clip is squashed to this many columns, by halving, then stretched back: a sideways smear. */
export const SHUTTER_SMEAR_COLUMNS = 12
export const SHUTTER_SMEAR_HALVINGS = 5
export const SHUTTER_SMEAR_ROWS = 90
export const SHUTTER_STREAKS_FILE = 'shutter-streaks.png'

/** clean: just the clip · add: clip + smear · smear: smear alone · mono: smear in black and white.
 *  `clip` 0 = outgoing, 1 = incoming (the smear is always made from that same clip). */
export interface ShutterStep {
  look: 'clean' | 'add' | 'smear' | 'mono'
  clip: 0 | 1
}

const BURST: ShutterStep[] = [
  { look: 'add', clip: 0 },
  { look: 'smear', clip: 0 },
  { look: 'mono', clip: 0 },
  { look: 'smear', clip: 1 },
  { look: 'add', clip: 1 }
]

export function shutterStep(p: number): ShutterStep {
  // The nudge keeps a frame that lands exactly on a step boundary on the same side in preview
  // (a time in seconds) and export (a frame count).
  const u = (p - SHUTTER_BURST_START) / (SHUTTER_BURST_END - SHUTTER_BURST_START) + 1e-6
  if (u < 0) return { look: 'clean', clip: 0 }
  if (u >= 1) return { look: 'clean', clip: 1 }
  return BURST[Math.floor(u * BURST.length)]
}

/** Zoom-blur reach at progress p: linear up to the cut, linear back down. */
export function shutterZoom(p: number): number {
  return SHUTTER_ZOOM_PEAK * (1 - Math.abs(2 * Math.min(Math.max(p, 0), 1) - 1))
}

/** Scale of the zoomed copy in blur pass `pass` (0-based). */
export function shutterPassScale(p: number, pass: number): number {
  return zoomPassScale(shutterZoom(p), pass)
}

/** `enable` expression selecting the frames (of `frames`) whose step matches. */
function framesWhere(frames: number, match: (s: ShutterStep) => boolean): string {
  const runs: string[] = []
  let from = -1
  for (let n = 0; n <= frames; n++) {
    const on = n < frames && match(shutterStep(n / frames))
    if (on && from < 0) from = n
    if (!on && from >= 0) {
      runs.push(`between(n,${from},${n - 1})`)
      from = -1
    }
  }
  return runs.length > 0 ? `'${runs.join('+')}'` : '0'
}

/**
 * Export form. `a` is everything before the cut and `b` the incoming clip; they overlap by
 * `duration` seconds from `offset`, exactly like xfade. Only the overlap is processed: the rest of
 * both streams is passed through and joined back on.
 */
export function shutterSubgraph(o: {
  a: string
  b: string
  out: string
  /** Input index of the streak plate (a looped still at the project fps). */
  streaksInput: number
  width: number
  height: number
  fps: number
  offset: number
  duration: number
  /** Length of the incoming clip, in seconds. */
  incomingDuration: number
  nextLabel: (prefix: string) => string
}): string[] {
  const { width: w, height: h, fps } = o
  const frames = Math.max(1, Math.round(o.duration * fps))
  const first = Math.max(0, Math.round(o.offset * fps))
  const L = (name: string) => o.nextLabel(`shut${name}`)
  const lines: string[] = []
  const toRgb = 'scale=in_color_matrix=bt709:in_range=tv,format=gbrp'
  const toYuv = 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1'

  // Split both streams around the overlap. The overlap is built one frame long (holding the last
  // frame if the clip has run out) and trimmed at the end: `fps` drops the final frame of a
  // blended stream, because blend doesn't report how long that frame lasts.
  const built = frames + 1
  const [aAll, aEnd, bAll, bStart] = [L('a'), L('a'), L('b'), L('b')]
  const [head, tail, body] = [L('head'), L('tail'), L('body')]
  const [clipA, clipB] = [L('clipa'), L('clipb')]
  lines.push(`[${o.a}]split[${aAll}][${aEnd}]`, `[${o.b}]split[${bAll}][${bStart}]`)
  if (first > 0) lines.push(`[${aAll}]trim=end_frame=${first},fps=${fps},format=yuv420p,setsar=1[${head}]`)
  else lines.push(`[${aAll}]nullsink`)
  lines.push(`[${aEnd}]trim=start_frame=${first},setpts=PTS-STARTPTS,fps=${fps},tpad=stop_mode=clone:stop=3,trim=end_frame=${built},${toRgb}[${clipA}]`)
  lines.push(`[${bStart}]trim=end_frame=${built},setpts=PTS-STARTPTS,fps=${fps},tpad=stop_mode=clone:stop=3,trim=end_frame=${built},${toRgb}[${clipB}]`)
  // Joining on an empty stream costs a frame, so skip the rest when the overlap uses it all up.
  const hasTail = Math.round(o.incomingDuration * fps) > frames
  if (hasTail) lines.push(`[${bAll}]trim=start_frame=${frames},setpts=PTS-STARTPTS,fps=${fps},format=yuv420p,setsar=1[${tail}]`)
  else lines.push(`[${bAll}]nullsink`)

  // Smear plates: squash sideways, stretch back, add the light trails (mirrored for the second).
  const side = Math.max(w, h)
  const [streaks0, streaks1] = [L('streak'), L('streak')]
  lines.push(
    `[${o.streaksInput}:v]trim=end_frame=${built},setpts=PTS-STARTPTS,scale=${side}:${side}:flags=bilinear,crop=${w}:${h},setsar=1,format=gbrp,split[${streaks0}][${streaks1}]`
  )
  const plate = (clip: string, streaks: string, flip: boolean) => {
    const [keep, src, smear, lights, out] = [L('keep'), L('src'), L('smear'), L('light'), L('plate')]
    lines.push(`[${clip}]split[${keep}][${src}]`)
    lines.push(
      `[${src}]scale=${SHUTTER_SMEAR_COLUMNS}:${SHUTTER_SMEAR_ROWS}:flags=area,scale=${w}:${h}:flags=bilinear,format=gbrp,setsar=1[${smear}]`
    )
    lines.push(`[${streaks}]${flip ? 'hflip' : 'null'}[${lights}]`)
    lines.push(`[${smear}][${lights}]blend=all_mode=addition[${out}]`)
    return { keep, out }
  }
  const p0 = plate(clipA, streaks0, false)
  const p1 = plate(clipB, streaks1, true)

  // Hard cut between the clips, then lay each plate over the frames that call for it.
  let cur = L('mix')
  lines.push(`[${p0.keep}][${p1.keep}]overlay=format=gbrp:enable=${framesWhere(frames, (s) => s.clip === 1)}[${cur}]`)
  for (const [clip, label] of [
    [0, p0.out],
    [1, p1.out]
  ] as const) {
    const [forAdd, forFull, added, covered] = [L('padd'), L('pfull'), L('mix'), L('mix')]
    lines.push(`[${label}]split[${forAdd}][${forFull}]`)
    lines.push(`[${cur}][${forAdd}]blend=all_mode=addition:enable=${framesWhere(frames, (s) => s.look === 'add' && s.clip === clip)}[${added}]`)
    lines.push(`[${added}][${forFull}]overlay=format=gbrp:enable=${framesWhere(frames, (s) => (s.look === 'smear' || s.look === 'mono') && s.clip === clip)}[${covered}]`)
    cur = covered
  }
  const mono = L('mix')
  const luma = 'rr=.3:rg=.59:rb=.11:gr=.3:gg=.59:gb=.11:br=.3:bg=.59:bb=.11'
  lines.push(`[${cur}]colorchannelmixer=${luma}:enable=${framesWhere(frames, (s) => s.look === 'mono')}[${mono}]`)
  cur = mono

  // Zoom blur over everything. `on` counts output frames from 1.
  const reach = `${SHUTTER_ZOOM_PEAK}*(1-abs(2*(on-1)/${frames}-1))`
  const zoom = zoomPassLines(cur, reach, o.nextLabel)
  lines.push(...zoom.lines)
  cur = zoom.out
  lines.push(`[${cur}]${toYuv},fps=${fps},trim=end_frame=${frames}[${body}]`)

  const parts = [...(first > 0 ? [head] : []), body, ...(hasTail ? [tail] : [])]
  lines.push(`${parts.map((p) => `[${p}]`).join('')}concat=n=${parts.length}:v=1:a=0,fps=${fps}[${o.out}]`)
  return lines
}
