import { useEffect, useRef } from 'react'
import Slider, { type SliderProps } from './Slider'
import { useProjectStore } from '../state/projectStore'
import type { Project } from '@shared/types'

/**
 * A Slider row whose whole drag is one undo step. `onChange` gets `record`: false during a drag
 * (the step is recorded on release), true for a single change (arrow key, number box).
 */
export default function LookSlider({ label, title, onChange, ...slider }: Omit<SliderProps, 'onChange'> & { label: string; onChange: (value: number, record: boolean) => void }) {
  const before = useRef<Project | null>(null)
  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])
  return (
    <div className="field-row prop-row">
      <label title={title}>{label}</label>
      <div
        onPointerDownCapture={(e) => {
          if ((e.target as HTMLElement).getAttribute('type') !== 'range') return
          stop.current?.()
          before.current = useProjectStore.getState().project
          const end = () => {
            window.removeEventListener('pointerup', end)
            window.removeEventListener('pointercancel', end)
            stop.current = null
            if (before.current) useProjectStore.getState().recordUndoPoint(before.current)
            before.current = null
          }
          stop.current = end
          window.addEventListener('pointerup', end)
          window.addEventListener('pointercancel', end)
        }}
      >
        <Slider {...slider} title={title} onChange={(v) => onChange(v, before.current === null)} />
      </div>
    </div>
  )
}

export const percentBox = { format: (v: number) => String(Math.round(v * 100)), parse: (s: string) => Number(s) / 100, unit: '%' }
