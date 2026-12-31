import { defaultMask, MASK_SHAPES, MAX_MASK_SIZE, maskHasHeight, maskHasWidth, maskPolygon, MIN_MASK_SIZE } from '@shared/mask'
import { isFullCrop, type ClipMask, type MaskShape, type MediaAsset, type MediaClip } from '@shared/types'
import LookSlider, { percentBox } from './LookSlider'
import { useProjectStore } from '../state/projectStore'
import { useMaskUi } from '../state/layerUiStore'
import '../layers.css'

function ShapeIcon({ shape }: { shape: MaskShape | null }) {
  const poly = shape && maskPolygon(shape)
  return (
    <svg width="30" height="30" viewBox="-15 -15 30 30" aria-hidden="true">
      {!shape && (
        <g fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle r="9" />
          <path d="M-6.4 6.4L6.4-6.4" />
        </g>
      )}
      {shape === 'line' && <path d="M-12-11h24V0h-24z" fill="currentColor" />}
      {shape === 'mirror' && <path d="M-12-5h24V5h-24z" fill="currentColor" />}
      {shape === 'circle' && <circle r="10" fill="currentColor" />}
      {shape === 'rectangle' && <rect x="-12" y="-8" width="24" height="16" rx="2" fill="currentColor" />}
      {poly && <polygon points={Array.from(poly, (v) => (v * 11).toFixed(2)).join(' ')} fill="currentColor" />}
    </svg>
  )
}

/** A new mask for the clip, proportioned to its (cropped) frame. */
export function freshMask(shape: MaskShape, clip: MediaClip, asset?: MediaAsset): ClipMask {
  const crop = clip.crop && !isFullCrop(clip.crop) ? clip.crop : { w: 1, h: 1 }
  return defaultMask(shape, (asset?.width || 1920) * crop.w, (asset?.height || 1080) * crop.h)
}

/** Inspector → Mask → Shape: shows only part of the clip through a shape. */
export default function MaskSection({ clip, asset }: { clip: MediaClip; asset?: MediaAsset }) {
  const setClipLook = useProjectStore((s) => s.setClipLook)
  const { handles, setHandles } = useMaskUi()
  const mask = clip.mask
  const set = (patch: Partial<ClipMask>, record = true) => setClipLook(clip.id, { mask: { ...mask!, ...patch } }, record)
  const choose = (shape: MaskShape | null) => {
    if (shape === (mask?.shape ?? null)) return
    if (!shape) return setClipLook(clip.id, { mask: undefined })
    const fresh = freshMask(shape, clip, asset)
    // Changing shape keeps where the mask is and how it looks.
    setHandles(true)
    setClipLook(clip.id, { mask: mask ? { ...fresh, x: mask.x, y: mask.y, rotation: mask.rotation, feather: mask.feather, invert: mask.invert } : fresh })
  }
  const size = { min: MIN_MASK_SIZE, max: MAX_MASK_SIZE, step: 0.01, valueBox: percentBox }
  return (
    <>
      <div className="mask-shapes" role="group" aria-label="Mask shape">
        {[{ id: null, label: 'None' }, ...MASK_SHAPES].map((s) => (
          <button key={s.label} className={`mask-tile ${(mask?.shape ?? null) === s.id ? 'selected' : ''}`} aria-pressed={(mask?.shape ?? null) === s.id} title={s.label} onClick={() => choose(s.id)}>
            <span className="mask-tile-icon">
              <ShapeIcon shape={s.id} />
            </span>
            {s.label}
          </button>
        ))}
      </div>
      {mask && (
        <>
          <LookSlider label="Position X" title="Across the clip" min={-0.5} max={1.5} step={0.01} value={mask.x} onChange={(v, rec) => set({ x: v }, rec)} valueBox={percentBox} />
          <LookSlider label="Position Y" title="Down the clip" min={-0.5} max={1.5} step={0.01} value={mask.y} onChange={(v, rec) => set({ y: v }, rec)} valueBox={percentBox} />
          {maskHasWidth(mask.shape) && <LookSlider label="Width" title="Of the clip's width" {...size} value={mask.w} onChange={(v, rec) => set({ w: v }, rec)} />}
          {maskHasHeight(mask.shape) && <LookSlider label="Height" title="Of the clip's height" {...size} value={mask.h} onChange={(v, rec) => set({ h: v }, rec)} />}
          <LookSlider label="Rotate" min={-180} max={180} step={1} value={mask.rotation} onChange={(v, rec) => set({ rotation: Math.round(v) }, rec)} valueBox={{ format: (v) => String(Math.round(v)), unit: '°' }} />
          <LookSlider label="Feather" title="Softness of the edge" min={0} max={1} step={0.01} value={mask.feather} onChange={(v, rec) => set({ feather: v }, rec)} valueBox={percentBox} />
          {mask.shape === 'rectangle' && <LookSlider label="Round corners" min={0} max={1} step={0.01} value={mask.radius ?? 0} onChange={(v, rec) => set({ radius: v }, rec)} valueBox={percentBox} />}
          <div className="field-row prop-row">
            <label>Invert</label>
            <div>
              <button className={`toggle-switch ${mask.invert ? 'on' : ''}`} role="switch" aria-checked={!!mask.invert} title="Hide the inside of the shape instead" onClick={() => set({ invert: mask.invert ? undefined : true })}>
                <span className="toggle-knob" />
              </button>
            </div>
          </div>
          <div className="field-row prop-row">
            <label>Handles</label>
            <div>
              <button className={`toggle-switch ${handles ? 'on' : ''}`} role="switch" aria-checked={handles} title="Show the mask's handles on the preview" onClick={() => setHandles(!handles)}>
                <span className="toggle-knob" />
              </button>
            </div>
          </div>
        </>
      )}
    </>
  )
}
