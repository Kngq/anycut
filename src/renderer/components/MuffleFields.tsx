import { DEFAULT_MUFFLE, MIN_MUFFLE } from '@shared/muffle'
import type { MediaClip } from '@shared/types'
import { muffleClips } from '../muffleActions'
import Slider from './Slider'

const TITLE = 'Make the sound dull, like music coming through a wall'

/** Inspector > Audio: "Muffle" and its strength. */
export default function MuffleFields({ clip }: { clip: MediaClip }) {
  const on = !!clip.muffle
  return (
    <>
      <div className="field-row prop-row">
        <label title={TITLE}>Muffle</label>
        <div>
          <button className={`toggle-switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label="Muffle" title={TITLE} onClick={() => muffleClips([clip.id], on ? undefined : DEFAULT_MUFFLE)}>
            <span className="toggle-knob" />
          </button>
        </div>
      </div>
      {on && (
        <div className="field-row prop-row">
          <label>Strength</label>
          <Slider min={MIN_MUFFLE} max={1} step={0.01} value={clip.muffle!} onChange={(v) => muffleClips([clip.id], v)} valueBox={{ format: (v) => String(Math.round(v * 100)), parse: (s) => Number(s) / 100, unit: '%' }} />
        </div>
      )}
    </>
  )
}
