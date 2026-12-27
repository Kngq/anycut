/**
 * Choppy shutter in the preview (shared/choppy.ts has the rhythm). While playing, the <video> runs
 * on as usual and the frame to stick on is copied when its moment comes; with Smear, the frames
 * just before it are kept too and averaged in, like export's tmix. While paused the <video> is
 * parked on the held frame itself: scrubbing shows it without smear.
 */
type Frame = HTMLVideoElement | HTMLCanvasElement

interface Held {
  shown: CanvasRenderingContext2D
  /** Which held frame `shown` has; '' = none yet. */
  key: string
  /** The latest frames, for the smear; `at` is the clip frame each was taken on. */
  recent: { ctx: CanvasRenderingContext2D; at: number }[]
}

const byClip = new Map<string, Held>()
/** Clips remembered at once: two in a transition plus overlays. */
const MAX_CLIPS = 4
const SHOWN_SIDE = 1920
const RECENT_SIDE = 1280

const newContext = () => document.createElement('canvas').getContext('2d')!

/** Sizes `ctx` like `frame` (at most `side` long) and clears it. */
function fit(ctx: CanvasRenderingContext2D, frame: Frame, side: number): boolean {
  const fw = frame instanceof HTMLVideoElement ? frame.videoWidth : frame.width
  const fh = frame instanceof HTMLVideoElement ? frame.videoHeight : frame.height
  if (!fw || !fh) return false
  const k = Math.min(1, side / Math.max(fw, fh))
  const w = Math.max(1, Math.round(fw * k))
  const h = Math.max(1, Math.round(fh * k))
  if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
    ctx.canvas.width = w
    ctx.canvas.height = h
  } else ctx.clearRect(0, 0, w, h)
  return true
}

function copy(ctx: CanvasRenderingContext2D, frame: Frame, side: number) {
  if (fit(ctx, frame, side)) ctx.drawImage(frame, 0, 0, ctx.canvas.width, ctx.canvas.height)
}

/** Drops what is kept for a clip or layer, so playing it again starts from fresh frames. */
export function forgetChoppy(id: string) {
  byClip.delete(id)
}

/**
 * What to draw for a clip now. `n` is the clip frame playing, `heldN` the one to show, `source`
 * anything that names the picture at heldN (file and source time), `smear` the frames to average.
 */
export function choppyFrame(clipId: string, frame: Frame, n: number, heldN: number, source: string, smear: number, playing: boolean): Frame {
  const key = `${source}|${heldN}|${smear}`
  let held = byClip.get(clipId)
  if (!playing) return held?.key === key ? held.shown.canvas : frame
  held ??= { shown: newContext(), key: '', recent: [] }
  byClip.delete(clipId)
  byClip.set(clipId, held)
  if (byClip.size > MAX_CLIPS) byClip.delete(byClip.keys().next().value as string)

  const { recent, shown } = held
  if (smear > 1) {
    const last = recent[recent.length - 1]
    if (last && last.at > n) recent.length = 0 // jumped back
    if (recent[recent.length - 1]?.at !== n) {
      const slot = recent.length >= smear ? recent.shift()! : { ctx: newContext(), at: n }
      recent.length = Math.min(recent.length, smear - 1)
      slot.at = n
      copy(slot.ctx, frame, RECENT_SIDE)
      recent.push(slot)
    }
  } else recent.length = 0

  if (held.key !== key) {
    held.key = key
    const window = recent.filter((r) => r.at > n - smear)
    if (window.length > 1 && fit(shown, window[window.length - 1].ctx.canvas, RECENT_SIDE)) {
      shown.save()
      shown.globalCompositeOperation = 'lighter'
      shown.globalAlpha = 1 / window.length
      for (const r of window) shown.drawImage(r.ctx.canvas, 0, 0, shown.canvas.width, shown.canvas.height)
      shown.restore()
    } else copy(shown, frame, SHOWN_SIDE)
  }
  return shown.canvas
}
