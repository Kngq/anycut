import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type PointerEvent } from 'react'
import { canvasToFrame, type FramePlacement } from '@shared/mask'
import { isFullCrop, type Clip, type ClipCrop, type MediaClip } from '@shared/types'
import { findLayer } from '@shared/stabilize'
import { outgrown, simplifyOutline, type SubjectClick } from '@shared/subject'
import type { CanvasBox } from '@shared/transformEdit'
import type { SubjectStatus } from '@shared/ipc'
import { useProjectStore } from '../state/projectStore'
import { useBakeStatus } from '../overrideBake'
import { addHint, applySubject, cancelSubject, dot as makeDot, extendSubject, hoverAt, openFrame, removeHint, setPart, startPicking, undoClick, useSubject, type Hover, type PickFrame } from '../state/subjectStore'
import '../subject.css'

/** Inspector → Mask → Remove background: the one button that starts it, then its progress. */
export function SubjectButton({ clip, status }: { clip: MediaClip; status: SubjectStatus | null }) {
  const { clipId, phase, progress } = useSubject()
  const baking = useBakeStatus((s) => s.clipId !== null)
  if (!status) return null
  if (!status.supported) return <div className="seg-hint subject-note">{status.reason}</div>
  const mine = clipId === clip.id
  const pct = Math.round(progress * 100)
  if (mine && phase !== 'idle') {
    const label = phase === 'downloading' ? `Downloading… ${pct}% (Cancel)` : phase === 'cutting' ? `Following it through the clip… ${pct}% (Cancel)` : 'Cancel'
    return (
      <>
        {phase === 'picking' && <div className="seg-hint subject-note">Click your subject in the preview, or draw around it. What a click would pick lights up in red. Add more dots if some of it isn’t lit up. Click a dot to remove it, or Option-click something to leave it out.</div>}
        <button style={{ width: '100%' }} onClick={cancelSubject}>
          {label}
        </button>
      </>
    )
  }
  const cutout = findLayer(clip.sourceOverride, 'backgroundRemoved')?.subject
  const locked = phase !== 'idle' || baking
  return (
    <>
      {cutout && outgrown(cutout, clip) && (
        <>
          <div className="seg-hint subject-note">The clip is now longer than its cut-out, so part of it is empty.</div>
          <button className="btn-primary subject-gap" style={{ width: '100%' }} disabled={locked} onClick={() => void extendSubject(clip.id, cutout)}>
            Cut out the rest too
          </button>
        </>
      )}
      <button className={clip.sourceOverride && findLayer(clip.sourceOverride, 'backgroundRemoved') ? '' : 'btn-primary'} style={{ width: '100%' }} disabled={locked} onClick={() => void startPicking(clip.id)}>
        {cutout ? 'Pick again' : status.downloaded ? 'Click a subject' : `Click a subject (${status.sizeMB} MB download, once)`}
      </button>
    </>
  )
}

export interface SubjectPickerRef {
  /** Called every rendered frame with the selected clip's box (canvas px) and CSS px per canvas px. */
  sync: (clip: Clip | null, box: CanvasBox | null, k: number) => void
}

/** Preview overlay while picking: the clip's own frame with the selection lit up, and two buttons. */
const SubjectPicker = forwardRef<SubjectPickerRef>(function SubjectPicker(_props, ref) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hoverRef = useRef<HTMLCanvasElement | null>(null)
  /** Where the pointer is, to ask again when Option is pressed or let go. */
  const pointerRef = useRef<{ x: number; y: number } | null>(null)
  const cssRef = useRef('')
  const placeRef = useRef<{ place: FramePlacement; k: number; crop: ClipCrop } | null>(null)
  const { clipId, phase, frame, mask, busy, clicks, part, hover } = useSubject()
  /** The line being drawn, in the clip's own frame (0..1). */
  const [line, setLine] = useState<{ x: number; y: number }[] | null>(null)
  const picking = phase === 'picking'
  const playhead = useProjectStore((s) => (picking ? s.playhead : 0))
  const playing = useProjectStore((s) => s.isPlaying)
  const selected = useProjectStore((s) => s.selectedClipId)
  const crop = useProjectStore((s) => {
    if (!picking) return undefined
    for (const t of s.project.tracks) for (const c of t.clips) if (c.id === clipId && c.kind === 'media') return c.crop
    return undefined
  })

  useImperativeHandle(ref, () => ({
    sync: (clip, box, k) => {
      const el = frameRef.current
      if (!el) return
      let css = 'display:none'
      placeRef.current = null
      if (box && clip?.kind === 'media' && clip.id === clipId && !useProjectStore.getState().isPlaying) {
        const flipH = clip.transform.flipH ?? false
        const w = Math.abs(box.w)
        const h = Math.abs(box.h)
        placeRef.current = { place: { cx: box.cx, cy: box.cy, w, h, rot: box.rot, flipH }, k, crop: cropOf(clip.crop) }
        css = `left:${((box.cx - w / 2) * k).toFixed(1)}px;top:${((box.cy - h / 2) * k).toFixed(1)}px;width:${(w * k).toFixed(1)}px;height:${(h * k).toFixed(1)}px;transform:rotate(${box.rot}deg)${flipH ? ' scaleX(-1)' : ''}`
      }
      if (cssRef.current === css) return
      cssRef.current = css
      el.style.cssText = css
    }
  }))

  // Another clip was selected: done here.
  useEffect(() => {
    if (picking && selected !== clipId) cancelSubject()
  }, [picking, selected, clipId])

  // Scrubbing while picking moves on to the frame that's then under the playhead.
  useEffect(() => {
    if (!picking || playing) return
    const t = setTimeout(() => void openFrame(), 150)
    return () => clearTimeout(t)
  }, [picking, playing, playhead])

  useEffect(() => {
    if (picking && frame && canvasRef.current) paint(canvasRef.current, frame, mask, cropOf(crop))
  }, [picking, frame, mask, crop])

  useEffect(() => {
    if (picking && frame && hoverRef.current) paintHover(hoverRef.current, frame, mask, hover, cropOf(crop))
  }, [picking, frame, mask, hover, crop])

  useEffect(() => {
    if (!picking) return
    const onKey = (e: KeyboardEvent) => {
      const undo = e.key.toLowerCase() === 'z' && (e.metaKey || e.ctrlKey) && !e.shiftKey
      if (e.key !== 'Escape' && !undo) return
      e.preventDefault()
      e.stopPropagation()
      if (undo) undoClick()
      else cancelSubject()
    }
    const onOption = (e: KeyboardEvent) => {
      if (e.key === 'Alt' && pointerRef.current) hoverAt(hintAt(pointerRef.current, e.type === 'keyup'))
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keydown', onOption)
    window.addEventListener('keyup', onOption)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keydown', onOption)
      window.removeEventListener('keyup', onOption)
    }
  }, [picking])

  if (!picking) return null

  function onHover(e: PointerEvent<HTMLDivElement>) {
    if (e.buttons) return // drawing
    const at = placeRef.current
    const target = e.target as Element
    if (!at || !frame || target.closest('.subject-bar, [data-hint]')) return leave()
    const rect = e.currentTarget.getBoundingClientRect()
    const p = canvasToFrame(at.place, (e.clientX - rect.left) / at.k, (e.clientY - rect.top) / at.k)
    const x = p.x / at.place.w
    const y = p.y / at.place.h
    if (x < 0 || y < 0 || x >= 1 || y >= 1) return leave()
    pointerRef.current = { x: at.crop.x + x * at.crop.w, y: at.crop.y + y * at.crop.h }
    hoverAt(hintAt(pointerRef.current, !e.altKey))
  }
  function leave() {
    pointerRef.current = null
    hoverAt(null)
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const at = placeRef.current
    const target = e.target as Element
    if (!at || !frame || busy || target.closest('.subject-bar')) return
    const dot = target.closest('[data-hint]')?.getAttribute('data-hint')
    if (dot) return removeHint(Number(dot))
    const { place, k, crop: c } = at
    const rect = e.currentTarget.getBoundingClientRect()
    const point = (ev: { clientX: number; clientY: number }) => {
      const p = canvasToFrame(place, (ev.clientX - rect.left) / k, (ev.clientY - rect.top) / k)
      return { x: p.x / place.w, y: p.y / place.h }
    }
    const from = point(e)
    if (from.x < 0 || from.y < 0 || from.x >= 1 || from.y >= 1) return
    const add = !e.altKey
    const drawn = [from]
    let drawing = false
    const onMove = (ev: globalThis.PointerEvent) => {
      drawing ||= Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) > DRAW_START_PX
      if (!drawing) return
      if (drawn.length === 1) leave()
      const p = point(ev)
      drawn.push({ x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) })
      setLine([...drawn])
    }
    const stop = (ev: globalThis.PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      setLine(null)
      if (ev.type !== 'pointerup') return
      const full = (p: { x: number; y: number }) => ({ x: c.x + p.x * c.w, y: c.y + p.y * c.h })
      const outline = drawing ? simplifyOutline(drawn).map(full) : []
      if (drawing && outline.length < 3) return // a stray flick, not an outline
      addHint(drawing ? { ...full(from), add, outline } : hintAt(full(from), add))
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  const view = cropOf(crop)
  return (
    <div className={`subject-picker ${busy ? 'busy' : ''}`} onPointerDown={onPointerDown} onPointerMove={onHover} onPointerLeave={leave}>
      <div ref={frameRef} className="subject-frame" style={{ display: 'none' }}>
        <canvas ref={canvasRef} />
        <canvas ref={hoverRef} />
        {line && (
          <svg viewBox="0 0 1 1" preserveAspectRatio="none">
            <polygon points={line.map((p) => `${p.x},${p.y}`).join(' ')} />
          </svg>
        )}
        {clicks.map((c, i) => c.outline ? null : <Dot key={i} index={i} click={c} view={view} />)}
      </div>
      <div className="subject-bar">
        <div className="seg-control" role="radiogroup" aria-label="What a dot selects">
          {[false, true].map((p) => (
            <button key={String(p)} role="radio" aria-checked={part === p} className={part === p ? 'active' : ''} disabled={busy || !frame} title={p ? 'Only what the dot is on, like a face or a hand' : 'The whole person or thing'} onClick={() => setPart(p)}>
              {p ? 'Just this part' : 'Whole'}
            </button>
          ))}
        </div>
        {mask ? (
          <>
            <button className="btn-primary" disabled={busy} onClick={() => void applySubject('keep')}>
              Keep only this
            </button>
            <button disabled={busy} onClick={() => void applySubject('remove')}>
              Remove this
            </button>
          </>
        ) : (
          <span>{frame ? 'Click your subject, or draw around it' : 'Getting ready…'}</span>
        )}
        <button className="subject-close" title="Cancel (Esc)" aria-label="Cancel" onClick={cancelSubject}>
          <svg width="10" height="10" viewBox="0 0 10 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
          </svg>
        </button>
      </div>
    </div>
  )
})
export default SubjectPicker

/** Screen pixels the pointer must travel before a press becomes drawing. */
const DRAW_START_PX = 6

function Dot({ index, click, view }: { index: number; click: SubjectClick; view: ClipCrop }) {
  const x = (click.x - view.x) / view.w
  const y = (click.y - view.y) / view.h
  if (x < 0 || y < 0 || x > 1 || y > 1) return null
  return <div className={`subject-dot ${click.add ? '' : 'minus'}`} data-hint={index} title="Click to remove this dot" style={{ left: `${x * 100}%`, top: `${y * 100}%` }} />
}

const hintAt = (p: { x: number; y: number }, add: boolean): SubjectClick => makeDot(p.x, p.y, add, useSubject.getState().part)

const cropOf = (c: ClipCrop | undefined): ClipCrop => (c && !isFullCrop(c) ? c : { x: 0, y: 0, w: 1, h: 1 })

/** The (cropped) frame; with a selection, everything else is dimmed and the selection outlined. */
function paint(canvas: HTMLCanvasElement, f: PickFrame, mask: Uint8Array | null, crop: ClipCrop) {
  const { width: W, height: H } = f
  const { x0, y0, w, h } = cropPixels(f, crop)
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  const img = ctx.createImageData(w, h)
  const accent = accentRgb()
  // About 2 px on screen whatever the frame's size.
  const r = Math.max(2, Math.round(Math.max(W, H) / 320))
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && mask![y * W + x] > 127
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x + x0
      const sy = y + y0
      const s = (sy * W + sx) * 4
      const d = (y * w + x) * 4
      let k = 1
      let edge = false
      if (mask) {
        const m = mask[sy * W + sx] / 255
        k = 0.35 + 0.65 * m
        if (m <= 0.5) edge = on(sx - r, sy) || on(sx + r, sy) || on(sx, sy - r) || on(sx, sy + r)
      }
      for (let c = 0; c < 3; c++) img.data[d + c] = edge ? accent[c] : f.rgba[s + c] * k
      img.data[d + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
}

/** What a click would add or take away, in red over the frame. */
function paintHover(canvas: HTMLCanvasElement, f: PickFrame, mask: Uint8Array | null, hover: Hover | null, crop: ClipCrop) {
  const ctx = canvas.getContext('2d')!
  if (!hover) return ctx.clearRect(0, 0, canvas.width, canvas.height)
  const { x0, y0, w, h } = cropPixels(f, crop)
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const img = ctx.createImageData(w, h)
  const px = new Uint32Array(img.data.buffer)
  for (let y = 0; y < h; y++) {
    for (let x = 0, i = (y + y0) * f.width + x0; x < w; x++, i++) {
      const change = Math.abs(hover.mask[i] - (mask ? mask[i] : 0))
      if (change) px[y * w + x] = (((change * 0.55) | 0) << 24) | 0x3030ff // ABGR
    }
  }
  ctx.putImageData(img, 0, 0)
}

function cropPixels({ width: W, height: H }: PickFrame, crop: ClipCrop) {
  const x0 = Math.round(crop.x * W)
  const y0 = Math.round(crop.y * H)
  return { x0, y0, w: Math.max(1, Math.min(W - x0, Math.round(crop.w * W))), h: Math.max(1, Math.min(H - y0, Math.round(crop.h * H))) }
}

function accentRgb(): [number, number, number] {
  const ctx = document.createElement('canvas').getContext('2d')!
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#fff'
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
  return [r, g, b]
}
