import { useState, type MouseEvent as ReactMouseEvent } from 'react'
import { clipVolumeAt, isInClip, MAX_VOLUME } from '@shared/keyframes'
import type { Clip, MediaClip } from '@shared/types'
import { addVolumeKeyframe, dragKeyframe, findClipById, keyframesOf, openKeyframeMenu, seekInClip, useKeyframeSelection, type KeyframeKind } from '../state/keyframeStore'
import { useProjectStore } from '../state/projectStore'
import './keyframes.css'

const DRAG_START_PX = 3
/** Kept whole at 0 % and 200 %, where the strip would cut the diamond in half. */
const volumeTop = (v: number) => `clamp(5px, ${(1 - Math.min(MAX_VOLUME, v) / MAX_VOLUME) * 100}%, calc(100% - 5px))`

interface MarkerProps {
  clip: Clip
  kind: KeyframeKind
  /** Seconds of the clip's head hidden under a transition block. */
  insetLeft: number
  /** Drawn width of the clip, px. */
  width: number
  pxPerSecond: number
}

/** A clip's keyframes as diamonds: click to jump there, drag to retime, Delete to remove,
 *  right-click for easing. Volume diamonds ride on the volume line (`onLine`) and can be dragged up
 *  and down too; the others sit in the middle of the clip. */
export function KeyframeMarkers({ clip, kind, insetLeft, width, pxPerSecond, onLine }: MarkerProps & { onLine?: boolean }) {
  const selected = useKeyframeSelection((s) => s.selected)
  const [louder, setLouder] = useState<number | null>(null)
  const kfs = keyframesOf(clip, kind)
  if (kfs.length === 0) return null

  function onMouseDown(e: ReactMouseEvent, index: number) {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const st = useProjectStore.getState()
    st.selectClip(clip.id)
    if (st.isPlaying) st.setIsPlaying(false)
    const before = st.project
    const t0 = kfs[index].time
    const x0 = e.clientX
    const y0 = e.clientY
    const v0 = clip.kind === 'media' ? clip.volumeKeyframes?.[index]?.volume : undefined
    const lineHeight = Math.max(20, e.currentTarget.parentElement?.clientHeight ?? 0)
    // Each direction only starts to count once it's meant, so a retime doesn't nudge the volume.
    let sideways = false
    let upDown = false
    const pick = (time: number) => {
      useKeyframeSelection.setState({ selected: { clipId: clip.id, kind, time } })
      seekInClip(findClipById(clip.id) ?? clip, time)
    }
    pick(t0)
    const onMove = (ev: MouseEvent) => {
      sideways ||= Math.abs(ev.clientX - x0) >= DRAG_START_PX
      upDown ||= !!onLine && Math.abs(ev.clientY - y0) >= DRAG_START_PX
      if (!sideways && !upDown) return
      const volume = upDown && v0 !== undefined ? Math.round(Math.min(MAX_VOLUME, Math.max(0, v0 - ((ev.clientY - y0) / lineHeight) * MAX_VOLUME)) * 100) / 100 : undefined
      setLouder(volume ?? null)
      pick(dragKeyframe(clip, kind, index, sideways ? t0 + (ev.clientX - x0) / pxPerSecond : t0, volume))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setLouder(null)
      if (sideways || upDown) useProjectStore.getState().recordUndoPoint(before)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <>
      {kfs.map((k, i) => {
        const x = (k.time - insetLeft) * pxPerSecond
        if (!isInClip(k.time, clip.duration) || x < -6 || x > width + 6) return null
        const picked = selected?.clipId === clip.id && selected.kind === kind && Math.abs(selected.time - k.time) < 1e-3
        return (
          <div
            key={i}
            className={`kf-mark ${kind} ${picked ? 'picked' : ''} ${onLine ? 'on-line' : ''}`}
            // Kept whole at the clip's ends, where the clip would cut it in half.
            style={{ left: Math.min(Math.max(x, 5), Math.max(5, width - 9)), ...(onLine && 'volume' in k ? { top: volumeTop(k.volume as number) } : {}) }}
            title={`${kind === 'volume' ? 'Volume keyframe' : 'Keyframe'} at ${k.time.toFixed(2)}s. Drag to move it, right-click for more.`}
            onMouseDown={(e) => onMouseDown(e, i)}
            onDoubleClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              useProjectStore.getState().selectClip(clip.id)
              openKeyframeMenu({ clipId: clip.id, kind, time: k.time, x: e.clientX, y: e.clientY })
            }}
          />
        )
      })}
      {louder !== null && <span className="volume-chip kf-chip">{Math.round(louder * 100)}%</span>}
    </>
  )
}

/** Double-click on a clip's volume line: a point there to drag. */
export function addVolumeKeyframeAt(e: ReactMouseEvent, clip: Clip, insetLeft: number, pxPerSecond: number) {
  const body = e.currentTarget.closest('.clip')
  if (!body) return
  e.stopPropagation()
  addVolumeKeyframe(clip.id, Math.min(clip.duration, Math.max(0, insetLeft + (e.clientX - body.getBoundingClientRect().left) / pxPerSecond)))
}

/** The volume line of a clip with volume keyframes: the envelope itself. Dragging it raises or
 *  lowers all of it (`onLineMouseDown`, the timeline's volume drag); double-clicking adds a point. */
export function VolumeEnvelope({ clip, active, onLineMouseDown, ...rest }: Omit<MarkerProps, 'kind' | 'clip'> & { clip: MediaClip; active: boolean; onLineMouseDown: (e: ReactMouseEvent) => void }) {
  const { insetLeft, width, pxPerSecond } = rest
  const from = insetLeft
  const to = insetLeft + width / pxPerSecond
  const times = [from, ...keyframesOf(clip, 'volume').map((k) => k.time).filter((t) => t > from && t < to), to]
  const points = times.sort((a, b) => a - b).map((t) => `${(t - from) * pxPerSecond},${(1 - clipVolumeAt(clip, t) / MAX_VOLUME) * 100}`)
  return (
    <>
      <svg className={`volume-envelope ${active ? 'active' : ''}`} width={width} height="100%" preserveAspectRatio="none" viewBox={`0 0 ${width} 100`}>
        <polyline className="line" points={points.join(' ')} />
        <polyline className="grab" points={points.join(' ')} onMouseDown={onLineMouseDown} onDoubleClick={(e) => addVolumeKeyframeAt(e, clip, insetLeft, pxPerSecond)}>
          <title>Volume. Drag up or down to change all of it, double-click to add a point.</title>
        </polyline>
      </svg>
      <KeyframeMarkers clip={clip} kind="volume" onLine {...rest} />
    </>
  )
}
