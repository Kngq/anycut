import type { MenuCommand, MenuState, TextEdit } from './appMenu'
import type { CaptionWord, ExportSettings, MediaAsset, MotionBlurSettings, Project, StabilizeLevel, SubjectCutout, ThumbnailCover, Waveform } from './types'
import type { CaptionSource } from './captions'
import type { CaptionModelId } from './captionModels'
import type { SubtitleFormat } from './subtitles'
import type { NormBox, TrackDirection, TrackSample } from './tracking'
import type { CleanupSettings } from './audioCleanup'
import type { SubjectClick } from './subject'

export interface TrackRequest {
  path: string
  /** The clip's source range (seconds), and the reference frame's source time inside it. */
  rangeStart: number
  rangeEnd: number
  refSource: number
  box: NormBox
  direction: TrackDirection
}

export interface TrackResult {
  ok: boolean
  samples?: TrackSample[]
  frameW?: number
  frameH?: number
  /** Source time where the target was lost, per direction (null = followed to the end). */
  lostForward?: number | null
  lostBackward?: number | null
  error?: string
  cancelled?: boolean
}
export type { ThumbnailCover, Waveform } from './types'

export interface ProbeResult {
  kind: MediaAsset['kind']
  duration: number
  width?: number
  height?: number
  hasAudio: boolean
  videoCodec?: string
  audioCodec?: string
  /** Video colour tags (ffprobe names); absent fields were untagged. */
  color?: { primaries?: string; transfer?: string; matrix?: string; range?: string }
}

export interface ExportProgress {
  ratio: number // 0-1
  message: string
}

export interface ExportResult {
  ok: boolean
  outputPath?: string
  error?: string
  cancelled?: boolean
}

export interface ExportTarget {
  path: string
  exists: boolean
}

/** What this machine's ffmpeg can stabilize with ('deshake' is a simpler fallback; null = nothing). */
export type StabilizeEngine = 'vidstab' | 'deshake' | null

/** A project read from disk. `recoveredFromBackup` = the main file was unreadable and the `.bak`
 *  from the previous save was used. `lockedBy` = PID of another anycut process that has it open. */
export interface OpenedProject {
  path: string
  project: Project
  recoveredFromBackup?: boolean
  lockedBy?: number
}

export type CacheKind = 'mediainfo' | 'thumbnails' | 'waveforms' | 'proxies' | 'remux' | 'mattes' | 'motionblur' | 'audio' | 'stabilized'

export interface CacheUsage {
  root: string
  kinds: Record<CacheKind, { files: number; bytes: number }>
  totalBytes: number
}

/** Local auto-captions: which speech models are already on disk (else the first run fetches it). */
export interface CaptionStatus {
  downloaded: Record<CaptionModelId, boolean>
}

/** Progress of a caption run, per clip. `ratio` is within the current phase. */
export interface CaptionProgress {
  phase: 'extract' | 'download' | 'transcribe'
  ratio: number
  clipIndex: number
  clipCount: number
}

/** Words per clip, in SOURCE seconds. */
export interface CaptionResult {
  ok: boolean
  /** `detectedLanguage`: the Whisper code used when the language was 'auto' (`certain` = the model
   *  was sure of it). Absent when a language was chosen or the clip is silent. */
  results?: { clipId: string; words: CaptionWord[]; detectedLanguage?: { code: string; certain: boolean } }[]
  error?: string
  cancelled?: boolean
}

/** Matting models for background removal: 'person' (MODNet) or 'general' (ISNet). */
export type MattingModelId = 'person' | 'general'

export interface MattingModelInfo {
  id: MattingModelId
  label: string
  description: string
  sizeMB: number
  downloaded: boolean
}

/** Image files made for the Popshots transition; the shape is in both the brightness and the alpha. */
export interface PopCutout {
  still: string
  shape: string | null
}

/** Whether local background removal can run (ONNX runtime + which matting models are downloaded). */
export interface BackgroundStatus {
  runtimeAvailable: boolean
  models: MattingModelInfo[]
  installHint?: string
}

/** Whether subjects can be picked by clicking (macOS 15+), and whether its model is downloaded. */
export interface SubjectStatus {
  supported: boolean
  /** Why not, when unsupported. */
  reason?: string
  downloaded: boolean
  sizeMB: number
}

/** One source frame and what the clicks select on it. */
export interface SubjectPick {
  ok: boolean
  error?: string
  width?: number
  height?: number
  /** The frame, RGBA; only sent when it was just opened. */
  frame?: Uint8Array
  /** One byte per pixel, 255 = selected. */
  mask?: Uint8Array
}

export interface BackgroundResult {
  ok: boolean
  outputPath?: string
  /** Browser-playable (VP9+alpha WebM) copy for the preview. */
  previewPath?: string
  error?: string
}

export interface MotionBlurResult {
  ok: boolean
  outputPath?: string
  /** Browser-playable copy (VP9+alpha WebM) when the bake has alpha (ProRes 4444 output). */
  previewPath?: string
  hasAlpha?: boolean
  error?: string
  cancelled?: boolean
}

export interface AudioCleanupResult {
  ok: boolean
  outputPath?: string
  error?: string
  cancelled?: boolean
}

export interface BeatsResult {
  ok: boolean
  /** Source seconds, ascending; empty when there is no steady beat. */
  beats?: number[]
  bpm?: number
  error?: string
}

export interface VoiceoverResult {
  ok: boolean
  outputPath?: string
  error?: string
}

export interface AnycutApi {
  openMediaDialog(): Promise<string[]>
  /** Adjust → LUT import: picks .cube / .3dl files. */
  openLutDialog(): Promise<string[]>
  probeMedia(path: string): Promise<ProbeResult | null>
  /** Chromium can't decode some codecs browsers never had to support (ProRes, DNxHD, etc.) even
   *  though ffmpeg (which export uses directly) decodes them natively — so preview needs an
   *  H.264 proxy for those. Returns the proxy path to use for preview, or null if the source is
   *  already browser-playable and no proxy is needed. Export always uses the original asset
   *  path regardless; this only affects what <video>/<audio> elements load. */
  ensurePreviewProxy(path: string, videoCodec?: string, audioCodec?: string): Promise<string | null>
  /** A single cover image for a timeline clip — the first frame of a video (extracted locally
   *  with the bundled ffmpeg), or the image file itself for image assets. Null for audio-only
   *  sources or on failure. Cached on disk per source. Fully offline — no network. */
  generateThumbnails(path: string, duration?: number): Promise<ThumbnailCover | null>
  /** Normalized audio peak magnitudes for a timeline waveform. Null for silent/failed sources.
   *  Cached on disk per source. */
  generateWaveform(path: string): Promise<Waveform | null>
  saveProjectDialog(defaultName: string): Promise<string | null>
  openProjectDialog(): Promise<OpenedProject | null>
  openProjectAtPath(path: string): Promise<OpenedProject | null>
  writeProject(path: string, project: Project): Promise<boolean>
  /** Moves the advisory project lock to `path` (null releases it). Returns another live PID if
   *  that project is already open in a different anycut process. */
  lockProject(path: string | null): Promise<number | undefined>
  /** Subset of `paths` that don't exist on disk (offline media). */
  findMissingMedia(paths: string[]): Promise<string[]>
  /** Lets the user locate one missing file; also auto-finds siblings in the picked folder.
   *  Returns oldPath → newPath, or null if cancelled. */
  locateMedia(missingPath: string, otherMissing: string[]): Promise<Record<string, string> | null>
  /** Size of each derived-media cache (proxies, filmstrips, waveforms, probe results, remuxes). */
  cacheUsage(): Promise<CacheUsage>
  /** Deletes cache entries unused for `maxAgeDays` (0 = clear all), protecting media referenced by
   *  `recentProjectPaths` and the currently open project's `openAssetPaths`. */
  cleanCache(maxAgeDays: number, recentProjectPaths: string[], openAssetPaths: string[]): Promise<{ removedFiles: number; freedBytes: number }>
  revealCache(): Promise<boolean>
  exportDialog(defaultName: string): Promise<string | null>
  /** `overlayId`: a baked text overlay (overlayBegin/Frame) to composite instead of drawtext. */
  /** `range` exports only [start, end) of the timeline. */
  /** `settings`: the export dialog's choices; absent = MP4, H.264, project size and rate. */
  exportProject(project: Project, outputPath: string, overlayId?: string, range?: { start: number; end: number }, settings?: ExportSettings): Promise<ExportResult>
  /** Stops the running export; its result has `cancelled` and the partial file is deleted. */
  cancelExport(): Promise<void>
  /** The system's Videos folder, the export dialog's starting folder. */
  exportDefaultFolder(): Promise<string>
  chooseExportFolder(current: string): Promise<string | null>
  /** The full path for a typed file name, and whether a file is already there. */
  exportTarget(folder: string, name: string, ext: string): Promise<ExportTarget>
  showInFolder(path: string): Promise<void>
  compoundPath(): Promise<string>
  /** Saves a rendered text compound clip (PNG bytes) beside the compound clips; returns its path. */
  saveCompoundImage(data: Uint8Array): Promise<string>
  extractAudio(path: string): Promise<{ ok: boolean; outputPath?: string; error?: string }>
  /** Text overlay bake: the renderer draws text frames with the preview's renderer for export. */
  overlayBegin(): Promise<string>
  overlayBlank(id: string, data: Uint8Array): Promise<void>
  /** PNG bytes, 'blank' (no text this frame) or 'same' (repeat the previous frame). */
  overlayFrame(id: string, index: number, data: Uint8Array | 'blank' | 'same'): Promise<void>
  overlayDiscard(id: string): Promise<void>
  onExportProgress(cb: (progress: ExportProgress) => void): () => void
  /** Local auto-captions (Whisper via transformers.js, in a utility process). */
  captionStatus(): Promise<CaptionStatus>
  transcribeClips(sources: CaptionSource[], language: string, model: CaptionModelId): Promise<CaptionResult>
  cancelCaptions(): Promise<void>
  onCaptionProgress(cb: (p: CaptionProgress) => void): () => void
  /** Caption files: picks an .srt / .vtt and returns its raw bytes (null = cancelled). */
  openSubtitleFile(): Promise<{ name: string; data: Uint8Array } | { error: string } | null>
  /** Asks where to save, then writes `content` as UTF-8 (null = cancelled). */
  saveSubtitleFile(defaultName: string, format: SubtitleFormat, content: string): Promise<{ path: string } | { error: string } | null>
  /** Text motion tracking: follows a box through a video's source range (see shared/tracking.ts). */
  trackRegion(req: TrackRequest): Promise<TrackResult>
  cancelTracking(): Promise<void>
  onTrackingProgress(cb: (ratio: number) => void): () => void
  /** Local background removal (ONNX matting): status, one-time model download, and processing. */
  backgroundStatus(): Promise<BackgroundStatus>
  /** Progress (0..1) is reported on onBackgroundProgress. */
  downloadBackgroundModel(model: MattingModelId): Promise<{ ok: boolean; error?: string }>
  /** Popshots: a source's frame at `time` as a still, and its subject's shape (null = none found). */
  popCutout(path: string, time: number, color?: MediaAsset['color']): Promise<PopCutout | null>
  removeBackground(path: string, model: MattingModelId): Promise<BackgroundResult>
  /** Click a subject (macOS 15+): model download, picking on one frame, and the cut-out. */
  subjectStatus(): Promise<SubjectStatus>
  downloadSubjectModel(): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>
  /** Selects on the source frame at `time`. No clicks: just opens the frame. */
  pickSubject(path: string, time: number, clicks: SubjectClick[]): Promise<SubjectPick>
  /** Frees the memory picking uses. */
  endSubjectPick(): Promise<void>
  cutOutSubject(path: string, cutout: SubjectCutout): Promise<BackgroundResult & { cancelled?: boolean }>
  /** Stops a running download or cut-out. */
  cancelSubject(): Promise<void>
  onSubjectProgress(cb: (ratio: number) => void): () => void
  /** Progress (0..1) of the running background-removal bake. Returns an unsubscribe. */
  onBackgroundProgress(cb: (ratio: number) => void): () => void
  /** Video > Motion blur: bakes `path` (the clip's current source) with optical-flow motion blur.
   *  Progress (0..1) on onMotionBlurProgress; cancelMotionBlur() stops it (result.cancelled). */
  motionBlur(path: string, settings: MotionBlurSettings): Promise<MotionBlurResult>
  cancelMotionBlur(): Promise<void>
  onMotionBlurProgress(cb: (ratio: number) => void): () => void
  /** Sound clean-up: bakes `path`'s whole sound with noise reduction and/or even loudness (cached).
   *  Progress (0..1) per job on onCleanAudioProgress; cancelCleanAudio(jobId) stops it. */
  cleanAudio(jobId: string, path: string, settings: CleanupSettings): Promise<AudioCleanupResult>
  cancelCleanAudio(jobId: string): Promise<void>
  onCleanAudioProgress(cb: (jobId: string, ratio: number) => void): () => void
  /** Beat times in [start, end) of a file's sound, in source seconds (shared/beats.ts). */
  detectBeats(path: string, start: number, end: number): Promise<BeatsResult>
  /** Asks macOS for the microphone (true elsewhere); false = refused in System Settings. */
  microphoneAccess(): Promise<boolean>
  /** Converts a finished recording and keeps it under <userData>/Voiceovers. */
  saveVoiceover(data: Uint8Array): Promise<VoiceoverResult>
  /** Video > Stabilize: bakes a steadied copy of `path`. Progress on onStabilizeProgress. */
  stabilizeSupport(): Promise<StabilizeEngine>
  stabilize(path: string, level: StabilizeLevel): Promise<MotionBlurResult>
  cancelStabilize(): Promise<void>
  onStabilizeProgress(cb: (ratio: number) => void): () => void
  /** The menu bar (shared/appMenu.ts): its state, its commands, and edits to the focused text box. */
  setMenuState(state: MenuState): void
  onMenuCommand(cb: (command: MenuCommand, arg: string | undefined, fromKey: boolean) => void): () => void
  textEdit(edit: TextEdit): void
  fileUrl(path: string): string
  /** Absolute path of a File from a drag-and-drop (File.path was removed in Electron 32). */
  getPathForFile(file: File): string
}

declare global {
  interface Window {
    api: AnycutApi
  }
}
