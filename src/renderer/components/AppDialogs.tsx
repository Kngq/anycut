import { useEffect, type ReactNode } from 'react'
import { create } from 'zustand'
import { useLayoutStore } from '../state/layoutStore'
import { keys } from './ClipContextMenu'
import StorageSection from './StorageSection'
import './appDialogs.css'

/** The windows opened from the menu bar: anycut > Settings and Help > Shortcuts. */
export const useAppDialog = create<{ open: 'settings' | 'shortcuts' | null }>(() => ({ open: null }))

const close = () => useAppDialog.setState({ open: null })

const SHORTCUTS: { title: string; rows: [label: string, keys: string][] }[] = [
  {
    title: 'Project',
    rows: [
      ['New project', '⌘N'],
      ['Open', '⌘O'],
      ['Save', '⌘S'],
      ['Save as', '⇧⌘S'],
      ['Import media', '⌘I'],
      ['Export', '⌘E'],
      ['Settings', '⌘,']
    ]
  },
  {
    title: 'Playback',
    rows: [
      ['Play or pause', 'Space'],
      ['One frame back or forward', '← →'],
      ['One second back or forward', '⇧← ⇧→']
    ]
  },
  {
    title: 'Editing',
    rows: [
      ['Undo', '⌘Z'],
      ['Redo', '⇧⌘Z'],
      ['Split at the playhead', '⌘B'],
      ['Trim start to the playhead', 'Q'],
      ['Trim end to the playhead', 'W'],
      ['Copy', '⌘C'],
      ['Cut', '⌘X'],
      ['Paste', '⌘V'],
      ['Delete', '⌫'],
      ['Select all', '⌘A'],
      ['Copy attributes', '⌥⌘C'],
      ['Paste attributes', '⌥⌘V'],
      ['Mirror', '⌘M'],
      ['Rotate 90°', '⇧⌘F'],
      ['Freeze frame', '⇧F'],
      ['Turn clip off or on', 'V'],
      ['Group', '⌘G'],
      ['Ungroup', '⇧⌘G'],
      ['Create compound clip', '⌥G']
    ]
  },
  {
    title: 'Timeline',
    rows: [
      ['Add or remove a keyframe', 'K'],
      ['Add or remove a marker', 'M'],
      ['Main track magnet', 'P'],
      ['Auto snapping', 'N'],
      ['Linkage', '⌘L'],
      ['Zoom to fit', '⇧Z']
    ]
  }
]

function Shell({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div className="modal app-dialog" role="dialog" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">{title}</div>
        <div className="app-dialog-body">{children}</div>
        <div className="modal-actions">
          <span className="tl-spacer" />
          <button className="btn-primary" autoFocus onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

function Settings() {
  const useProxies = useLayoutStore((s) => s.useProxies)
  const setUseProxies = useLayoutStore((s) => s.setUseProxies)
  return (
    <Shell title="Settings">
      <h3>Preview</h3>
      <label>
        <input type="checkbox" checked={useProxies} onChange={(e) => setUseProxies(e.target.checked)} /> Use preview proxies
      </label>
      <div className="empty-hint" style={{ padding: '4px 0 0' }}>
        Makes a lighter copy of imported videos the preview can't play, such as ProRes. Exports always use the original.
      </div>
      <h3>Storage</h3>
      <StorageSection />
    </Shell>
  )
}

function Shortcuts() {
  return (
    <Shell title="Shortcuts">
      {SHORTCUTS.map((group) => (
        <section key={group.title}>
          <h3>{group.title}</h3>
          {group.rows.map(([label, k]) => (
            <div key={label} className="shortcut-row">
              <span>{label}</span>
              <span className="shortcut-keys">{k.split(' ').map(keys).join('  ')}</span>
            </div>
          ))}
        </section>
      ))}
    </Shell>
  )
}

export default function AppDialogs() {
  const open = useAppDialog((s) => s.open)
  if (open === 'settings') return <Settings />
  return open === 'shortcuts' ? <Shortcuts /> : null
}
