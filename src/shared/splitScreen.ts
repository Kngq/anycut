/**
 * Split screen: two clips share the canvas, one pane each, with a divider between them.
 *
 * Both clips carry a `split` record (see SplitPane in types.ts) with the same id. The record is what
 * people edit (divider, layout, which side, pan and zoom inside the pane); `placePane` turns it into
 * a plain crop + transform on the clip, so preview, export, effects and masks treat a pane like any
 * other cropped clip. `settleSplits` re-runs that after every edit, which keeps panes filled when the
 * canvas size, the clip's media or its rotation changes. Pure and unit-tested.
 */
import { isMainVideoTrack } from './mainTrack'
import type { ClipTransform, MediaAsset, MediaClip, Project, SplitLayout, SplitPane, Track } from './types'

/** Smallest share of the canvas a pane can get. */
export const MIN_SPLIT_RATIO = 0.15
export const MAX_PANE_ZOOM = 5
/** Shorter than this, two clips don't count as playing together. */
const MIN_TOGETHER_SECONDS = 0.1

type Canvas = { width: number; height: number }
interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Panes above each other on portrait and square canvases, side by side on wide ones. */
export function defaultSplitLayout(canvas: Canvas): SplitLayout {
  return canvas.width > canvas.height ? 'columns' : 'rows'
}

export function clampSplitRatio(ratio: number): number {
  return Math.min(1 - MIN_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio))
}

/** A pane in canvas pixels. */
export function paneRect(canvas: Canvas, pane: Pick<SplitPane, 'layout' | 'ratio' | 'slot'>): Rect {
  const { width: W, height: H } = canvas
  const from = pane.slot === 0 ? 0 : pane.ratio
  const share = pane.slot === 0 ? pane.ratio : 1 - pane.ratio
  return pane.layout === 'rows' ? { x: 0, y: H * from, w: W, h: H * share } : { x: W * from, y: 0, w: W * share, h: H }
}

const quarterTurn = (rotation: number | undefined) => ((Math.round((rotation ?? 0) / 90) * 90) % 360 + 360) % 360

/** How a pane shows its source: canvas px per source px, and the source window it covers. */
function paneWindow(split: SplitPane, transform: ClipTransform, source: { width: number; height: number }, canvas: Canvas) {
  const sideways = quarterTurn(transform.rotation) % 180 !== 0
  const p = paneRect(canvas, split)
  // The pane's size along the source's own axes.
  const [w, h] = sideways ? [p.h, p.w] : [p.w, p.h]
  const cover = Math.max(w / source.width, h / source.height)
  // Export places pictures on even pixels and cuts even crops. So that never opens a gap at the
  // edges, the picture reaches a few pixels past its pane.
  const bleed = 2 * (4 + 1.5 * cover)
  const fill = Math.max((w + bleed) / source.width, (h + bleed) / source.height)
  const scale = fill * Math.min(MAX_PANE_ZOOM, Math.max(1, split.zoom))
  return { rect: p, scale, w: Math.min(source.width, (w + bleed) / scale), h: Math.min(source.height, (h + bleed) / scale) }
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** The clip with the crop and transform its `split` asks for (the same object when nothing changes). */
export function placePane(clip: MediaClip, asset: Pick<MediaAsset, 'width' | 'height'> | undefined, canvas: Canvas): MediaClip {
  if (!clip.split || !asset?.width || !asset?.height) return clip
  const source = { width: asset.width, height: asset.height }
  const win = paneWindow(clip.split, clip.transform, source, canvas)
  const crop = {
    x: (clamp01(clip.split.fx) * (source.width - win.w)) / source.width,
    y: (clamp01(clip.split.fy) * (source.height - win.h)) / source.height,
    w: win.w / source.width,
    h: win.h / source.height
  }
  const contain = Math.min(canvas.width / win.w, canvas.height / win.h)
  const { opacity, rotation, flipH } = clip.transform
  const transform: ClipTransform = {
    x: (win.rect.x + win.rect.w / 2) / canvas.width,
    y: (win.rect.y + win.rect.h / 2) / canvas.height,
    scale: win.scale / contain,
    opacity,
    ...(rotation !== undefined ? { rotation: quarterTurn(rotation) } : {}),
    ...(flipH !== undefined ? { flipH } : {})
  }
  const next: MediaClip = { ...clip, crop, transform }
  return sameJson(next.crop, clip.crop) && sameJson(next.transform, clip.transform) ? clip : next
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The pan after dragging a pane's picture by (dx, dy) canvas px. */
export function panPane(clip: MediaClip, asset: Pick<MediaAsset, 'width' | 'height'>, canvas: Canvas, dx: number, dy: number): Pick<SplitPane, 'fx' | 'fy'> {
  const { split, transform } = clip
  if (!split || !asset.width || !asset.height) return { fx: 0.5, fy: 0.5 }
  const win = paneWindow(split, transform, { width: asset.width, height: asset.height }, canvas)
  const a = (-quarterTurn(transform.rotation) * Math.PI) / 180
  const sx = (dx * Math.cos(a) - dy * Math.sin(a)) * (transform.flipH ? -1 : 1)
  const sy = dx * Math.sin(a) + dy * Math.cos(a)
  const [spareX, spareY] = [asset.width - win.w, asset.height - win.h]
  return {
    fx: spareX > 0.5 ? clamp01(split.fx - sx / win.scale / spareX) : split.fx,
    fy: spareY > 0.5 ? clamp01(split.fy - sy / win.scale / spareY) : split.fy
  }
}

/** The clip as it was before the split screen (a mirror made since then stays). */
export function leaveSplit(clip: MediaClip): MediaClip {
  if (!clip.split) return clip
  const { split, ...rest } = clip
  return { ...rest, crop: split.before.crop, transform: { ...split.before.transform, flipH: clip.transform.flipH } }
}

function mapMedia(project: Project, fn: (c: MediaClip, t: Track) => MediaClip): Project {
  let changed = false
  const tracks = project.tracks.map((t) => {
    if (t.type !== 'video') return t
    const clips = t.clips.map((c) => (c.kind === 'media' ? fn(c, t) : c))
    if (clips.every((c, i) => c === t.clips[i])) return t
    changed = true
    return { ...t, clips }
  })
  return changed ? { ...project, tracks } : project
}

export function splitClips(project: Project, splitId: string): MediaClip[] {
  return project.tracks.flatMap((t) => (t.type === 'video' ? t.clips : [])).filter((c): c is MediaClip => c.kind === 'media' && c.split?.id === splitId)
}

/** Re-places every pane, and gives a clip the whole canvas back once nothing is left on the other side. */
export function settleSplits(project: Project): Project {
  const slots = new Map<string, Set<number>>()
  for (const t of project.tracks) {
    if (t.type !== 'video') continue
    for (const c of t.clips) if (c.kind === 'media' && c.split) slots.set(c.split.id, (slots.get(c.split.id) ?? new Set()).add(c.split.slot))
  }
  if (slots.size === 0) return project
  return mapMedia(project, (c) => {
    if (!c.split) return c
    if (slots.get(c.split.id)!.size < 2) return leaveSplit(c)
    return placePane(c, project.assets.find((a) => a.id === c.assetId), project.canvas)
  })
}

/** Changes every clip of a split: its divider, its layout, or (swap) which clip is on which side. */
export function editSplit(project: Project, splitId: string, patch: { ratio?: number; layout?: SplitLayout; swap?: boolean }): Project {
  return mapMedia(project, (c) => {
    if (c.split?.id !== splitId) return c
    const split: SplitPane = {
      ...c.split,
      ratio: patch.ratio !== undefined ? clampSplitRatio(patch.ratio) : c.split.ratio,
      layout: patch.layout ?? c.split.layout,
      slot: patch.swap ? (c.split.slot === 0 ? 1 : 0) : c.split.slot
    }
    return { ...c, split }
  })
}

export function removeSplit(project: Project, splitId: string): Project {
  return mapMedia(project, (c) => (c.split?.id === splitId ? leaveSplit(c) : c))
}

/** The split showing at time `t`, if any (the topmost one). */
export function splitAt(project: Project, t: number): SplitPane | null {
  for (const track of [...project.tracks].reverse()) {
    if (track.type !== 'video' || track.hidden) continue
    const clip = track.clips.find((c) => c.kind === 'media' && c.split && !c.disabled && t >= c.start && t < c.start + c.duration)
    if (clip?.kind === 'media' && clip.split) return clip.split
  }
  return null
}

interface Found {
  clip: MediaClip
  track: Track
}

function findPair(project: Project, ids: readonly string[]): [Found, Found] | null {
  if (ids.length !== 2) return null
  const pair = ids.map((id): Found | null => {
    for (const track of project.tracks) {
      const clip = track.clips.find((c) => c.id === id)
      if (!clip) continue
      const kind = clip.kind === 'media' ? project.assets.find((a) => a.id === clip.assetId)?.kind : undefined
      return clip.kind === 'media' && track.type === 'video' && !track.locked && !track.hidden && !clip.split && (kind === 'video' || kind === 'image') ? { clip, track } : null
    }
    return null
  })
  return pair[0] && pair[1] ? [pair[0], pair[1]] : null
}

/** Whether these selected clips can become a split screen: exactly two pictures. */
export function canSplitScreen(project: Project, ids: readonly string[]): boolean {
  return findPair(project, ids) !== null
}

export interface SplitTools {
  newId: () => string
  /** Cuts a clip at a clip-local time; the first half keeps the clip's id. */
  cut: (clip: MediaClip, at: number) => { first: MediaClip; second: MediaClip }
  repack: (project: Project, track: Track) => Track
}

/**
 * Puts two clips on a split screen for as long as they play together. Clips that already overlap are
 * cut to the overlap, so what sticks out keeps the whole canvas. Clips that don't are lined up first:
 * the one on the main track stays (the longer one, when both are there) and the other moves above it,
 * trimmed if it is longer. The clip that came first gets the top or left pane.
 */
export function createSplit(project: Project, ids: readonly string[], tools: SplitTools): { project: Project; splitId: string; clipIds: string[] } | null {
  const pair = findPair(project, ids)
  if (!pair) return null
  const main = (f: Found) => isMainVideoTrack(project, f.track.id)
  // `stay` keeps its place; `move` is the one that is moved, if either has to be.
  let [stay, move] = pair
  if (main(stay) === main(move) ? (main(stay) ? move.clip.duration > stay.clip.duration : move.clip.start < stay.clip.start) : main(move)) [stay, move] = [move, stay]
  const firstId = move.clip.start <= stay.clip.start ? move.clip.id : stay.clip.id

  const put = (trackId: string, fn: (clips: Track['clips']) => Track['clips']) => {
    project = { ...project, tracks: project.tracks.map((t) => (t.id === trackId ? tools.repack(project, { ...t, clips: fn(t.clips) }) : t)) }
  }
  const find = (id: string): Found => {
    for (const track of project.tracks) for (const clip of track.clips) if (clip.id === id) return { clip: clip as MediaClip, track }
    throw new Error('clip vanished')
  }
  const together = (a: MediaClip, b: MediaClip) => [Math.max(a.start, b.start), Math.min(a.start + a.duration, b.start + b.duration)] as const

  let [from, to] = together(stay.clip, move.clip)
  if (stay.track.id === move.track.id || to - from < MIN_TOGETHER_SECONDS) {
    put(move.track.id, (clips) => clips.filter((c) => c.id !== move.clip.id))
    const start = find(stay.clip.id).clip.start
    const kept = move.clip.duration > stay.clip.duration + 1e-6 ? tools.cut(move.clip, stay.clip.duration).first : move.clip
    const end = start + kept.duration
    const free = (t: Track) =>
      t.type === 'video' && t.id !== stay.track.id && !isMainVideoTrack(project, t.id) && !t.locked && !t.hidden && t.clips.every((c) => c.start >= end - 1e-6 || c.start + c.duration <= start + 1e-6)
    let target = project.tracks.find(free)
    if (!target) {
      const videos = project.tracks.filter((t) => t.type === 'video').length
      target = { id: tools.newId(), type: 'video', name: `Video ${videos + 1}`, clips: [], muted: false, hidden: false }
      // Right above the other clips, so effect layers over them cover this one too.
      const at = project.tracks.reduce((n, t, i) => (t.type === 'video' ? i + 1 : n), 0)
      project = { ...project, tracks: [...project.tracks.slice(0, at), target, ...project.tracks.slice(at)] }
    }
    const trackId = target.id
    put(trackId, (clips) => [...clips, { ...kept, trackId, start, transitionIn: undefined }])
    ;[from, to] = together(find(stay.clip.id).clip, find(move.clip.id).clip)
  }

  const splitId = tools.newId()
  const clipIds = [stay.clip.id, move.clip.id].map((id) => {
    const { clip, track } = find(id)
    const pieces: MediaClip[] = [clip]
    let at = 0
    if (from - clip.start > MIN_TOGETHER_SECONDS) {
      const { first, second } = tools.cut(clip, from - clip.start)
      pieces.splice(0, 1, first, second)
      at = 1
    }
    const over = pieces[at].start + pieces[at].duration - to
    if (over > MIN_TOGETHER_SECONDS) {
      const { first, second } = tools.cut(pieces[at], pieces[at].duration - over)
      pieces.splice(at, 1, first, second)
    }
    const c = pieces[at]
    pieces[at] = {
      ...c,
      split: { id: splitId, slot: id === firstId ? 0 : 1, ratio: 0.5, layout: defaultSplitLayout(project.canvas), zoom: 1, fx: 0.5, fy: 0.5, before: { crop: c.crop, transform: c.transform } }
    }
    const paneId = pieces[at].id
    put(track.id, (clips) => clips.flatMap((x) => (x.id === id ? pieces : [x])))
    return paneId
  })
  return { project: settleSplits(project), splitId, clipIds }
}
