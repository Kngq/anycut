import { useEffect, useState, type RefObject } from 'react'
import { DEFAULT_CHROMA_KEY, toHex } from '@shared/chromaKey'
import type { ChromaKey, MediaClip } from '@shared/types'
import LookSlider, { percentBox } from './LookSlider'
import { useProjectStore } from '../state/projectStore'
import { useKeyPicker } from '../state/layerUiStore'
import '../layers.css'

/** Settings of keys that were switched off this session, so switching back on restores them. */
const switchedOff = new Map<string, ChromaKey>()

/** Inspector → Adjust → Green screen: makes one colour of the clip transparent. */
export default function ChromaKeySection({ clip }: { clip: MediaClip }) {
  const setClipLook = useProjectStore((s) => s.setClipLook)
  const picking = useKeyPicker((s) => s.clipId === clip.id)
  const pick = useKeyPicker((s) => s.pick)
  const key = clip.chromaKey
  const set = (patch: Partial<ChromaKey>, record = true) => setClipLook(clip.id, { chromaKey: { ...(key ?? DEFAULT_CHROMA_KEY), ...patch } }, record)
  const toggle = () => {
    if (key) {
      switchedOff.set(clip.id, key)
      pick(null)
      setClipLook(clip.id, { chromaKey: undefined })
    } else setClipLook(clip.id, { chromaKey: switchedOff.get(clip.id) ?? DEFAULT_CHROMA_KEY })
  }
  // Leaving this tab puts the dropper away.
  useEffect(() => () => useKeyPicker.getState().pick(null), [])
  return (
    <>
      <div className="adj-head">
        <span className="adj-head-title">Green screen</span>
        <button className="link-button" disabled={!key} onClick={() => setClipLook(clip.id, { chromaKey: DEFAULT_CHROMA_KEY })}>
          Reset
        </button>
      </div>
      <div className="field-row prop-row">
        <label>Remove a color</label>
        <div>
          <button className={`toggle-switch ${key ? 'on' : ''}`} role="switch" aria-checked={!!key} title="Make one color of this clip transparent" onClick={toggle}>
            <span className="toggle-knob" />
          </button>
        </div>
      </div>
      {key && (
        <>
          <div className="field-row prop-row">
            <label>Color</label>
            <div className="key-colour">
              <input
                type="color"
                value={key.color}
                title="Color to remove"
                aria-label="Color to remove"
                // The system picker streams changes while it's open; one undo step for all of them.
                onFocus={() => (colourSession.before = useProjectStore.getState().project)}
                onBlur={() => {
                  if (colourSession.before) useProjectStore.getState().recordUndoPoint(colourSession.before)
                  colourSession.before = null
                }}
                onChange={(e) => set({ color: e.target.value }, colourSession.before === null)}
              />
              <button className={`key-pick ${picking ? 'active' : ''}`} aria-pressed={picking} title="Pick the color from the preview (Esc cancels)" onClick={() => pick(picking ? null : clip.id)}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 4.5l2.5 2.5M8 5.5L3 10.5V13h2.5l5-5M9.5 4L11 2.5a1.6 1.6 0 0 1 2.4 2.4L12 6.5" />
                </svg>
                {picking ? 'Click the preview' : 'Pick'}
              </button>
            </div>
          </div>
          <LookSlider label="Strength" title="How far from the color still counts as background" min={0} max={1} step={0.01} value={key.strength} onChange={(v, rec) => set({ strength: v }, rec)} valueBox={percentBox} />
          <LookSlider label="Softness" title="How gradual the edge of the cut-out is" min={0} max={1} step={0.01} value={key.softness} onChange={(v, rec) => set({ softness: v }, rec)} valueBox={percentBox} />
          <LookSlider label="Spill" title="Takes the background color's reflection off the subject" min={0} max={1} step={0.01} value={key.spill} onChange={(v, rec) => set({ spill: v }, rec)} valueBox={percentBox} />
        </>
      )}
    </>
  )
}
const colourSession: { before: ReturnType<typeof useProjectStore.getState>['project'] | null } = { before: null }

/** Average colour of the 5 × 5 canvas pixels around a point. */
function sampleCanvas(canvas: HTMLCanvasElement, e: { clientX: number; clientY: number }): string | null {
  const r = canvas.getBoundingClientRect()
  const x = Math.floor(((e.clientX - r.left - canvas.clientLeft) / canvas.clientWidth) * canvas.width)
  const y = Math.floor(((e.clientY - r.top - canvas.clientTop) / canvas.clientHeight) * canvas.height)
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return null
  const x0 = Math.max(0, x - 2)
  const y0 = Math.max(0, y - 2)
  const { data } = canvas.getContext('2d')!.getImageData(x0, y0, Math.min(5, canvas.width - x0), Math.min(5, canvas.height - y0))
  const sum = [0, 0, 0]
  for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c]
  const n = data.length / 4
  return toHex(sum[0] / n, sum[1] / n, sum[2] / n)
}

/** Covers the preview while a colour is being picked: a swatch follows the pointer, a click takes it. */
export function KeyPickerOverlay({ canvasRef }: { canvasRef: RefObject<HTMLCanvasElement | null> }) {
  const clipId = useKeyPicker((s) => s.clipId)
  const pick = useKeyPicker((s) => s.pick)
  const selectedClipId = useProjectStore((s) => s.selectedClipId)
  const [hover, setHover] = useState<{ x: number; y: number; color: string } | null>(null)
  useEffect(() => {
    if (clipId && clipId !== selectedClipId) pick(null)
  }, [clipId, selectedClipId, pick])
  useEffect(() => {
    if (!clipId) return
    setHover(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      pick(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [clipId, pick])
  if (!clipId) return null
  return (
    <div
      className="key-picker"
      onPointerMove={(e) => {
        const color = canvasRef.current && sampleCanvas(canvasRef.current, e)
        const r = e.currentTarget.getBoundingClientRect()
        setHover(color ? { x: e.clientX - r.left, y: e.clientY - r.top, color } : null)
      }}
      onPointerLeave={() => setHover(null)}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        const color = canvasRef.current && sampleCanvas(canvasRef.current, e)
        if (!color) return
        const s = useProjectStore.getState()
        for (const t of s.project.tracks)
          for (const c of t.clips) if (c.id === clipId && c.kind === 'media') s.setClipLook(c.id, { chromaKey: { ...(c.chromaKey ?? DEFAULT_CHROMA_KEY), color } })
        pick(null)
      }}
    >
      {hover && <div className="key-swatch" style={{ left: hover.x, top: hover.y, background: hover.color }} />}
    </div>
  )
}
