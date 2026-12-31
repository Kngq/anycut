import { useEffect, useRef, useState } from 'react'
import { clipTransform } from '@shared/tracking'
import { clipGrade } from '@shared/grade'
import { renderGraded } from '../filterRenderer'
import { renderKeyed } from '../chromaKeyRenderer'
import { applyEffectLayer, needsLayer, renderClipLayer, type ClipLook } from '../clipLayer'
import { activeBlend } from '@shared/blendModes'
import { getParsedLut } from '../state/lutStore'
import { useProjectStore } from '../state/projectStore'
import { clipEffects } from '@shared/animations'
import type { Clip, ClipTransform, MediaAsset, MediaClip, Project, Track } from '@shared/types'
import { clipVolumeAt, editTransformAt, transformAt } from '@shared/keyframes'
import { activeEffects, clipAudioFadeGain, clipFadeGain, clipSpeedAt, interpolateTransform, isFullCrop, projectDuration, sourceTimeFor, stretchOf, formatMMSS } from '@shared/types'
import { applyPostEffects, effectGeometry } from '@shared/effects'
import { choppyEffect, choppyHeldFrame, choppySmearFrames } from '@shared/choppy'
import { choppyFrame } from '../choppyFrames'
import '../effectAssets'
import { compositeTransition, getTransitionLayer, transitionLayerCanvas } from '../transitions'
import { popImages, popSurface, type PopLayers } from '../popshots'
import { preloadPlates } from '../plateTransitions'
import { isPlateTransition } from '@shared/plateTransitions'
import { openingTransform } from '@shared/popshots'
import { drawTextLayer, preloadCaptionFonts, textBlockBounds } from '../textRender'
import { useTrackingUi } from '../state/trackingStore'
import { useKeyMatte, useKeyPicker } from '../state/layerUiStore'
import { KeyPickerOverlay, type KeyPickerRef } from './ChromaKeySection'
import { offerKeySource } from '../keySource'
import MotionPathOverlay, { type MotionPathRef } from './MotionPathOverlay'
import { PreviewKeyframeButton } from './KeyframeControls'
import { seekInClip, useKeyframeSelection } from '../state/keyframeStore'
import { centreOnCanvas } from '@shared/motionPath'
import { MAX_PANE_ZOOM, panPane } from '@shared/splitScreen'
import { SplitDivider } from './SplitScreen'
import { activeEffectClips, pictureTracks } from '@shared/effectLayers'
import MaskHandles, { type MaskHandlesRef } from './MaskHandles'
import SubjectPicker, { type SubjectPickerRef } from './SubjectPicker'
import { boxPoint, dragStretch, pointInBox, scaleTransform, snapAxis, type CanvasBox } from '@shared/transformEdit'
import AspectButton from './AspectButton'
import { useCropEditor } from './CropDialog'
import { muffleCutoff, MUFFLE_Q_DB } from '@shared/muffle'
import { playableCleanup, reportMissingCleanup } from '../state/audioCleanupStore'
import { voiceoverMutesProject } from '../state/voiceoverStore'
import '../preview.css'

void preloadCaptionFonts()

/** Seek-driven elements (paused scrub, reversed, frozen) re-seek once off by more than this:
 *  about half a frame, so scrubbing and reverse playback land on the exact frame. Seeks are never
 *  stacked (see syncMediaElement), so a small threshold doesn't flood the decoder. */
const SEEK_DRIFT_THRESHOLD = 0.017
/** Clips starting within this many seconds of the playhead get their <video> loaded and parked on
 *  their first frame ahead of time, so a cut / transition / freeze frame doesn't flash black while
 *  a cold element loads. */
const PRELOAD_AHEAD = 1.5
/** How long before its cut (or the first frame after a press on play) a clip's muted <video> is told
 *  to play: about what it takes to show its first new frame. */
const VIDEO_START_LEAD = 0.045
/** Long edge of the held-frame snapshot (see frameFor): enough to look right for the few frames
 *  it's shown, small enough to keep one per clip cheap. */
const HOLD_FRAME_MAX = 1280
/** Held frames kept (most recently used): a few clips' worth, so scrubbing back and forth across
 *  cuts always has something to show. ~3.7 MB each at HOLD_FRAME_MAX. */
const HOLD_FRAME_COUNT = 16
/** While free-running, drift below this (seconds) is ignored entirely — the element's own
 *  clock is trusted. Roughly 3-4 frames at 30fps. */
const PLAYBACK_DRIFT_TOLERANCE = 0.12
/** While free-running, a drift above this (seconds) is treated as a real discontinuity (clip
 *  switch, loop, large scrub) and corrected with a hard seek rather than a playbackRate nudge. */
const RESYNC_SEEK_THRESHOLD = 0.6
/** The same for cleaned-up sound playing beside its (muted) video: tight enough for lip sync. */
const SOUND_DRIFT_TOLERANCE = 0.035
/** Screen pixels within which a dragged clip's centre snaps to the canvas centre lines. */
const SNAP_PX = 6
/** Screen pixels the pointer must travel before a press on a clip becomes a drag (a plain click
 *  only selects). */
const DRAG_START_PX = 2
/** Fullscreen: hide the transport after this long without pointer movement. */
const FULLSCREEN_IDLE_MS = 2500
/** Release the audio output after this long without playback (see scheduleAudioIdle). */
const AUDIO_IDLE_MS = 60_000
/** Longest a press on play waits for the audio output to open. */
const AUDIO_START_MAX_MS = 500
/** Upper bound on the output delay we compensate for (seconds), in case a device reports nonsense. */
const MAX_SOUND_LEAD = 0.5

/** Sides of the selection shorter than this (CSS px) have no stretch handle. */
const MIN_SIDE_PX = 30

/** An in-progress preview gesture: moving a clip, scaling it from a corner handle, stretching it from
 *  a side handle, or turning it. */
interface PreviewDrag {
  clipId: string
  mode: 'move' | 'scale' | 'stretchX' | 'stretchY' | 'rotate'
  kind: 'media' | 'text'
  /** Project before the gesture, recorded as one undo step on release. */
  before: Project
  start: ClipTransform
  /** Clip-local time at press; a keyframed clip gets its keyframe there. */
  localT: number
  duration: number
  box: CanvasBox
  /** Pointer position at press, canvas px. */
  px: number
  py: number
  /** Client position at press (drag threshold is in screen px). */
  clientX: number
  clientY: number
  active: boolean
  snapX: boolean
  snapY: boolean
}

interface ActiveMedia {
  clip: MediaClip
  asset: MediaAsset
  alpha: number
  /** Set while a transition is running: which layer (0 = outgoing, 1 = incoming) this clip
   *  renders into, so the two can be composited per transition type instead of alpha-blended. */
  layer?: 0 | 1
}

interface ActiveTransition {
  type: import('@shared/types').TransitionType
  progress: number
}

function findActiveMedia(
  track: Track,
  assetById: Map<string, MediaAsset>,
  t: number
): { items: ActiveMedia[]; transition: ActiveTransition | null } {
  let transition: ActiveTransition | null = null
  const clips = track.clips.filter((c): c is MediaClip => c.kind === 'media')
  const result: ActiveMedia[] = []
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]
    if (t < clip.start || t >= clip.start + clip.duration) continue
    // Deactivated clips are skipped (the main roll shows black in their slot, like export).
    if (clip.disabled) continue
    const asset = assetById.get(clip.assetId)
    if (!asset) continue

    const d = clip.transitionIn?.duration ?? 0
    if (d > 0 && t < clip.start + d && i > 0) {
      const prev = clips[i - 1]
      const prevAsset = prev.disabled ? undefined : assetById.get(prev.assetId)
      const progress = (t - clip.start) / d
      if (prevAsset) {
        transition = { type: clip.transitionIn!.type, progress }
        result.push({ clip: prev, asset: prevAsset, alpha: 1, layer: 0 })
        result.push({ clip, asset, alpha: 1, layer: 1 })
      } else {
        result.push({ clip, asset, alpha: 1 })
      }
    } else {
      result.push({ clip, asset, alpha: 1 })
    }
  }
  return { items: result, transition }
}

/** Draws media "contain"-fit within the canvas, then scaled and re-centered by the clip's
 *  (possibly keyframed) transform: `scale` enlarges around the fit size, `stretchX`/`stretchY` widen
 *  or heighten the frame before it's rotated, `x`/`y` (0-1) move
 *  the center away from the canvas middle. Clip effects are folded in: geometry effects
 *  (shake/Ken Burns) adjust the draw scale/center before `drawImage`, and pixel effects
 *  (blur/vignette/grain/B&W/flash/mirror) are applied to the drawn region afterward via
 *  applyPostEffects — the same stack the exporter mirrors in shared/effects.ts. An overlay clip
 *  with effects, and any clip with a mask, goes through its own layer first (clipLayer.ts), so
 *  what's under it stays untouched; `look` also carries green screen and blend mode. */
export function drawContain(
  ctx: CanvasRenderingContext2D,
  media: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  canvasW: number,
  canvasH: number,
  alpha: number,
  transform: { x: number; y: number; scale: number; stretchX?: number; stretchY?: number; rotation?: number; flipH?: boolean },
  effects: MediaClip['effects'],
  localT: number,
  clipDuration: number,
  crop?: MediaClip['crop'],
  filter?: MediaClip['filter'],
  adjust?: MediaClip['adjust'],
  look?: ClipLook
) {
  const fullW = media instanceof HTMLVideoElement ? media.videoWidth : media instanceof HTMLImageElement ? media.naturalWidth : media.width
  const fullH = media instanceof HTMLVideoElement ? media.videoHeight : media instanceof HTMLImageElement ? media.naturalHeight : media.height
  if (!fullW || !fullH) return
  // Crop: draw only the source window, fitted as if it were the whole frame (export crops the
  // same way before its fit/scale).
  const c = crop && !isFullCrop(crop) ? crop : { x: 0, y: 0, w: 1, h: 1 }
  const sx = fullW * c.x
  const sy = fullH * c.y
  const mw = Math.max(1, fullW * c.w)
  const mh = Math.max(1, fullH * c.h)
  const layered = needsLayer(look, effects)
  const ownEffects = !!look?.overlay && layered
  const geo = effectGeometry(ownEffects ? undefined : effects, localT, clipDuration)
  const fit = Math.min(canvasW / mw, canvasH / mh) * transform.scale * geo.scale
  const { sx: wide, sy: tall } = stretchOf(transform)
  const w = mw * fit * wide
  const h = mh * fit * tall
  const cx = canvasW * (transform.x + geo.dx)
  const cy = canvasH * (transform.y + geo.dy)
  const rotation = transform.rotation ?? 0
  const flipH = transform.flipH ?? false
  // Filter + Adjust: grade the clip's own pixels (at the size they're drawn, capped at the
  // source size) on the GPU, then draw that instead of the raw frame. Same LUT and passes as
  // export (shared/grade.ts).
  let img: TexImageSource & CanvasImageSource = media
  let isx = sx
  let isy = sy
  let imw = mw
  let imh = mh
  let imgW = fullW
  let imgH = fullH
  // Green screen first, on the untouched pixels.
  const keyed = look?.chromaKey ? renderKeyed(media, fullW, fullH, { sx, sy, sw: mw, sh: mh }, look.chromaKey, look.keyMatte) : null
  if (keyed) {
    img = keyed
    isx = isy = 0
    imw = imgW = keyed.width
    imh = imgH = keyed.height
  }
  const grade = (filter || adjust) && !(keyed && look?.keyMatte) ? clipGrade(filter, adjust, adjust?.lut ? getParsedLut(adjust.lut.path) : undefined) : null
  if (grade) {
    const k = Math.min(1, Math.max(Math.abs(w) / mw, Math.abs(h) / mh, 0.25))
    let graded: HTMLCanvasElement | null = null
    try {
      graded = renderGraded(img, imgW, imgH, { sx: isx, sy: isy, sw: imw, sh: imh }, mw * k, mh * k, grade, localT)
    } catch (err) {
      console.warn('[filters] preview grading failed', err)
    }
    if (graded) {
      img = graded
      isx = 0
      isy = 0
      imw = graded.width
      imh = graded.height
    }
  }
  if (layered) {
    // In the clip's own proportions, as export does it; the draw below stretches the result.
    const size = fit * Math.max(wide, tall)
    const own = renderClipLayer(img, { x: isx, y: isy, w: imw, h: imh }, mw * size, mh * size, Math.max(canvasW, canvasH), look!, effects, localT, clipDuration)
    img = own.canvas
    isx = isy = 0
    imw = own.w
    imh = own.h
  }
  // The main track lies on black, also inside a transition's (transparent) layer.
  if (look && !look.overlay && (look.chromaKey || look.mask)) {
    ctx.fillStyle = 'black'
    ctx.fillRect(0, 0, canvasW, canvasH)
  }
  const prevAlpha = ctx.globalAlpha
  ctx.globalAlpha = alpha
  const blend = look?.overlay ? activeBlend(look.blendMode) : null
  if (blend) ctx.globalCompositeOperation = blend.canvas
  if (rotation !== 0 || flipH) {
    // Rotate/mirror about the clip's center: move the origin there, apply rotation (degrees ->
    // radians) and a horizontal flip (scaleX = -1), then draw centered on the new origin.
    ctx.save()
    ctx.translate(cx, cy)
    if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180)
    if (flipH) ctx.scale(-1, 1)
    ctx.drawImage(img, isx, isy, imw, imh, -w / 2, -h / 2, w, h)
    ctx.restore()
  } else {
    ctx.drawImage(img, isx, isy, imw, imh, cx - w / 2, cy - h / 2, w, h)
  }
  ctx.globalAlpha = prevAlpha
  if (blend) ctx.globalCompositeOperation = 'source-over'
  if (ownEffects) return
  // Pixel effects operate on the whole canvas region (the frame fills it after contain-fit +
  // any over-scale), so pass the full canvas rect. Mirror/blur read back canvas pixels, which
  // is why this runs after the draw, not before.
  applyPostEffects(ctx, effects, { x: 0, y: 0, w: canvasW, h: canvasH }, localT, clipDuration)
}

/** The parts of a clip drawContain handles beyond transform, effects and colour; undefined for a
 *  plain main-track clip. */
function clipLook(clip: MediaClip, asset: MediaAsset, overlay: boolean): ClipLook | undefined {
  if (!overlay && !clip.chromaKey && !clip.mask) return undefined
  const keyMatte = !!clip.chromaKey && useKeyMatte.getState().clipId === clip.id
  return {
    clipId: clip.id,
    overlay,
    chromaKey: clip.chromaKey,
    keyMatte,
    mask: clip.mask,
    blendMode: keyMatte ? undefined : clip.blendMode,
    srcAlpha: asset.kind === 'image' || !!clip.sourceOverride?.hasAlpha,
    frameW: Math.max(1, (asset.width || 1920) * (clip.crop && !isFullCrop(clip.crop) ? clip.crop.w : 1))
  }
}

/** One audio output, shared by all timeline clips. An element playing its sound directly opens an
 *  output of its own on play(), and its picture waits for the sound to come out (0.15-0.25 s on
 *  Bluetooth headphones): a short freeze after every cut. Routed through this already running
 *  context it starts at once, but its clock then ignores the output's delay. So the picture comes
 *  from a muted <video> and the sound from an <audio> that runs ahead by that delay (soundLead). */
let audioCtx: AudioContext | null = null
let lastSoundLead = 0
let audioRoutingFailed = false
let audioIdleTimer = 0
const gainNodes = new WeakMap<HTMLMediaElement, GainNode>()
const sourceNodes = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>()
const muffleNodes = new WeakMap<HTMLMediaElement, BiquadFilterNode>()

/** The gain node an element plays through, created on first need. Once an element is routed through
 *  Web Audio it stays routed (createMediaElementSource is one-shot), so the node is kept. Null when
 *  Web Audio is unavailable: the element then plays its sound directly. */
function audioGain(el: HTMLMediaElement): GainNode | null {
  const existing = gainNodes.get(el)
  if (existing) return existing
  if (audioRoutingFailed) return null
  try {
    if (!audioCtx) {
      audioCtx = new AudioContext()
      scheduleAudioIdle()
    }
    const src = audioCtx.createMediaElementSource(el)
    const gain = audioCtx.createGain()
    src.connect(gain).connect(audioCtx.destination)
    gainNodes.set(el, gain)
    sourceNodes.set(el, src)
    return gain
  } catch (err) {
    audioRoutingFailed = true
    console.warn('[anycut preview] Web Audio unavailable; volume above 100% will not be heard', err)
    return null
  }
}

/** Muffles an element's sound at `cutoff` Hz, or plays it straight (null). The low-pass filter sits
 *  between the element and its gain only while it's needed; export applies the same one. */
function setMuffle(el: HTMLMediaElement, cutoff: number | null) {
  const src = sourceNodes.get(el)
  const gain = gainNodes.get(el)
  if (!src || !gain) return
  let filter = muffleNodes.get(el)
  if (cutoff === null) {
    if (!filter) return
    src.disconnect()
    filter.disconnect()
    src.connect(gain)
    muffleNodes.delete(el)
    return
  }
  if (!filter) {
    filter = new BiquadFilterNode(src.context, { type: 'lowpass', frequency: cutoff, Q: MUFFLE_Q_DB })
    src.disconnect()
    src.connect(filter).connect(gain)
    muffleNodes.set(el, filter)
  } else if (Math.abs(filter.frequency.value - cutoff) > 0.01) {
    filter.frequency.value = cutoff
  }
}

/** Seconds between feeding sound to the shared output and hearing it. Reads 0 while the context
 *  starts, so the last known value stands in; small wobbles are ignored. */
function soundLead(): number {
  if (audioCtx?.state === 'running') {
    const now = audioCtx.baseLatency + (audioCtx.outputLatency || 0)
    if (audioCtx.outputLatency > 0 && Math.abs(now - lastSoundLead) > 0.01) lastSoundLead = Math.min(now, MAX_SOUND_LEAD)
  }
  return lastSoundLead
}

/** Routed elements only advance while the context runs, so it must be running whenever we play. */
function wakeAudio() {
  window.clearTimeout(audioIdleTimer)
  if (audioCtx && audioCtx.state !== 'running') {
    audioCtx.resume().catch((err: unknown) => console.warn('[anycut preview] audio output did not start', err))
  }
}

const audioOutputReady = () => !audioCtx || audioCtx.state === 'running'

/** Lets go of the audio device after a while without playback; an open one keeps the Mac awake. */
function scheduleAudioIdle() {
  window.clearTimeout(audioIdleTimer)
  audioIdleTimer = window.setTimeout(() => {
    if (!useProjectStore.getState().isPlaying) void audioCtx?.suspend()
  }, AUDIO_IDLE_MS)
}

/** Draws a visible error banner instead of leaving a clip silently black/soundless. */
function drawMediaError(ctx: CanvasRenderingContext2D, canvasW: number, canvasH: number, assetName: string, message: string) {
  const padding = 16
  const lineHeight = Math.max(canvasH * 0.028, 16)
  ctx.save()
  ctx.fillStyle = 'rgba(120, 20, 20, 0.85)'
  ctx.fillRect(0, canvasH / 2 - lineHeight * 2, canvasW, lineHeight * 4)
  ctx.fillStyle = 'white'
  ctx.font = `bold ${lineHeight}px 'Instrument Sans', sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(`Can't play "${assetName}"`, canvasW / 2, canvasH / 2 - lineHeight * 0.6, canvasW - padding * 2)
  ctx.font = `${lineHeight * 0.75}px 'Instrument Sans', sans-serif`
  ctx.fillText(message, canvasW / 2, canvasH / 2 + lineHeight * 0.8, canvasW - padding * 2)
  ctx.restore()
}

/** A "media offline" placeholder (source file moved/renamed/unplugged) drawn where the clip would be. */
function drawOffline(ctx: CanvasRenderingContext2D, canvasW: number, canvasH: number, assetName: string) {
  const lh = Math.max(canvasH * 0.026, 16)
  ctx.save()
  ctx.fillStyle = '#2a1416'
  ctx.fillRect(0, 0, canvasW, canvasH)
  ctx.strokeStyle = 'rgba(220, 80, 80, 0.5)'
  ctx.lineWidth = Math.max(2, canvasW * 0.004)
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(canvasW, canvasH)
  ctx.moveTo(canvasW, 0)
  ctx.lineTo(0, canvasH)
  ctx.stroke()
  ctx.fillStyle = 'white'
  ctx.font = `bold ${lh * 1.2}px 'Instrument Sans', sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('Media offline', canvasW / 2, canvasH / 2 - lh * 0.8, canvasW - 32)
  ctx.font = `${lh * 0.8}px 'Instrument Sans', sans-serif`
  ctx.fillText(assetName, canvasW / 2, canvasH / 2 + lh * 0.8, canvasW - 32)
  ctx.restore()
}

/** HTMLMediaElement.error.code -> a human-readable reason, since MediaError.message is often
 *  empty in practice (Chromium doesn't always fill it in). */
function mediaErrorReason(code: number): string {
  switch (code) {
    case 1:
      return 'loading aborted'
    case 2:
      return 'network error'
    case 3:
      return 'decoding failed (corrupt file or unsupported encoding)'
    case 4:
      return 'source not supported (unsupported format/codec, or the file could not be read)'
    default:
      return 'unknown error'
  }
}

export default function Preview() {
  // Subscribed so the time readout under the preview re-renders as playback advances / clips
  // change. The canvas render loop reads the store imperatively via getState(); these hooks are
  // only for the readout below.
  const playhead = useProjectStore((s) => s.playhead)
  const project = useProjectStore((s) => s.project)
  const previewAssetId = useProjectStore((s) => s.previewAssetId)
  const isPlaying = useProjectStore((s) => s.isPlaying)
  const setIsPlaying = useProjectStore((s) => s.setIsPlaying)
  const setPlayhead = useProjectStore((s) => s.setPlayhead)
  const duration = projectDuration(project)
  const previewAsset = previewAssetId ? project.assets.find((a) => a.id === previewAssetId) ?? null : null
  const selectedClipId = useProjectStore((s) => s.selectedClipId)
  // The preview bar's Crop button: shown while a video/image clip on a video track is selected.
  const cropTarget = (() => {
    if (!selectedClipId || previewAssetId) return null
    for (const track of project.tracks) {
      if (track.type !== 'video') continue
      const clip = track.clips.find((c) => c.id === selectedClipId)
      if (!clip || clip.kind !== 'media') continue
      const asset = project.assets.find((a) => a.id === clip.assetId)
      return asset && asset.kind !== 'audio' && !clip.split ? clip : null
    }
    return null
  })()
  // The bar's keyframe diamond: any selected clip that shows in the picture.
  const keyTarget = (!previewAssetId && selectedClipId && project.tracks.filter((t) => t.type !== 'audio' && t.type !== 'effect' && !t.locked).flatMap((t) => t.clips).find((c) => c.id === selectedClipId && !(c.kind === 'media' && c.split))) || null
  useEffect(() => {
    if (!isPlaying) return
    wakeAudio()
    return scheduleAudioIdle
  }, [isPlaying])
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [controlsIdle, setControlsIdle] = useState(false)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoPoolRef = useRef<Map<string, HTMLVideoElement>>(new Map())
  const imagePoolRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const audioPoolRef = useRef<Map<string, HTMLAudioElement>>(new Map())
  const rafRef = useRef<number>(0)
  const lastTickRef = useRef<number>(0)
  // When playback started (rAF ms), or null while paused: the playhead waits soundLead() after
  // that, so the first sound and the first moving frame come out together.
  const playStartRef = useRef<number | null>(null)
  const playRequestRef = useRef<number | null>(null)
  // Standalone playback position (seconds) for a single raw asset being previewed from the
  // MediaBin, independent of the timeline playhead.
  const previewClockRef = useRef<number>(0)
  const previewAssetIdRef = useRef<string | null>(null)
  // Per-clip playback problems, surfaced on canvas instead of failing silently — a clip whose
  // <video>/<audio> element can't load or play used to just never draw/sound with zero
  // indication why. Cleared the moment that element plays or loads successfully again.
  const errorsRef = useRef<Map<string, string>>(new Map())
  // Codec safety-net: readyState/canplay can lie (observed with ProRes — demuxes fine, reports
  // HAVE_ENOUGH_DATA, but videoWidth/videoHeight never leave 0, no error event ever fires).
  // ensurePreviewProxy catches known-bad codecs proactively at import; this catches anything
  // that slips through, by timing how long a clip has looked "ready" with no actual frame.
  const zeroSizeStartRef = useRef<Map<string, number>>(new Map())
  // Last decoded frame per clip (see frameFor), shown while that clip's <video> is seeking or not
  // ready yet instead of leaving its slot black.
  const frameCacheRef = useRef<Map<string, { canvas: HTMLCanvasElement; time: number; src: string; assetId: string }>>(new Map())
  const wrapRef = useRef<HTMLDivElement | null>(null)
  // Selection overlay: a layer exactly over the canvas's drawn area (pointer target for
  // select/move/scale), the selected clip's box with corner handles, and the centre guides.
  // Positioned imperatively from the render loop (no React re-render per frame).
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const selBoxRef = useRef<HTMLDivElement | null>(null)
  // Motion-tracking box being placed (Inspector → Tracking), in canvas px.
  const trackBoxRef = useRef<HTMLDivElement | null>(null)
  const trackHintRef = useRef<HTMLDivElement | null>(null)
  const guideVRef = useRef<HTMLDivElement | null>(null)
  const guideHRef = useRef<HTMLDivElement | null>(null)
  const overlayStyleCache = useRef<Map<HTMLElement, string>>(new Map())
  const dragRef = useRef<PreviewDrag | null>(null)
  // Angle readout shown next to the pointer while the rotate knob is dragged.
  const angleRef = useRef<HTMLDivElement | null>(null)
  const maskHandlesRef = useRef<MaskHandlesRef | null>(null)
  const keyPickerRef = useRef<KeyPickerRef | null>(null)
  const subjectPickerRef = useRef<SubjectPickerRef | null>(null)
  const motionPathRef = useRef<MotionPathRef | null>(null)

  /** Sets an element's inline style only when it changed (the loop runs every frame). */
  function setCss(el: HTMLElement | null, css: string) {
    if (!el || overlayStyleCache.current.get(el) === css) return
    overlayStyleCache.current.set(el, css)
    el.style.cssText = css
  }

  /** Source frame size of a media clip as drawn (before crop), from its live element when loaded. */
  function sourceSize(clip: MediaClip, asset: MediaAsset): { w: number; h: number } | null {
    if (asset.kind === 'image') {
      const img = imagePoolRef.current.get(asset.id)
      const w = img?.naturalWidth || asset.width || 0
      const h = img?.naturalHeight || asset.height || 0
      return w && h ? { w, h } : null
    }
    const v = videoPoolRef.current.get(clip.id)
    const w = v?.videoWidth || asset.width || 0
    const h = v?.videoHeight || asset.height || 0
    return w && h ? { w, h } : null
  }

  /** Where a clip sits on the canvas at timeline time t (canvas px), matching drawContain /
   *  drawTextClip — or null if it isn't on screen then. Effect geometry (shake, Ken Burns) is
   *  left out on purpose so the box doesn't jitter. */
  function clipBoxAt(project: Project, clip: Clip, t: number): CanvasBox | null {
    if (clip.disabled || t < clip.start || t >= clip.start + clip.duration) return null
    const { width: W, height: H } = project.canvas
    if (clip.kind === 'text') {
      const b = textBlockBounds.get(clip.id)
      if (!b) return null
      const tf = transformAt(clip.transform, t - clip.start)
      return { cx: b.x + b.w / 2, cy: b.y + b.h / 2, w: b.w, h: b.h, rot: tf.rotation, ...stretchOf(tf) }
    }
    if (clip.kind !== 'media') return null
    const asset = project.assets.find((a) => a.id === clip.assetId)
    if (!asset || asset.kind === 'audio') return null
    const size = sourceSize(clip, asset)
    if (!size) return null
    const c = clip.crop && !isFullCrop(clip.crop) ? clip.crop : { x: 0, y: 0, w: 1, h: 1 }
    const mw = Math.max(1, size.w * c.w)
    const mh = Math.max(1, size.h * c.h)
    const tf = interpolateTransform(clipTransform(project, clip), t - clip.start)
    const fit = Math.min(W / mw, H / mh) * tf.scale
    const { sx, sy } = stretchOf(tf)
    return { cx: W * tf.x, cy: H * tf.y, w: mw * fit * sx, h: mh * fit * sy, rot: tf.rotation ?? clip.transform.rotation ?? 0, sx, sy }
  }

  /** Clips under canvas point (px, py) at time t, topmost first: text (always drawn last), then
   *  video tracks from the top down; within a track the later clip wins (a transition's
   *  incoming clip). */
  function clipsUnder(project: Project, t: number, px: number, py: number): Clip[] {
    const hits: Clip[] = []
    const scan = (type: Track['type']) => {
      for (const track of [...project.tracks].reverse()) {
        if (track.type !== type || track.hidden || track.locked) continue
        for (const clip of [...track.clips].reverse()) {
          if (type === 'video' && clip.kind === 'media' && interpolateTransform(clipTransform(project, clip), t - clip.start).opacity <= 0.01) continue
          const box = clipBoxAt(project, clip, t)
          if (box && pointInBox(box, px, py)) hits.push(clip)
        }
      }
    }
    scan('text')
    scan('video')
    return hits
  }

  function findClipById(project: Project, clipId: string): Clip | null {
    for (const track of project.tracks) {
      if (track.hidden || track.locked || (track.type !== 'video' && track.type !== 'text')) continue
      const clip = track.clips.find((c) => c.id === clipId)
      if (clip) return clip
    }
    return null
  }

  /** Canvas px per CSS px is 1/k; returns the overlay's rect and k (CSS px per canvas px). */
  function overlayScale(project: Project) {
    const layer = overlayRef.current
    if (!layer) return null
    const rect = layer.getBoundingClientRect()
    if (!rect.width) return null
    return { rect, k: rect.width / project.canvas.width }
  }

  /** Called at the end of every rendered frame: keeps the overlay over the canvas and the
   *  selection box on the selected clip. */
  function syncOverlay(state: ReturnType<typeof useProjectStore.getState>, t: number) {
    const canvas = canvasRef.current
    const layer = overlayRef.current
    if (!canvas || !layer) return
    const { width: W, height: H } = state.project.canvas
    const cw = canvas.clientWidth
    const ch = canvas.clientHeight
    // Sub-pixel exact (offsetLeft/Top round): the canvas is centred in the wrap, often at .5 px.
    const cr = canvas.getBoundingClientRect()
    const wr = (layer.offsetParent ?? canvas.parentElement)?.getBoundingClientRect()
    const left = cr.left - (wr?.left ?? 0) + canvas.clientLeft
    const top = cr.top - (wr?.top ?? 0) + canvas.clientTop
    setCss(layer, `left:${left.toFixed(2)}px;top:${top.toFixed(2)}px;width:${cw}px;height:${ch}px`)
    const k = cw / W
    const clip = !state.previewAssetId && state.selectedClipId ? findClipById(state.project, state.selectedClipId) : null
    const box = clip && k > 0 ? clipBoxAt(state.project, clip, t) : null
    if (selBoxRef.current) {
      const kind = clip?.kind === 'media' ? 'media' : 'text'
      if (selBoxRef.current.dataset.kind !== kind) selBoxRef.current.dataset.kind = kind
      selBoxRef.current.toggleAttribute('data-split', clip?.kind === 'media' && !!clip.split)
    }
    if (!box) {
      setCss(selBoxRef.current, 'display:none')
    } else {
      const w = Math.abs(box.w) * k
      const h = Math.abs(box.h) * k
      // A side too short for a handle between its corners goes without.
      selBoxRef.current?.toggleAttribute('data-short', h < MIN_SIDE_PX)
      selBoxRef.current?.toggleAttribute('data-narrow', w < MIN_SIDE_PX)
      setCss(
        selBoxRef.current,
        `left:${(box.cx * k - w / 2).toFixed(1)}px;top:${(box.cy * k - h / 2).toFixed(1)}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px;transform:rotate(${box.rot}deg)`
      )
    }
    maskHandlesRef.current?.sync(clip, box, k)
    subjectPickerRef.current?.sync(clip, box, k)
    keyPickerRef.current?.sync(clip, box, k)
    motionPathRef.current?.sync(state.project, clip, box, k, clip ? t - clip.start : 0)
    const td = useTrackingUi.getState().draft
    if (td && td.clipId === state.selectedClipId) {
      setCss(trackBoxRef.current, `left:${((td.cx - td.w / 2) * k).toFixed(1)}px;top:${((td.cy - td.h / 2) * k).toFixed(1)}px;width:${(td.w * k).toFixed(1)}px;height:${(td.h * k).toFixed(1)}px`)
      setCss(trackHintRef.current, '')
      // The text's own selection box would sit on top of it; hide it while placing the box.
      setCss(selBoxRef.current, 'display:none')
    } else {
      setCss(trackBoxRef.current, 'display:none')
      setCss(trackHintRef.current, 'display:none')
    }
    const drag = dragRef.current
    setCss(guideVRef.current, drag?.active && drag.snapX ? `left:${((W / 2) * k).toFixed(1)}px` : 'display:none')
    setCss(guideHRef.current, drag?.active && drag.snapY ? `top:${((H / 2) * k).toFixed(1)}px` : 'display:none')
  }

  /** Drag the tracking box (anywhere inside it) or resize it from a corner. */
  function onTrackBoxPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    const d0 = useTrackingUi.getState().draft
    const geo = overlayScale(useProjectStore.getState().project)
    if (!d0 || !geo) return
    e.preventDefault()
    e.stopPropagation()
    const corner = (e.target as HTMLElement).closest('[data-track-corner]')?.getAttribute('data-track-corner') ?? null
    const x0 = e.clientX
    const y0 = e.clientY
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) / geo.k
      const dy = (ev.clientY - y0) / geo.k
      if (!corner) {
        useTrackingUi.getState().moveDraft({ cx: d0.cx + dx, cy: d0.cy + dy })
        return
      }
      // Resize from a corner; the opposite corner stays put.
      const sx = corner.includes('e') ? 1 : -1
      const sy = corner.includes('s') ? 1 : -1
      const w = Math.max(16, d0.w + sx * dx)
      const h = Math.max(16, d0.h + sy * dy)
      useTrackingUi.getState().moveDraft({ w, h, cx: d0.cx + (sx * (w - d0.w)) / 2, cy: d0.cy + (sy * (h - d0.h)) / 2 })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  /** Press on the preview: pick the clip under the pointer (keeping the current selection when
   *  the press is inside it, so a clip under an overlay can still be dragged), then drag to move
   *  it or, from a corner or side handle, to scale or stretch it. Clicking empty canvas deselects. */
  function onOverlayPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    const state = useProjectStore.getState()
    if (state.previewAssetId) return
    const geo = overlayScale(state.project)
    if (!geo) return
    e.preventDefault()
    const { rect, k } = geo
    const px = (e.clientX - rect.left) / k
    const py = (e.clientY - rect.top) / k
    const project = state.project
    if (startKeyframeDot(e, px, py)) return
    const t = state.playhead
    const corner = (e.target as HTMLElement).closest('[data-corner]') !== null
    const side = (e.target as HTMLElement).closest('[data-side]')?.getAttribute('data-side') as 'stretchX' | 'stretchY' | null | undefined
    const rotateKnob = (e.target as HTMLElement).closest('[data-rotate]') !== null
    const selected = state.selectedClipId ? findClipById(project, state.selectedClipId) : null
    const selectedBox = selected ? clipBoxAt(project, selected, t) : null
    let target: Clip | null = null
    if (selected && selectedBox && (corner || side || rotateKnob || pointInBox(selectedBox, px, py, 2 / k))) target = selected
    else target = clipsUnder(project, t, px, py)[0] ?? null
    if (!target) {
      if (state.selectedClipId) state.selectClip(null)
      return
    }
    if (target.id !== state.selectedClipId) state.selectClip(target.id)
    const box = clipBoxAt(project, target, t)
    if (!box) return
    if (target.kind === 'media' && target.split) return dragPane(e, target, box, corner && target === selected, px, py)
    dragRef.current = {
      clipId: target.id,
      mode: target !== selected ? 'move' : rotateKnob ? 'rotate' : corner ? 'scale' : side ?? 'move',
      kind: target.kind === 'text' ? 'text' : 'media',
      before: project,
      start: target.transform,
      localT: t - target.start,
      duration: target.duration,
      box,
      px,
      py,
      clientX: e.clientX,
      clientY: e.clientY,
      active: false,
      snapX: false,
      snapY: false
    }
    followDrag()
  }

  /** Drag on a split-screen side: moves the picture inside it or, from a corner, zooms it. */
  function dragPane(e: React.PointerEvent, clip: MediaClip, box: CanvasBox, zooming: boolean, px: number, py: number) {
    const before = useProjectStore.getState().project
    const asset = before.assets.find((a) => a.id === clip.assetId)
    if (!asset) return
    const { clientX, clientY } = e
    const reach = Math.max(1, Math.hypot(px - box.cx, py - box.cy))
    let active = false
    const onMove = (ev: PointerEvent) => {
      if (!active && Math.hypot(ev.clientX - clientX, ev.clientY - clientY) < DRAG_START_PX) return
      active = true
      const s = useProjectStore.getState()
      const g = overlayScale(s.project)
      if (!g) return
      const qx = (ev.clientX - g.rect.left) / g.k
      const qy = (ev.clientY - g.rect.top) / g.k
      if (zooming) s.setPaneView(clip.id, { zoom: Math.min(MAX_PANE_ZOOM, Math.max(1, (clip.split!.zoom * Math.hypot(qx - box.cx, qy - box.cy)) / reach)) })
      else s.setPaneView(clip.id, panPane(clip, asset, s.project.canvas, qx - px, qy - py))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      if (active) useProjectStore.getState().recordUndoPoint(before)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  /** Press on a motion-path dot: go to that keyframe, and drag it like the clip itself. */
  function startKeyframeDot(e: React.PointerEvent, px: number, py: number): boolean {
    const dot = (e.target as HTMLElement).closest('[data-keyframe]')
    const state = useProjectStore.getState()
    const clip = dot && state.selectedClipId ? findClipById(state.project, state.selectedClipId) : null
    const kf = clip?.transform.keyframes?.[Number(dot!.getAttribute('data-keyframe'))]
    const box = clip && clipBoxAt(state.project, clip, state.playhead)
    if (!clip || !kf || !box) return false
    const shown = transformAt(clip.transform, state.playhead - clip.start)
    const now = stretchOf(shown)
    const { sx, sy } = stretchOf({ stretchX: kf.stretchX ?? clip.transform.stretchX, stretchY: kf.stretchY ?? clip.transform.stretchY })
    const w1 = box.w / shown.scale / now.sx
    const h1 = box.h / shown.scale / now.sy
    const { x: cx, y: cy } = centreOnCanvas(clip.kind, { ...kf, stretchX: sx, stretchY: sy }, state.project.canvas, { w: w1, h: h1 })
    if (state.isPlaying) state.setIsPlaying(false)
    useKeyframeSelection.setState({ selected: { clipId: clip.id, kind: 'transform', time: kf.time } })
    seekInClip(clip, kf.time)
    dragRef.current = {
      clipId: clip.id,
      mode: 'move',
      kind: clip.kind === 'text' ? 'text' : 'media',
      before: state.project,
      start: clip.transform,
      localT: kf.time,
      duration: clip.duration,
      box: { cx, cy, w: w1 * kf.scale * sx, h: h1 * kf.scale * sy, rot: kf.rotation ?? 0 },
      px,
      py,
      clientX: e.clientX,
      clientY: e.clientY,
      active: false,
      snapX: false,
      snapY: false
    }
    followDrag()
    return true
  }

  /** Runs dragRef's gesture until the pointer is let go. */
  function followDrag() {
    const onMove = (ev: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      if (!drag.active && Math.hypot(ev.clientX - drag.clientX, ev.clientY - drag.clientY) < DRAG_START_PX) return
      drag.active = true
      const s = useProjectStore.getState()
      const g = overlayScale(s.project)
      if (!g) return
      const qx = (ev.clientX - g.rect.left) / g.k
      const qy = (ev.clientY - g.rect.top) / g.k
      const { width: W, height: H, fps } = s.project.canvas
      // Keyframed clips change at the playhead only, which mustn't run on under the drag.
      const keyed = !!drag.start.keyframes?.length
      if (keyed && s.isPlaying) s.setIsPlaying(false)
      const from = transformAt(drag.start, drag.localT)
      const apply = (patch: Partial<typeof from>) => s.setClipTransform(drag.clipId, editTransformAt(drag.start, drag.localT, drag.duration, fps, patch))
      if (drag.mode === 'rotate') {
        // The knob turns the clip about its centre by the pointer's swept angle. It snaps to
        // every 90° within 4°; Shift steps by 15°.
        const a0 = Math.atan2(drag.py - drag.box.cy, drag.px - drag.box.cx)
        const a1 = Math.atan2(qy - drag.box.cy, qx - drag.box.cx)
        // Swept angle in -180..180, so crossing the atan2 seam doesn't add a turn.
        const swept = ((((a1 - a0) * 180) / Math.PI + 540) % 360) - 180
        let deg = from.rotation + swept
        const live = keyed ? findClipById(s.project, drag.clipId) : null
        // Keyframed: count full turns, so dragging right round makes the clip spin.
        if (live) deg += 360 * Math.round((transformAt(live.transform, drag.localT).rotation - deg) / 360)
        if (ev.shiftKey) deg = Math.round(deg / 15) * 15
        else {
          const right = Math.round(deg / 90) * 90
          if (Math.abs(deg - right) < 4) deg = right
        }
        const rotation = Math.round((((deg % 360) + 360) % 360) * 10) / 10
        // A keyframe keeps the unwrapped angle: 350° to 370° is a small turn, 350° to 10° isn't.
        apply({ rotation: keyed ? Math.round(deg * 10) / 10 : rotation === 360 ? 0 : rotation })
        const label = angleRef.current
        if (label) {
          label.textContent = `${Math.round(rotation) % 360}°`
          label.style.cssText = `left:${(qx * g.k).toFixed(1)}px;top:${(qy * g.k - 28).toFixed(1)}px`
        }
        return
      }
      if (drag.mode === 'scale') {
        const d0 = Math.hypot(drag.px - drag.box.cx, drag.py - drag.box.cy)
        const d1 = Math.hypot(qx - drag.box.cx, qy - drag.box.cy)
        apply({ scale: scaleTransform({ ...from }, d1 / Math.max(d0, 1)).scale })
        return
      }
      if (drag.mode === 'stretchX' || drag.mode === 'stretchY') {
        // The pulled side follows the pointer along the clip's own axis; the opposite one mirrors it,
        // so the clip stays centred, as with the corners.
        const wide = drag.mode === 'stretchX'
        const p0 = boxPoint(drag.box, drag.px, drag.py)
        const p1 = boxPoint(drag.box, qx, qy)
        const l0 = wide ? p0.lx : p0.ly
        const l1 = (wide ? p1.lx : p1.ly) * Math.sign(l0 || 1)
        const { sx, sy } = stretchOf(from)
        const { value } = wide ? dragStretch(sx, sy, from.scale, Math.abs(l0), l1) : dragStretch(sy, sx, from.scale, Math.abs(l0), l1)
        apply({ [drag.mode]: value })
        return
      }
      const sx = snapAxis(drag.box.cx + qx - drag.px, W / 2, SNAP_PX / g.k)
      const sy = snapAxis(drag.box.cy + qy - drag.py, H / 2, SNAP_PX / g.k)
      drag.snapX = sx.snapped
      drag.snapY = sy.snapped
      const dxPx = sx.value - drag.box.cx
      const dyPx = sy.value - drag.box.cy
      // Media position is the centre as a canvas fraction; text position places the block's
      // top-left at (canvas - block) × fraction, so a pixel move spans canvas - block.
      const spanX = drag.kind === 'text' ? W - drag.box.w : W
      const spanY = drag.kind === 'text' ? H - drag.box.h : H
      const fx = Math.abs(spanX) > 1 ? dxPx / spanX : 0
      const fy = Math.abs(spanY) > 1 ? dyPx / spanY : 0
      apply({ x: from.x + fx, y: from.y + fy })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      const drag = dragRef.current
      dragRef.current = null
      if (angleRef.current) angleRef.current.style.cssText = 'display:none'
      // One undo step for the whole gesture (the live updates above recorded none).
      if (drag?.active) useProjectStore.getState().recordUndoPoint(drag.before)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  // Full screen: the whole preview block (canvas + transport) goes full screen; the button and
  // Esc (handled by the browser) leave it.
  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null && document.fullscreenElement === wrapRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])
  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    else void wrapRef.current?.requestFullscreen().catch((err: unknown) => console.warn('[anycut preview] fullscreen refused', err))
  }
  // In full screen the transport fades out after a moment without pointer movement.
  const idleTimerRef = useRef<number>(0)
  function wakeControls() {
    if (!isFullscreen) return
    setControlsIdle(false)
    window.clearTimeout(idleTimerRef.current)
    idleTimerRef.current = window.setTimeout(() => setControlsIdle(true), FULLSCREEN_IDLE_MS)
  }
  useEffect(() => {
    if (isFullscreen) wakeControls()
    else {
      window.clearTimeout(idleTimerRef.current)
      setControlsIdle(false)
    }
    return () => window.clearTimeout(idleTimerRef.current)
  }, [isFullscreen]) // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * What to draw for a clip's <video> this frame. A <video> has no frame to give while it's
   * seeking or before its first frame decodes (readyState < HAVE_CURRENT_DATA): drawing it then
   * yields nothing, so the canvas showed black. That happened on every seek, which is constant for
   * reversed clips (reverse playback is seek-driven), on scrubbing, and on a cold element at a
   * cut. Every good frame is snapshotted per clip, and the snapshot stands in until the element
   * has a frame again. Returns null only before the clip has ever decoded a frame.
   */
  function frameFor(clipId: string, assetId: string, video: HTMLVideoElement): HTMLVideoElement | HTMLCanvasElement | null {
    const cache = frameCacheRef.current
    const ready = video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0
    const entry = cache.get(clipId)
    if (entry) {
      // Re-insert: Map order is the LRU order.
      cache.delete(clipId)
      cache.set(clipId, entry)
    }
    if (ready && !video.seeking) {
      if (!entry || entry.time !== video.currentTime || entry.src !== video.currentSrc) {
        const k = Math.min(1, HOLD_FRAME_MAX / Math.max(video.videoWidth, video.videoHeight))
        const w = Math.max(1, Math.round(video.videoWidth * k))
        const h = Math.max(1, Math.round(video.videoHeight * k))
        const canvas = entry?.canvas ?? document.createElement('canvas')
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w
          canvas.height = h
        }
        canvas.getContext('2d')!.drawImage(video, 0, 0, w, h)
        cache.delete(clipId)
        cache.set(clipId, { canvas, time: video.currentTime, src: video.currentSrc, assetId })
        while (cache.size > HOLD_FRAME_COUNT) cache.delete(cache.keys().next().value as string)
      }
      return video
    }
    if (entry) return entry.canvas
    if (ready) return video
    // Never decoded yet (e.g. a split piece scrubbed onto for the first time): the latest held frame
    // of the same media is a close stand-in for the moment until the seek lands, better than black.
    let fallback: HTMLCanvasElement | null = null
    for (const e of cache.values()) if (e.assetId === assetId) fallback = e.canvas
    return fallback
  }

  function reportMediaError(clipId: string, assetName: string, message: string) {
    if (errorsRef.current.get(clipId) === message) return // already reported, don't spam
    errorsRef.current.set(clipId, message)
    console.error(`[anycut preview] "${assetName}": ${message}`)
  }

  /** The URL a pooled element should play for `asset` right now: the preview proxy if one has been
   *  generated (it can arrive after import, or be cleared by turning proxies off), else the original.
   *  Pools are keyed by clip id, so an element must be re-pointed when this changes (relink, a proxy
   *  finishing in the background), or it keeps playing the stale file. */
  function playableUrl(asset: MediaAsset, clip?: MediaClip): string {
    // A clip's baked stand-in (e.g. background removed) wins over the asset's own file/proxy.
    if (clip?.sourceOverride) return window.api.fileUrl(clip.sourceOverride.previewPath ?? clip.sourceOverride.path)
    return window.api.fileUrl(asset.previewPath ?? asset.path)
  }

  function getVideoEl(clip: MediaClip, asset: MediaAsset): HTMLVideoElement {
    let el = videoPoolRef.current.get(clip.id)
    if (!el) {
      el = document.createElement('video')
      el.crossOrigin = 'anonymous' // frames are read back for Filters (WebGL)
      el.src = playableUrl(asset, clip)
      el.preload = 'auto'
      el.muted = true
      el.addEventListener('error', () => {
        const reason = el!.error ? mediaErrorReason(el!.error.code) : 'failed to load'
        reportMediaError(clip.id, asset.name, reason)
      })
      el.addEventListener('loadeddata', () => errorsRef.current.delete(clip.id))
      videoPoolRef.current.set(clip.id, el)
    } else if (el.src !== playableUrl(asset, clip)) {
      const t = el.currentTime
      el.src = playableUrl(asset, clip)
      el.currentTime = t
      errorsRef.current.delete(clip.id)
      zeroSizeStartRef.current.delete(clip.id)
    }
    return el
  }

  function getImageEl(asset: MediaAsset): HTMLImageElement {
    let el = imagePoolRef.current.get(asset.id)
    const url = window.api.fileUrl(asset.path)
    if (!el) {
      el = new Image()
      el.crossOrigin = 'anonymous'
      el.src = url
      imagePoolRef.current.set(asset.id, el)
    } else if (el.src !== url) {
      el.src = url
    }
    return el
  }

  /** Points an <audio> element at the clip's cleaned-up sound when it has one, else at the same
   *  file as playableUrl. */
  function setSoundSource(el: HTMLAudioElement, clip: MediaClip, asset: MediaAsset): boolean {
    const cleaned = playableCleanup(clip)
    const url = cleaned ? window.api.fileUrl(cleaned) : playableUrl(asset, clip)
    if (el.src === url) return false
    el.dataset.cleaned = cleaned ?? ''
    el.src = url
    return true
  }

  function getAudioEl(clip: MediaClip, asset: MediaAsset): HTMLAudioElement {
    let el = audioPoolRef.current.get(clip.id)
    if (!el) {
      el = document.createElement('audio')
      // CORS-clean so it can feed a Web Audio gain node (volumes above 100%; see audioGain).
      el.crossOrigin = 'anonymous'
      setSoundSource(el, clip, asset)
      el.preload = 'auto'
      el.addEventListener('error', () => {
        // The cleaned file is gone: the next frame plays the original sound instead.
        if (el!.dataset.cleaned) return reportMissingCleanup(el!.dataset.cleaned)
        // A video whose sound can't be played still shows its picture.
        if (asset.kind === 'video') return console.warn(`[anycut preview] no sound for "${asset.name}"`)
        const reason = el!.error ? mediaErrorReason(el!.error.code) : 'failed to load'
        reportMediaError(clip.id, asset.name, `audio ${reason}`)
      })
      el.addEventListener('loadeddata', () => errorsRef.current.delete(clip.id))
      audioPoolRef.current.set(clip.id, el)
    } else {
      const t = el.currentTime
      if (setSoundSource(el, clip, asset)) {
        el.currentTime = t
        errorsRef.current.delete(clip.id)
      }
    }
    return el
  }

  /**
   * Keeps a pooled <video>/<audio> element in sync with the timeline.
   *
   * The subtlety that used to cause visible flicker/stutter (most noticeably on .mov files —
   * ProRes proxies and long-GOP H.264 both re-decode expensively on every seek): during normal
   * forward playback the render loop advances its own `t` on a RAF clock while the media
   * element plays on its own hardware clock. Those two clocks always drift a little, and the
   * old code issued an `el.currentTime = …` seek whenever the drift passed a small threshold —
   * i.e. several seeks per second *while playing*, each flushing the decoder.
   *
   * Fix: when the element can free-run at a constant native rate (playing, speed-constant,
   * not reversed, not frozen — `canFreeRun`), let it play untouched and only correct drift via
   * `playbackRate` nudges, reserving a hard seek for a large discontinuity (clip switch, loop,
   * a big scrub). When scrubbing (paused) or when the time mapping is non-linear (reverse /
   * speed curve / frozen), seek precisely as before.
   */
  function syncMediaElement(
    el: HTMLMediaElement,
    desiredSourceTime: number,
    maxTime: number,
    isPlaying: boolean,
    shouldMute: boolean,
    volume = 1,
    clip?: MediaClip,
    assetName?: string,
    nativeRate = 1,
    canFreeRun = false,
    driftTolerance = PLAYBACK_DRIFT_TOLERANCE,
    routed = true
  ) {
    const clamped = Math.min(Math.max(desiredSourceTime, 0), Math.max(maxTime - 0.03, 0))
    const drift = el.currentTime - clamped

    if (canFreeRun && !el.paused) {
      // Free-running: never hard-seek for ordinary drift. Correct only via playbackRate, and
      // resync with a seek solely on a large jump (a different clip, a loop, or a big scrub).
      if (Math.abs(drift) > RESYNC_SEEK_THRESHOLD) {
        el.currentTime = clamped
        el.playbackRate = nativeRate
      } else if (Math.abs(drift) > driftTolerance) {
        // Speed the element up slightly when it's behind, slow it when ahead, so it converges
        // on the timeline without a seek. Clamped to a tiny ±8% so it's imperceptible.
        const correction = drift < 0 ? 1.08 : 0.92
        el.playbackRate = nativeRate * correction
      } else {
        el.playbackRate = nativeRate
      }
    } else {
      // Paused scrub, reversed or frozen: seek to the exact frame. Never while a seek is still in
      // flight: a new seek aborts the pending one, so re-seeking every frame (reverse playback
      // asks for a new frame each tick) meant seeks kept cancelling and the element almost
      // never had a frame to show. The next tick after `seeked` catches up to the latest target.
      if (Math.abs(drift) > SEEK_DRIFT_THRESHOLD && !el.seeking) el.currentTime = clamped
      el.playbackRate = nativeRate
    }

    // Speed > "Change audio pitch": off keeps the pitch (time-stretch), on lets it rise/fall
    // with the speed like tape. Matches export (atempo vs asetrate).
    const keepPitch = !clip?.changeAudioPitch
    if (el.preservesPitch !== keepPitch) el.preservesPitch = keepPitch
    el.muted = shouldMute || voiceoverMutesProject()
    const g = routed ? audioGain(el) : null
    if (g) setMuffle(el, clip ? muffleCutoff(clip) : null)
    if (volume > 1 && g) {
      // <audio>.volume stops at 1: louder than 100% (the timeline's volume line goes to 200%,
      // like CapCut) goes through a Web Audio gain node, as export's volume filter does.
      el.volume = 1
      g.gain.value = Math.min(volume, 4)
    } else {
      el.volume = Math.min(Math.max(volume, 0), 1)
      if (g) g.gain.value = 1
    }
    if (isPlaying) {
      if (el.paused) {
        // On (re)start, land on the right frame before playing so the first frame isn't stale.
        if (Math.abs(drift) > SEEK_DRIFT_THRESHOLD && !el.seeking) el.currentTime = clamped
        el.play()
          .then(() => {
            if (clip) errorsRef.current.delete(clip.id)
          })
          .catch((err: DOMException) => {
            if (clip && assetName) reportMediaError(clip.id, assetName, `playback blocked: ${err.name} (${err.message})`)
          })
      }
    } else if (!el.paused) {
      el.pause()
    }
  }

  function render(nowMs: number) {
    const canvas = canvasRef.current
    if (!canvas) {
      rafRef.current = requestAnimationFrame(render)
      return
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      rafRef.current = requestAnimationFrame(render)
      return
    }

    const state = useProjectStore.getState()
    const project: Project = state.project
    const { width, height } = project.canvas
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }

    // Standalone single-asset preview (clicking a MediaBin card). Renders just that asset with
    // its own playback clock, instead of the timeline, and returns early. Interacting with the
    // timeline (selecting a clip / scrubbing) clears previewAssetId in the store, which drops us
    // back to the normal path below.
    if (state.previewAssetId) {
      // Reset the standalone clock whenever the previewed asset changes, and pause any timeline
      // media so we don't hear a clip that's no longer on screen.
      if (previewAssetIdRef.current !== state.previewAssetId) {
        previewAssetIdRef.current = state.previewAssetId
        previewClockRef.current = 0
        for (const el of videoPoolRef.current.values()) if (!el.paused) el.pause()
        for (const el of audioPoolRef.current.values()) if (!el.paused) el.pause()
      }
      ctx.fillStyle = 'black'
      ctx.fillRect(0, 0, width, height)
      const asset = project.assets.find((a) => a.id === state.previewAssetId)
      if (asset && state.missingAssetIds.includes(asset.id)) {
        drawOffline(ctx, width, height, asset.name)
      } else if (asset) {
        const tf = { x: 0.5, y: 0.5, scale: 1, opacity: 1, rotation: 0, flipH: false }
        if (asset.kind === 'image') {
          const img = getImageEl(asset)
          if (img.complete) drawContain(ctx, img, width, height, 1, tf, undefined, 0, asset.duration || 1)
        } else {
          // Synthetic clip id keeps a stable pool entry without clashing with real clips.
          const pseudo = { id: `preview:${asset.id}` } as MediaClip
          const el = getVideoEl(pseudo, asset)
          const maxT = asset.duration || el.duration || 0
          if (state.isPlaying) {
            // Restart from the top if we're resuming playback from the very end.
            if (maxT && previewClockRef.current >= maxT - 0.05) previewClockRef.current = 0
            const last = lastTickRef.current || nowMs
            const dt = Math.min((nowMs - last) / 1000, 0.1)
            previewClockRef.current = Math.min(previewClockRef.current + dt, maxT || Infinity)
            if (maxT && previewClockRef.current >= maxT) useProjectStore.setState({ isPlaying: false })
          }
          lastTickRef.current = nowMs
          syncMediaElement(el, previewClockRef.current, maxT || 1e9, state.isPlaying, false, 1, pseudo, asset.name, 1, state.isPlaying, PLAYBACK_DRIFT_TOLERANCE, false)
          const frame = frameFor(pseudo.id, asset.id, el)
          if (frame) drawContain(ctx, frame, width, height, 1, tf, undefined, 0, asset.duration || 1)
          const err = errorsRef.current.get(pseudo.id)
          if (err) drawMediaError(ctx, width, height, asset.name, err)
        }
      }
      syncOverlay(state, state.playhead)
      rafRef.current = requestAnimationFrame(render)
      return
    }
    // Leaving preview mode: clear the ref so re-entering later starts fresh.
    if (previewAssetIdRef.current !== null) {
      previewAssetIdRef.current = null
      for (const id of frameCacheRef.current.keys()) if (id.startsWith('preview:')) frameCacheRef.current.delete(id)
    }

    let t = state.playhead
    const duration = projectDuration(project)

    const lead = soundLead()
    if (!state.isPlaying) playStartRef.current = playRequestRef.current = null
    else {
      // An output that was let go while idle takes a moment to open again.
      playRequestRef.current ??= nowMs
      if (audioOutputReady() || nowMs - playRequestRef.current > AUDIO_START_MAX_MS) playStartRef.current ??= nowMs
    }
    const wait = !state.isPlaying ? 0 : playStartRef.current === null ? Math.max(lead, 0.001) : Math.max(0, lead - (nowMs - playStartRef.current) / 1000)
    // Playing, and past the wait for the first sound to come out.
    const rolling = state.isPlaying && wait === 0
    if (rolling) {
      const last = lastTickRef.current || nowMs
      const dt = Math.min((nowMs - last) / 1000, 0.1)
      t = Math.min(t + dt, duration)
      useProjectStore.setState({ playhead: t })
      if (t >= duration) {
        useProjectStore.setState({ isPlaying: false })
      }
    }
    lastTickRef.current = nowMs
    // The moment whose sound has to be fed to the output now, to be heard at t.
    const soundT = state.isPlaying ? t + lead - wait : t

    ctx.fillStyle = 'black'
    ctx.fillRect(0, 0, width, height)

    const assetById = new Map(project.assets.map((a) => [a.id, a]))
    const liveClipIds = new Set<string>()
    // Export builds on the first visible video track; everything above it is an overlay.
    const picking = useKeyPicker.getState().clipId
    const mainTrackId = project.tracks.find((tr) => tr.type === 'video' && !tr.hidden)?.id
    const liveAudioIds = new Set<string>()

    for (const track of pictureTracks(project.tracks)) {
      if (track.type === 'effect') {
        for (const layer of activeEffectClips(track, t)) applyEffectLayer(ctx, width, height, activeEffects(layer), t - layer.start, layer.duration, { id: layer.id, fps: project.canvas.fps, playing: state.isPlaying })
        continue
      }
      const { items: active, transition: activeTransition } = findActiveMedia(track, assetById, t)
      // While a transition runs, each of the two clips draws into its own offscreen layer; they
      // are composited per transition type after the loop.
      const inTransition = activeTransition !== null && active.some((a) => a.layer !== undefined)
      let pop: PopLayers | null = null
      for (const { clip, asset, alpha, layer } of active) {
        const target = inTransition && layer !== undefined ? getTransitionLayer(layer, width, height) ?? ctx : ctx
        if (state.missingAssetIds.includes(asset.id)) {
          drawOffline(ctx, width, height, asset.name)
          continue
        }
        const localT = t - clip.start
        // Animation presets ride on the transform as baked keyframes (shared/animations.ts), the
        // same ones export plays.
        // Choppy shutter: the picture stays on an earlier frame, with its effects (and on the main
        // track its movement) as they were then, like export.
        const effects = clipEffects(clip)
        const choppy = picking === clip.id ? undefined : choppyEffect(effects)
        const { fps } = project.canvas
        const clipFrame = Math.floor(localT * fps + 1e-3)
        const heldFrame = choppy ? choppyHeldFrame(choppy, clipFrame, fps) : clipFrame
        const pictureT = choppy ? heldFrame / fps : localT
        const interp = interpolateTransform(clipTransform(project, clip), track.id === mainTrackId ? pictureT : localT)
        // Rotation is static unless keyframes carry it; flipH always is.
        const tf = { rotation: clip.transform.rotation ?? 0, ...interp, flipH: clip.transform.flipH ?? false }
        // Fade handles: the clip fades from/to black on the main track (the canvas is black under
        // it) and from/to transparent on overlays, and its sound with it, as in export.
        const fade = clipFadeGain(clip, localT)
        // Picking a green screen colour shows the clip plain, so the colour is the footage's own.
        const plain = picking === clip.id
        const finalAlpha = plain ? 1 : alpha * tf.opacity * fade
        const draw = (frame: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement) => {
          offerKeySource(clip, frame)
          if (plain) drawContain(target, frame, width, height, finalAlpha, tf, undefined, localT, clip.duration, clip.crop)
          else drawContain(target, frame, width, height, finalAlpha, tf, effects, pictureT, clip.duration, clip.crop, clip.filter, clip.adjust, clipLook(clip, asset, track.id !== mainTrackId))
        }
        if (activeTransition?.type === 'popshots' && layer === 1) {
          // The snapped still: the clip as it looks on its first frame, and the shape to cut it to.
          const images = popImages(clip, asset)
          if (images) {
            const opening = openingTransform(clipTransform(project, clip))
            const still = popSurface('still', width, height)
            drawContain(still, images.still, width, height, 1, opening, effects, 0, clip.duration, clip.crop, clip.filter, clip.adjust, clipLook(clip, asset, false))
            const shape = images.shape && popSurface('shape', width, height)
            if (images.shape && shape) drawContain(shape, images.shape, width, height, 1, opening, undefined, 0, clip.duration, clip.crop)
            pop = { still: still.canvas, shape: shape?.canvas ?? null }
          }
        }
        if (asset.kind === 'image') {
          const img = getImageEl(asset)
          if (img.complete) draw(img)
          continue
        }
        const video = getVideoEl(clip, asset)
        liveClipIds.add(clip.id)
        // A clip lets its <video> free-run (no per-frame seeking — the .mov flicker fix) whenever
        // it plays forward: playing, not frozen, not reversed. A speed curve is piecewise-constant,
        // so it free-runs too, at the current segment's rate (clipSpeedAt); seeking every few
        // frames to follow the curve is what made curves flash black.
        const canFreeRun = state.isPlaying && wait < VIDEO_START_LEAD && !clip.frozen && !clip.reversed
        const nativeRate = clipSpeedAt(clip, localT)
        const desired = sourceTimeFor(clip, canFreeRun ? localT : pictureT)
        // Frozen clips hold a single source frame: seek there once, never actually play. Reversed
        // clips can't play (no negative playbackRate): they're seek-driven, element paused.
        // Muted: the sound comes from the clip's <audio> element, below.
        syncMediaElement(video, desired, asset.duration, canFreeRun, true, 0, clip, asset.name, nativeRate, canFreeRun, PLAYBACK_DRIFT_TOLERANCE, false)
        const frame = frameFor(clip.id, asset.id, video)
        if (frame) draw(choppy && !clip.frozen ? choppyFrame(clip.id, frame, clipFrame, heldFrame, `${video.src}|${sourceTimeFor(clip, pictureT).toFixed(3)}`, choppySmearFrames(choppy, fps), state.isPlaying) : frame)
        if (video.readyState >= 2) {
          if (video.videoWidth > 0 && video.videoHeight > 0) {
            zeroSizeStartRef.current.delete(clip.id)
          } else {
            const firstSeen = zeroSizeStartRef.current.get(clip.id) ?? nowMs
            zeroSizeStartRef.current.set(clip.id, firstSeen)
            if (nowMs - firstSeen > 1200) {
              reportMediaError(clip.id, asset.name, 'video stream could not be decoded (unsupported codec)')
            }
          }
        }
        const err = errorsRef.current.get(clip.id)
        if (err) drawMediaError(ctx, width, height, asset.name, err)
      }
      if (inTransition && activeTransition) {
        compositeTransition(ctx, transitionLayerCanvas(0), transitionLayerCanvas(1), activeTransition.type, activeTransition.progress, width, height, pop)
      }
    }

    const startingIds = new Set<string>()
    // Warm up clips about to start: load their <video>, park it on the first frame and snapshot
    // it, so the cut into them never shows black while a cold element loads.
    for (const track of project.tracks) {
      if (track.type !== 'video' || track.hidden) continue
      for (const clip of track.clips) {
        if (clip.kind !== 'media' || clip.disabled) continue
        // What a transition draws with is fetched as soon as it's on the timeline.
        const joins = clip.transitionIn?.type
        if (joins && isPlateTransition(joins)) preloadPlates(joins, width, height)
        const popAsset = joins === 'popshots' ? assetById.get(clip.assetId) : undefined
        if (popAsset && !state.missingAssetIds.includes(popAsset.id)) popImages(clip, popAsset)
        if (liveClipIds.has(clip.id)) continue
        // Transitions start the incoming clip early, so look ahead from its transition start too.
        const lead = clip.start - t
        if (lead < -0.05 || lead > PRELOAD_AHEAD) continue
        const asset = assetById.get(clip.assetId)
        if (!asset || asset.kind !== 'video' || state.missingAssetIds.includes(asset.id)) continue
        const video = getVideoEl(clip, asset)
        const start = rolling && lead > 0 && lead < VIDEO_START_LEAD && !clip.frozen && !clip.reversed
        syncMediaElement(video, sourceTimeFor(clip, 0), asset.duration, start, true, 0, clip, asset.name, clipSpeedAt(clip, 0), start, PLAYBACK_DRIFT_TOLERANCE, false)
        if (start) startingIds.add(clip.id)
        frameFor(clip.id, asset.id, video)
      }
    }

    // Sound of the video tracks' clips, from their own <audio> elements, ahead of the picture.
    for (const track of project.tracks) {
      if (track.type !== 'video' || track.hidden) continue
      const { items, transition } = findActiveMedia(track, assetById, soundT)
      for (const { clip, asset, layer } of items) {
        if (asset.kind !== 'video' || !asset.hasAudio || clip.frozen || clip.reversed || state.missingAssetIds.includes(asset.id)) continue
        const soundEl = getAudioEl(clip, asset)
        if (soundEl.error) continue
        liveAudioIds.add(clip.id)
        const localT = soundT - clip.start
        let desired = sourceTimeFor(clip, localT)
        // Follow the picture's own clock rather than the timeline's, so the lips stay in sync.
        const video = liveClipIds.has(clip.id) ? videoPoolRef.current.get(clip.id) : undefined
        if (rolling && video && !video.paused && !video.seeking && video.readyState >= 2) {
          const off = video.currentTime - sourceTimeFor(clip, t - clip.start)
          if (Math.abs(off) < RESYNC_SEEK_THRESHOLD) desired += off
        }
        // Both clips stay audible through a transition: an equal-power crossfade (outgoing ×
        // cos, incoming × sin of the progress), the same qsin curve export's afade uses.
        const p = transition ? Math.min(Math.max(transition.progress, 0), 1) : 0
        const cross = layer === 0 ? Math.cos((p * Math.PI) / 2) : layer === 1 ? Math.sin((p * Math.PI) / 2) : 1
        const clipVolume = clipVolumeAt(clip, localT)
        const mute = track.muted || clip.muted || clipVolume <= 0
        syncMediaElement(soundEl, desired, asset.duration, state.isPlaying, mute, clipVolume * cross * clipAudioFadeGain(clip, localT), clip, undefined, clipSpeedAt(clip, localT), state.isPlaying, SOUND_DRIFT_TOLERANCE)
      }
    }

    // Park the sound of clips about to start on its first sample, so it starts on time.
    for (const track of project.tracks) {
      if (track.type === 'text' || track.hidden || track.muted) continue
      for (const clip of track.clips) {
        if (clip.kind !== 'media' || clip.disabled || clip.frozen || clip.reversed || liveAudioIds.has(clip.id)) continue
        const ahead = clip.start - soundT
        if (ahead <= 0 || ahead > PRELOAD_AHEAD) continue
        const asset = assetById.get(clip.assetId)
        if (!asset?.hasAudio || state.missingAssetIds.includes(asset.id)) continue
        const el = getAudioEl(clip, asset)
        if (!el.error) syncMediaElement(el, sourceTimeFor(clip, 0), asset.duration, false, true, 0, clip)
      }
    }

    // Pause/mute any pooled video elements that aren't currently active.
    for (const [clipId, el] of videoPoolRef.current) {
      if (!liveClipIds.has(clipId) && !startingIds.has(clipId) && !el.paused) el.pause()
    }

    for (const track of project.tracks) {
      if (track.type !== 'audio' || track.muted) continue
      for (const clip of track.clips) {
        if (clip.kind !== 'media' || clip.disabled) continue
        if (soundT < clip.start || soundT >= clip.start + clip.duration) continue
        const asset = assetById.get(clip.assetId)
        if (!asset) continue
        if (state.missingAssetIds.includes(asset.id)) continue
        const audioEl = getAudioEl(clip, asset)
        liveAudioIds.add(clip.id)
        const desired = sourceTimeFor(clip, soundT - clip.start)
        const canFreeRun = state.isPlaying && !clip.frozen && !clip.reversed
        const nativeRate = clipSpeedAt(clip, soundT - clip.start)
        syncMediaElement(
          audioEl,
          desired,
          asset.duration,
          state.isPlaying && !clip.frozen && !clip.reversed,
          clip.muted || clipVolumeAt(clip, soundT - clip.start) <= 0,
          clipVolumeAt(clip, soundT - clip.start) * clipAudioFadeGain(clip, soundT - clip.start),
          clip,
          asset.name,
          nativeRate,
          canFreeRun
        )
        const err = errorsRef.current.get(clip.id)
        if (err && !liveClipIds.has(clip.id)) drawMediaError(ctx, width, height, asset.name, err)
      }
    }
    for (const [clipId, el] of audioPoolRef.current) {
      if (!liveAudioIds.has(clipId) && !el.paused) el.pause()
    }

    // Text overlays, drawn last (on top). Same renderer as the export's text overlay bake.
    drawTextLayer(ctx, project, t, width, height)

    syncOverlay(state, t)

    rafRef.current = requestAnimationFrame(render)
  }

  useEffect(() => {
    rafRef.current = requestAnimationFrame(render)
    return () => cancelAnimationFrame(rafRef.current)
  }, [])

  const noFocus = (e: React.MouseEvent) => e.preventDefault() // keep Space for play/pause, not the button

  return (
    <div
      ref={wrapRef}
      className={`preview-canvas-wrap ${isFullscreen ? 'is-fullscreen' : ''} ${controlsIdle ? 'controls-idle' : ''}`}
      onPointerMove={wakeControls}
    >
      <div className="pv-stage">
      <canvas ref={canvasRef} className="preview-canvas" />
      <div ref={overlayRef} className="pv-overlay" onPointerDown={onOverlayPointerDown}>
        <div ref={guideVRef} className="pv-guide pv-guide-v" style={{ display: 'none' }} />
        <div ref={guideHRef} className="pv-guide pv-guide-h" style={{ display: 'none' }} />
        <div ref={selBoxRef} className="pv-sel" style={{ display: 'none' }}>
          {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
            <div key={c} className={`pv-handle ${c}`} data-corner={c} />
          ))}
          {(['e', 'w', 'n', 's'] as const).map((c) => (
            <div key={c} className={`pv-side ${c}`} data-side={c === 'e' || c === 'w' ? 'stretchX' : 'stretchY'} title={c === 'e' || c === 'w' ? 'Drag to stretch sideways' : 'Drag to stretch up and down'} />
          ))}
          <div className="pv-rotate" data-rotate title="Rotate (Shift: 15° steps)">
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13 8a5 5 0 1 1-1.6-3.7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              <path d="M13.2 1.8v3.4H9.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
        </div>
        <div ref={angleRef} className="pv-angle" style={{ display: 'none' }} />
        {!isFullscreen && <SplitDivider />}
        <MaskHandles ref={maskHandlesRef} />
        <MotionPathOverlay ref={motionPathRef} />
        <KeyPickerOverlay ref={keyPickerRef} />
        <SubjectPicker ref={subjectPickerRef} />
        <div ref={trackHintRef} className="pv-track-hint" style={{ display: 'none' }}>
          Move the box to the area you want to track
        </div>
        <div ref={trackBoxRef} className="pv-track" style={{ display: 'none' }} onPointerDown={onTrackBoxPointerDown}>
          {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
            <div key={c} className={`pv-handle ${c}`} data-track-corner={c} />
          ))}
        </div>
      </div>
      </div>
      {/* Its own row under the picture, so it never covers it (full screen floats it instead). */}
      <div className="pv-bar">
      <div className="preview-controls">
        <button
          className="preview-skip"
          title="Jump to start"
          onClick={() => setPlayhead(0)}
          aria-label="Jump to start"
        >
          ⏮
        </button>
        <button
          className={`preview-playpause ${isPlaying ? 'playing' : 'paused'}`}
          title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
          aria-label={isPlaying ? 'Pause' : 'Play'}
          onClick={() => setIsPlaying(!isPlaying)}
        >
          {isPlaying ? (
            // Pause glyph: two bars
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            // Play glyph: triangle
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>
        <div className="preview-time">
          {previewAsset ? `Preview · ${previewAsset.name} · ${formatMMSS(previewAsset.duration)}` : `${formatMMSS(playhead)} / ${formatMMSS(duration)}`}
        </div>
      </div>
      <div className="pv-tools">
        {keyTarget && !isFullscreen && <PreviewKeyframeButton clip={keyTarget} />}
        {cropTarget && !isFullscreen && (
          <button className="pv-tool" title="Crop" aria-label="Crop" onMouseDown={noFocus} onClick={() => useCropEditor.getState().open(cropTarget.id)}>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 1.5V12h10.5" />
              <path d="M1.5 4H12v10.5" />
            </svg>
          </button>
        )}
        {!isFullscreen && <AspectButton />}
        <button
          className="pv-tool pv-fullscreen"
          title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
          aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
          aria-pressed={isFullscreen}
          onMouseDown={noFocus}
          onClick={toggleFullscreen}
        >
          {isFullscreen ? (
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 1.5V6H1.5M10 1.5V6h4.5M6 14.5V10H1.5M10 14.5V10h4.5" />
            </svg>
          ) : (
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M1.5 5.5v-4h4M14.5 5.5v-4h-4M1.5 10.5v4h4M14.5 10.5v4h-4" />
            </svg>
          )}
        </button>
      </div>
      </div>
    </div>
  )
}
