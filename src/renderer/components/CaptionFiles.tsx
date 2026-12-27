import { exportSubtitles, pickAndImportSubtitles } from '../subtitleIO'
import './CaptionFiles.css'

/** Captions tab: import and export of caption files. */
export default function CaptionFiles({ templateId, disabled }: { templateId: string; disabled: boolean }) {
  return (
    <>
      <h3 className="captions-section">Caption files</h3>
      <div className="caption-files">
        <button disabled={disabled} onClick={() => void pickAndImportSubtitles(templateId)} title="Add captions from an .srt or .vtt file. Replaces the current captions and keeps their style.">
          Import file…
        </button>
        <button disabled={disabled} onClick={() => void exportSubtitles('srt')} title="Save the captions with their times, for YouTube and other players">
          Export SRT…
        </button>
        <button disabled={disabled} onClick={() => void exportSubtitles('txt')} title="Save only the words, one caption per line">
          Export text…
        </button>
      </div>
    </>
  )
}
