import { useEffect, useState } from 'react'
import type { StabilizeEngine } from '@shared/ipc'
import type { MediaClip, StabilizeLevel } from '@shared/types'
import { DEFAULT_STABILIZE_LEVEL, findLayer, normalizeLevel, STABILIZE_LEVELS } from '@shared/stabilize'
import { cancelLayerBake, changeLayer, useBakeStatus } from '../overrideBake'
import { pushMediaError, useToastStore } from '../state/toastStore'

/**
 * Video > Stabilize: a switch and a level. Turning it on (or picking another level) bakes a
 * steadied copy of the clip's source in the main process (electron/main/stabilize.ts) and plays
 * that instead; turning it off goes back. Results are cached, so switching between levels again
 * is instant.
 */
export default function StabilizeSection({ clip, assetPath }: { clip: MediaClip; assetPath: string }) {
  const pushToast = useToastStore((s) => s.push)
  const bake = useBakeStatus()
  const [engine, setEngine] = useState<StabilizeEngine | undefined>(undefined)
  const [wanted, setWanted] = useState<StabilizeLevel | null>(null)
  useEffect(() => {
    let live = true
    void window.api.stabilizeSupport().then((e) => live && setEngine(e))
    return () => void (live = false)
  }, [])
  useEffect(() => setWanted(null), [clip.id])

  const layer = findLayer(clip.sourceOverride, 'stabilized')
  const applied = layer ? normalizeLevel(layer.stabilize?.level) : null
  const running = bake.clipId === clip.id && bake.owner === 'stabilized'
  const busy = bake.clipId !== null
  const level = wanted ?? applied ?? DEFAULT_STABILIZE_LEVEL
  const on = running || !!applied

  async function apply(next: StabilizeLevel | null) {
    if (next) setWanted(next)
    const res = await changeLayer(clip.id, assetPath, 'stabilized', next ? { set: { kind: 'stabilized', level: next } } : { remove: 'stabilized' })
    setWanted(null)
    if (res.cancelled) pushToast('info', 'Stabilizing canceled')
    else if (!res.ok) {
      console.error('[anycut] stabilize failed:', res.error)
      pushMediaError(`Couldn’t stabilize this clip: ${res.error}`)
    } else if (next) pushToast('info', 'Clip stabilized')
  }

  if (engine === null) return <div className="empty-hint">Stabilizing isn’t available: the video engine (ffmpeg) in this copy of anycut was built without it.</div>
  const hint = STABILIZE_LEVELS.find((l) => l.id === level)!.hint
  return (
    <>
      <div className="field-row prop-row">
        <label>Stabilize</label>
        <div>
          <button
            className={`toggle-switch ${on ? 'on' : ''}`}
            role="switch"
            aria-checked={on}
            aria-label="Stabilize"
            title="Smooth out camera shake"
            disabled={busy || engine === undefined}
            onClick={() => void apply(applied ? null : level)}
          >
            <span className="toggle-knob" />
          </button>
        </div>
      </div>
      {on && (
        <>
          <div className="field-row">
            <div className="seg-control" role="radiogroup" aria-label="Stabilize level">
              {STABILIZE_LEVELS.map((l) => (
                <button
                  key={l.id}
                  role="radio"
                  aria-checked={level === l.id}
                  className={level === l.id ? 'active' : ''}
                  title={l.hint}
                  disabled={busy}
                  onClick={() => l.id !== applied && void apply(l.id)}
                >
                  {l.label}
                </button>
              ))}
            </div>
            <div className="seg-hint">{hint}</div>
          </div>
          {engine === 'deshake' && <div className="empty-hint">This copy of anycut uses a simpler stabilizer, so results are less smooth.</div>}
        </>
      )}
      {running && (
        <div className="field-row prop-row">
          <label style={{ flexBasis: 130 }}>Stabilizing... {Math.round(bake.progress * 100)}%</label>
          <button onClick={cancelLayerBake}>Cancel</button>
        </div>
      )}
      {busy && !running && <div className="empty-hint">Available when the current processing finishes.</div>}
    </>
  )
}
