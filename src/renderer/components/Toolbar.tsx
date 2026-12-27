import { firstTrackFor } from '@shared/mediaDrop'
import { useProjectStore } from '../state/projectStore'
import { loadOpenedProject, saveProject } from '../projectIO'
import { ASPECT_PRESETS, aspectPresetFor } from '@shared/types'
import { cancelRunningExport, useExportStatus } from '../export/runExport'
import { useExportDialog } from './ExportDialog'
import logoUrl from '../assets/logo.png'

export default function Toolbar({ onGoHome }: { onGoHome: () => void }) {
  const project = useProjectStore((s) => s.project)
  const dirty = useProjectStore((s) => s.dirty)
  const addTextClipToTrack = useProjectStore((s) => s.addTextClipToTrack)
  const setCanvasSize = useProjectStore((s) => s.setCanvasSize)
  const playhead = useProjectStore((s) => s.playhead)
  const newProject = useProjectStore((s) => s.newProject)

  const exporting = useExportStatus((s) => s.running)
  const exportState = useExportStatus((s) => s.progress)
  const exportLabel = useExportStatus((s) => s.label)
  const cancelling = useExportStatus((s) => s.cancelling)

  async function handleNew() {
    if (dirty && !confirm('Discard unsaved changes and start a new project?')) return
    newProject()
    void window.api.lockProject(null)
  }

  function handleGoHome() {
    if (dirty && !confirm('Discard unsaved changes and go back to Home?')) return
    onGoHome()
  }

  async function handleOpen() {
    const result = await window.api.openProjectDialog()
    if (!result) return
    loadOpenedProject(result)
  }

  async function handleSave() {
    await saveProject(false)
  }

  async function handleSaveAs() {
    await saveProject(true)
  }

  function addText() {
    const textTrack = firstTrackFor(project, 'text')
    if (textTrack) addTextClipToTrack(textTrack.id, playhead)
  }

  return (
    <div className="toolbar">
      <button onClick={handleGoHome}>Home</button>
      <span className="title">
        <img className="title-logo" src={logoUrl} alt="anycut" width={18} height={18} />
        {project.name}
        {dirty ? ' *' : ''}
      </span>
      <button onClick={handleNew}>New</button>
      <button onClick={handleOpen}>Open</button>
      <button onClick={handleSave}>Save</button>
      <button onClick={handleSaveAs}>Save As</button>
      <button onClick={addText}>+ Text</button>
      <span style={{ width: 1, background: 'var(--border)', height: 20, margin: '0 4px' }} />
      <label style={{ color: 'var(--text-dim)', fontSize: 12 }}>Aspect</label>
      <select
        value={aspectPresetFor(project.canvas.width, project.canvas.height)?.id ?? 'custom'}
        title="Output aspect ratio / resolution"
        onChange={(e) => {
          const preset = ASPECT_PRESETS.find((p) => p.id === e.target.value)
          if (preset) setCanvasSize(preset.width, preset.height)
        }}
      >
        {!aspectPresetFor(project.canvas.width, project.canvas.height) && (
          <option value="custom">
            Custom ({project.canvas.width}×{project.canvas.height})
          </option>
        )}
        {ASPECT_PRESETS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <span className="spacer" />
      {exporting && exportState && (
        <>
          <span>{exportLabel && exportLabel !== 'Export' ? `${exportLabel}: ` : ''}{exportState.message}</span>
          <div className="progress-bar">
            <div className="progress-bar-fill" style={{ width: `${Math.round(exportState.ratio * 100)}%` }} />
          </div>
          <button onClick={cancelRunningExport} disabled={cancelling} title="Stop and delete the unfinished file">
            {cancelling ? 'Canceling…' : 'Cancel'}
          </button>
        </>
      )}
      <button className="btn-primary" onClick={() => useExportDialog.getState().show()} disabled={exporting} title="Choose a format and export the project">
        Export
      </button>
    </div>
  )
}
