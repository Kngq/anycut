import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { formatMMSS, projectDuration, type ExportSettings, type Project } from '@shared/types'
import { buildFfmpegPlan } from '@shared/ffmpegGraph'
import {
  cleanFileName,
  CUSTOM_BITRATE,
  estimateExportBytes,
  EXPORT_FORMATS,
  EXPORT_FRAME_RATES,
  EXPORT_RESOLUTIONS,
  exportFps,
  exportSize,
  formatFileSize,
  isAudioOnly,
  normalizeExportSettings,
  NO_SOUND_MESSAGE
} from '@shared/exportSettings'
import { cancelRunningExport, runExport, useExportStatus } from '../export/runExport'
import { useProjectStore } from '../state/projectStore'
import { pushMediaError, useToastStore } from '../state/toastStore'
import './exportDialog.css'

export const useExportDialog = create<{ open: boolean; show: () => void; hide: () => void }>((set) => ({
  open: false,
  show: () => {
    useProjectStore.getState().setIsPlaying(false)
    set({ open: true })
  },
  hide: () => set({ open: false })
}))

/** The last folder exported to, on this computer (not part of the project). */
const FOLDER_KEY = 'anycut.exportFolder'
const savedFolder = () => {
  try {
    return localStorage.getItem(FOLDER_KEY) ?? ''
  } catch {
    return ''
  }
}

const QUALITIES: { id: ExportSettings['quality']; label: string; hint: string }[] = [
  { id: 'lower', label: 'Lower', hint: 'Smaller file, softer detail' },
  { id: 'recommended', label: 'Recommended', hint: 'Good quality at a sensible size' },
  { id: 'higher', label: 'Higher', hint: 'Best quality, about twice the size' },
  { id: 'custom', label: 'Custom', hint: 'Set the bitrate yourself' }
]

function hasSound(project: Project): boolean {
  try {
    return buildFfmpegPlan(project).audioOutLabel !== null
  } catch {
    return true // the export itself reports what's wrong
  }
}

/** Renders with the chosen settings and says where the file went. Resolves with an error to show. */
async function exportTo(path: string, settings: ExportSettings): Promise<string | null> {
  const result = await runExport(useProjectStore.getState().project, path, 'Export', undefined, settings)
  const toast = useToastStore.getState().push
  if (result.cancelled) {
    toast('info', 'Export canceled.')
    return null
  }
  if (!result.ok) return result.error ?? 'unknown error'
  const saved = result.outputPath ?? path
  const name = saved.split(/[\\/]/).pop() ?? saved
  const where = navigator.platform.toLowerCase().includes('mac') ? 'Show in Finder' : 'Show in folder'
  toast('success', `${isAudioOnly(settings) ? 'Sound' : 'Video'} exported: "${name}" was saved.`, 12000, { label: where, run: () => void window.api.showInFolder(saved) })
  return null
}

export default function ExportDialog() {
  const open = useExportDialog((s) => s.open)
  return open ? <Dialog /> : null
}

function Dialog() {
  const hide = useExportDialog((s) => s.hide)
  const project = useProjectStore((s) => s.project)
  const setExportSettings = useProjectStore((s) => s.setExportSettings)
  const { running, progress, cancelling } = useExportStatus()
  const settings = useMemo(() => normalizeExportSettings(project.exportSettings), [project.exportSettings])
  const [name, setName] = useState(project.name)
  const [folder, setFolder] = useState(savedFolder)
  const [bitrate, setBitrate] = useState(String(settings.bitrateMbps ?? CUSTOM_BITRATE.default))
  const [replace, setReplace] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!folder) void window.api.exportDefaultFolder().then((f) => setFolder((cur) => cur || f))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && hide()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hide])

  const audio = isAudioOnly(settings)
  const silent = useMemo(() => audio && !hasSound(project), [audio, project])
  const duration = projectDuration(project)
  const size = exportSize(project.canvas, settings)
  const problem = duration <= 0 ? 'The timeline is empty. Add a clip first.' : silent ? NO_SOUND_MESSAGE : null

  function change(patch: Partial<ExportSettings>) {
    setError(null)
    setReplace(null)
    setExportSettings(normalizeExportSettings({ ...settings, ...patch }))
  }
  function commitBitrate() {
    const v = Number(bitrate.replace(',', '.'))
    const next = Number.isFinite(v) && v > 0 ? normalizeExportSettings({ ...settings, bitrateMbps: v }).bitrateMbps! : settings.bitrateMbps ?? CUSTOM_BITRATE.default
    setBitrate(String(next))
    if (next !== settings.bitrateMbps) change({ bitrateMbps: next })
    return next
  }
  async function chooseFolder() {
    const f = await window.api.chooseExportFolder(folder)
    if (!f) return
    setFolder(f)
    setReplace(null)
    try {
      localStorage.setItem(FOLDER_KEY, f)
    } catch {
      // Preference only.
    }
  }
  async function start() {
    const final = settings.quality === 'custom' && !audio ? { ...settings, bitrateMbps: commitBitrate() } : settings
    setError(null)
    const target = await window.api.exportTarget(folder, name, final.format)
    if (target.exists && replace !== target.path) {
      setReplace(target.path)
      return
    }
    setReplace(null)
    const err = await exportTo(target.path, final)
    if (!err) hide()
    else if (useExportDialog.getState().open) setError(err)
    else pushMediaError(`Export failed: ${err}`, 12000)
  }

  const pct = Math.round((progress?.ratio ?? 0) * 100)
  return (
    <div className="modal-backdrop">
      <div className="modal export-dialog" role="dialog" aria-modal="true" aria-label="Export">
        <div className="modal-title">Export</div>
        {running ? (
          <>
            <div className="export-progress-text">
              <span>{cancelling ? 'Canceling…' : (progress?.message ?? 'Starting…')}</span>
            </div>
            <div className="progress-bar export-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className="progress-bar-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="modal-actions">
              <button onClick={hide} title="Close this window. The export carries on and its progress shows at the top of the window.">
                Keep editing
              </button>
              <span className="spacer" />
              <button onClick={cancelRunningExport} disabled={cancelling} title="Stop and delete the unfinished file">
                Cancel export
              </button>
            </div>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (!problem && folder) void start()
            }}
          >
            <Row label="Name">
              <input
                type="text"
                value={name}
                autoFocus
                aria-label="File name"
                onFocus={(e) => e.target.select()}
                onChange={(e) => {
                  setName(e.target.value)
                  setReplace(null)
                }}
                onBlur={() => setName(cleanFileName(name))}
              />
              <span className="export-ext">.{settings.format}</span>
            </Row>
            <Row label="Save to">
              <span className="export-folder" title={folder}>
                {folder}
              </span>
              <button type="button" onClick={() => void chooseFolder()}>
                Change…
              </button>
            </Row>
            <Row label="Format">
              <select value={settings.format} aria-label="Format" onChange={(e) => change({ format: e.target.value as ExportSettings['format'] })}>
                {EXPORT_FORMATS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
            </Row>
            {!audio && (
              <>
                <Row label="Resolution">
                  <select
                    value={settings.resolution ?? ''}
                    aria-label="Resolution"
                    onChange={(e) => change({ resolution: e.target.value ? (Number(e.target.value) as ExportSettings['resolution']) : undefined })}
                  >
                    <option value="">
                      Same as project ({project.canvas.width}×{project.canvas.height})
                    </option>
                    {EXPORT_RESOLUTIONS.map((r) => {
                      const s = exportSize(project.canvas, { ...settings, resolution: r.value })
                      return (
                        <option key={r.value} value={r.value}>
                          {r.label} ({s.width}×{s.height})
                        </option>
                      )
                    })}
                  </select>
                </Row>
                <Row label="Frame rate">
                  <select
                    value={settings.fps ?? ''}
                    aria-label="Frame rate"
                    onChange={(e) => change({ fps: e.target.value ? (Number(e.target.value) as ExportSettings['fps']) : undefined })}
                  >
                    <option value="">Same as project ({project.canvas.fps} fps)</option>
                    {EXPORT_FRAME_RATES.map((f) => (
                      <option key={f} value={f}>
                        {f} fps
                      </option>
                    ))}
                  </select>
                </Row>
                <Row label="Codec">
                  <select value={settings.codec} aria-label="Codec" onChange={(e) => change({ codec: e.target.value as ExportSettings['codec'] })}>
                    <option value="h264">H.264 (plays everywhere)</option>
                    <option value="hevc">HEVC (smaller files, slower to export)</option>
                  </select>
                </Row>
                <Row label="Quality">
                  <div className="seg-control" role="radiogroup" aria-label="Quality">
                    {QUALITIES.map((q) => (
                      <button
                        key={q.id}
                        type="button"
                        role="radio"
                        aria-checked={settings.quality === q.id}
                        className={settings.quality === q.id ? 'active' : ''}
                        title={q.hint}
                        onClick={() => change({ quality: q.id })}
                      >
                        {q.label}
                      </button>
                    ))}
                  </div>
                </Row>
                {settings.quality === 'custom' && (
                  <Row label="Bitrate">
                    <input type="text" inputMode="decimal" className="export-bitrate" value={bitrate} aria-label="Bitrate in megabits per second" onChange={(e) => setBitrate(e.target.value)} onBlur={commitBitrate} />
                    <span className="export-ext">Mbit/s</span>
                  </Row>
                )}
              </>
            )}
            <div className="export-summary">
              <span>Length {formatMMSS(duration)}</span>
              {!audio && (
                <span>
                  {size.width}×{size.height}, {exportFps(project.canvas, settings)} fps
                </span>
              )}
              <span title="A rough guess: the real size depends on the footage">About {formatFileSize(estimateExportBytes(project.canvas, settings, duration))}</span>
            </div>
            {problem && <div className="export-note">{problem}</div>}
            {replace && <div className="export-note">A file with this name is already in that folder. Press Replace to overwrite it, or change the name.</div>}
            {error && <div className="export-note export-error">Export failed: {error}</div>}
            <div className="modal-actions">
              <span className="spacer" />
              <button type="button" onClick={hide}>
                Close
              </button>
              <button type="submit" className="btn-primary" disabled={!!problem || !folder}>
                {replace ? 'Replace' : 'Export'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="export-row">
      <span className="export-label">{label}</span>
      <div className="export-field">{children}</div>
    </div>
  )
}
