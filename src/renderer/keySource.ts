/**
 * The untouched footage behind a green screen colour pick. While a clip is being picked from (or its
 * backdrop looked for), the preview's render loop offers the frame it is about to draw, so colours come
 * from the clip itself: not from its filter, or from text and clips lying over it.
 */
import { autoStrength, DEFAULT_CHROMA_KEY, findBackdrop } from '@shared/chromaKey'
import { isFullCrop, type ClipCrop, type MediaClip } from '@shared/types'
import { findMediaClip } from './editProject'
import { useKeyPicker } from './state/layerUiStore'
import { useProjectStore } from './state/projectStore'

type Frame = HTMLVideoElement | HTMLImageElement | HTMLCanvasElement
interface Source {
  clipId: string
  frame: Frame
  /** The cropped picture inside the frame, in its pixels. */
  x: number
  y: number
  w: number
  h: number
}
let latest: Source | null = null
let waiting: { clipId: string; done: (s: Source | null) => void } | null = null

/** Called by the render loop for each clip it draws. */
export function offerKeySource(clip: MediaClip, frame: Frame) {
  if (useKeyPicker.getState().clipId !== clip.id && waiting?.clipId !== clip.id) return
  const [fw, fh] =
    frame instanceof HTMLVideoElement ? [frame.videoWidth, frame.videoHeight] : frame instanceof HTMLImageElement ? [frame.naturalWidth, frame.naturalHeight] : [frame.width, frame.height]
  if (!fw || !fh) return
  const c: ClipCrop = clip.crop && !isFullCrop(clip.crop) ? clip.crop : { x: 0, y: 0, w: 1, h: 1 }
  latest = { clipId: clip.id, frame, x: c.x * fw, y: c.y * fh, w: c.w * fw, h: c.h * fh }
  if (waiting?.clipId === clip.id) waiting.done(latest)
}

let scratch: CanvasRenderingContext2D | null = null
/** RGBA pixels of a part of the clip's picture (0..1 of it), scaled to w × h. */
function read(s: Source, part: { x: number; y: number; w: number; h: number }, w: number, h: number): Uint8ClampedArray {
  scratch ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  if (scratch.canvas.width < w || scratch.canvas.height < h) {
    scratch.canvas.width = Math.max(scratch.canvas.width, w)
    scratch.canvas.height = Math.max(scratch.canvas.height, h)
  }
  scratch.clearRect(0, 0, w, h)
  scratch.drawImage(s.frame, s.x + part.x * s.w, s.y + part.y * s.h, part.w * s.w, part.h * s.h, 0, 0, w, h)
  return scratch.getImageData(0, 0, w, h).data
}

/** The whole picture, small enough to go through pixel by pixel. */
function thumbnail(s: Source) {
  const k = 200 / Math.max(s.w, s.h)
  const w = Math.max(1, Math.round(s.w * k))
  const h = Math.max(1, Math.round(s.h * k))
  return { data: read(s, { x: 0, y: 0, w: 1, h: 1 }, w, h), w, h }
}

export const LOUPE = 13
/** LOUPE × LOUPE pixels around a point (0..1) of the clip being picked from. `size`: how much of the
 *  picture's width and height they span. Null off the picture. */
export function pixelsAround(clipId: string, x: number, y: number, size: { w: number; h: number }): ImageData | null {
  if (latest?.clipId !== clipId || x < 0 || y < 0 || x > 1 || y > 1) return null
  return new ImageData(new Uint8ClampedArray(read(latest, { x: x - size.w / 2, y: y - size.h / 2, ...size }, LOUPE, LOUPE)), LOUPE, LOUPE)
}

/** The Strength for a picked colour; `picked` are the pixels it came from. */
export function strengthFor(clipId: string, color: string, picked: number[]): number {
  return latest?.clipId === clipId ? autoStrength(color, thumbnail(latest).data, picked) : DEFAULT_CHROMA_KEY.strength
}

export function forgetKeySource() {
  latest = null
}

/** Moves the playhead onto the clip if it's elsewhere, so there is a picture to pick from. */
export function showClip(clip: MediaClip) {
  const { playhead, setPlayhead } = useProjectStore.getState()
  if (playhead < clip.start || playhead >= clip.start + clip.duration) setPlayhead(clip.start + Math.min(0.5, clip.duration / 2))
}

/** Green screen set up by itself: finds the backdrop's colour and a fitting Strength. Without a clear
 *  backdrop it hands over to the dropper. */
export async function autoKey(clip: MediaClip): Promise<void> {
  showClip(clip)
  waiting?.done(null)
  const source = await new Promise<Source | null>((resolve) => {
    const done = (s: Source | null) => {
      clearTimeout(timer)
      waiting = null
      resolve(s)
    }
    const timer = setTimeout(() => done(null), 1500)
    waiting = { clipId: clip.id, done }
  })
  const s = useProjectStore.getState()
  if (s.selectedClipId !== clip.id || !findMediaClip(s.project, clip.id)) return
  const shot = source && thumbnail(source)
  const color = shot && findBackdrop(shot.data, shot.w, shot.h)
  if (color) s.setClipLook(clip.id, { chromaKey: { ...DEFAULT_CHROMA_KEY, color, strength: autoStrength(color, shot.data) } })
  else useKeyPicker.getState().pick(clip.id)
}
