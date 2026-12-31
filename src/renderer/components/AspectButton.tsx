import { useEffect, useState } from 'react'
import { aspectPresetFor, ASPECT_PRESETS } from '@shared/types'
import { useProjectStore } from '../state/projectStore'
import './aspectButton.css'

const SIZE = 14

/** An outline in the shape of the frame. */
function RatioIcon({ width, height }: { width: number; height: number }) {
  const k = SIZE / Math.max(width, height)
  const [w, h] = [Math.max(4, width * k), Math.max(4, height * k)]
  return (
    <svg className="aspect-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x={8 - w / 2 + 0.7} y={8 - h / 2 + 0.7} width={w - 1.4} height={h - 1.4} rx="1.2" />
    </svg>
  )
}

/** The project's aspect ratio, at the bottom right of the preview: shows the current one and opens
 *  the list. */
export default function AspectButton() {
  const canvas = useProjectStore((s) => s.project.canvas)
  const setCanvasSize = useProjectStore((s) => s.setCanvasSize)
  const [pos, setPos] = useState<{ right: number; bottom: number } | null>(null)
  const current = aspectPresetFor(canvas.width, canvas.height)
  const [ratio, name] = current ? current.label.split(' ') : ['Custom', `${canvas.width}×${canvas.height}`]

  useEffect(() => {
    if (!pos) return
    const close = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest('.aspect-menu, .aspect-button'))) setPos(null)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPos(null)
    const leave = () => setPos(null)
    window.addEventListener('mousedown', close, true)
    window.addEventListener('blur', leave)
    window.addEventListener('resize', leave)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close, true)
      window.removeEventListener('blur', leave)
      window.removeEventListener('resize', leave)
      window.removeEventListener('keydown', onKey)
    }
  }, [pos])

  return (
    <>
      <button
        className={`pv-tool aspect-button ${pos ? 'open' : ''}`}
        title={`Aspect ratio: ${ratio} ${name}`}
        aria-label={`Aspect ratio: ${ratio} ${name}`}
        aria-haspopup="menu"
        aria-expanded={!!pos}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          setPos(pos ? null : { right: window.innerWidth - r.right, bottom: window.innerHeight - r.top + 6 })
        }}
      >
        <RatioIcon width={canvas.width} height={canvas.height} />
        {ratio}
      </button>
      {pos && (
        <div className="ctx-menu aspect-menu" role="menu" aria-label="Aspect ratio" style={pos}>
          {ASPECT_PRESETS.map((p) => {
            const [r, n] = p.label.split(' ')
            return (
              <div
                key={p.id}
                className={`ctx-item ${p.id === current?.id ? 'current' : ''}`}
                role="menuitemradio"
                aria-checked={p.id === current?.id}
                onClick={() => {
                  if (p.id !== current?.id) setCanvasSize(p.width, p.height)
                  setPos(null)
                }}
              >
                <RatioIcon width={p.width} height={p.height} />
                <span className="ctx-label">{r}</span>
                <span className="ctx-shortcut">{n}</span>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
