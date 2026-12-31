import { useProjectStore } from '../state/projectStore'
import { cancelRunningExport, useExportStatus } from '../export/runExport'
import { isMac } from './ClipContextMenu'
import { useExportDialog } from './ExportDialog'
import './titleBar.css'

/** The window's own title bar: the project's name, and Export at the right. On macOS the window
 *  has no other one (`titleBarStyle` in electron/main), so this drags the window and leaves room for
 *  the red, yellow and green buttons. Everything else is in the menu bar. */
export default function TitleBar() {
  const name = useProjectStore((s) => s.project.name)
  const dirty = useProjectStore((s) => s.dirty)
  const { running, progress, label, cancelling } = useExportStatus()

  return (
    <div className={`title-bar ${isMac ? 'mac' : ''}`}>
      <span className="title-bar-status">{dirty ? 'Unsaved changes' : ''}</span>
      <span className="title-bar-name">{name}</span>
      <div className="title-bar-actions">
        {running && progress && (
          <>
            <span className="title-bar-status">
              {label && label !== 'Export' ? `${label}: ` : ''}
              {progress.message}
            </span>
            <div className="progress-bar">
              <div className="progress-bar-fill" style={{ width: `${Math.round(progress.ratio * 100)}%` }} />
            </div>
            <button onClick={cancelRunningExport} disabled={cancelling} title="Stop and delete the unfinished file">
              {cancelling ? 'Canceling…' : 'Cancel'}
            </button>
          </>
        )}
        <button className="btn-primary title-bar-export" onClick={() => useExportDialog.getState().show()} disabled={running} title="Choose a format and export the project">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 9.5V1.8M5.2 4.4 8 1.6l2.8 2.8M4.5 7H2.8v7.2h10.4V7h-1.7" />
          </svg>
          Export
        </button>
      </div>
    </div>
  )
}

/** Home has no bar, only the strip the window is dragged by. */
export const HomeDragStrip = () => (isMac ? <div className="home-drag" /> : null)
