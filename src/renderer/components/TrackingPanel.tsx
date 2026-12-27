import { useEffect, useState } from 'react'
import { useProjectStore } from '../state/projectStore'
import { useTrackingUi } from '../state/trackingStore'
import { pushMediaError, useToastStore } from '../state/toastStore'
import { textBlockBounds } from '../textRender'
import { interpolateTransform, sourceTimeFor, type MediaAsset, type MediaClip, type Project, type TextClip } from '@shared/types'
import { findLayer } from '@shared/stabilize'
import { boxAtSource, canvasBoxToFrame, clipTransform, findMediaClip, frameToCanvas, type TrackDirection } from '@shared/tracking'

const DIRECTIONS: { id: TrackDirection; label: string }[] = [
  { id: 'both', label: 'Both' },
  { id: 'forward', label: 'Forward' },
  { id: 'backward', label: 'Backward' }
]

/** The video a clip would track at time t: the topmost visible video clip there, other than the
 *  follower itself. */
function videoUnder(project: Project, t: number, selfId: string): { clip: MediaClip; asset: MediaAsset } | null {
  for (const track of [...project.tracks].reverse()) {
    if (track.type !== 'video' || track.hidden) continue
    for (const clip of track.clips) {
      if (clip.kind !== 'media' || clip.id === selfId || clip.disabled || t < clip.start || t >= clip.start + clip.duration) continue
      const asset = project.assets.find((a) => a.id === clip.assetId)
      if (asset?.kind === 'video') return { clip, asset }
    }
  }
  return null
}

/** The video's display size (after rotation metadata), from the browser's own decode. */
const sizeCache = new Map<string, { w: number; h: number }>()
function videoDisplaySize(asset: MediaAsset): Promise<{ w: number; h: number }> {
  const hit = sizeCache.get(asset.id)
  if (hit) return Promise.resolve(hit)
  return new Promise((resolve) => {
    const v = document.createElement('video')
    v.preload = 'metadata'
    v.muted = true
    const fallback = { w: asset.width || 1920, h: asset.height || 1080 }
    v.onloadedmetadata = () => {
      const size = v.videoWidth && v.videoHeight ? { w: v.videoWidth, h: v.videoHeight } : fallback
      sizeCache.set(asset.id, size)
      v.removeAttribute('src')
      resolve(size)
    }
    v.onerror = () => resolve(fallback)
    v.src = window.api.fileUrl(asset.previewPath ?? asset.path)
  })
}

/**
 * Inspector → Tracking on a text or image clip (CapCut's "Motion tracking"): place the box over
 * the thing to follow on the current frame, pick a direction and whether the clip should follow
 * its size and distance, then Start. The clip follows the object from then on (shared/tracking.ts).
 */
export default function TrackingPanel({ clip }: { clip: TextClip | MediaClip }) {
  const noun = clip.kind === 'text' ? 'text' : 'image'
  const project = useProjectStore((s) => s.project)
  const playhead = useProjectStore((s) => s.playhead)
  const setClipTracking = useProjectStore((s) => s.setClipTracking)
  const { draft, running, progress, setDraft, setRunning } = useTrackingUi()
  const pushToast = useToastStore((s) => s.push)
  const tracking = clip.tracking
  const [direction, setDirection] = useState<TrackDirection>(tracking?.direction ?? 'both')
  const [scale, setScale] = useState(tracking?.scale ?? false)
  const [distance, setDistance] = useState(tracking?.distance ?? false)
  // Placing the box: from the start when untracked; after tracking only once Restart is pressed.
  const [placing, setPlacing] = useState(!tracking)

  const under = videoUnder(project, playhead, clip.id)
  const trackedVideo = tracking ? findMediaClip(project, tracking.clipId) : null

  // The box shows on the preview while this tab is open and the playhead is over a video.
  const underId = under?.clip.id
  useEffect(() => {
    if (!placing || !underId || running) {
      if (!placing && useTrackingUi.getState().draft) setDraft(null)
      return
    }
    const cur = useTrackingUi.getState().draft
    if (cur && cur.clipId === clip.id && cur.videoClipId === underId) return
    const state = useProjectStore.getState()
    const { width: W, height: H } = state.project.canvas
    // Start on the object being followed (re-tracking), else on the clip itself.
    const tr = useProjectStore.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id)
    const video = findMediaClip(state.project, underId)
    if ((tr?.kind === 'text' || tr?.kind === 'media') && tr.tracking && video && tr.tracking.clipId === underId) {
      const local = Math.min(Math.max(state.playhead - video.start, 0), video.duration)
      const box = boxAtSource(tr.tracking.samples, sourceTimeFor(video, local))
      if (box) {
        const { frameW, frameH } = tr.tracking
        const a = frameToCanvas(video, frameW, frameH, W, H, local, box.x, box.y)
        const b = frameToCanvas(video, frameW, frameH, W, H, local, box.x + box.w, box.y + box.h)
        setDraft({ clipId: clip.id, videoClipId: underId, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) })
        return
      }
    }
    const size = Math.round(Math.min(W, H) * 0.22)
    let cx = W / 2
    let cy = H / 2
    if (tr?.kind === 'text') {
      const b = textBlockBounds.get(clip.id)
      if (b) {
        cx = b.x + b.w / 2
        cy = b.y + b.h / 2
      }
    } else if (tr?.kind === 'media') {
      const tf = interpolateTransform(clipTransform(state.project, tr), Math.min(Math.max(state.playhead - tr.start, 0), tr.duration))
      cx = tf.x * W
      cy = tf.y * H
    }
    setDraft({ clipId: clip.id, videoClipId: underId, cx, cy, w: size, h: size })
  }, [clip.id, underId, running, placing, setDraft])
  useEffect(() => () => useTrackingUi.getState().setDraft(null), [])

  // Changing the follow options on an existing track applies straight away (no re-tracking).
  function setOption(patch: { scale?: boolean; distance?: boolean }) {
    if (patch.scale !== undefined) setScale(patch.scale)
    if (patch.distance !== undefined) setDistance(patch.distance)
    if (tracking) setClipTracking(clip.id, { ...tracking, ...patch })
  }

  async function start() {
    const d = useTrackingUi.getState().draft
    if (!under || !d || running) return
    const { clip: video, asset } = under
    const { width: W, height: H } = project.canvas
    const local = Math.min(Math.max(playhead - video.start, 0), video.duration)
    const refSource = sourceTimeFor(video, local)
    const size = await videoDisplaySize(asset)
    const box = canvasBoxToFrame(video, size.w, size.h, W, H, local, { cx: d.cx, cy: d.cy, w: d.w, h: d.h })
    const clamped = { x: Math.max(0, box.x), y: Math.max(0, box.y), w: Math.min(box.w, 1 - Math.max(0, box.x)), h: Math.min(box.h, 1 - Math.max(0, box.y)) }
    if (clamped.w <= 0.005 || clamped.h <= 0.005) {
      pushToast('info', 'Move the box onto the video to track something.')
      return
    }
    setRunning(true, 0)
    const off = window.api.onTrackingProgress((r) => useTrackingUi.getState().setRunning(true, r))
    const res = await window.api.trackRegion({
      // A stabilized picture sits elsewhere in the frame than the original: track what's shown.
      path: findLayer(video.sourceOverride, 'stabilized') ? video.sourceOverride!.path : asset.path,
      rangeStart: Math.min(video.trimIn, video.trimOut),
      rangeEnd: Math.max(video.trimIn, video.trimOut),
      refSource,
      box: clamped,
      direction
    })
    off()
    setRunning(false)
    if (res.cancelled) return
    if (!res.ok || !res.samples) {
      pushMediaError(`Tracking failed: ${res.error ?? 'unknown error'}`)
      return
    }
    setClipTracking(clip.id, {
      clipId: video.id,
      frameW: res.frameW ?? size.w,
      frameH: res.frameH ?? size.h,
      refSource,
      refLocal: local,
      box: clamped,
      samples: res.samples,
      direction,
      scale,
      distance
    })
    setPlacing(false)
    setDraft(null)
    const lost = res.lostForward ?? res.lostBackward
    pushToast('info', lost != null ? `Tracking done. The object was lost partway, so the ${noun} holds its last position there.` : 'Tracking done.')
  }

  return (
    <div className="tracking-panel">
      <h3>Motion tracking</h3>
      <p className="captions-intro">The {noun} follows something moving in the video: move the box on the preview over it, then press Start.</p>

      {!under && !tracking && <div className="empty-hint">Move the playhead over a video to track it.</div>}

      <div className="field-row prop-row">
        <label>Direction</label>
        <select value={direction} disabled={running} onChange={(e) => setDirection(e.target.value as TrackDirection)}>
          {DIRECTIONS.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field-row prop-row">
        <label title="Follow tracking object">Scale</label>
        <div>
          <button className={`toggle-switch ${scale ? 'on' : ''}`} role="switch" aria-checked={scale} title="Follow the object's size" onClick={() => setOption({ scale: !scale })}>
            <span className="toggle-knob" />
          </button>
        </div>
      </div>
      <div className="field-row prop-row">
        <label title="Follow tracking object">Distance</label>
        <div>
          <button className={`toggle-switch ${distance ? 'on' : ''}`} role="switch" aria-checked={distance} title={`Keep the ${noun}'s distance from the object in proportion to its size`} onClick={() => setOption({ distance: !distance })}>
            <span className="toggle-knob" />
          </button>
        </div>
      </div>

      {running ? (
        <div className="captions-progress">
          <div className="captions-progress-label">Tracking… {Math.round(progress * 100)}%</div>
          <div className="progress-bar captions-progress-bar">
            <div className="progress-bar-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
          <button onClick={() => void window.api.cancelTracking()}>Cancel</button>
        </div>
      ) : placing ? (
        <button className="captions-generate" disabled={!under} onClick={() => void start()}>
          Start
        </button>
      ) : (
        <button className="captions-generate" onClick={() => setPlacing(true)}>
          Restart
        </button>
      )}

      {tracking && (
        <div className="captions-notes">
          <div>
            Following an object in {trackedVideo ? `"${project.assets.find((a) => a.id === trackedVideo.assetId)?.name ?? 'the video'}"` : 'a clip that was removed'}.{' '}
            <button className="link-button" onClick={() => setClipTracking(clip.id, undefined)}>
              Remove tracking
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
