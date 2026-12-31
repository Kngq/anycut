import { forwardRef, useImperativeHandle, useRef, useState, type PointerEvent } from 'react'
import { canvasToFrame, dragMask, maskPolygon, type FramePlacement, type MaskHandle } from '@shared/mask'
import type { CanvasBox } from '@shared/transformEdit'
import type { Clip, MediaClip } from '@shared/types'
import { useProjectStore } from '../state/projectStore'
import { useKeyPicker, useMaskUi } from '../state/layerUiStore'
import '../layers.css'

export interface MaskHandlesRef {
  /** Called every rendered frame with the selected clip's box (canvas px) and CSS px per canvas px. */
  sync: (clip: Clip | null, box: CanvasBox | null, k: number) => void
}

/**
 * The selected clip's mask on the preview: outline plus handles to move, resize, rotate and feather
 * it. The outer element is the clip's own frame (rotated and mirrored with it), positioned from the
 * render loop; the mask sits inside it in percentages, so it follows the clip by itself.
 */
const MaskHandles = forwardRef<MaskHandlesRef>(function MaskHandles(_props, ref) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const cssRef = useRef('')
  const placeRef = useRef<{ place: FramePlacement; k: number } | null>(null)
  const [aspect, setAspect] = useState(1)
  const clip = useProjectStore((s) => {
    if (!s.selectedClipId) return null
    for (const t of s.project.tracks) for (const c of t.clips) if (c.id === s.selectedClipId) return c.kind === 'media' && c.mask ? c : null
    return null
  })
  const shown = useMaskUi((s) => s.handles)
  const picking = useKeyPicker((s) => s.clipId !== null)

  useImperativeHandle(ref, () => ({
    sync: (selected, box, k) => {
      const el = frameRef.current
      if (!el) return
      let css = 'display:none'
      placeRef.current = null
      if (box && selected?.kind === 'media' && selected.mask) {
        const flipH = selected.transform.flipH ?? false
        // The mask belongs to the unstretched frame and is stretched with it, as preview and export
        // draw it. layers.css undoes the stretch on the handles through --sx / --sy.
        const { sx = 1, sy = 1 } = box
        const w = Math.abs(box.w) / sx
        const h = Math.abs(box.h) / sy
        placeRef.current = { place: { cx: box.cx, cy: box.cy, w, h, rot: box.rot, flipH, sx, sy }, k }
        css = `left:${((box.cx - w / 2) * k).toFixed(1)}px;top:${((box.cy - h / 2) * k).toFixed(1)}px;width:${(w * k).toFixed(1)}px;height:${(h * k).toFixed(1)}px;transform:rotate(${box.rot}deg) scale(${flipH ? -sx : sx},${sy});--sx:${sx};--sy:${sy}`
        const a = Math.round((w / h) * 100) / 100
        setAspect((old) => (old === a ? old : a))
      }
      if (cssRef.current === css) return
      cssRef.current = css
      el.style.cssText = css
    }
  }))

  function onPointerDown(e: PointerEvent<HTMLElement>) {
    if (e.button !== 0 || !clip?.mask) return
    const at = placeRef.current
    const layer = frameRef.current?.parentElement
    if (!at || !layer) return
    const handle = ((e.target as Element).closest('[data-mask]')?.getAttribute('data-mask') ?? 'move') as MaskHandle
    e.preventDefault()
    e.stopPropagation()
    const { place, k } = at
    const rect = layer.getBoundingClientRect()
    const point = (ev: { clientX: number; clientY: number }) => canvasToFrame(place, (ev.clientX - rect.left) / k, (ev.clientY - rect.top) / k)
    const from = point(e)
    const start = clip.mask
    const clipId = clip.id
    const before = useProjectStore.getState().project
    const onMove = (ev: globalThis.PointerEvent) =>
      useProjectStore.getState().setClipLook(clipId, { mask: dragMask(start, handle, from, point(ev), place.w, place.h, ev.shiftKey) }, false)
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      useProjectStore.getState().recordUndoPoint(before)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  // Always mounted: the render loop positions it before React knows about a new mask.
  return (
    <div ref={frameRef} className="mask-frame" style={{ display: 'none' }}>
      {clip && shown && !picking && <MaskShapeBox clip={clip} aspect={aspect} onPointerDown={onPointerDown} />}
    </div>
  )
})
export default MaskHandles

function MaskShapeBox({ clip, aspect, onPointerDown }: { clip: MediaClip; aspect: number; onPointerDown: (e: PointerEvent<HTMLElement>) => void }) {
  const mask = clip.mask!
  const { shape } = mask
  const band = shape === 'line' || shape === 'mirror'
  const poly = maskPolygon(shape)
  // Corner radius in % of each side (it's a fraction of half the shorter one).
  const ratio = (mask.w * aspect) / mask.h
  const r = (mask.radius ?? 0) * 50
  const radius = shape === 'circle' ? '50%' : shape === 'rectangle' ? `${r * Math.min(1, 1 / ratio)}% / ${r * Math.min(1, ratio)}%` : undefined
  return (
    <div
      className={`mask-box ${shape}`}
      data-mask="move"
      title="Drag to move the mask"
      style={{
        left: `${mask.x * 100}%`,
        top: `${mask.y * 100}%`,
        width: band ? '100%' : `${mask.w * 100}%`,
        height: shape === 'line' ? 0 : `${mask.h * 100}%`,
        transform: `translate(-50%, -50%) rotate(${mask.rotation}deg)`,
        ['--turn' as string]: `${mask.rotation}deg`
      }}
      onPointerDown={onPointerDown}
    >
      {poly ? (
        <svg className="mask-outline" viewBox="-1 -1 2 2" preserveAspectRatio="none" aria-hidden="true">
          <polygon points={Array.from(poly, (v) => v.toFixed(4)).join(' ')} />
        </svg>
      ) : (
        <div className="mask-outline" style={{ borderRadius: radius }} />
      )}
      {!band && ['nw', 'ne', 'sw', 'se'].map((c) => <div key={c} className={`mask-handle ${c}`} data-mask="corner" title="Drag to resize" />)}
      {!band && ['e', 'w'].map((c) => <div key={c} className={`mask-handle ${c}`} data-mask="width" title="Drag to change the width" />)}
      {shape !== 'line' && ['n', 's'].map((c) => <div key={c} className={`mask-handle ${c}`} data-mask="height" title="Drag to change the height" />)}
      <div className="mask-knob feather" data-mask="feather" title="Drag away from the shape to soften the edge">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M6 1v10M3 3.5L6 1l3 2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>
      <div className="mask-knob rotate" data-mask="rotate" title="Drag to rotate (Shift: 15° steps)">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M10 6a4 4 0 1 1-1.3-3M9 .8V3.2H6.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>
    </div>
  )
}
