import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MARKER_COLORS, markerColor, nearestSnap } from '@shared/markers'
import type { TimelineMarker } from '@shared/types'
import { clearBeats, removeMarker, updateMarker } from '../markerActions'
import { useLayoutStore } from '../state/layoutStore'
import { useProjectStore } from '../state/projectStore'
import './TimelineMarkers.css'

const DRAG_START_PX = 3
const SNAP_PX = 8

interface Props {
  pxPerSecond: number
  /** Where 0 s sits on the ruler. */
  offset: number
  /** The part of the ruler on screen (ruler px): only markers in it are drawn. */
  viewStart: number
  viewEnd: number
}

/** The markers on the ruler: click to jump there, drag to move, right-click or double-click to
 *  edit. Memoised, since the timeline re-renders on every playback frame. */
export default memo(function TimelineMarkers({ pxPerSecond, offset, viewStart, viewEnd }: Props) {
  const markers = useProjectStore((s) => s.project.markers)
  const [editing, setEditing] = useState<{ id: string; x: number; y: number } | null>(null)
  if (!markers) return null

  function onDown(e: React.MouseEvent, m: TimelineMarker) {
    e.stopPropagation() // the ruler would start scrubbing
    if (e.button !== 0) return
    e.preventDefault()
    const st = useProjectStore.getState()
    const before = st.project
    const startX = e.clientX
    let moved = false
    const targets = [0, st.playhead, ...before.tracks.flatMap((t) => t.clips.flatMap((c) => [c.start, c.start + c.duration]))]
    function onMove(ev: MouseEvent) {
      const dx = ev.clientX - startX
      if (!moved && Math.abs(dx) < DRAG_START_PX) return
      moved = true
      const want = Math.max(0, m.time + dx / pxPerSecond)
      const snap = ev.metaKey || ev.ctrlKey || !useLayoutStore.getState().snapping ? null : nearestSnap(targets, want, SNAP_PX / pxPerSecond)
      updateMarker(m.id, { time: snap ?? want }, false)
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (moved) useProjectStore.getState().recordUndoPoint(before)
      else useProjectStore.getState().setPlayhead(m.time)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function openEditor(e: React.MouseEvent, id: string) {
    e.preventDefault()
    e.stopPropagation()
    setEditing({ id, x: e.clientX, y: e.clientY })
  }

  const edited = editing && markers.find((m) => m.id === editing.id)
  return (
    <>
      {markers.map((m) => {
        const x = offset + m.time * pxPerSecond
        if (x < viewStart - 200 || x > viewEnd + 20) return null
        return (
          <div
            key={m.id}
            className={`tl-marker ${m.kind}`}
            style={{ left: x, color: markerColor(m) }}
            title={`${m.label ?? (m.kind === 'beat' ? 'Beat' : 'Marker')}. Drag to move, right-click to edit.`}
            onMouseDown={(e) => onDown(e, m)}
            onDoubleClick={(e) => openEditor(e, m.id)}
            onContextMenu={(e) => openEditor(e, m.id)}
          >
            {m.label && <span className="tl-marker-label">{m.label}</span>}
          </div>
        )
      })}
      {editing && edited && createPortal(<MarkerEditor key={edited.id} marker={edited} x={editing.x} y={editing.y} onClose={() => setEditing(null)} />, document.body)}
    </>
  )
})

function MarkerEditor({ marker, x, y, onClose }: { marker: TimelineMarker; x: number; y: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const [name, setName] = useState(marker.label ?? '')
  // The latest name, for closing by clicking elsewhere.
  const finish = useRef(() => {})
  finish.current = () => {
    updateMarker(marker.id, { label: name.trim() })
    onClose()
  }

  useLayoutEffect(() => {
    const r = ref.current!.getBoundingClientRect()
    setPos({ left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) })
  }, [x, y])
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) finish.current()
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [])

  return (
    <div
      ref={ref}
      className="ctx-menu tl-marker-editor"
      role="dialog"
      aria-label="Edit marker"
      style={pos}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) finish.current()
      }}
    >
      <input type="text" autoFocus placeholder={marker.kind === 'beat' ? 'Beat' : 'Marker name'} aria-label="Marker name" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="tl-marker-colors" role="radiogroup" aria-label="Marker colour">
        {MARKER_COLORS.map((c) => (
          <button key={c} role="radio" aria-checked={markerColor(marker) === c} aria-label={c} style={{ background: c }} onClick={() => updateMarker(marker.id, { color: c })} />
        ))}
      </div>
      <div
        className="ctx-item"
        role="menuitem"
        onClick={() => {
          removeMarker(marker.id)
          onClose()
        }}
      >
        <span className="ctx-label">{marker.kind === 'beat' ? 'Delete beat' : 'Delete marker'}</span>
      </div>
      {marker.kind === 'beat' && (
        <div
          className="ctx-item"
          role="menuitem"
          onClick={() => {
            clearBeats()
            onClose()
          }}
        >
          <span className="ctx-label">Clear beats</span>
        </div>
      )}
    </div>
  )
}
