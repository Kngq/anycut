import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { KEYFRAME_EASINGS, isInClip } from '@shared/keyframes'
import { clearKeyframes, closeKeyframeMenu, deleteKeyframeAt, findClipById, keyframesOf, setKeyframeEasing, useKeyframeMenu } from '../state/keyframeStore'
import { useProjectStore } from '../state/projectStore'
import './keyframes.css'

/** Right-click menu of a keyframe, on the timeline and on the preview's motion path: how the clip
 *  moves on to the next keyframe, and deleting. */
export default function KeyframeMenu() {
  const menu = useKeyframeMenu((s) => s.menu)
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })
  useProjectStore((s) => (menu ? s.project : null)) // stay in step with an undo while open

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !menu) return
    setPos({ left: Math.max(4, Math.min(menu.x, window.innerWidth - el.offsetWidth - 4)), top: Math.max(4, Math.min(menu.y, window.innerHeight - el.offsetHeight - 4)) })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const close = (e: Event) => {
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return
      closeKeyframeMenu()
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeKeyframeMenu()
    window.addEventListener('mousedown', close, true)
    window.addEventListener('wheel', close, true)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close, true)
      window.removeEventListener('wheel', close, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const clip = menu ? findClipById(menu.clipId) : undefined
  if (!menu || !clip) return null
  const { clipId, kind, time } = menu
  const kfs = keyframesOf(clip, kind)
  const current = kind === 'transform' ? clip.transform.keyframes?.find((k) => Math.abs(k.time - time) < 1e-3) : undefined
  const hasNext = kfs.some((k) => k.time > time + 1e-3)
  const several = kfs.filter((k) => isInClip(k.time, clip.duration)).length > 1
  const item = (label: string, run: () => void, checked?: boolean) => (
    <div
      key={label}
      className="ctx-item"
      role={checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={checked}
      onClick={() => {
        closeKeyframeMenu()
        run()
      }}
    >
      {checked !== undefined && <span className="kf-check">{checked ? '✓' : ''}</span>}
      <span className="ctx-label">{label}</span>
    </div>
  )
  return (
    <div ref={ref} className="ctx-menu kf-menu" role="menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {current && hasNext && (
        <>
          <div className="kf-menu-head">Move to the next keyframe</div>
          {KEYFRAME_EASINGS.map((e) => item(e.label, () => setKeyframeEasing(clipId, time, e.id), (current.easing ?? 'linear') === e.id))}
          <div className="ctx-sep" role="separator" />
        </>
      )}
      {item('Delete keyframe', () => deleteKeyframeAt(clipId, kind, time))}
      {several && item('Delete all keyframes', () => clearKeyframes(clipId, kind))}
    </div>
  )
}
