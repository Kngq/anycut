import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  cancelVoiceover,
  closeVoiceover,
  openVoiceover,
  setVoiceoverDevice,
  setVoiceoverMute,
  startVoiceover,
  stopVoiceover,
  useVoiceover,
  voiceoverLevel
} from '../state/voiceoverStore'
import './Voiceover.css'

/** The timeline toolbar's microphone button and its recording panel. */
export default function VoiceoverButton() {
  const phase = useVoiceover((s) => s.phase)
  const ref = useRef<HTMLButtonElement | null>(null)
  // Leaving the editor lets go of the microphone.
  useEffect(() => closeVoiceover, [])
  const open = phase !== 'closed'
  return (
    <>
      <button ref={ref} className={`tl-tool ${open ? 'active' : ''}`} aria-label="Record voiceover" aria-expanded={open} title="Record voiceover" onClick={() => (open ? closeVoiceover() : void openVoiceover())}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" width="18" height="18">
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
        </svg>
        <span className="tl-tooltip">Record voiceover</span>
      </button>
      {open && phase !== 'opening' && createPortal(<Panel anchor={ref.current} />, document.body)}
    </>
  )
}

function clock(seconds: number): string {
  const s = Math.max(0, seconds)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s * 10) % 10)}`
}

function Panel({ anchor }: { anchor: HTMLElement | null }) {
  const { phase, count, startedAt, muteProject, devices, deviceId } = useVoiceover()
  const levelRef = useRef<HTMLDivElement | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const live = phase === 'countdown' || phase === 'recording'

  useEffect(() => {
    let raf = 0
    let shown = 0
    const draw = () => {
      // Rises at once, falls slowly, on a decibel scale from -60 to 0.
      const level = Math.max(0, 1 + (20 * Math.log10(voiceoverLevel() + 1e-6)) / 60)
      shown = Math.max(level, shown - 0.03)
      if (levelRef.current) {
        levelRef.current.style.width = `${(shown * 100).toFixed(1)}%`
        levelRef.current.classList.toggle('hot', shown > 0.95)
      }
      raf = requestAnimationFrame(draw)
    }
    draw()
    return () => cancelAnimationFrame(raf)
  }, [])

  useEffect(() => {
    if (phase !== 'recording') return
    const tick = () => setElapsed((performance.now() - startedAt) / 1000)
    tick()
    const id = window.setInterval(tick, 100)
    return () => window.clearInterval(id)
  }, [phase, startedAt])

  const r = anchor?.getBoundingClientRect()
  return (
    <>
      {/* Holds back edits to the timeline while a take is running or being saved. */}
      {(live || phase === 'saving') && <div className="vo-shield">{phase === 'countdown' && <div className="vo-count">{count}</div>}</div>}
      <div className="vo-panel" role="dialog" aria-label="Record voiceover" style={{ left: Math.max(8, Math.min(r?.left ?? 8, window.innerWidth - 288)), bottom: window.innerHeight - (r?.top ?? 100) + 8 }}>
        <div className="vo-head">
          <strong>Voiceover</strong>
          <button className="vo-close" aria-label="Close" title="Close (Esc)" disabled={live || phase === 'saving'} onClick={closeVoiceover}>
            ×
          </button>
        </div>
        <div className="vo-meter" aria-hidden="true">
          <div ref={levelRef} />
        </div>
        {devices.length > 1 && (
          <select value={deviceId} aria-label="Microphone" disabled={phase !== 'ready'} onChange={(e) => setVoiceoverDevice(e.target.value)}>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        )}
        <div className="field-row prop-row">
          <label title="Silences the project while recording, so the microphone doesn’t pick it up. Headphones do the same.">Mute project</label>
          <div>
            <button className={`toggle-switch ${muteProject ? 'on' : ''}`} role="switch" aria-checked={muteProject} aria-label="Mute project" disabled={live || phase === 'saving'} onClick={() => setVoiceoverMute(!muteProject)}>
              <span className="toggle-knob" />
            </button>
          </div>
        </div>
        {phase === 'ready' && (
          <button className="btn-primary" onClick={startVoiceover} title="Records from the playhead">
            Record
          </button>
        )}
        {live && (
          <div className="vo-actions">
            <span className={`vo-time ${phase === 'recording' ? 'on' : ''}`}>{phase === 'recording' ? clock(elapsed) : `Starting in ${count}`}</span>
            <button onClick={cancelVoiceover} title="Throw this take away (Esc)">
              Cancel
            </button>
            {phase === 'recording' && (
              <button className="btn-primary" onClick={stopVoiceover} title="Stop and keep the take (Space)">
                Stop
              </button>
            )}
          </div>
        )}
        {phase === 'saving' && <div className="empty-hint">Saving voiceover…</div>}
      </div>
    </>
  )
}
