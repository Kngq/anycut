import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import ChromaKeySection from './ChromaKeySection'
import Slider from './Slider'
import { useProjectStore } from '../state/projectStore'
import { checkLut, lutName, useLutStore } from '../state/lutStore'
import { pushMediaError } from '../state/toastStore'
import { BASIC_SLIDERS, CURVE_CHANNELS, HSL_COLORS, IDENTITY_CURVE, curveFn, type BasicKey, type BasicSlider } from '@shared/adjust'
import type { ClipAdjust, CurveChannel, CurvePoints, HslColor, HslShift, MediaClip } from '@shared/types'

/** Gradient tracks, like CapCut's colour sliders. */
const TRACKS: Partial<Record<BasicKey, string>> = {
  temperature: 'linear-gradient(to right, #3d7bff, #d9d9d9 50%, #ffb12b)',
  tint: 'linear-gradient(to right, #3fcf52, #d9d9d9 50%, #e04fd6)',
  saturation: 'linear-gradient(to right, #8a8a8a, #ff3d6e 60%, #ff9d1c 80%, #ffe13b)'
}

const HSL_TRACKS: Record<HslColor, { h: string; s: string; l: string }> = Object.fromEntries(
  HSL_COLORS.map((c) => {
    const hue = { red: 0, orange: 30, yellow: 55, green: 120, cyan: 180, blue: 220, purple: 275, magenta: 310 }[c.id]
    return [
      c.id,
      {
        h: `linear-gradient(to right, hsl(${hue - 40} 80% 55%), hsl(${hue} 80% 55%), hsl(${hue + 40} 80% 55%))`,
        s: `linear-gradient(to right, hsl(${hue} 0% 55%), hsl(${hue} 90% 55%))`,
        l: `linear-gradient(to right, hsl(${hue} 70% 15%), hsl(${hue} 70% 50%), hsl(${hue} 70% 88%))`
      }
    ]
  })
) as Record<HslColor, { h: string; s: string; l: string }>

const SUB_TABS = [
  ['basic', 'Basic'],
  ['hsl', 'HSL'],
  ['curves', 'Curves'],
  ['key', 'Green screen']
] as const

/**
 * Inspector → Adjust (CapCut's Adjust tab for a video/image clip): Basic (LUT, skin tone
 * protection, colour / lightness / effects sliders), HSL and Curves. The maths is CapCut's own
 * (shared/adjust.ts); preview and export grade identically (shared/grade.ts). Green screen has its
 * own sub-tab here too (shared/chromaKey.ts).
 */
export default function AdjustPanel({ clip }: { clip: MediaClip }) {
  const [sub, setSub] = useState<(typeof SUB_TABS)[number][0]>('basic')
  const setClipAdjust = useProjectStore((s) => s.setClipAdjust)
  const adj: ClipAdjust = clip.adjust ?? {}
  /** Applies a change; drags call it with record=false after `begin()` took one undo step. */
  const update = (patch: Partial<ClipAdjust>, record = false) => setClipAdjust(clip.id, { ...adj, ...patch }, record)
  const begin = () => setClipAdjust(clip.id, clip.adjust, true)

  return (
    <div className="adjust-panel">
      <div className="pill-tabs adjust-subtabs" role="tablist">
        {SUB_TABS.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={sub === t} className={`pill-tab ${sub === t ? 'active' : ''}`} onClick={() => setSub(t)}>
            {label}
          </button>
        ))}
      </div>
      {sub === 'basic' && <BasicTab adj={adj} update={update} begin={begin} />}
      {sub === 'hsl' && <HslTab adj={adj} update={update} begin={begin} />}
      {sub === 'curves' && <CurvesTab adj={adj} update={update} begin={begin} />}
      {sub === 'key' && <ChromaKeySection clip={clip} />}
    </div>
  )
}

interface TabProps {
  adj: ClipAdjust
  update: (patch: Partial<ClipAdjust>, record?: boolean) => void
  begin: () => void
}

function AdjSlider({ value, min, max, track, onBegin, onChange }: { value: number; min: number; max: number; track?: string; onBegin: () => void; onChange: (v: number) => void }) {
  const bipolar = min < 0
  const style = track ? ({ '--track': track } as CSSProperties) : undefined
  return (
    <div className="adj-slider" onPointerDownCapture={onBegin} onKeyDownCapture={onBegin}>
      <Slider
        min={min}
        max={max}
        step={1}
        value={value}
        className={track ? 'adj-grad' : bipolar ? 'adj-bipolar' : ''}
        style={style}
        onChange={(v) => onChange(Math.round(v))}
        valueBox={{ format: (v) => String(Math.round(v)), parse: (s) => Math.round(Number(s)) }}
      />
    </div>
  )
}

function SliderRow({ s, adj, update, begin }: { s: BasicSlider } & TabProps) {
  return (
    <div className="field-row prop-row adj-row">
      <label>{s.label}</label>
      <AdjSlider value={adj[s.key] ?? 0} min={s.min} max={s.max} track={TRACKS[s.key]} onBegin={begin} onChange={(v) => update({ [s.key]: v || undefined })} />
    </div>
  )
}

function BasicTab({ adj, update, begin }: TabProps) {
  const luts = useLutStore((s) => s.luts)
  const addLuts = useLutStore((s) => s.add)
  const groups: { id: BasicSlider['group']; title: string }[] = [
    { id: 'color', title: 'Color' },
    { id: 'lightness', title: 'Lightness' },
    { id: 'effects', title: 'Effects' }
  ]
  const touched = BASIC_SLIDERS.some((s) => adj[s.key]) || !!adj.lut || !!adj.skinProtect

  async function importLut() {
    const paths = await window.api.openLutDialog()
    if (!paths.length) return
    const good: string[] = []
    for (const p of paths) {
      const err = await checkLut(p)
      if (err) pushMediaError(`Couldn't import LUT: ${err}`)
      else good.push(p)
    }
    if (!good.length) return
    addLuts(good)
    update({ lut: { path: good[0], name: lutName(good[0]), intensity: adj.lut?.intensity ?? 100 } }, true)
  }

  const options = [...luts]
  if (adj.lut && !options.some((l) => l.path === adj.lut!.path)) options.push({ path: adj.lut.path, name: adj.lut.name })

  return (
    <div className="adjust-basic">
      <div className="adj-head">
        <span className="adj-head-title">Basic</span>
        <button
          className="link-button"
          disabled={!touched}
          onClick={() => {
            const next: ClipAdjust = { ...adj }
            for (const s of BASIC_SLIDERS) delete next[s.key]
            delete next.lut
            delete next.skinProtect
            update(next, true)
          }}
        >
          Reset
        </button>
      </div>

      <div className="adj-group">
        <div className="adj-group-title">LUT</div>
        <div className="field-row prop-row adj-row">
          <label>Name</label>
          <div className="adj-lut-pick">
            <select
              value={adj.lut?.path ?? ''}
              onChange={(e) => {
                const p = e.target.value
                const entry = options.find((l) => l.path === p)
                update({ lut: entry ? { path: entry.path, name: entry.name, intensity: adj.lut?.intensity ?? 100 } : undefined }, true)
              }}
            >
              <option value="">None</option>
              {options.map((l) => (
                <option key={l.path} value={l.path}>
                  {l.name}
                </option>
              ))}
            </select>
            <button className="adj-import" title="Import a .cube or .3dl LUT" onClick={() => void importLut()}>
              Import
            </button>
          </div>
        </div>
        {adj.lut && (
          <div className="field-row prop-row adj-row">
            <label>Intensity</label>
            <AdjSlider value={adj.lut.intensity} min={0} max={100} onBegin={begin} onChange={(v) => update({ lut: { ...adj.lut!, intensity: v } })} />
          </div>
        )}
        <div className="empty-hint adj-note">CUBE and 3DL files</div>
      </div>

      <div className="adj-group">
        <div className="field-row prop-row adj-row">
          <label>Protect skin tone</label>
          <div>
            <button
              className={`toggle-switch ${adj.skinProtect ? 'on' : ''}`}
              role="switch"
              aria-checked={!!adj.skinProtect}
              aria-label="Protect skin tone"
              onClick={() => update({ skinProtect: adj.skinProtect ? undefined : true }, true)}
            >
              <span className="toggle-knob" />
            </button>
          </div>
        </div>
        <div className="empty-hint adj-note">Turn it on to make skin tones more natural.</div>
      </div>

      {groups.map((g) => (
        <div key={g.id} className="adj-group">
          <div className="adj-group-title">{g.title}</div>
          {BASIC_SLIDERS.filter((s) => s.group === g.id).map((s) => (
            <SliderRow key={s.key} s={s} adj={adj} update={update} begin={begin} />
          ))}
        </div>
      ))}
    </div>
  )
}

const ZERO: HslShift = { h: 0, s: 0, l: 0 }

function HslTab({ adj, update, begin }: TabProps) {
  const [color, setColor] = useState<HslColor>('red')
  const cur = adj.hsl?.[color] ?? ZERO
  const tracks = HSL_TRACKS[color]
  const set = (k: keyof HslShift, v: number) => {
    const next = { ...cur, [k]: v }
    const hsl = { ...adj.hsl, [color]: next }
    if (!next.h && !next.s && !next.l) delete hsl[color]
    update({ hsl: Object.keys(hsl).length ? hsl : undefined })
  }
  const edited = (c: HslColor) => {
    const v = adj.hsl?.[c]
    return !!v && (!!v.h || !!v.s || !!v.l)
  }
  return (
    <div className="adjust-hsl">
      <div className="adj-head">
        <span className="adj-head-title">HSL</span>
        <button className="link-button" disabled={!adj.hsl} onClick={() => update({ hsl: undefined }, true)}>
          Reset
        </button>
      </div>
      <div className="hsl-swatches" role="radiogroup" aria-label="Colour">
        {HSL_COLORS.map((c) => (
          <button
            key={c.id}
            role="radio"
            aria-checked={color === c.id}
            aria-label={c.label}
            title={c.label}
            className={`hsl-swatch ${color === c.id ? 'active' : ''} ${edited(c.id) ? 'edited' : ''}`}
            style={{ '--swatch': c.swatch } as CSSProperties}
            onClick={() => setColor(c.id)}
          />
        ))}
      </div>
      {(['h', 's', 'l'] as const).map((k) => (
        <div key={k} className="field-row prop-row adj-row">
          <label>{k === 'h' ? 'Hue' : k === 's' ? 'Saturation' : 'Luminance'}</label>
          <AdjSlider value={cur[k]} min={-100} max={100} track={tracks[k]} onBegin={begin} onChange={(v) => set(k, v)} />
        </div>
      ))}
    </div>
  )
}

const GRAPH = 232

function CurvesTab({ adj, update, begin }: TabProps) {
  const [channel, setChannel] = useState<CurveChannel>('y')
  const points: CurvePoints = adj.curves?.[channel] ?? IDENTITY_CURVE
  const svgRef = useRef<SVGSVGElement>(null)
  const [active, setActive] = useState<number | null>(null)
  const color = CURVE_CHANNELS.find((c) => c.id === channel)!.color

  const setPoints = (p: CurvePoints, record = false) => {
    const curves = { ...adj.curves, [channel]: p }
    const identity = p.length === 2 && p[0][0] === 0 && p[0][1] === 0 && p[1][0] === 1 && p[1][1] === 1
    if (identity) delete curves[channel]
    update({ curves: Object.keys(curves).length ? curves : undefined }, record)
  }

  useEffect(() => setActive(null), [channel])

  const toUnit = (e: { clientX: number; clientY: number }) => {
    const r = svgRef.current!.getBoundingClientRect()
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height))] as [number, number]
  }

  function drag(index: number, startPts: CurvePoints, e: ReactPointerEvent) {
    e.preventDefault()
    e.stopPropagation()
    setActive(index)
    const el = svgRef.current!
    el.setPointerCapture(e.pointerId)
    const isEnd = index === 0 || index === startPts.length - 1
    const move = (ev: PointerEvent) => {
      const [x, y] = toUnit(ev)
      const p = startPts.map((q) => [...q] as [number, number])
      // End points slide along their edge; inner points stay between their neighbours.
      const lo = index === 0 ? 0 : p[index - 1][0] + 0.01
      const hi = index === p.length - 1 ? 1 : p[index + 1][0] - 0.01
      p[index] = [isEnd ? Math.min(Math.max(x, lo), hi) : Math.min(Math.max(x, lo), hi), y]
      // Dragging an inner point well off the graph removes it.
      const r = el.getBoundingClientRect()
      const off = !isEnd && (ev.clientX < r.left - 24 || ev.clientX > r.right + 24 || ev.clientY < r.top - 24 || ev.clientY > r.bottom + 24)
      setPoints(off ? p.filter((_, i) => i !== index) : p)
    }
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  function addPoint(e: ReactPointerEvent) {
    const [x, y] = toUnit(e)
    if (points.length >= 16 || points.some((p) => Math.abs(p[0] - x) < 0.02)) return
    const next = [...points, [x, y] as [number, number]].sort((a, b) => a[0] - b[0])
    begin()
    setPoints(next)
    drag(next.findIndex((p) => p[0] === x), next, e)
  }

  const f = curveFn(points)
  let path = ''
  for (let i = 0; i <= 64; i++) {
    const x = i / 64
    path += `${i ? 'L' : 'M'}${(x * GRAPH).toFixed(1)},${((1 - Math.min(1, Math.max(0, f(x)))) * GRAPH).toFixed(1)}`
  }

  return (
    <div className="adjust-curves">
      <div className="adj-head">
        <span className="adj-head-title">Curves</span>
        <button className="link-button" disabled={!adj.curves} onClick={() => update({ curves: undefined }, true)}>
          Reset
        </button>
      </div>
      <div className="curve-channels" role="radiogroup" aria-label="Channel">
        {CURVE_CHANNELS.map((c) => (
          <button
            key={c.id}
            role="radio"
            aria-checked={channel === c.id}
            aria-label={c.label}
            title={c.label}
            className={`curve-channel ${channel === c.id ? 'active' : ''} ${adj.curves?.[c.id] ? 'edited' : ''}`}
            style={{ '--swatch': c.color } as CSSProperties}
            onClick={() => setChannel(c.id)}
          />
        ))}
      </div>
      <svg ref={svgRef} className="curve-graph" width={GRAPH} height={GRAPH} viewBox={`0 0 ${GRAPH} ${GRAPH}`} onPointerDown={addPoint}>
        {[1, 2, 3].map((i) => (
          <g key={i}>
            <line x1={(GRAPH * i) / 4} y1={0} x2={(GRAPH * i) / 4} y2={GRAPH} className="curve-grid" />
            <line x1={0} y1={(GRAPH * i) / 4} x2={GRAPH} y2={(GRAPH * i) / 4} className="curve-grid" />
          </g>
        ))}
        <line x1={0} y1={GRAPH} x2={GRAPH} y2={0} className="curve-diagonal" />
        <path d={path} fill="none" stroke={color} strokeWidth={1.6} />
        {points.map((p, i) => (
          <circle
            key={i}
            cx={p[0] * GRAPH}
            cy={(1 - p[1]) * GRAPH}
            r={active === i ? 5.5 : 4.5}
            className="curve-point"
            style={{ stroke: color }}
            onPointerDown={(e) => {
              begin()
              drag(i, points, e)
            }}
            onDoubleClick={(e) => {
              e.stopPropagation()
              if (i > 0 && i < points.length - 1) setPoints(points.filter((_, j) => j !== i), true)
            }}
          />
        ))}
      </svg>
      <div className="empty-hint adj-note">Click the curve to add a point, drag to shape it, double-click a point (or drag it off) to remove it.</div>
    </div>
  )
}
