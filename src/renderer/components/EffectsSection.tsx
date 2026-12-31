import { useEffect, useRef } from 'react'
import { EFFECT_CATALOG, effectCatalogEntry, effectParam, type Clip, type ClipEffect, type ClipEffectType, type EffectParamSpec } from '@shared/types'
import { useProjectStore } from '../state/projectStore'
import { PersonInFrontButton } from './PersonInFrontButton'
import Section from './Section'
import Slider from './Slider'

const effectName = (effect: ClipEffect) => effectCatalogEntry(effect.type)?.label ?? effect.type

const PencilIcon = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M10.8 2.7l2.5 2.5-7.7 7.7-3.1.6.6-3.1z" />
    <path d="M9.2 4.3l2.5 2.5" />
  </svg>
)

const TrashIcon = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.8 4.3h10.4M6.2 4.3V2.6h3.6v1.7M4.2 4.3l.6 9.1h6.4l.6-9.1M6.8 7v3.8M9.2 7v3.8" />
  </svg>
)

/**
 * The effects on a clip or effect layer: a switch for all of them beside the title, then one row
 * each with its own switch and, on hover, buttons to edit and remove it. Editing opens EffectPage in
 * place of the panel. The rendering math lives in shared/effects.ts (preview) and ffmpegGraph.ts (export).
 */
export default function EffectsSection({ clip, title = 'Effects', onEdit }: { clip: Clip; title?: string; onEdit: (effectId: string) => void }) {
  const addClipEffect = useProjectStore((s) => s.addClipEffect)
  const removeClipEffect = useProjectStore((s) => s.removeClipEffect)
  const setClipEffectEnabled = useProjectStore((s) => s.setClipEffectEnabled)
  const focus = useProjectStore((s) => (s.effectFocus?.clipId === clip.id ? s.effectFocus : null))
  const listRef = useRef<HTMLUListElement | null>(null)
  const effects = clip.effects ?? []
  const allOff = !!clip.effectsDisabled

  // The timeline's effect badge, or a drop onto the clip: scroll to that effect and flash it.
  useEffect(() => {
    if (!focus) return
    const raf = requestAnimationFrame(() => {
      const row = listRef.current?.querySelector<HTMLElement>(`[data-effect-id="${CSS.escape(focus.effectId)}"]`)
      if (!row) return
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      row.classList.remove('focus-flash')
      void row.offsetWidth // restart the animation on repeat clicks
      row.classList.add('focus-flash')
    })
    return () => cancelAnimationFrame(raf)
  }, [focus])

  return (
    <Section
      title={title}
      reveal={focus}
      beside={
        effects.length > 0 && (
          <input
            type="checkbox"
            className="insp-check"
            checked={!allOff}
            aria-label="All effects"
            title={allOff ? 'Turn effects on' : 'Turn all effects off'}
            onChange={(e) => setClipEffectEnabled(clip.id, null, e.target.checked)}
          />
        )
      }
    >
      {effects.length === 0 && <div className="empty-hint">No effects.</div>}
      {effects.length > 0 && (
        <ul className="fx-list" ref={listRef}>
          {effects.map((effect) => {
            const name = effectName(effect)
            return (
              <li key={effect.id} className={`fx-row ${allOff || effect.disabled ? 'off' : ''}`} data-effect-id={effect.id} onDoubleClick={() => onEdit(effect.id)}>
                <input
                  type="checkbox"
                  className="insp-check"
                  checked={!effect.disabled}
                  disabled={allOff}
                  aria-label={name}
                  title={effect.disabled ? `Turn ${name} on` : `Turn ${name} off`}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onChange={(e) => setClipEffectEnabled(clip.id, effect.id, e.target.checked)}
                />
                <span className="fx-row-name">{name}</span>
                <button className="fx-row-btn" title={`Edit ${name}`} aria-label={`Edit ${name}`} onClick={() => onEdit(effect.id)}>
                  <PencilIcon />
                </button>
                <button className="fx-row-btn" title={`Remove ${name}`} aria-label={`Remove ${name}`} onDoubleClick={(e) => e.stopPropagation()} onClick={() => removeClipEffect(clip.id, effect.id)}>
                  <TrashIcon />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <select className="fx-add" value="" aria-label="Add effect" onChange={(e) => e.target.value && addClipEffect(clip.id, e.target.value as ClipEffectType)}>
        <option value="">+ Add effect…</option>
        {EFFECT_CATALOG.map((entry) => (
          <option key={entry.type} value={entry.type}>
            {entry.label}
          </option>
        ))}
      </select>
    </Section>
  )
}

/** One setting of an effect: a slider, a row of choices, or a Shuffle button. */
function ParamField({ spec, value, onChange }: { spec: EffectParamSpec; value: number; onChange: (value: number) => void }) {
  if (spec.shuffle)
    return (
      <div className="field-row">
        <button title={`Try another random ${spec.label.toLowerCase()}`} onClick={() => onChange(Math.floor(spec.min + Math.random() * (spec.max - spec.min + 1)))}>
          Shuffle
        </button>
      </div>
    )
  return (
    <div className="field-row prop-row">
      <label>{spec.label}</label>
      {spec.options ? (
        <div className="seg-control" role="radiogroup" aria-label={spec.label}>
          {spec.options.map((option, i) => (
            <button key={option} role="radio" aria-checked={value === spec.min + i} className={value === spec.min + i ? 'active' : ''} onClick={() => onChange(spec.min + i)}>
              {option}
            </button>
          ))}
        </div>
      ) : (
        <Slider min={spec.min} max={spec.max} step={spec.step} value={value} onChange={onChange} valueBox={{}} />
      )}
    </div>
  )
}

/** The settings of one effect, in place of the whole panel. The arrow, the cross and Escape go back
 *  to the clip; so does selecting something else. */
export function EffectPage({ clip, effect, onClose }: { clip: Clip; effect: ClipEffect; onClose: () => void }) {
  const updateClipEffectParam = useProjectStore((s) => s.updateClipEffectParam)
  const params = effectCatalogEntry(effect.type)?.params ?? []
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    // Escape in a field only leaves that field.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement && e.target.type !== 'range')) close.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="panel inspector clip-inspector fx-page">
      <div className="fx-page-head">
        <button className="insp-reset" title="Back to the clip" aria-label="Back to the clip" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M7.5 2L3.5 6l4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <h3>{effectName(effect)}</h3>
        <button className="insp-reset" title="Close" aria-label="Close" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      {params.length === 0 && <div className="empty-hint">This effect has no settings.</div>}
      {params.map((p) => (
        <ParamField key={p.key} spec={p} value={effectParam(effect, p.key)} onChange={(v) => updateClipEffectParam(clip.id, effect.id, p.key, v)} />
      ))}
      {effect.type === 'pixelStretch' && <PersonInFrontButton clipId={clip.id} effect={effect.type} />}
    </div>
  )
}
