import { useEffect, useRef, useState } from 'react'
import Slider from './Slider'
import { useProjectStore } from '../state/projectStore'
import { drawTextClip } from '../textRender'
import { defaultTransform, type TextClip } from '@shared/types'
import { textAnimationsOfKind, type TextAnimDef, type TextAnimKind, type TextAnimations } from '@shared/textAnimations'

const KINDS: { id: TextAnimKind; label: string }[] = [
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
  { id: 'loop', label: 'Loop' }
]

const TILE_PX = 84

/** A tile that previews its preset by drawing a sample word with the real text renderer. */
function TextAnimTile({ def, kind, selected, onPick }: { def: TextAnimDef | null; kind: TextAnimKind; selected: boolean; onPick: () => void }) {
  const [hover, setHover] = useState(false)
  const ref = useRef<HTMLCanvasElement | null>(null)
  const active = !!def && (hover || selected)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || !def) return
    const dpr = window.devicePixelRatio || 1
    const size = Math.round(TILE_PX * dpr)
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    // Loops show two periods; In/Out show the preset then a short hold.
    const span = kind === 'loop' ? def.defaultDuration * 2 : Math.max(0.6, def.defaultDuration)
    const clip: TextClip = {
      kind: 'text',
      id: `tile-${def.id}`,
      trackId: 'tile',
      start: 0,
      duration: span,
      text: 'Text',
      fontSize: Math.round(26 * dpr),
      color: '#ffffff',
      bold: true,
      transform: defaultTransform(),
      textAnimations: { [kind]: { id: def.id, duration: def.defaultDuration } }
    }
    const draw = (local: number) => {
      ctx.clearRect(0, 0, size, size)
      drawTextClip(ctx, clip, Math.min(local, span - 1e-3), size, size)
    }
    if (!active) {
      // At rest: In tiles show the finished text, Out tiles the text before it leaves.
      draw(kind === 'in' ? span : 0)
      return
    }
    let raf = 0
    const t0 = performance.now()
    const hold = kind === 'loop' ? 0 : 0.5
    const tick = (now: number) => {
      draw(((now - t0) / 1000) % (span + hold))
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [def, kind, active])
  return (
    <button
      className={`anim-tile ${selected ? 'selected' : ''}`}
      onClick={onPick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={def?.label ?? 'None'}
    >
      <div className="anim-tile-stage">
        {def ? (
          <canvas ref={ref} className="text-anim-canvas" style={{ width: TILE_PX, height: TILE_PX }} />
        ) : (
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
            <circle cx="11" cy="11" r="8" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5.5 16.5l11-11" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        )}
      </div>
      <span className="anim-tile-label">{def?.label ?? 'None'}</span>
    </button>
  )
}

/** Inspector → Animation for text: CapCut's In / Out / Loop grids and the chosen preset's length
 *  (for a Loop, its period). In, Out and Loop can be combined; the Loop plays between them. */
export default function TextAnimationPanel({ clip }: { clip: TextClip }) {
  const setTextAnimations = useProjectStore((s) => s.setTextAnimations)
  const anims: TextAnimations = clip.textAnimations ?? {}
  const [kind, setKind] = useState<TextAnimKind>(anims.in || (!anims.out && !anims.loop) ? 'in' : anims.out ? 'out' : 'loop')
  const current = anims[kind]
  const maxDur = Math.max(0.1, Math.min(10, clip.duration))

  function pick(def: TextAnimDef | null) {
    if (!def) {
      setTextAnimations(clip.id, { ...anims, [kind]: undefined })
      return
    }
    setTextAnimations(clip.id, { ...anims, [kind]: { id: def.id, duration: Math.min(def.defaultDuration, maxDur) } })
  }

  return (
    <div className="anim-panel">
      <div className="pill-tabs" role="tablist">
        {KINDS.map((k) => (
          <button key={k.id} role="tab" aria-selected={kind === k.id} className={`pill-tab ${kind === k.id ? 'active' : ''}`} onClick={() => setKind(k.id)}>
            {k.label}
            {anims[k.id] && <span className="pill-dot" aria-label="applied" />}
          </button>
        ))}
      </div>
      <div className="anim-grid">
        <TextAnimTile def={null} kind={kind} selected={!current} onPick={() => pick(null)} />
        {textAnimationsOfKind(kind).map((def) => (
          <TextAnimTile key={def.id} def={def} kind={kind} selected={current?.id === def.id} onPick={() => pick(def)} />
        ))}
      </div>
      {current && (
        <div className="field-row prop-row anim-duration">
          <label>{kind === 'loop' ? 'Speed' : 'Duration'}</label>
          <Slider
            min={0.1}
            max={kind === 'loop' ? 4 : maxDur}
            step={0.1}
            value={Math.min(current.duration, kind === 'loop' ? 4 : maxDur)}
            onChange={(v) => setTextAnimations(clip.id, { ...anims, [kind]: { ...current, duration: Math.round(v * 10) / 10 } }, false)}
            valueBox={{ format: (v) => v.toFixed(1), unit: 's' }}
          />
        </div>
      )}
    </div>
  )
}
