import { create } from 'zustand'
import {
  clearTransformKeyframes,
  clipVolumeAt,
  editTransformAt,
  editVolumeAt,
  keyframeIndexAt,
  keyframeTolerance,
  moveKeyframe,
  removeTransformKeyframe,
  removeVolumeKeyframe,
  setTransformKeyframeEasing,
  toggleTransformKeyframe,
  toggleVolumeKeyframe,
  type TransformValues
} from '@shared/keyframes'
import type { Clip, ClipTransform, KeyframeEasing, MediaClip } from '@shared/types'
import { applyInGesture } from '../undoGesture'
import { useProjectStore } from './projectStore'

/** Keyframe editing on the preview, on the timeline and in the Inspector: thin wrappers that apply
 *  shared/keyframes.ts to a clip in the project store at the playhead. */
export type KeyframeKind = 'transform' | 'volume'

interface KeyframeSelection {
  clipId: string
  kind: KeyframeKind
  time: number
}

/** The diamond picked on the timeline or the preview's motion path: Delete removes it instead of the clip. */
export const useKeyframeSelection = create<{ selected: KeyframeSelection | null }>(() => ({ selected: null }))

export const keyframesOf = (clip: Clip, kind: KeyframeKind) => (kind === 'transform' ? clip.transform.keyframes : clip.kind === 'media' ? clip.volumeKeyframes : undefined) ?? []

const store = () => useProjectStore.getState()
const fps = () => store().project.canvas.fps
export const findClipById = (clipId: string): Clip | undefined => store().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)

type VolumeFields = Pick<MediaClip, 'volume' | 'volumeKeyframes'>
const writeTransform = (clip: Clip, t: ClipTransform) => store().setClipTransform(clip.id, t)
const writeVolume = (clip: Clip, v: VolumeFields) => store().updateMediaClipProps(clip.id, { volume: v.volume, volumeKeyframes: v.volumeKeyframes })

/** Runs an edit on the clip as it is now, with the playhead's clip-local time. A keyframed clip
 *  pauses playback first: a slider dragged while playing would leave a keyframe on every frame. */
function edit(clipId: string, fn: (clip: Clip, localT: number) => void) {
  const clip = findClipById(clipId)
  if (!clip || clip.kind === 'effect') return
  if (store().isPlaying && (keyframesOf(clip, 'transform').length > 0 || keyframesOf(clip, 'volume').length > 0)) store().setIsPlaying(false)
  fn(clip, store().playhead - clip.start)
}

/** Inspector sliders: set values at the playhead. One undo step per drag. */
export function setTransformValues(clipId: string, patch: Partial<TransformValues>) {
  edit(clipId, (clip, t) => applyInGesture(() => writeTransform(clip, editTransformAt(clip.transform, t, clip.duration, fps(), patch))))
}

export function setVolumeValue(clipId: string, volume: number) {
  edit(clipId, (clip, t) => clip.kind === 'media' && applyInGesture(() => writeVolume(clip, editVolumeAt(clip, t, clip.duration, fps(), volume))))
}

function recorded(change: () => void) {
  const before = store().project
  change()
  store().recordUndoPoint(before)
}

/** Adds a keyframe at the playhead, or removes the one there. */
export function toggleKeyframe(clipId: string, kind: KeyframeKind) {
  edit(clipId, (clip, t) => {
    // A split-screen pane stays in its place.
    if (kind === 'transform' && clip.kind === 'media' && clip.split) return
    if (kind === 'transform') recorded(() => writeTransform(clip, toggleTransformKeyframe(clip.transform, t, clip.duration, fps())))
    else if (clip.kind === 'media') recorded(() => writeVolume(clip, toggleVolumeKeyframe(clip, t, clip.duration, fps())))
  })
}

/** Moves the playhead to a clip-local time, staying on the clip (its end is already off it). */
export function seekInClip(clip: Clip, time: number) {
  store().setPlayhead(clip.start + Math.min(time, clip.duration - keyframeTolerance(fps()) / 2))
}

/** How the clip moves from the keyframe at `time` to the next one. */
export function setKeyframeEasing(clipId: string, time: number, easing: KeyframeEasing) {
  edit(clipId, (clip) => {
    const i = keyframeIndexAt(clip.transform.keyframes, time, 1e-3)
    if (i >= 0) recorded(() => writeTransform(clip, setTransformKeyframeEasing(clip.transform, i, easing)))
  })
}

/** The K key and the preview's diamond: a keyframe at the playhead on the selected clip (its
 *  volume when it's only sound), or none if one is there. */
export function toggleSelectedKeyframe() {
  const clip = selectedClip()
  if (!clip || !playheadOn(clip)) return
  toggleKeyframe(clip.id, isSoundOnly(clip) ? 'volume' : 'transform')
}

const isSoundOnly = (clip: Clip) => store().project.tracks.some((t) => t.type === 'audio' && t.clips.some((c) => c.id === clip.id))

/** The selected clip, unless its track is locked. */
function selectedClip(): Clip | undefined {
  const { selectedClipId, project } = store()
  return selectedClipId ? project.tracks.filter((t) => !t.locked).flatMap((t) => t.clips).find((c) => c.id === selectedClipId) : undefined
}

function playheadOn(clip: Clip): boolean {
  const tol = keyframeTolerance(fps())
  const t = store().playhead - clip.start
  return t >= -tol && t <= clip.duration + tol
}

/** Double-click on the volume line: a volume keyframe there, at the volume it already has. */
export function addVolumeKeyframe(clipId: string, time: number) {
  const clip = findClipById(clipId)
  if (!clip || clip.kind !== 'media') return
  if (store().isPlaying) store().setIsPlaying(false)
  if (keyframeIndexAt(clip.volumeKeyframes, time, keyframeTolerance(fps())) < 0) recorded(() => writeVolume(clip, toggleVolumeKeyframe(clip, time, clip.duration, fps())))
  useKeyframeSelection.setState({ selected: { clipId, kind: 'volume', time } })
  seekInClip(clip, time)
}

/** Drops the clip's keyframes; it keeps the look it has at the playhead. */
export function clearKeyframes(clipId: string, kind: KeyframeKind) {
  edit(clipId, (clip, t) => {
    const at = Math.min(Math.max(t, 0), clip.duration)
    if (kind === 'transform') recorded(() => writeTransform(clip, clearTransformKeyframes(clip.transform, at)))
    else if (clip.kind === 'media') recorded(() => writeVolume(clip, { volume: clipVolumeAt(clip, at), volumeKeyframes: undefined }))
  })
}

/** Live move of a dragged diamond, from the clip as it was at press (the caller records undo).
 *  `volume` is given while a volume diamond is dragged up or down. Returns the time it landed on. */
export function dragKeyframe(clip: Clip, kind: KeyframeKind, index: number, time: number, volume?: number): number {
  if (kind === 'transform') {
    const keyframes = moveKeyframe(clip.transform.keyframes ?? [], index, time, clip.duration, fps())
    writeTransform(clip, { ...clip.transform, keyframes })
    return keyframes[index].time
  }
  if (clip.kind !== 'media') return time
  const moved = moveKeyframe(clip.volumeKeyframes ?? [], index, time, clip.duration, fps())
  const volumeKeyframes = volume === undefined ? moved : moved.map((k, i) => (i === index ? { ...k, volume } : k))
  writeVolume(clip, { volume: clip.volume, volumeKeyframes })
  return volumeKeyframes[index].time
}

/** False when the clip has no such keyframe. */
export function deleteKeyframeAt(clipId: string, kind: KeyframeKind, time: number): boolean {
  const clip = findClipById(clipId)
  const i = clip ? keyframeIndexAt(keyframesOf(clip, kind), time, 1e-3) : -1
  if (!clip || i < 0) return false
  recorded(() => {
    if (kind === 'transform') writeTransform(clip, removeTransformKeyframe(clip.transform, i, clip.duration))
    else if (clip.kind === 'media') writeVolume(clip, removeVolumeKeyframe(clip, i, clip.duration))
  })
  return true
}

/** Delete key: removes the diamond picked on the timeline or preview. False when none is. */
export function deleteSelectedKeyframe(): boolean {
  const sel = useKeyframeSelection.getState().selected
  if (!sel) return false
  useKeyframeSelection.setState({ selected: null })
  return store().selectedClipId === sel.clipId && deleteKeyframeAt(sel.clipId, sel.kind, sel.time)
}

/** The keyframe right-clicked, and where. */
interface OpenMenu extends KeyframeSelection {
  x: number
  y: number
}
export const useKeyframeMenu = create<{ menu: OpenMenu | null }>(() => ({ menu: null }))
export function openKeyframeMenu(menu: OpenMenu) {
  const { clipId, kind, time } = menu
  useKeyframeSelection.setState({ selected: { clipId, kind, time } })
  useKeyframeMenu.setState({ menu })
}
export const closeKeyframeMenu = () => useKeyframeMenu.setState({ menu: null })

if (typeof window !== 'undefined') {
  // Pressing anywhere but a keyframe (or the Inspector, to change what's picked) unpicks it.
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (useKeyframeSelection.getState().selected && !(e.target as HTMLElement | null)?.closest?.('.kf-mark, .motion-dot, .kf-menu, .clip-inspector')) useKeyframeSelection.setState({ selected: null })
    },
    true
  )
}
