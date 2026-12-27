import { useEffect, useRef, useState } from 'react'
import type { CleanupSettings } from '@shared/audioCleanup'
import type { MediaClip } from '@shared/types'
import { applyCleanup, cancelCleanup, needsCleanupRedo, redoMissingCleanup, useAudioCleanup } from '../state/audioCleanupStore'
import Slider from './Slider'

const DEFAULT_STRENGTH = 0.5
/** The strength slider bakes once it has rested this long, not on every step of a drag. */
const SETTLE_MS = 600

function Toggle({ label, title, on, onClick }: { label: string; title: string; on: boolean; onClick: () => void }) {
  return (
    <div className="field-row prop-row">
      <label title={title}>{label}</label>
      <div>
        <button className={`toggle-switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={label} title={title} onClick={onClick}>
          <span className="toggle-knob" />
        </button>
      </div>
    </div>
  )
}

/** Inspector > Audio: "Reduce noise" and "Even out loudness". Mount with key={clip.id}. */
export default function AudioCleanupFields({ clip }: { clip: MediaClip }) {
  const job = useAudioCleanup((s) => s.jobs[clip.id])
  useAudioCleanup((s) => s.missing) // re-render when a file goes missing or comes back
  /** Strength while the slider moves, before it's baked. */
  const [draft, setDraft] = useState<number | null>(null)
  const timer = useRef(0)
  /** The bake a resting slider will start. Runs at once if another clip is selected first. */
  const pending = useRef<(() => void) | null>(null)
  useEffect(() => () => pending.current?.(), [])

  // What's being baked shows as already on; cancelling drops back to what the clip has.
  const shown: CleanupSettings = job?.settings ?? { denoise: clip.audioCleanup?.denoise ?? 0, normalize: clip.audioCleanup?.normalize ?? false }
  const strength = draft ?? shown.denoise

  function apply(patch: Partial<CleanupSettings>) {
    window.clearTimeout(timer.current)
    pending.current = null
    setDraft(null)
    void applyCleanup(clip.id, { ...shown, ...patch })
  }
  function onStrength(v: number) {
    setDraft(v)
    window.clearTimeout(timer.current)
    pending.current = () => apply({ denoise: v })
    timer.current = window.setTimeout(pending.current, SETTLE_MS)
  }

  return (
    <>
      <Toggle label="Reduce noise" title="Take steady background noise (hiss, hum, fans) out of the sound" on={shown.denoise > 0} onClick={() => apply({ denoise: shown.denoise > 0 ? 0 : DEFAULT_STRENGTH })} />
      {shown.denoise > 0 && (
        <div className="field-row prop-row">
          <label>Strength</label>
          <Slider min={0.05} max={1} step={0.05} value={strength} onChange={onStrength} valueBox={{ format: (v) => String(Math.round(v * 100)), parse: (s) => Number(s) / 100, unit: '%' }} />
        </div>
      )}
      <Toggle label="Even out loudness" title="Bring the sound to a standard loudness (-14 LUFS), so clips match each other" on={shown.normalize} onClick={() => apply({ normalize: !shown.normalize })} />
      {job ? (
        <div className="field-row prop-row">
          <label>Cleaning up sound… {Math.round(job.ratio * 100)}%</label>
          <button onClick={() => cancelCleanup(clip.id)}>Cancel</button>
        </div>
      ) : (
        needsCleanupRedo(clip) && (
          <div className="field-row prop-row">
            <label title="The original sound is playing instead.">Cleaned-up sound is missing</label>
            <button onClick={() => void redoMissingCleanup()}>Redo</button>
          </div>
        )
      )}
    </>
  )
}
