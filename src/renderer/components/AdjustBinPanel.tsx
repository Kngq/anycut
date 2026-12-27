import { useEffect, useRef, useState } from 'react'
import { sampleLut, type ParsedLut } from '@shared/adjust'
import type { Clip } from '@shared/types'
import { useProjectStore } from '../state/projectStore'
import { useInspectorRequest } from '../state/layoutStore'
import { checkLut, getParsedLut, useLutStore, type LutEntry } from '../state/lutStore'
import { pushMediaError } from '../state/toastStore'
import { useTileSource } from './FiltersPanel'

const TILE = 120

function LutTile({ entry, source, selected, onPick, onRemove }: { entry: LutEntry; source: HTMLCanvasElement | null; selected: boolean; onPick: () => void; onRemove: () => void }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  const version = useLutStore((s) => s.version)
  const lut: ParsedLut | null | undefined = getParsedLut(entry.path)
  useEffect(() => {
    const c = ref.current
    if (!c || !source) return
    const g = c.getContext('2d')!
    g.drawImage(source, 0, 0, TILE, TILE)
    if (!lut) return
    const img = g.getImageData(0, 0, TILE, TILE)
    const d = img.data
    for (let i = 0; i < d.length; i += 4) {
      const o = sampleLut(lut, [d[i] / 255, d[i + 1] / 255, d[i + 2] / 255])
      d[i] = o[0] * 255
      d[i + 1] = o[1] * 255
      d[i + 2] = o[2] * 255
    }
    g.putImageData(img, 0, 0)
  }, [lut, source, version])
  return (
    <div className={`filter-tile lut-tile ${selected ? 'selected' : ''}`}>
      <button className="lut-tile-pick" onClick={onPick} title={lut === null ? `${entry.name} (file missing or unreadable)` : entry.name}>
        <span className="filter-tile-stage">
          <canvas ref={ref} width={TILE} height={TILE} />
          {lut === null && <span className="lut-missing">Missing</span>}
        </span>
        <span className="filter-tile-label">{entry.name}</span>
      </button>
      <button className="lut-remove" aria-label={`Remove ${entry.name}`} title="Remove from list" onClick={onRemove}>
        ×
      </button>
    </div>
  )
}

/**
 * Left panel → Adjust (CapCut's Adjust tab): opens the selected clip's Adjust settings in the
 * Inspector, and keeps the imported LUTs, previewed on the clip's frame (or the stock photo).
 */
export default function AdjustBinPanel({ selectedClip }: { selectedClip: Clip | null }) {
  const project = useProjectStore((s) => s.project)
  const setClipAdjust = useProjectStore((s) => s.setClipAdjust)
  const openInspector = useInspectorRequest((s) => s.open)
  const { luts, add, remove } = useLutStore()
  const media = selectedClip?.kind === 'media' ? selectedClip : null
  const asset = media ? project.assets.find((a) => a.id === media.assetId) : undefined
  const usable = !!media && !!asset && asset.kind !== 'audio' && project.tracks.some((t) => t.type === 'video' && t.clips.some((c) => c.id === media.id))
  const source = useTileSource(usable ? asset : undefined)
  const [dragOver, setDragOver] = useState(false)

  async function importPaths(paths: string[]) {
    const good: string[] = []
    for (const p of paths) {
      if (!/\.(cube|3dl)$/i.test(p)) continue
      const err = await checkLut(p)
      if (err) pushMediaError(`Couldn't import LUT: ${err}`)
      else good.push(p)
    }
    add(good)
  }

  function apply(entry: LutEntry) {
    if (!media || !usable) return
    const cur = media.adjust ?? {}
    const same = cur.lut?.path === entry.path
    setClipAdjust(media.id, { ...cur, lut: same ? undefined : { path: entry.path, name: entry.name, intensity: cur.lut?.intensity ?? 100 } })
  }

  return (
    <div
      className={`media-bin-body adjust-bin ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        if (![...e.dataTransfer.items].some((i) => i.kind === 'file')) return
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false)
        const paths = [...e.dataTransfer.files].map((f) => window.api.getPathForFile(f)).filter(Boolean)
        if (!paths.length) return
        e.preventDefault()
        void importPaths(paths)
      }}
    >
      <div className="adjust-bin-section">
        <div className="adjust-bin-title">Custom adjustment</div>
        <button className="adjust-bin-open" disabled={!usable} onClick={() => openInspector('adjust')}>
          Adjust the selected clip
        </button>
        {!usable && <div className="empty-hint filter-hint">Select a video or image clip on the timeline to adjust its colour.</div>}
      </div>
      <div className="adjust-bin-section">
        <div className="adjust-bin-title">LUT</div>
        <div className="filter-grid">
          <button
            className="filter-tile lut-import"
            title="Import .cube or .3dl LUTs"
            onClick={async () => {
              const paths = await window.api.openLutDialog()
              if (paths.length) await importPaths(paths)
            }}
          >
            <span className="filter-tile-stage">
              <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
                <path d="M11 4v14M4 11h14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </span>
            <span className="filter-tile-label">Import</span>
          </button>
          {luts.map((l) => (
            <LutTile key={l.path} entry={l} source={source} selected={media?.adjust?.lut?.path === l.path} onPick={() => apply(l)} onRemove={() => remove(l.path)} />
          ))}
        </div>
        <div className="empty-hint filter-hint">{luts.length ? 'Click a LUT to apply it to the selected clip. ' : ''}CUBE and 3DL files; you can also drop them here.</div>
      </div>
    </div>
  )
}

