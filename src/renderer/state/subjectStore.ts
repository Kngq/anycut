import { create } from 'zustand'
import type { MediaAsset, MediaClip, SourceOverride, SubjectCutout } from '@shared/types'
import { sourceTimeFor } from '@shared/types'
import { cutoutRange, type SubjectClick } from '@shared/subject'
import { changeLayer } from '../overrideBake'
import { useProjectStore } from './projectStore'
import { pushMediaError, useToastStore } from './toastStore'

/**
 * "Click a subject": the state behind the Inspector button and the preview overlay
 * (SubjectPicker.tsx). Press the button, click people or things on the preview, press Keep or
 * Remove; everything runs in electron/main/subject.ts.
 */
export interface PickFrame {
  /** Source seconds of the frame. */
  time: number
  width: number
  height: number
  rgba: Uint8Array
}

export interface Hover {
  hint: SubjectClick
  /** The selection after that click, and how much of the frame it would change. */
  mask: Uint8Array
  size: number
}

interface SubjectState {
  /** The clip being worked on, and at which step. */
  clipId: string | null
  phase: 'idle' | 'downloading' | 'picking' | 'cutting'
  progress: number
  frame: PickFrame | null
  clicks: SubjectClick[]
  /** Dots mean only the part they're on (a face, a hand), not the whole person or thing. */
  part: boolean
  /** One byte per pixel of `frame`, 255 = selected; null while nothing is. */
  mask: Uint8Array | null
  /** What a click at the pointer would add (or take away), before it is made. */
  hover: Hover | null
  /** Waiting for a frame or for the answer to a click. */
  busy: boolean
}
const IDLE: SubjectState = { clipId: null, phase: 'idle', progress: 0, frame: null, clicks: [], part: false, mask: null, hover: null, busy: false }
export const useSubject = create<SubjectState>(() => IDLE)

/** Answers that arrive after things moved on are dropped. */
let turn = 0
/** Answers for the frame and selection as they are now, so moving back over something is instant. */
let hovers: Hover[] = []
let wanted: SubjectClick | null = null
let asking = false

/** Something changed: what was worked out for hovering no longer holds. */
function next(): number {
  hovers = []
  if (useSubject.getState().hover) useSubject.setState({ hover: null })
  return ++turn
}

/** Pixels of the frame the pointer may be off a worked-out point to count as the same place. */
const SAME_SPOT = 4
/** Each is a mask of the whole frame (about 1 MB). */
const MAX_HOVERS = 40

function hoverFor(c: SubjectClick): Hover | undefined {
  const f = useSubject.getState().frame
  return f ? hovers.find((h) => h.hint.add === c.add && Math.hypot((h.hint.x - c.x) * f.width, (h.hint.y - c.y) * f.height) <= SAME_SPOT) : undefined
}

/** Whether that click would change the pixel at a point. */
function changes(h: Hover, at: SubjectClick): boolean {
  const { frame, mask } = useSubject.getState()
  if (!frame || h.hint.add !== at.add) return false
  const i = Math.min(frame.height - 1, Math.floor(at.y * frame.height)) * frame.width + Math.min(frame.width - 1, Math.floor(at.x * frame.width))
  return h.mask[i] > 127 !== (mask?.[i] ?? 0) > 127
}

/**
 * The pointer is over a spot: highlight what clicking there would select. Something that was already
 * worked out shows at once; the exact answer for the spot follows from the tracker.
 */
export function hoverAt(click: SubjectClick | null) {
  const { mask } = useSubject.getState()
  wanted = click && (click.add || mask) ? click : null
  const at = wanted
  const known = at && (hoverFor(at) ?? hovers.filter((h) => changes(h, at)).sort((a, b) => a.size - b.size)[0])
  useSubject.setState({ hover: known ?? null })
  void ask()
}

async function ask() {
  if (asking) return
  asking = true
  // One question at a time, always about where the pointer is by then.
  while (wanted && !hoverFor(wanted)) {
    const { clipId, frame, clicks, mask, busy, phase } = useSubject.getState()
    const found = clipId ? find(clipId) : null
    if (!found || !frame || busy || phase !== 'picking') break
    const hint = wanted
    const mine = turn
    const res = await window.api.pickSubject(found.asset.path, frame.time, [...clicks, hint])
    if (mine !== turn) continue
    if (!res.ok || !res.mask) break // a click there will say what's wrong
    let size = 0
    for (let i = 0; i < res.mask.length; i++) if (res.mask[i] > 127 !== (mask?.[i] ?? 0) > 127) size++
    const h: Hover = { hint, mask: res.mask, size }
    hovers = [h, ...hovers].slice(0, MAX_HOVERS)
    if (wanted && (wanted === hint || changes(h, wanted))) useSubject.setState({ hover: h })
  }
  asking = false
}

function find(clipId: string): { clip: MediaClip; asset: MediaAsset } | null {
  const { project } = useProjectStore.getState()
  for (const t of project.tracks)
    for (const c of t.clips) {
      if (c.id !== clipId || c.kind !== 'media') continue
      const asset = project.assets.find((a) => a.id === c.assetId)
      return asset ? { clip: c, asset } : null
    }
  return null
}

export async function startPicking(clipId: string) {
  if (useSubject.getState().phase !== 'idle') return
  const status = await window.api.subjectStatus()
  if (!status.supported) return pushMediaError(status.reason ?? 'Clicking a subject isn’t available on this computer.')
  if (!status.downloaded) {
    useSubject.setState({ ...IDLE, clipId, phase: 'downloading' })
    const off = window.api.onSubjectProgress((progress) => useSubject.setState({ progress }))
    const res = await window.api.downloadSubjectModel()
    off()
    useSubject.setState(IDLE)
    if (res.cancelled) return
    if (!res.ok) return void useToastStore.getState().push('error', `Couldn’t download the subject model: ${res.error ?? 'unknown error'}`)
  }
  const s = useProjectStore.getState()
  const found = find(clipId)
  // The user may have moved on during the download.
  if (!found || s.selectedClipId !== clipId) return
  s.setIsPlaying(false)
  const { clip } = found
  const last = clip.start + clip.duration - 1 / s.project.canvas.fps
  if (s.playhead < clip.start || s.playhead > last) s.setPlayhead(clip.start)
  useSubject.setState({ ...IDLE, clipId, phase: 'picking' })
  await openFrame()
}

/** Shows the source frame under the playhead; the clicks belong to a frame, so they start over. */
export async function openFrame() {
  const { clipId, phase, frame } = useSubject.getState()
  const found = clipId && phase === 'picking' ? find(clipId) : null
  if (!found) return
  const { clip, asset } = found
  const localT = useProjectStore.getState().playhead - clip.start
  if (localT < 0 || localT >= clip.duration) return
  const time = Math.round(sourceTimeFor(clip, localT) * 1000) / 1000
  if (frame?.time === time) return
  const mine = next()
  useSubject.setState({ busy: true })
  const res = await window.api.pickSubject(asset.path, time, [])
  if (mine !== turn) return
  if (!res.ok || !res.frame) {
    cancelSubject()
    return pushMediaError(`Couldn’t open that frame: ${res.error ?? 'unknown error'}`)
  }
  useSubject.setState({ busy: false, clicks: [], mask: null, frame: { time, width: res.width!, height: res.height!, rgba: res.frame } })
  void ask()
}

async function select(clicks: SubjectClick[]) {
  const { clipId, frame, busy } = useSubject.getState()
  const found = clipId ? find(clipId) : null
  if (!found || !frame || busy) return
  const mine = next()
  if (!clicks.length) return show(clicks, null)
  useSubject.setState({ busy: true })
  const res = await window.api.pickSubject(found.asset.path, frame.time, clicks)
  if (mine !== turn) return
  if (!res.ok || !res.mask) {
    cancelSubject()
    return pushMediaError(`Couldn’t select that: ${res.error ?? 'unknown error'}`)
  }
  show(clicks, res.mask)
}

function show(clicks: SubjectClick[], mask: Uint8Array | null) {
  const any = !!mask && mask.some((v) => v > 127)
  // Nothing selected: start clean instead of piling up hints that lead nowhere.
  useSubject.setState({ busy: false, clicks: any ? clicks : [], mask: any ? mask : null })
  void ask()
}

/** Adds a hint: a dot, or an outline that was drawn. Only taking away needs something selected. */
export function addHint(click: SubjectClick) {
  const { mask, clicks, busy } = useSubject.getState()
  if (busy || (!click.add && !mask)) return
  const known = click.outline ? undefined : hoverFor(click)
  if (!known) return void select([...clicks, click])
  // Already worked out while hovering: exactly what was highlighted.
  next()
  show([...clicks, known.hint], known.mask)
}

/** Whole subject or just the part: also changes the dots that are there already. */
export function setPart(part: boolean) {
  const { clicks, busy } = useSubject.getState()
  if (busy) return
  next()
  wanted = null
  useSubject.setState({ part })
  if (clicks.length) void select(clicks.map((c) => (c.outline ? c : dot(c.x, c.y, c.add, part))))
}

export const dot = (x: number, y: number, add: boolean, part: boolean): SubjectClick => (part ? { x, y, add, part } : { x, y, add })

export function removeHint(index: number) {
  const left = useSubject.getState().clicks.filter((_, i) => i !== index)
  // Without anything added there is nothing to take away from.
  void select(left.some((c) => c.add) ? left : [])
}

export function undoClick() {
  removeHint(useSubject.getState().clicks.length - 1)
}

/** Stops whatever is going on: a download, picking, or a cut-out. */
export function cancelSubject() {
  const { phase } = useSubject.getState()
  next()
  wanted = null
  if (phase === 'downloading' || phase === 'cutting') return void window.api.cancelSubject() // ends the running call
  useSubject.setState(IDLE)
  void window.api.endSubjectPick()
}

/** Done picking: follow the selection through the clip. */
export async function applySubject(mode: 'keep' | 'remove') {
  const { clipId, frame, clicks, busy, mask } = useSubject.getState()
  if (!clipId || !frame || !mask || busy) return
  await cut(clipId, { time: frame.time, clicks, mode })
}

/** The clip was trimmed out past its cut-out: do the same one again, further. */
export const extendSubject = (clipId: string, s: SubjectCutout) => cut(clipId, { time: s.time, clicks: s.clicks, mode: s.mode })

async function cut(clipId: string, what: Pick<SubjectCutout, 'time' | 'clicks' | 'mode'>) {
  const found = find(clipId)
  if (!found) return cancelSubject()
  const { clip, asset } = found
  next()
  wanted = null
  useSubject.setState({ ...IDLE, clipId, phase: 'cutting' })
  const cutout: SubjectCutout = { ...what, ...cutoutRange(clip, what.time, asset.duration || 0) }
  const off = window.api.onSubjectProgress((progress) => useSubject.setState({ progress }))
  const res = await window.api.cutOutSubject(asset.path, cutout)
  off()
  useSubject.setState(IDLE)
  if (res.cancelled) return
  if (!res.ok || !res.outputPath) return pushMediaError(`Couldn’t cut that out: ${res.error ?? 'unknown error'}`)
  if (find(clipId)?.asset.path !== asset.path) return // deleted or replaced meanwhile
  const background: SourceOverride = { path: res.outputPath, previewPath: res.previewPath, kind: 'backgroundRemoved', hasAlpha: true, subject: cutout }
  const applied = await changeLayer(clipId, asset.path, 'backgroundRemoved', { background })
  if (!applied.ok && !applied.cancelled) pushMediaError(`Couldn’t cut that out: ${applied.error}`)
}
