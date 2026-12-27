import { splitAt } from '@shared/splitScreen'
import type { SplitPane } from '@shared/types'
import { useProjectStore } from '../state/projectStore'
import { useSubject } from '../state/subjectStore'
import './splitScreen.css'

/** The divider snaps to the middle within this many screen px. */
const SNAP_PX = 6

const noFocus = (e: React.MouseEvent) => e.preventDefault() // keep Space for play/pause, not the button

export const IconSplitScreen = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="6" y="3" width="12" height="18" rx="1.5" />
    <path d="M3.5 12h17" />
  </svg>
)

/** Swap, layout and remove: the same three buttons on the preview's divider and in the Inspector. */
function SplitButtons({ split, className, labels }: { split: SplitPane; className: string; labels?: boolean }) {
  const editSplitScreen = useProjectStore((s) => s.editSplitScreen)
  const rows = split.layout === 'rows'
  const button = (label: string, path: React.ReactNode, onClick: () => void) => (
    <button className={className} title={label} aria-label={label} onMouseDown={noFocus} onClick={onClick}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {path}
      </svg>
      {labels && label}
    </button>
  )
  return (
    <>
      {button('Swap sides', rows ? <path d="M5 13V3M2.5 5.5L5 3l2.5 2.5M11 3v10M8.5 10.5L11 13l2.5-2.5" /> : <path d="M13 5H3M5.5 2.5L3 5l2.5 2.5M3 11h10M10.5 8.5L13 11l-2.5 2.5" />, () => editSplitScreen(split.id, { swap: true }))}
      {button(
        rows ? 'Put side by side' : 'Put above each other',
        <>
          <rect x="2" y="2" width="12" height="12" rx="1.5" />
          <path d={rows ? 'M8 2v12' : 'M2 8h12'} />
        </>,
        () => editSplitScreen(split.id, { layout: rows ? 'columns' : 'rows' })
      )}
      {button('Remove split screen', <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />, () => editSplitScreen(split.id, { remove: true }))}
    </>
  )
}

/** On the preview: the line between the two sides. Drag it to resize them; double-click evens them out. */
export function SplitDivider() {
  const split = useProjectStore((s) => (s.isPlaying || s.previewAssetId ? null : splitAt(s.project, s.playhead)))
  const editSplitScreen = useProjectStore((s) => s.editSplitScreen)
  const picking = useSubject((s) => s.phase === 'picking') // clicks there choose a subject
  if (!split || picking) return null
  const rows = split.layout === 'rows'

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    e.stopPropagation() // not a press on the clip underneath
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return
    e.preventDefault()
    const area = e.currentTarget.parentElement!.getBoundingClientRect()
    const before = useProjectStore.getState().project
    const size = rows ? area.height : area.width
    const grab = split!.ratio - (rows ? e.clientY : e.clientX) / size
    const onMove = (ev: PointerEvent) => {
      const ratio = (rows ? ev.clientY : ev.clientX) / size + grab
      editSplitScreen(split!.id, { ratio: Math.abs(ratio - 0.5) * size < SNAP_PX ? 0.5 : ratio }, { live: true })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      useProjectStore.getState().recordUndoPoint(before)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <div
      className={`split-divider ${split.layout}`}
      style={rows ? { top: `${split.ratio * 100}%` } : { left: `${split.ratio * 100}%` }}
      title="Drag to resize. Double-click for equal halves."
      onPointerDown={onPointerDown}
      onDoubleClick={(e) => !(e.target as HTMLElement).closest('button') && split.ratio !== 0.5 && editSplitScreen(split.id, { ratio: 0.5 })}
    >
      <div className="split-grip" />
      <div className="split-buttons">
        <SplitButtons split={split} className="split-btn" />
      </div>
    </div>
  )
}

/** The Inspector's part for a clip on a split screen; the placing itself happens on the preview. */
export function SplitFields({ split }: { split: SplitPane }) {
  return (
    <>
      <div className="empty-hint" style={{ padding: '0 0 8px' }}>
        On the preview, drag the divider to resize the sides. Drag a picture to move it inside its side, or drag its corner to zoom.
      </div>
      <div className="split-fields">
        <SplitButtons split={split} className="insp-crop-btn" labels />
      </div>
    </>
  )
}
