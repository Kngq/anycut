import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type PointerEvent } from 'react'
import { DEFAULT_CHROMA_KEY, isGreyish, toHex } from '@shared/chromaKey'
import { canvasToFrame, type FramePlacement } from '@shared/mask'
import type { CanvasBox } from '@shared/transformEdit'
import type { ChromaKey, Clip, MediaClip } from '@shared/types'
import { findMediaClip } from '../editProject'
import { autoKey, forgetKeySource, LOUPE, pixelsAround, showClip, strengthFor } from '../keySource'
import Section from './Section'
import LookSlider, { percentBox } from './LookSlider'
import { useProjectStore } from '../state/projectStore'
import { useKeyMatte, useKeyPicker } from '../state/layerUiStore'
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
    } else if (picking) pick(null)
    else if (switchedOff.has(clip.id)) setClipLook(clip.id, { chromaKey: switchedOff.get(clip.id) })
    else void autoKey(clip)
  }
  const startPick = () => {
    if (!picking) showClip(clip)
    pick(picking ? null : clip.id)
  }
  const matte = useKeyMatte((s) => s.clipId === clip.id)
  // Leaving this tab puts the dropper and the black and white view away.
  useEffect(
    () => () => {
      useKeyPicker.getState().pick(null)
      useKeyMatte.getState().show(null)
    },
    []
  )
  return (
    <>
      <div className="adj-head">
        <span className="adj-head-title">Green screen</span>
        <button className="link-button" disabled={!key} title="Find the backdrop again and undo the fine-tuning" onClick={() => void autoKey(clip)}>
          Reset
        </button>
      </div>
      <div className="field-row prop-row key-switch">
        <label>Remove color</label>
        <div>
          <button className={`toggle-switch ${key || picking ? 'on' : ''}`} role="switch" aria-checked={!!key || picking} aria-label="Remove color" title="Make one color of this clip transparent" onClick={toggle}>
            <span className="toggle-knob" />
          </button>
        </div>
      </div>
      {!key && !picking && <div className="empty-hint adj-note">Finds a green, blue or other plain backdrop by itself. For anything else, click its color in the video.</div>}
      {picking && <div className="empty-hint adj-note">Click the color to remove in the preview. If it’s unevenly lit, drag across its lighter and darker parts.</div>}
      {key && !picking && isGreyish(key.color) && <div className="empty-hint adj-note">This color is close to gray, so other grays, whites and blacks go with it. A stronger color works better.</div>}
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
              <button className={`key-pick ${picking ? 'active' : ''}`} aria-pressed={picking} title="Pick the color from the preview (Esc cancels)" onClick={startPick}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 4.5l2.5 2.5M8 5.5L3 10.5V13h2.5l5-5M9.5 4L11 2.5a1.6 1.6 0 0 1 2.4 2.4L12 6.5" />
                </svg>
                {picking ? 'Cancel' : 'Pick'}
              </button>
            </div>
          </div>
          <LookSlider label="Strength" title="How far from the color still counts as background" min={0} max={1} step={0.01} value={key.strength} onChange={(v, rec) => set({ strength: v }, rec)} valueBox={percentBox} />
          <div className="field-row prop-row key-switch">
            <label>Show cut-out</label>
            <div>
              <button
                className={`toggle-switch ${matte ? 'on' : ''}`}
                role="switch"
                aria-checked={matte}
                aria-label="Show cut-out"
                title="Shows what's removed in black and what stays in white. Only here, never in an export."
                onClick={() => useKeyMatte.getState().show(matte ? null : clip.id)}
              >
                <span className="toggle-knob" />
              </button>
            </div>
          </div>
          {matte && <div className="empty-hint adj-note">Black is removed, white stays. Raise Strength if the backdrop isn’t fully black; lower it if there are holes in the white.</div>}
          <Section title="Fine-tune" startClosed>
            <LookSlider label="Trim edge" title="Cuts a leftover outline off the edge of the subject" min={0} max={1} step={0.01} value={key.trim ?? 0} onChange={(v, rec) => set({ trim: v || undefined }, rec)} valueBox={percentBox} />
            <LookSlider label="Softness" title="How gradual the edge of the cut-out is" min={0} max={1} step={0.01} value={key.softness} onChange={(v, rec) => set({ softness: v }, rec)} valueBox={percentBox} />
            <LookSlider label="Spill" title="Takes the background color's reflection off the subject" min={0} max={1} step={0.01} value={key.spill} onChange={(v, rec) => set({ spill: v }, rec)} valueBox={percentBox} />
          </Section>
        </>
      )}
    </>
  )
}
const colourSession: { before: ReturnType<typeof useProjectStore.getState>['project'] | null } = { before: null }

export interface KeyPickerRef {
  /** Called every rendered frame with the selected clip's box (canvas px) and CSS px per canvas px. */
  sync: (clip: Clip | null, box: CanvasBox | null, k: number) => void
}

interface Look {
  /** Pointer, in CSS px from the preview's top left. */
  x: number
  y: number
  color: string
  /** The middle pixels, which `color` is the average of. */
  picked: number[]
}

/** Covers the preview while a colour is being picked. A magnifier follows the pointer; a click takes
 *  the colour under it, a drag takes in every shade it crosses (an unevenly lit backdrop). */
export const KeyPickerOverlay = forwardRef<KeyPickerRef>(function KeyPickerOverlay(_props, ref) {
  const clipId = useKeyPicker((s) => s.clipId)
  const pick = useKeyPicker((s) => s.pick)
  const selectedClipId = useProjectStore((s) => s.selectedClipId)
  const loupeRef = useRef<HTMLCanvasElement | null>(null)
  const placeRef = useRef<{ place: FramePlacement; k: number } | null>(null)
  const [hover, setHover] = useState<Look | null>(null)
  const [trail, setTrail] = useState<{ x: number; y: number }[]>([])
  const pickedRef = useRef<number[] | null>(null)

  useImperativeHandle(ref, () => ({
    sync: (clip, box, k) => {
      placeRef.current = null
      if (!clipId || !box || clip?.kind !== 'media' || clip.id !== clipId) return
      const { sx = 1, sy = 1 } = box
      placeRef.current = { place: { cx: box.cx, cy: box.cy, w: Math.abs(box.w) / sx, h: Math.abs(box.h) / sy, rot: box.rot, flipH: clip.transform.flipH ?? false, sx, sy }, k }
    }
  }))
  useEffect(() => {
    if (clipId && clipId !== selectedClipId) pick(null)
  }, [clipId, selectedClipId, pick])
  useEffect(() => {
    if (!clipId) return
    setHover(null)
    setTrail([])
    pickedRef.current = null
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      pick(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      forgetKeySource()
    }
  }, [clipId, pick])
  if (!clipId) return null

  function lookAt(e: PointerEvent<HTMLElement>): Look | null {
    const at = placeRef.current
    if (!at) return null
    const { place, k } = at
    const r = e.currentTarget.getBoundingClientRect()
    const [x, y] = [e.clientX - r.left, e.clientY - r.top]
    const p = canvasToFrame(place, x / k, y / k)
    // One magnified square is one pixel of the preview, however large the footage is.
    const px = pixelsAround(clipId!, p.x / place.w, p.y / place.h, { w: LOUPE / k / place.w, h: LOUPE / k / place.h })
    if (!px) return null
    loupeRef.current?.getContext('2d')!.putImageData(px, 0, 0)
    const picked: number[] = []
    const mid = (LOUPE - 1) / 2
    for (let j = mid - 1; j <= mid + 1; j++)
      for (let i = mid - 1; i <= mid + 1; i++) {
        const o = (j * LOUPE + i) * 4
        if (px.data[o + 3] > 0) picked.push(px.data[o], px.data[o + 1], px.data[o + 2], 255)
      }
    return picked.length ? { x, y, color: averageColor(picked), picked } : null
  }

  function take(picked: number[]) {
    const s = useProjectStore.getState()
    const clip = findMediaClip(s.project, clipId!)
    if (clip) {
      const color = averageColor(picked)
      s.setClipLook(clip.id, { chromaKey: { ...(clip.chromaKey ?? DEFAULT_CHROMA_KEY), color, strength: strengthFor(clip.id, color, picked) } })
    }
    pick(null)
  }

  return (
    <div
      className="key-picker"
      style={hover ? { cursor: 'none' } : undefined}
      onPointerMove={(e) => {
        const look = lookAt(e)
        setHover(look)
        if (!look || !pickedRef.current) return
        pickedRef.current.push(...look.picked)
        setTrail((t) => [...t, { x: look.x, y: look.y }])
      }}
      onPointerLeave={() => setHover(null)}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        const look = lookAt(e)
        if (!look) return
        e.currentTarget.setPointerCapture(e.pointerId)
        pickedRef.current = [...look.picked]
        setTrail([{ x: look.x, y: look.y }])
      }}
      onPointerUp={() => pickedRef.current && take(pickedRef.current)}
      onPointerCancel={() => {
        pickedRef.current = null
        setTrail([])
      }}
    >
      {trail.length > 1 && (
        <svg className="key-trail" aria-hidden="true">
          <polyline points={trail.map((p) => `${p.x},${p.y}`).join(' ')} />
        </svg>
      )}
      <div className="key-loupe" style={hover ? { left: hover.x, top: hover.y, borderColor: hover.color } : { visibility: 'hidden' }}>
        <canvas ref={loupeRef} width={LOUPE} height={LOUPE} />
      </div>
    </div>
  )
})

function averageColor(rgba: number[]): string {
  const sum = [0, 0, 0]
  for (let i = 0; i < rgba.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += rgba[i + c]
  const n = rgba.length / 4
  return toHex(sum[0] / n, sum[1] / n, sum[2] / n)
}
