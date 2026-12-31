import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Slider from './Slider'
import { canInsertFreezeFrame, isMagneticTrack, MIN_PX_PER_SECOND, selectionOf, useProjectStore } from '../state/projectStore'
import ClipContextMenu, { keys } from './ClipContextMenu'
import { clipVolumeAt, offsetVolume } from '@shared/keyframes'
import { addVolumeKeyframeAt, KeyframeMarkers, VolumeEnvelope } from './KeyframeMarkers'
import TimelineMarkers from './TimelineMarkers'
import VoiceoverButton from './VoiceoverButton'
import { useLayoutStore, TRACK_HEIGHTS, type TrackHeightMode } from '../state/layoutStore'
import { activeEffects, clipAudioFades, effectCatalogEntry, formatMMSS, projectDuration, TRANSITION_CATALOG, type Clip, type MediaAsset, type MediaClip, type ThumbnailCover, type Track } from '@shared/types'
import { linkedClipIds } from '@shared/linkage'
import { canSplitScreen } from '@shared/splitScreen'
import { IconSplitScreen } from './SplitScreen'
import { isMainVideoTrack } from '@shared/mainTrack'
import { displayTracks } from '@shared/trackOrder'
import { markerTimes, nearestSnap } from '@shared/markers'
import { resolveDrop, type DragPayload, type DropResolution } from '@shared/dropTargets'
import { clipDrawInsets, resizedTransitionDuration, transitionBlocks, type TransitionBlock } from '@shared/transitionBlocks'
import { resolveMediaDrop, snapFreeStart, trackForAsset as trackForAssetIn, type MediaDropGhost } from '@shared/mediaDrop'
import { ASSET_DRAG_MIME, assetsFromPaths, droppedFilePaths, isMediaDrag } from '../media'
import { activeAssetDragId, activeAssetDragIds, activeDragPayload, endAssetDrag, endFxDrag, isFxDrag, readFxPayload } from '../dragPayload'
import { useToastStore } from '../state/toastStore'
import { importDroppedSubtitles } from '../subtitleIO'

/** Width of the sticky track label column; lanes and the ruler's 0s mark start after it. */
const LABEL_WIDTH = 90
/** Height of the sticky ruler (matches .ruler in styles.css). */
const RULER_HEIGHT = 24

/** Clip decoration heights (default mode baseline; scaled per track-height mode in the component). */
const TRACK_VIDEO_WAVE_HEIGHT = 24 // waveform strip under a video clip's thumbnails
const TRACK_AUDIO_WAVE_HEIGHT = 56 // taller waveform for a standalone audio clip

interface DragState {
  clipId: string
  sourceTrackId: string
  pointerStartX: number
  pointerStartY: number
  clipStartPx: number
  dx: number
  trackRowY: number[]
  trackRowIds: string[]
  /** Snap to clip edges / the playhead while moving along a free track (⌘/Ctrl turns it off). */
  snap: boolean
  /** Current pointer Y (client), to pick the target row live. */
  pointerY: number
  /** Where the clip was grabbed, from its top-left (px), so the floating copy stays under the cursor. */
  grabX: number
  grabY: number
  clipHeight: number
}

/** Where a clip being dragged would land (resolved live, drawn as a ghost, committed on release). */
type ClipDropTarget =
  | { kind: 'main'; trackId: string; index: number; gapStart: number }
  | { kind: 'free'; trackId: string; start: number; snapTime: number | null }
  | { kind: 'newTrack'; start: number; snapTime: number | null }
  | { kind: 'none' }

/** Trim handles: hit width in px (capped to a third of a short clip so both stay grabbable). */
const TRIM_HANDLE_PX = 12
/** Pointer travel (px) before a trim starts, so grabbing an edge never nudges it. */
const TRIM_DEADZONE_PX = 3
/** A trimmed edge snaps to clip edges / the playhead within this many px. */
const TRIM_SNAP_PX = 8
/** Scrubbing snaps the playhead to markers within this many px (⌘/Ctrl turns it off). */
const PLAYHEAD_SNAP_PX = 6

/** Live hover state of an effect/transition drag: what a drop here would do (the ghost). */
interface FxDropState {
  /** The hovered row; null = the empty space above the rows. */
  trackId: string | null
  payload: DragPayload
  resolution: DropResolution
  /** Pointer x within the lane (px), for placing the reject chip. */
  laneX: number
}

/** Live hover state of a media-bin asset drag: CapCut's "follow segment" ghost. */
interface MediaGhostState extends MediaDropGhost {
  name: string
  kind: 'video' | 'audio'
  /** Dropping here puts the clip on a new overlay track (it would land on top of another video). */
  newTrack?: boolean
}

/** Pointer distance (px) from the timeline's visible edge that starts auto-scrolling during a
 *  drag (CapCut's `autoScrollMargin: 20`), and how far each dragover tick scrolls. */
const DRAG_SCROLL_MARGIN = 20
const DRAG_SCROLL_STEP = 14
/** Scrubbing the playhead into this many px of the lane's left/right edge scrolls the timeline;
 *  the further in (or past the edge), the faster, up to SCRUB_SCROLL_MAX px per frame. */
const SCRUB_SCROLL_ZONE = 40
const SCRUB_SCROLL_MAX = 28

function sameGhost(a: MediaGhostState | null, b: MediaGhostState | null): boolean {
  if (!a || !b) return a === b
  return a.trackId === b.trackId && a.start === b.start && a.snapTime === b.snapTime && a.snapKind === b.snapKind && a.name === b.name
}

/** What an effect layer is called on the timeline: its effects' names. */
function effectNames(clip: Clip): string {
  return (clip.effects ?? []).map((fx) => effectCatalogEntry(fx.type)?.label ?? fx.type).join(' + ')
}

function payloadLabel(payload: DragPayload): string {
  if (payload.kind === 'effect') return effectCatalogEntry(payload.type)?.label ?? payload.type
  return TRANSITION_CATALOG.find((t) => t.type === payload.type)?.label ?? payload.type
}

interface TrimState {
  clipId: string
  edge: 'start' | 'end'
}

function clipClassName(clip: Clip, track: Track): string {
  if (clip.kind !== 'media') return clip.kind
  return track.type === 'audio' ? 'audio' : 'video'
}

/** Formats seconds as HH:MM:SS:FF (frames at 30fps), the CapCut-style clip duration readout. */
function formatTimecode(seconds: number, fps = 30): string {
  const total = Math.max(0, seconds)
  const whole = Math.floor(total)
  const frames = Math.round((total - whole) * fps) % fps
  const hh = Math.floor(whole / 3600)
  const mm = Math.floor((whole % 3600) / 60)
  const ss = whole % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(hh)}:${p(mm)}:${p(ss)}:${p(frames)}`
}

/** Draws a clip's audio waveform as a symmetric bar graph on a canvas. VIRTUALIZED: the canvas
 *  only spans the visible slice of the clip ([visibleStart, visibleEnd) in clip-local px), so a
 *  clip that's hundreds of thousands of px wide at high zoom never exceeds the browser's max
 *  canvas size (which would blank it). Peak sampling still maps against the FULL clip width so
 *  the waveform is positionally correct. Redraws on any size/scroll/peak/trim change. */
function WaveformCanvas({
  peaks,
  fullWidth,
  height,
  startFrac,
  endFrac,
  visibleStart,
  visibleEnd,
  gain = 1
}: {
  peaks: number[]
  fullWidth: number
  height: number
  startFrac: number
  endFrac: number
  visibleStart: number
  visibleEnd: number
  /** Clip volume: the drawn peaks scale with it (CapCut's waveform grows/shrinks as you drag). */
  gain?: number
}) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  const segLeft = Math.max(0, Math.floor(visibleStart))
  const segWidth = Math.max(1, Math.ceil(visibleEnd) - segLeft)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, segWidth)
    const h = Math.max(1, Math.floor(height))
    canvas.width = w * dpr
    canvas.height = h * dpr
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    if (peaks.length === 0 || w < 2 || fullWidth < 2) return

    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)'
    const mid = h / 2
    const span = Math.max(1e-6, endFrac - startFrac)
    // Each local column x maps to an absolute clip-local pixel (segLeft + x), then to a source
    // fraction across the full clip width, then to a peak bucket.
    for (let x = 0; x < w; x++) {
      const frac = startFrac + ((segLeft + x) / fullWidth) * span
      const idx = Math.min(peaks.length - 1, Math.max(0, Math.floor(frac * peaks.length)))
      const amp = Math.min(1, peaks[idx] * gain)
      const barH = Math.max(1, amp * (h - 2))
      ctx.fillRect(x, mid - barH / 2, 1, barH)
    }
  }, [peaks, fullWidth, height, startFrac, endFrac, segLeft, segWidth, gain])

  return <canvas ref={ref} className="clip-waveform" style={{ left: segLeft, width: segWidth, height }} />
}

/** A filmstrip of thumbnail frames sliced from an asset's sprite sheet, tiled edge-to-edge (no
 *  gaps) across the clip. VIRTUALIZED: only the tiles overlapping the visible scroll window are
 *  rendered, so an extremely wide clip (high zoom) stays cheap and never hits the browser's
 *  wide-element paint limit. Each tile shows a distinct frame chosen by its position within the
 *  clip's trimmed source window, so zooming in reveals more frames. */
function FilmstripTiles({
  cover,
  width,
  height,
  startFrac,
  endFrac,
  visibleStart,
  visibleEnd
}: {
  cover: ThumbnailCover
  width: number
  height: number
  startFrac: number
  endFrac: number
  /** Visible x-range within the clip (clip-local px, already clamped to [0, width]). */
  visibleStart: number
  visibleEnd: number
}) {
  const url = window.api.fileUrl(cover.path)
  const frames = Math.max(1, cover.frames)
  const aspect = cover.frameWidth > 0 && cover.frameHeight > 0 ? cover.frameWidth / cover.frameHeight : 16 / 9
  const tileW = Math.max(16, Math.round(height * aspect))
  const tileCount = Math.max(1, Math.ceil(width / tileW))
  const span = Math.max(1e-6, endFrac - startFrac)

  // Only emit tiles whose [x, x+tileW) intersects the visible window.
  const firstTile = Math.max(0, Math.floor(visibleStart / tileW))
  const lastTile = Math.min(tileCount - 1, Math.ceil(visibleEnd / tileW))

  const tiles = []
  for (let i = firstTile; i <= lastTile; i++) {
    const frac = startFrac + ((i + 0.5) / tileCount) * span
    const frameIdx = Math.min(frames - 1, Math.max(0, Math.floor(frac * frames)))
    tiles.push(
      <div
        key={i}
        className="clip-tile"
        style={{
          left: i * tileW,
          width: tileW,
          backgroundImage: `url(${url})`,
          backgroundSize: `${frames * tileW}px 100%`,
          backgroundPosition: `${-frameIdx * tileW}px center`,
          backgroundRepeat: 'no-repeat'
        }}
      />
    )
  }
  return (
    <div className="clip-filmstrip" style={{ height }}>
      {tiles}
    </div>
  )
}

/** Thin SVG wrapper matching the media-bin tab icons (same stroke style as CapCut's toolbar). */
function Icon({ children }: { children: React.ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" width="18" height="18">
      {children}
    </svg>
  )
}

// CapCut-style glyphs, kept minimal and recognizable at 18px.
const IconUndo = (
  <Icon>
    <path d="M9 7H16a4 4 0 0 1 0 8h-3" />
    <path d="M9 7 5.5 10.5 9 14" />
  </Icon>
)
const IconRedo = (
  <Icon>
    <path d="M15 7H8a4 4 0 0 0 0 8h3" />
    <path d="M15 7l3.5 3.5L15 14" />
  </Icon>
)
const IconSplit = (
  <Icon>
    <line x1="12" y1="3" x2="12" y2="21" strokeDasharray="2 2.5" />
    <path d="M7 6v12M7 6l-2 2M7 6l2 2" />
    <path d="M17 6v12M17 18l-2-2M17 18l2-2" />
  </Icon>
)
const IconDelete = (
  <Icon>
    <path d="M5 7h14" />
    <path d="M9 7V5h6v2" />
    <path d="M7 7l1 13h8l1-13" />
  </Icon>
)
const IconMirror = (
  <Icon>
    <line x1="12" y1="3" x2="12" y2="21" strokeDasharray="2 2.5" />
    <path d="M9 7l-4 5 4 5z" />
    <path d="M15 7l4 5-4 5z" />
  </Icon>
)
const IconRotate = (
  <Icon>
    <path d="M4 12a8 8 0 1 1 2.3 5.6" />
    <path d="M4 20v-4h4" />
  </Icon>
)
const IconFreeze = (
  <Icon>
    <path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9" />
    <path d="M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5" />
  </Icon>
)
const IconAddVideo = (
  <Icon>
    <rect x="3" y="6" width="12" height="12" rx="2" />
    <path d="M19 9v6" />
    <path d="M16 12h6" />
  </Icon>
)
const IconAddAudio = (
  <Icon>
    <path d="M4 10v4" />
    <path d="M8 7v10" />
    <path d="M12 9v6" />
    <path d="M19 9v6" />
    <path d="M16 12h6" />
  </Icon>
)

const IconMagnet = (
  <Icon>
    <path d="M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4z" />
    <path d="M6 8h4M14 8h4" />
  </Icon>
)
const IconSnap = (
  <Icon>
    <line x1="12" y1="3" x2="12" y2="21" strokeDasharray="2 2.5" />
    <path d="M2.5 12h6M6 9.5 8.5 12 6 14.5" />
    <path d="M21.5 12h-6M18 9.5 15.5 12l2.5 2.5" />
  </Icon>
)
const IconLink = (
  <Icon>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </Icon>
)
const IconZoomFit = (
  <Icon>
    <path d="M4 5v14M20 5v14" />
    <path d="M7 12h10M9.5 9.5 7 12l2.5 2.5M14.5 9.5 17 12l-2.5 2.5" />
  </Icon>
)
const IconFilm = (
  <Icon>
    <rect x="3.5" y="5" width="17" height="14" rx="2" />
    <path d="M8 5v14M16 5v14M3.5 9.7H8M3.5 14.3H8M16 9.7h4.5M16 14.3h4.5" />
  </Icon>
)
const IconLock = (
  <Icon>
    <rect x="5.5" y="11" width="13" height="9" rx="2" />
    <path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3" />
  </Icon>
)
const IconUnlock = (
  <Icon>
    <rect x="5.5" y="11" width="13" height="9" rx="2" />
    <path d="M8.5 11V8a3.5 3.5 0 0 1 6.7-1.4" />
  </Icon>
)
const IconEye = (
  <Icon>
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </Icon>
)
const IconEyeOff = (
  <Icon>
    <path d="M9.5 5.8A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.7 3.4M6.3 7.5A16.5 16.5 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4.5-1.2" />
    <path d="M4 4l16 16" />
  </Icon>
)
const IconSpeaker = (
  <Icon>
    <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" />
    <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />
  </Icon>
)
const IconSpeakerOff = (
  <Icon>
    <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" />
    <path d="M16 9.5l5 5M21 9.5l-5 5" />
  </Icon>
)

/** A track's buttons, left of its lane: lock, hide (what it shows) and mute (what it plays). */
function TrackHeader({ track }: { track: Track }) {
  const setTrackState = useProjectStore((s) => s.setTrackState)
  const button = (on: boolean, onIcon: React.ReactNode, offIcon: React.ReactNode, label: string, toggle: () => void) => (
    <button
      className={`track-btn ${on ? 'on' : ''}`}
      aria-pressed={on}
      aria-label={`${label} ${track.name}`}
      title={`${label} ${track.name}`}
      onMouseDown={(e) => e.preventDefault()} // keep Space for play/pause, not the button
      onClick={toggle}
    >
      {on ? onIcon : offIcon}
    </button>
  )
  return (
    <div className="track-label">
      {/* An empty track has nothing to lock, hide or mute, unless one of those is still on. */}
      {(track.clips.length > 0 || track.locked || track.hidden || track.muted) && (
        <>
          {button(!!track.locked, IconLock, IconUnlock, track.locked ? 'Unlock' : 'Lock', () => setTrackState(track.id, { locked: !track.locked }))}
          {track.type !== 'audio' && button(track.hidden, IconEyeOff, IconEye, track.hidden ? 'Show' : 'Hide', () => setTrackState(track.id, { hidden: !track.hidden }))}
          {(track.type === 'video' || track.type === 'audio') && button(track.muted, IconSpeakerOff, IconSpeaker, track.muted ? 'Unmute' : 'Mute', () => setTrackState(track.id, { muted: !track.muted }))}
        </>
      )}
    </div>
  )
}

interface ToolButtonProps {
  icon: React.ReactNode
  label: string
  shortcut?: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
}

/** One CapCut-style icon button with a hover tooltip showing the action name and its shortcut
 *  (e.g. "Undo (⌘Z)"), matching the reference screenshot. Icon-only; the label lives in the
 *  tooltip and the title attribute (for accessibility). */
function ToolButton({ icon, label, shortcut, active, disabled, onClick }: ToolButtonProps) {
  return (
    <button
      className={`tl-tool ${active ? 'active' : ''}`}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
    >
      {icon}
      <span className="tl-tooltip">
        {label}
        {shortcut ? ` (${shortcut})` : ''}
      </span>
    </button>
  )
}

function sameFxDrop(a: FxDropState, b: FxDropState): boolean {
  if (a.trackId !== b.trackId || a.payload !== b.payload) return false
  const ra = a.resolution
  const rb = b.resolution
  if (ra.kind !== rb.kind) return false
  if (ra.kind === 'attach' && rb.kind === 'attach') return ra.clipId === rb.clipId
  if (ra.kind === 'transition' && rb.kind === 'transition') return ra.rightClipId === rb.rightClipId && ra.duration === rb.duration
  if (ra.kind === 'layer' && rb.kind === 'layer') return ra.trackId === rb.trackId && ra.start === rb.start && ra.duration === rb.duration
  // Reject chips follow the pointer, so only skip tiny moves.
  return ra.kind === 'reject' && rb.kind === 'reject' && ra.reason === rb.reason && Math.abs(a.laneX - b.laneX) < 4
}

/** Height of a text/caption or effect track row (CapCut keeps these compact). */
const TEXT_ROW_HEIGHT = 36

export default function Timeline() {
  const project = useProjectStore((s) => s.project)
  const pxPerSecond = useProjectStore((s) => s.pxPerSecond)
  const playhead = useProjectStore((s) => s.playhead)
  const selectedClipId = useProjectStore((s) => s.selectedClipId)
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds)
  const toggleClipSelection = useProjectStore((s) => s.toggleClipSelection)
  const deleteSelection = useProjectStore((s) => s.deleteSelection)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; clipId: string | null } | null>(null)
  // CapCut row order: text/captions above the video, audio below.
  const allRows = useMemo(() => displayTracks(project), [project])
  // Before anything is added, only the main track shows, as one big drop area.
  const isEmpty = project.tracks.every((t) => t.clips.length === 0)
  const rowTracks = useMemo(() => {
    const main = isEmpty ? allRows.find((t) => isMainVideoTrack(project, t.id)) : undefined
    return main ? [main] : allRows
  }, [allRows, isEmpty, project])
  const selectedIds = useMemo(() => selectionOf({ project, selectedClipId, selectedClipIds }), [project, selectedClipId, selectedClipIds])
  const missingAssetIds = useProjectStore((s) => s.missingAssetIds)
  const setPlayhead = useProjectStore((s) => s.setPlayhead)
  const selectClip = useProjectStore((s) => s.selectClip)
  const trimClip = useProjectStore((s) => s.trimClip)
  const moveFreeClip = useProjectStore((s) => s.moveFreeClip)
  const reorderVideoClip = useProjectStore((s) => s.reorderVideoClip)
  const moveClipToNewTrack = useProjectStore((s) => s.moveClipToNewTrack)
  const addMediaClipToNewTrack = useProjectStore((s) => s.addMediaClipToNewTrack)
  const setSelection = useProjectStore((s) => s.setSelection)
  const recordUndoPoint = useProjectStore((s) => s.recordUndoPoint)
  const updateMediaClipProps = useProjectStore((s) => s.updateMediaClipProps)
  const setZoom = useProjectStore((s) => s.setZoom)
  const addAsset = useProjectStore((s) => s.addAsset)
  const addMediaClipToTrack = useProjectStore((s) => s.addMediaClipToTrack)
  const addTrack = useProjectStore((s) => s.addTrack)
  const splitClipAtPlayhead = useProjectStore((s) => s.splitClipAtPlayhead)
  const removeClip = useProjectStore((s) => s.removeClip)
  const rotateClip = useProjectStore((s) => s.rotateClip)
  const toggleClipFlipH = useProjectStore((s) => s.toggleClipFlipH)
  const insertFreezeFrame = useProjectStore((s) => s.insertFreezeFrame)
  const canFreeze = useProjectStore((s) => canInsertFreezeFrame(s.project, s.playhead, s.selectedClipId))
  const undo = useProjectStore((s) => s.undo)
  const addClipEffect = useProjectStore((s) => s.addClipEffect)
  const addEffectLayer = useProjectStore((s) => s.addEffectLayer)
  const setClipTransition = useProjectStore((s) => s.setClipTransition)
  const focusEffect = useProjectStore((s) => s.focusEffect)
  const pushToast = useToastStore((s) => s.push)
  const trackHeightMode = useLayoutStore((s) => s.trackHeight)
  const setTrackHeight = useLayoutStore((s) => s.setTrackHeight)
  const rowHeight = TRACK_HEIGHTS[trackHeightMode]
  // Short mode shows only the name bar (no filmstrip/waveform); default/tall scale the
  // decoration heights to fill the taller row.
  const showDecorations = trackHeightMode !== 'short'
  const coverRowHeight = trackHeightMode === 'tall' ? 96 : 60
  const videoWaveHeight = trackHeightMode === 'tall' ? 30 : TRACK_VIDEO_WAVE_HEIGHT
  const audioWaveHeight = trackHeightMode === 'tall' ? Math.round(rowHeight * 0.7) : TRACK_AUDIO_WAVE_HEIGHT
  const redo = useProjectStore((s) => s.redo)
  const magnet = !project.mainMagnetOff
  const setMainMagnet = useProjectStore((s) => s.setMainMagnet)
  const beginLinkedDrag = useProjectStore((s) => s.beginLinkedDrag)
  const endLinkedDrag = useProjectStore((s) => s.endLinkedDrag)
  const snapping = useLayoutStore((s) => s.snapping)
  const setSnapping = useLayoutStore((s) => s.setSnapping)
  const linkage = useLayoutStore((s) => s.linkage)
  const setLinkage = useLayoutStore((s) => s.setLinkage)
  /** Auto snapping, unless ⌘/Ctrl is held to switch it off for one drag. */
  const snapOn = (e: { metaKey: boolean; ctrlKey: boolean }) => useLayoutStore.getState().snapping && !(e.metaKey || e.ctrlKey)
  const canUndo = useProjectStore((s) => s.past.length > 0)
  const canRedo = useProjectStore((s) => s.future.length > 0)

  const bodyRef = useRef<HTMLDivElement | null>(null)
  /** True while the playhead is being dragged (the drag does its own scrolling). */
  const scrubbingRef = useRef(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const trackRowRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const [drag, setDrag] = useState<DragState | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const [trim, setTrim] = useState<TrimState | null>(null)
  /** The time a trimmed edge is snapped to (drawn as a guide line). */
  const [trimSnap, setTrimSnap] = useState<number | null>(null)
  const [volumeDrag, setVolumeDrag] = useState<{ clipId: string } | null>(null)
  const [fadeDrag, setFadeDrag] = useState<{ clipId: string; which: 'in' | 'out'; audio?: boolean } | null>(null)
  /** Marquee rectangle in timeline-body coordinates. */
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const [dropTrackId, setDropTrackId] = useState<string | null>(null)
  const [fxDrop, setFxDrop] = useState<FxDropState | null>(null)
  const [mediaGhost, setMediaGhost] = useState<MediaGhostState | null>(null)
  /** A transition block being resized by its edge handle (committed on release). */
  const [transResize, setTransResize] = useState<{ clipId: string; duration: number } | null>(null)
  /** Which transition block is highlighted (keyed by its owning clip). Clicking a block selects
   *  that clip too, so the Inspector shows the transition's settings. */
  const [selectedTransition, setSelectedTransition] = useState<string | null>(null)

  // An effect/transition drag can end anywhere (released over the bin, Esc, dropped outside the
  // window); clear the ghost and the recorded payload whenever any drag finishes.
  useEffect(() => {
    const clear = () => {
      setFxDrop(null)
      setMediaGhost(null)
      setDropTrackId(null)
      endFxDrag()
      endAssetDrag()
    }
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
    }
  }, [])
  // Available width of the scroll container, tracked so the timeline can stretch to fill it
  // when the content is shorter than the panel (and still scroll when it's longer).
  const canTransform = !!selectedClipId && project.tracks.some((t) => t.type !== 'effect' && t.clips.some((c) => c.id === selectedClipId))
  const canSplit = canSplitScreen(project, selectedIds)
  const splitScreen = useProjectStore((s) => s.splitScreen)
  const [wrapWidth, setWrapWidth] = useState(0)
  // Horizontal scroll offset of the timeline, tracked so clip decorations (filmstrip, waveform)
  // can render only the slice that's actually on screen — essential at high zoom, where a clip
  // can be hundreds of thousands of pixels wide (a single canvas/background that large fails to
  // paint, and one tile per frame would be tens of thousands of DOM nodes).
  const [scrollLeft, setScrollLeft] = useState(0)

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const update = () => {
      setWrapWidth(el.clientWidth)
      setScrollLeft(el.scrollLeft)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    el.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', update)
    }
  }, [])

  // Keep the playhead on screen when it moves by itself (playback, arrow-key stepping): page the
  // timeline so the playhead sits near the left of the lane again, like CapCut.
  useEffect(() => {
    const el = wrapRef.current
    if (!el || scrubbingRef.current) return
    const x = LABEL_WIDTH + playhead * pxPerSecond
    const viewLeft = el.scrollLeft + LABEL_WIDTH
    const viewRight = el.scrollLeft + el.clientWidth
    if (x > viewRight - 8) el.scrollLeft = x - LABEL_WIDTH - 40
    else if (x < viewLeft) el.scrollLeft = Math.max(0, x - LABEL_WIDTH - (el.clientWidth - LABEL_WIDTH) / 2)
  }, [playhead]) // eslint-disable-line react-hooks/exhaustive-deps

  const duration = useMemo(() => Math.max(projectDuration(project), 10), [project])
  const contentWidth = duration * pxPerSecond + 200
  // Stretch to the full panel width when the content doesn't already overflow it.
  const totalWidth = Math.max(contentWidth, wrapWidth)

  // Minimum zoom: the whole project must always occupy at least half the visible timeline,
  // regardless of its length. laneWidth is the pixels available after the sticky label column;
  // half of that divided by the duration gives the px/second floor. Falls back to the store's
  // own floor (10) until the container has been measured.
  const laneWidth = Math.max(0, wrapWidth - LABEL_WIDTH)
  const minPxPerSecond = laneWidth > 0 ? Math.max(MIN_PX_PER_SECOND, (laneWidth / 2) / duration) : 10
  const maxPxPerSecond = 400

  // Zoom only ever changes by the user's hand: ⌘/Ctrl + scroll (or a trackpad pinch) here, or the
  // zoom slider. Nothing else (adding clips, resizing) touches it. The time under the pointer
  // stays put while zooming.
  const zoomAnchorRef = useRef<{ t: number; offset: number } | null>(null)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      const st = useProjectStore.getState()
      const r = el.getBoundingClientRect()
      const offset = e.clientX - r.left
      const t = Math.max(0, (el.scrollLeft + offset - LABEL_WIDTH) / st.pxPerSecond)
      const floor = Math.min(minZoomRef.current, st.pxPerSecond)
      const next = Math.min(400, Math.max(floor, st.pxPerSecond * Math.exp(-e.deltaY * 0.01)))
      if (next === st.pxPerSecond) return
      zoomAnchorRef.current = { t, offset }
      setZoom(next)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [setZoom])
  const minZoomRef = useRef(minPxPerSecond)
  minZoomRef.current = minPxPerSecond
  useLayoutEffect(() => {
    const a = zoomAnchorRef.current
    const el = wrapRef.current
    if (!a || !el) return
    zoomAnchorRef.current = null
    el.scrollLeft = Math.max(0, LABEL_WIDTH + a.t * pxPerSecond - a.offset)
  }, [pxPerSecond])

  /** Zoom to fit: the whole project on screen, from its start. contentWidth's tail stays inside
   *  the panel, so there's nothing left to scroll. */
  function zoomToFit() {
    const el = wrapRef.current
    if (!el) return
    const length = projectDuration(useProjectStore.getState().project) || 10
    setZoom(Math.max(MIN_PX_PER_SECOND, (el.clientWidth - 200) / Math.max(length, 10)))
    el.scrollLeft = 0
  }

  // When the tracks don't all fit, a project still opens with its main track in the middle.
  const mainTrackId = rowTracks.find((t) => isMainVideoTrack(project, t.id))?.id
  useLayoutEffect(() => {
    const el = wrapRef.current
    const lane = mainTrackId && trackRowRefs.current.get(mainTrackId)
    if (!el || !lane) return
    const view = el.getBoundingClientRect()
    const row = lane.getBoundingClientRect()
    el.scrollTop += row.top + row.height / 2 - (view.top + RULER_HEIGHT + view.bottom) / 2
    // Only when a project opens: later edits must not move the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id])

  // Timeline switches: P magnet, N snapping, ⌘L linkage, ⇧Z zoom to fit.
  const shortcutsRef = useRef<(e: KeyboardEvent) => void>(() => {})
  shortcutsRef.current = (e) => {
    const el = e.target as HTMLElement | null
    if (el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable)) return
    if (e.altKey || e.repeat) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && !e.shiftKey && e.code === 'KeyL') setLinkage(!linkage)
    else if (!mod && e.shiftKey && e.code === 'KeyZ') zoomToFit()
    else if (!mod && !e.shiftKey && e.code === 'KeyP') setMainMagnet(!magnet)
    else if (!mod && !e.shiftKey && e.code === 'KeyN') setSnapping(!snapping)
    else return
    e.preventDefault()
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => shortcutsRef.current(e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function timeAt(clientX: number): number {
    const rect = bodyRef.current?.getBoundingClientRect()
    if (!rect) return 0
    return Math.max(0, (clientX - rect.left - LABEL_WIDTH) / pxPerSecond)
  }

  /** The track a dropped asset should land on: the hovered one if its type fits, else the first that does. */
  function trackForAsset(asset: MediaAsset, hovered: Track): Track | undefined {
    return trackForAssetIn(project, asset, hovered.id)
  }

  /** Scrolls the timeline while a drag hovers near its visible edge. dragover keeps firing while
   *  the pointer is still, so each event is one scroll tick (CapCut runs a timer instead). */
  function autoScrollDuringDrag(e: React.DragEvent) {
    const el = wrapRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (e.clientX > r.right - DRAG_SCROLL_MARGIN) el.scrollLeft += DRAG_SCROLL_STEP
    else if (e.clientX < r.left + LABEL_WIDTH + DRAG_SCROLL_MARGIN) el.scrollLeft -= DRAG_SCROLL_STEP
    if (e.clientY > r.bottom - DRAG_SCROLL_MARGIN) el.scrollTop += DRAG_SCROLL_STEP
    else if (e.clientY < r.top + DRAG_SCROLL_MARGIN) el.scrollTop -= DRAG_SCROLL_STEP
  }

  /** Hover AND drop placement for a media-bin asset (one resolver, so the ghost is the result).
   *  Holding ⌘/Ctrl turns snapping off, as in CapCut. */
  function resolveAssetAt(e: React.DragEvent, track: Track, asset: MediaAsset): MediaGhostState | null {
    const state = useProjectStore.getState()
    const ghost = resolveMediaDrop(state.project, asset, {
      trackId: track.id,
      time: timeAt(e.clientX),
      pxPerSecond,
      playhead: state.playhead,
      snap: snapOn(e)
    })
    if (!ghost) return null
    // Several bin items dragged together: the ghost spans all of them (they land back to back).
    const ids = activeAssetDragIds()
    if (ids.length > 1) {
      ghost.duration = ids.reduce((n, id) => {
        const a = state.project.assets.find((x) => x.id === id)
        return n + (a ? (a.kind === 'image' ? 5 : a.duration) : 0)
      }, 0)
    }
    const kind: MediaGhostState['kind'] = asset.kind === 'audio' ? 'audio' : 'video'
    // A video/image over a text row, or on top of another video on an overlay track, goes on a
    // new overlay track (CapCut adds a track instead of overlapping).
    const landed = state.project.tracks.find((t) => t.id === ghost.trackId)
    const overVideoOnOverlay =
      kind === 'video' &&
      landed?.type === 'video' &&
      !isMagneticTrack(state.project, landed.id) &&
      landed.clips.some((c) => c.start < ghost.start + ghost.duration - 1e-6 && c.start + c.duration > ghost.start + 1e-6)
    const newTrack = kind === 'video' && (track.type === 'text' || track.type === 'effect' || overVideoOnOverlay)
    if (landed?.locked && !newTrack) return null
    return { ...ghost, name: asset.name, kind, newTrack }
  }

  /** One decision point for hover AND drop (CapCut's model): the same resolver result drives
   *  the ghost and the commit, so what you see before releasing is what you get. */
  function resolveFxAt(e: React.DragEvent, track: Track | null, payload: DragPayload): FxDropState {
    const rect = bodyRef.current?.getBoundingClientRect()
    const laneX = rect ? e.clientX - rect.left - LABEL_WIDTH : 0
    const state = useProjectStore.getState()
    const trackId = track?.id ?? null
    const resolution = resolveDrop(state.project, payload, { trackId, time: timeAt(e.clientX), pxPerSecond, playhead: state.playhead, snap: snapOn(e) })
    return { trackId, payload, resolution, laneX }
  }

  function onFxDragOver(e: React.DragEvent, track: Track | null) {
    const payload = activeDragPayload()
    if (!payload) return
    const next = resolveFxAt(e, track, payload)
    if (next.resolution.kind !== 'reject') {
      e.preventDefault() // accept: the browser shows the copy cursor and will fire drop
      e.dataTransfer.dropEffect = 'copy'
    } else {
      e.dataTransfer.dropEffect = 'none'
    }
    setFxDrop((prev) => (prev && sameFxDrop(prev, next) ? prev : next))
  }

  function onLaneDragOver(e: React.DragEvent, track: Track) {
    if (isFxDrag(e.dataTransfer) || isMediaDrag(e.dataTransfer)) autoScrollDuringDrag(e)
    if (isFxDrag(e.dataTransfer)) return onFxDragOver(e, track)
    if (!isMediaDrag(e.dataTransfer)) return
    const assetId = activeAssetDragId()
    const asset = assetId ? useProjectStore.getState().project.assets.find((a) => a.id === assetId) : undefined
    if (asset) {
      // Bin asset: CapCut's follow ghost, at the snapped spot it will land on.
      const next = resolveAssetAt(e, track, asset)
      if (!next) {
        e.dataTransfer.dropEffect = 'none'
        setMediaGhost(null)
        return
      }
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      setMediaGhost((prev) => (sameGhost(prev, next) ? prev : next))
      return
    }
    // Files from Finder: durations are unknown until import, so there's no ghost. CapCut doesn't
    // draw one either. Highlight the lane instead.
    e.preventDefault() // required, or the browser refuses the drop
    e.dataTransfer.dropEffect = 'copy'
    if (dropTrackId !== track.id) setDropTrackId(track.id)
  }

  function onLaneDragLeave(e: React.DragEvent) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDropTrackId(null)
      setFxDrop(null)
      setMediaGhost(null)
    }
  }

  function onFxDrop(e: React.DragEvent, track: Track | null) {
    e.preventDefault()
    const payload = readFxPayload(e.dataTransfer)
    setFxDrop(null)
    endFxDrag()
    if (!payload) return
    const { resolution } = resolveFxAt(e, track, payload)
    if (resolution.kind === 'attach' && payload.kind === 'effect') {
      addClipEffect(resolution.clipId, payload.type)
      // Reveal the new effect in the Inspector, like CapCut selecting the segment it landed on.
      const clip = useProjectStore.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === resolution.clipId)
      const added = clip?.effects?.[clip.effects.length - 1]
      if (added) focusEffect(resolution.clipId, added.id)
    } else if (resolution.kind === 'layer' && payload.kind === 'effect') {
      addEffectLayer(payload.type, resolution)
    } else if (resolution.kind === 'transition' && payload.kind === 'transition') {
      setClipTransition(resolution.rightClipId, { type: payload.type, duration: resolution.duration })
      selectClip(resolution.rightClipId)
    } else if (resolution.kind === 'reject') {
      pushToast('info', resolution.reason)
    }
  }

  async function onLaneDrop(e: React.DragEvent, track: Track) {
    if (isFxDrag(e.dataTransfer)) return onFxDrop(e, track)
    if (!isMediaDrag(e.dataTransfer)) return
    e.preventDefault()
    setDropTrackId(null)
    setMediaGhost(null)
    // DataTransfer is only readable during the event, so read everything before awaiting.
    const dropTime = timeAt(e.clientX)
    const assetId = e.dataTransfer.getData(ASSET_DRAG_MIME)
    importDroppedSubtitles(e.dataTransfer)
    const paths = assetId ? [] : droppedFilePaths(e.dataTransfer)

    // A single bin asset commits exactly where its ghost was drawn (same resolver).
    if (assetId) {
      const ids = activeAssetDragIds()
      const asset = useProjectStore.getState().project.assets.find((a) => a.id === assetId)
      const ghost = asset && resolveAssetAt(e, track, asset)
      endAssetDrag()
      if (asset && ghost && ids.length > 1) {
        // Several bin items: back to back from the ghost's start, each on a track that fits it.
        let cursor = ghost.start
        for (const id of ids) {
          const a = useProjectStore.getState().project.assets.find((x) => x.id === id)
          const target = a && trackForAsset(a, track)
          if (!a || !target) continue
          addMediaClipToTrack(target.id, a, cursor, { insertAtStart: true })
          const st = useProjectStore.getState()
          const added = st.project.tracks.flatMap((t) => t.clips).find((c) => c.id === st.selectedClipId)
          if (added) cursor = added.start + added.duration
        }
        return
      }
      if (asset && ghost) {
        if (ghost.newTrack) addMediaClipToNewTrack(asset, ghost.start)
        else addMediaClipToTrack(ghost.trackId, asset, ghost.start, { insertAtStart: true })
      }
      return
    }

    let assets: MediaAsset[]
    if (assetId) {
      const asset = useProjectStore.getState().project.assets.find((a) => a.id === assetId)
      assets = asset ? [asset] : []
    } else {
      assets = await assetsFromPaths(paths)
      assets.forEach(addAsset)
    }

    // Multiple files are laid out one after another starting at the drop point.
    let cursor = dropTime
    for (const asset of assets) {
      const target = trackForAsset(asset, track)
      if (!target) continue
      addMediaClipToTrack(target.id, asset, cursor, { insertAtStart: true })
      const state = useProjectStore.getState()
      const added = state.project.tracks.flatMap((t) => t.clips).find((c) => c.id === state.selectedClipId)
      if (added) cursor = added.start + added.duration
    }
  }

  /** Press-and-drag on the ruler scrubs the playhead: it jumps to the pointer on mousedown and
   *  then follows the cursor until release (a plain click is just the degenerate zero-move case). */
  function onRulerPointerDown(e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    scrubbingRef.current = true
    const scrubEnd = (totalWidth - LABEL_WIDTH) / pxPerSecond
    let pointerX = e.clientX
    let snap = !(e.metaKey || e.ctrlKey)
    let raf = 0

    /** The playhead follows the pointer, held inside the visible lane: past an edge the timeline
     *  scrolls instead, and the playhead rides along at that edge. */
    function follow() {
      const el = wrapRef.current
      // Never past the end of the timeline: the playhead line would widen the scroll area and
      // auto-scroll would run on into empty space.
      const end = (n: number) => {
        const marker = snap ? nearestSnap(markerTimes(useProjectStore.getState().project), n, PLAYHEAD_SNAP_PX / pxPerSecond) : null
        setPlayhead(Math.min(marker ?? n, scrubEnd))
      }
      if (!el) return end(timeAt(pointerX))
      const r = el.getBoundingClientRect()
      const laneLeft = r.left + LABEL_WIDTH
      end(timeAt(Math.min(Math.max(pointerX, laneLeft), r.right - 1)))
    }
    function tick() {
      raf = 0
      const el = wrapRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      const laneLeft = r.left + LABEL_WIDTH
      let step = 0
      if (pointerX > r.right - SCRUB_SCROLL_ZONE) step = Math.min(SCRUB_SCROLL_MAX, (pointerX - (r.right - SCRUB_SCROLL_ZONE)) / 2 + 2)
      else if (pointerX < laneLeft + SCRUB_SCROLL_ZONE) step = -Math.min(SCRUB_SCROLL_MAX, (laneLeft + SCRUB_SCROLL_ZONE - pointerX) / 2 + 2)
      if (step === 0) return
      el.scrollLeft += step
      follow()
      // Keep scrolling while the pointer rests in the edge zone (mousemove doesn't fire while
      // it's still); stops on release or when the pointer moves back out of the zone.
      raf = requestAnimationFrame(tick)
    }
    function onMove(ev: MouseEvent) {
      pointerX = ev.clientX
      snap = !(ev.metaKey || ev.ctrlKey)
      follow()
      if (!raf) raf = requestAnimationFrame(tick)
    }
    function onUp() {
      if (raf) cancelAnimationFrame(raf)
      scrubbingRef.current = false
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    follow()
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** The row under client Y (nearest row centre). */
  function rowAt(d: { trackRowY: number[]; trackRowIds: string[] }, clientY: number): string | null {
    let id: string | null = null
    let best = Infinity
    d.trackRowY.forEach((y, i) => {
      const dist = Math.abs(clientY - y)
      if (dist < best) {
        best = dist
        id = d.trackRowIds[i]
      }
    })
    return id
  }

  /**
   * Where the clip being dragged would land, resolved live from the pointer (CapCut's model: the
   * ghost you see is exactly what the drop does).
   *  - Main video track (magnet on): an insertion point between its clips; the clips part to show the gap.
   *  - Overlay video / audio / text, and the main track with its magnet off: the dragged start, snapped to edges / the playhead.
   *  - Effect layers: any effect row, or a new one when another layer is in the way.
   *  - A video dropped on top of another video on an overlay track, or onto a text row, goes on a
   *    new overlay track instead.
   */
  function resolveClipDrag(d: DragState): ClipDropTarget {
    const st = useProjectStore.getState()
    const project = st.project
    const source = project.tracks.find((t) => t.id === d.sourceTrackId)
    const clip = source?.clips.find((c) => c.id === d.clipId)
    const targetId = rowAt(d, d.pointerY)
    const target = project.tracks.find((t) => t.id === targetId)
    if (!source || !clip || !target) return { kind: 'none' }
    const raw = Math.max(0, d.clipStartPx + d.dx) / pxPerSecond
    const snapped = d.snap ? snapFreeStart(project, raw, clip.duration, pxPerSecond, st.playhead, [clip.id, ...(linkage ? linkedClipIds(project, [clip.id]) : [])]) : { start: raw, snapTime: null }
    if (source.type === 'video') {
      if (target.type === 'text' || target.type === 'effect') return { kind: 'newTrack', start: snapped.start, snapTime: snapped.snapTime }
      if (target.type !== 'video' || target.locked) return { kind: 'none' }
      if (isMagneticTrack(project, target.id)) {
        const siblings = target.clips.filter((c) => c.id !== d.clipId)
        const shift = mainRemovalShift(target, d.clipId)
        let index = siblings.length
        for (let i = 0; i < siblings.length; i++) {
          const vs = siblings[i].start - shift(siblings[i])
          if (raw < vs + siblings[i].duration / 2) {
            index = i
            break
          }
        }
        const gapStart = index < siblings.length ? siblings[index].start - shift(siblings[index]) : siblings.reduce((m, c) => Math.max(m, c.start - shift(c) + c.duration), 0)
        return { kind: 'main', trackId: target.id, index, gapStart }
      }
      const end = snapped.start + clip.duration
      const overlaps = target.clips.some((c) => c.id !== d.clipId && c.start < end - 1e-6 && c.start + c.duration > snapped.start + 1e-6)
      if (overlaps) return { kind: 'newTrack', start: snapped.start, snapTime: snapped.snapTime }
      return { kind: 'free', trackId: target.id, start: snapped.start, snapTime: snapped.snapTime }
    }
    if (source.type === 'effect') {
      // A layer keeps to effect rows, and gets a new one where another layer is in the way.
      const row = target.type === 'effect' && !target.locked ? target : source
      const end = snapped.start + clip.duration
      if (row.clips.some((c) => c.id !== d.clipId && c.start < end - 1e-6 && c.start + c.duration > snapped.start + 1e-6)) return { kind: 'newTrack', start: snapped.start, snapTime: snapped.snapTime }
      return { kind: 'free', trackId: row.id, start: snapped.start, snapTime: snapped.snapTime }
    }
    if (target.type !== source.type || target.locked) return { kind: 'none' }
    return { kind: 'free', trackId: target.id, start: snapped.start, snapTime: snapped.snapTime }
  }

  /** On the main track, how far each clip moves left once `removedId` (being dragged off) leaves. */
  function mainRemovalShift(track: Track, removedId: string | null): (c: Clip) => number {
    const removed = removedId ? track.clips.find((c) => c.id === removedId) : undefined
    if (!removed) return () => 0
    return (c) => (c.start > removed.start ? removed.duration : 0)
  }

  function onClipPointerDown(e: React.MouseEvent, clip: Clip, track: Track) {
    e.stopPropagation()
    // Right button: keep a multi-selection the clip belongs to (the context menu acts on it).
    if (e.button === 2) {
      if (!selectedIds.includes(clip.id)) selectClip(clip.id)
      return
    }
    // Cmd/Ctrl/Shift-click adds to (or removes from) the selection, no drag.
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      toggleClipSelection(clip.id)
      return
    }
    selectClip(clip.id)
    setSelectedTransition(null)
    const rows = rowTracks.map((t) => {
      const el = trackRowRefs.current.get(t.id)
      const rect = el?.getBoundingClientRect()
      return rect ? rect.top + rect.height / 2 : 0
    })
    const initial: DragState = {
      clipId: clip.id,
      sourceTrackId: track.id,
      pointerStartX: e.clientX,
      pointerStartY: e.clientY,
      clipStartPx: clip.start * pxPerSecond,
      dx: 0,
      trackRowY: rows,
      trackRowIds: rowTracks.map((t) => t.id),
      snap: true,
      pointerY: e.clientY,
      grabX: e.clientX - (e.currentTarget as HTMLElement).getBoundingClientRect().left,
      grabY: e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top,
      clipHeight: (e.currentTarget as HTMLElement).getBoundingClientRect().height
    }
    dragRef.current = initial
    setDrag(initial)

    function onMove(ev: MouseEvent) {
      if (!dragRef.current) return
      dragRef.current = { ...dragRef.current, dx: ev.clientX - dragRef.current.pointerStartX, pointerY: ev.clientY, snap: snapOn(ev) }
      setDrag(dragRef.current)
    }
    function onUp(ev: MouseEvent) {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      const d = dragRef.current
      dragRef.current = null
      setDrag(null)
      if (!d) return
      // A plain click shouldn't count as a move (it would mark the project dirty for nothing).
      if (Math.abs(ev.clientX - d.pointerStartX) < 3 && Math.abs(ev.clientY - d.pointerStartY) < 3) return
      const target = resolveClipDrag({ ...d, dx: ev.clientX - d.pointerStartX, pointerY: ev.clientY, snap: snapOn(ev) })
      if (target.kind === 'main') reorderVideoClip(d.clipId, target.trackId, target.index)
      else if (target.kind === 'free') moveFreeClip(d.clipId, target.start, target.trackId)
      else if (target.kind === 'newTrack') moveClipToNewTrack(d.clipId, target.start)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /**
   * Edge trim. The edge follows the pointer's travel from where it was grabbed (grabbing never
   * jumps it to the cursor), only after a few px of movement, and snaps to clip edges and the
   * playhead. trimClip works on the clip as it is now, so the requested time is derived from the
   * total travel minus what's already applied: a start trim on the magnetic main track doesn't
   * move the clip's start, and recomputing from the live clip used to re-apply the whole drag
   * on every move (the trim ran away from the cursor). One undo step per gesture.
   */
  function onTrimPointerDown(e: React.MouseEvent, clip: Clip, edge: 'start' | 'end') {
    e.stopPropagation()
    e.preventDefault()
    selectClip(clip.id)
    setTrim({ clipId: clip.id, edge })
    beginLinkedDrag()
    const before = useProjectStore.getState().project
    const orig = { start: clip.start, duration: clip.duration }
    const startX = e.clientX
    let started = false
    const edgeTime0 = edge === 'start' ? orig.start : orig.start + orig.duration
    const targets: number[] = [useProjectStore.getState().playhead, ...markerTimes(before)]
    for (const t of before.tracks) for (const c of t.clips) if (c.id !== clip.id) targets.push(c.start, c.start + c.duration)

    function onMove(ev: MouseEvent) {
      const dx = ev.clientX - startX
      if (!started && Math.abs(dx) < TRIM_DEADZONE_PX) return
      started = true
      let want = edgeTime0 + dx / pxPerSecond
      let snapTime: number | null = null
      if (snapOn(ev)) {
        let best = TRIM_SNAP_PX / pxPerSecond
        for (const t of targets) {
          if (Math.abs(t - want) <= best) {
            best = Math.abs(t - want)
            snapTime = t
          }
        }
        if (snapTime !== null) want = snapTime
      }
      setTrimSnap(snapTime)
      const cur = useProjectStore.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id)
      if (!cur) return
      if (edge === 'start') {
        const wantDelta = want - orig.start
        const applied = orig.duration - cur.duration
        trimClip(clip.id, 'start', cur.start + (wantDelta - applied))
      } else {
        trimClip(clip.id, 'end', cur.start + (want - orig.start))
      }
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setTrim(null)
      setTrimSnap(null)
      endLinkedDrag()
      if (started) recordUndoPoint(before)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** Audio clips: CapCut's volume line. Drag it up/down (middle = 100%, top = 200%, bottom = mute);
   *  the waveform scales live. One undo step per gesture. */
  function onVolumePointerDown(e: React.MouseEvent, clip: Clip, clipHeight: number) {
    if (clip.kind !== 'media') return
    e.stopPropagation()
    e.preventDefault()
    selectClip(clip.id)
    const before = useProjectStore.getState().project
    const startY = e.clientY
    const at = useProjectStore.getState().playhead - clip.start
    const v0 = clipVolumeAt(clip, at)
    setVolumeDrag({ clipId: clip.id })
    function onMove(ev: MouseEvent) {
      // The full clip height spans 0..200%.
      const v = Math.min(2, Math.max(0, v0 - ((ev.clientY - startY) / Math.max(20, clipHeight)) * 2))
      // With volume keyframes the whole line moves.
      updateMediaClipProps(clip.id, offsetVolume(clip as MediaClip, Math.round(v * 100) / 100 - v0))
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setVolumeDrag(null)
      recordUndoPoint(before)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** Fade handles (CapCut): drag the dot at a clip's top corner inward to fade it in / out. The
   *  two fades never overlap. One undo step per gesture.
   *  `audio`: the handles on a video clip's waveform strip, which fade only the sound
   *  (audioFadeIn / audioFadeOut, starting from the fade the sound currently follows). */
  function onFadePointerDown(e: React.MouseEvent, clip: Clip, which: 'in' | 'out', audio = false) {
    if (clip.kind !== 'media') return
    e.stopPropagation()
    e.preventDefault()
    selectClip(clip.id)
    const before = useProjectStore.getState().project
    const startX = e.clientX
    const fadesOf = (c: MediaClip) => (audio ? clipAudioFades(c) : { fadeIn: c.fadeIn ?? 0, fadeOut: c.fadeOut ?? 0 })
    const f0 = which === 'in' ? fadesOf(clip).fadeIn : fadesOf(clip).fadeOut
    setFadeDrag({ clipId: clip.id, which, audio })
    function onMove(ev: MouseEvent) {
      const cur = useProjectStore.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id)
      if (!cur || cur.kind !== 'media') return
      const dx = (ev.clientX - startX) / pxPerSecond
      const other = which === 'in' ? fadesOf(cur).fadeOut : fadesOf(cur).fadeIn
      const v = Math.min(Math.max(0, f0 + (which === 'in' ? dx : -dx)), Math.max(0, cur.duration - other))
      const rounded = Math.round(v * 100) / 100
      if (audio) {
        // Keep an explicit 0 so a sound fade dragged away doesn't fall back to the picture fade.
        updateMediaClipProps(clip.id, which === 'in' ? { audioFadeIn: rounded } : { audioFadeOut: rounded })
      } else {
        updateMediaClipProps(clip.id, which === 'in' ? { fadeIn: rounded || undefined } : { fadeOut: rounded || undefined })
      }
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setFadeDrag(null)
      recordUndoPoint(before)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** Rectangle (marquee) selection from an empty spot in the lanes. ⇧/⌘ adds to the selection. A
   *  plain click without dragging clears the selection, as before. */
  function onLanePointerDown(e: React.MouseEvent) {
    if (e.button !== 0) return
    const body = bodyRef.current
    if (!body) return
    const additive = e.shiftKey || e.metaKey || e.ctrlKey
    const base = additive ? selectionOf(useProjectStore.getState()) : []
    const b = body.getBoundingClientRect()
    const x0 = e.clientX - b.left
    const y0 = e.clientY - b.top
    let moved = false
    function onMove(ev: MouseEvent) {
      const bb = body!.getBoundingClientRect()
      const x1 = ev.clientX - bb.left
      const y1 = ev.clientY - bb.top
      if (!moved && Math.hypot(x1 - x0, y1 - y0) < 4) return
      moved = true
      setMarquee({ x0, y0, x1, y1 })
      const left = Math.min(ev.clientX, x0 + bb.left)
      const right = Math.max(ev.clientX, x0 + bb.left)
      const top = Math.min(ev.clientY, y0 + bb.top)
      const bottom = Math.max(ev.clientY, y0 + bb.top)
      const hit: string[] = []
      body!.querySelectorAll<HTMLElement>('.track-row:not(.is-locked) .clip[data-clip-id]').forEach((el) => {
        const r = el.getBoundingClientRect()
        if (r.right > left && r.left < right && r.bottom > top && r.top < bottom) hit.push(el.dataset.clipId!)
      })
      setSelection([...new Set([...base, ...hit])])
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      setMarquee(null)
      if (!moved && !additive) selectClip(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** CapCut-style attached-effect badge: the first effect's name plus a count; click to reveal it
   *  in the Inspector. An effect whose type this build doesn't know is flagged as lost. */
  function renderEffectBadge(clip: Extract<Clip, { kind: 'media' }>) {
    const effects = clip.effects ?? []
    const first = effects[0]
    const entry = effectCatalogEntry(first.type)
    const lost = effects.some((fx) => !effectCatalogEntry(fx.type))
    const names = effects.map((fx) => effectCatalogEntry(fx.type)?.label ?? `${fx.type} (lost)`)
    return (
      <span
        className={`clip-effect-badge ${lost ? 'lost' : ''} ${activeEffects(clip) ? '' : 'off'}`}
        title={`Effects${activeEffects(clip) ? '' : ' (switched off)'}: ${names.join(', ')}. Click to edit.`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          focusEffect(clip.id, first.id)
        }}
      >
        {lost ? '⚠ ' : ''}Effect: {entry?.label ?? 'Lost effect'}
        {effects.length > 1 ? ` +${effects.length - 1}` : ''}
      </span>
    )
  }

  /** CapCut-style transition block over a cut: a translucent grey segment centred on the cut,
   *  icon in the middle, edge handles that stretch it symmetrically (longer = slower). */
  function renderTransitionBlock(block: TransitionBlock) {
    const live = transResize?.clipId === block.clipId ? transResize.duration : block.duration
    const width = live * pxPerSecond
    const left = (block.mid - live / 2) * pxPerSecond
    const label = TRANSITION_CATALOG.find((t) => t.type === block.type)?.label ?? block.type
    const selected = selectedClipId === block.clipId && selectedTransition === block.clipId

    function onHandleDown(e: React.MouseEvent) {
      e.stopPropagation()
      e.preventDefault()
      selectClip(block.clipId)
      setSelectedTransition(block.clipId)
      let latest = block.duration
      setTransResize({ clipId: block.clipId, duration: latest })
      function onMove(ev: MouseEvent) {
        latest = resizedTransitionDuration(block, timeAt(ev.clientX))
        setTransResize({ clipId: block.clipId, duration: latest })
      }
      function onUp() {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        setTransResize(null)
        // One undo step for the whole gesture.
        if (Math.abs(latest - block.duration) > 1e-3) setClipTransition(block.clipId, { type: block.type, duration: latest })
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    }

    return (
      <div
        key={`tr-${block.clipId}`}
        className={`transition-block ${selected ? 'selected' : ''} ${transResize?.clipId === block.clipId ? 'resizing' : ''}`}
        style={{ left, width: Math.max(width, 4) }}
        title={`${label} · ${live.toFixed(2)}s. Drag an edge to make it faster or slower.`}
        onMouseDown={(e) => {
          e.stopPropagation()
          selectClip(block.clipId)
          setSelectedTransition(block.clipId)
        }}
      >
        {width >= 20 && (
          <svg className="transition-block-icon" viewBox="0 0 18 18" width="18" height="18" aria-hidden>
            <path d="M3 6.5h10.5L11 4M15 11.5H4.5L7 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        <div className="transition-handle left" onMouseDown={onHandleDown} />
        <div className="transition-handle right" onMouseDown={onHandleDown} />
        {transResize?.clipId === block.clipId && <span className="transition-readout">{live.toFixed(1)}s</span>}
      </div>
    )
  }

  // The live drop target of a clip drag (null until the pointer has actually moved).
  const dragTarget = drag && (Math.abs(drag.dx) >= 3 || Math.abs(drag.pointerY - drag.pointerStartY) >= 3) ? resolveClipDrag(drag) : null
  const draggedClip = drag ? project.tracks.flatMap((t) => t.clips).find((c) => c.id === drag.clipId) ?? null : null

  /** How far a clip is drawn from its real start while something is hovering: on the main track
   *  the clips part to open a gap where the dragged clip / bin media will go, and close up behind
   *  a main-track clip being dragged away. */
  function gapShift(clip: Clip, track: Track): number {
    if (!isMagneticTrack(project, track.id)) return 0
    let shift = 0
    if (drag && dragTarget && draggedClip && drag.sourceTrackId === track.id) shift -= mainRemovalShift(track, drag.clipId)(clip)
    if (dragTarget?.kind === 'main' && dragTarget.trackId === track.id && draggedClip) {
      const siblings = track.clips.filter((c) => c.id !== draggedClip.id)
      const order = siblings.indexOf(clip)
      if (order >= dragTarget.index) shift += draggedClip.duration
    }
    if (mediaGhost && !mediaGhost.newTrack && mediaGhost.trackId === track.id && clip.start >= mediaGhost.start - 1e-6) shift += mediaGhost.duration
    return shift
  }

  function renderClip(clip: Clip, track: Track, inset: { left: number; right: number } = { left: 0, right: 0 }) {
    const isDraggingThis = drag?.clipId === clip.id && dragTarget !== null
    // A main-track clip being dragged leaves its slot (the roll closes up; the ghost shows where
    // it will go). Elsewhere the original stays, dimmed, until the drop.
    if (isDraggingThis && isMagneticTrack(project, track.id)) return null
    // Clips next to a transition are drawn shortened by half of it, so they meet at the cut and
    // the transition block sits over the join (CapCut's look). Time positions are unchanged.
    const left = (clip.start + gapShift(clip, track)) * pxPerSecond + inset.left * pxPerSecond
    const width = Math.max((clip.duration - inset.left - inset.right) * pxPerSecond, 4)

    const asset = clip.kind === 'media' ? project.assets.find((a) => a.id === clip.assetId) : undefined
    const offline = clip.kind === 'media' && missingAssetIds.includes(clip.assetId)
    const name = clip.kind === 'text' ? clip.text : clip.kind === 'effect' ? effectNames(clip) : asset?.name ?? track.name
    const headerLabel = clip.kind === 'text' ? clip.text : `${name}  ${formatTimecode(clip.duration)}`

    // The portion of the source this clip shows, as fractions of the full source duration —
    // used to crop the waveform to the trimmed window so it tracks trimming.
    let startFrac = 0
    let endFrac = 1
    if (clip.kind === 'media' && asset && asset.duration > 0) {
      startFrac = Math.min(1, Math.max(0, clip.trimIn / asset.duration))
      endFrac = Math.min(1, Math.max(startFrac + 1e-4, clip.trimOut / asset.duration))
      // Crop the decorations to the drawn (inset) part of the clip.
      if (clip.duration > 0 && (inset.left > 0 || inset.right > 0)) {
        const span = endFrac - startFrac
        const s0 = startFrac + (span * inset.left) / clip.duration
        const e0 = endFrac - (span * inset.right) / clip.duration
        startFrac = s0
        endFrac = Math.max(s0 + 1e-4, e0)
      }
    }

    // A filmstrip of distinct frames sliced from the asset's sprite sheet, tiled edge-to-edge
    // (no gaps) across the clip. Rendered as discrete tiles so it scales to any zoom without the
    // wide-background painting failure, and shows more frames the further you zoom in.
    const hasCover = showDecorations && clip.kind === 'media' && track.type !== 'audio' && !!asset?.cover
    const hasWaveform = showDecorations && clip.kind === 'media' && !!asset?.waveform && asset.waveform.peaks.length > 0
    const coverHeight = track.type === 'audio' ? 0 : coverRowHeight

    // Visible slice of this clip in clip-local px (what overlaps the scrolled viewport). Both the
    // filmstrip and waveform render only this slice, so an enormous clip at high zoom stays cheap
    // and never overflows a canvas/element size limit. A small margin pre-renders just offscreen.
    const VIRT_MARGIN = 256
    const clipBodyLeft = LABEL_WIDTH + left
    const visibleStart = Math.max(0, Math.min(width, scrollLeft - clipBodyLeft - VIRT_MARGIN))
    const visibleEnd = Math.max(0, Math.min(width, scrollLeft + wrapWidth - clipBodyLeft + VIRT_MARGIN))
    const anyVisible = visibleEnd > visibleStart

    return (
      <div
        key={clip.id}
        data-clip-id={clip.id}
        className={`clip ${clipClassName(clip, track)} ${hasCover ? 'has-cover' : ''} ${selectedIds.includes(clip.id) ? 'selected' : ''} ${clip.disabled ? 'disabled' : ''} ${offline ? 'offline' : ''} ${isDraggingThis ? 'drag-source' : ''} ${fxDrop?.resolution.kind === 'attach' && fxDrop.resolution.clipId === clip.id ? 'drop-attach' : ''}`}
        style={{ left, width, zIndex: 1 }}
        onMouseDown={(e) => onClipPointerDown(e, clip, track)}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setCtxMenu({ x: e.clientX, y: e.clientY, clipId: clip.id })
        }}
        title={clip.kind === 'text' ? clip.text : `${name} · ${clip.duration.toFixed(1)}s`}
      >
        {hasCover && anyVisible && (
          <FilmstripTiles
            cover={asset!.cover!}
            width={width}
            height={coverHeight}
            startFrac={startFrac}
            endFrac={endFrac}
            visibleStart={visibleStart}
            visibleEnd={visibleEnd}
          />
        )}
        <div
          className="clip-header"
          // Keep the title clear of a transition block covering this clip's head.
          style={inset.left > 0 ? { paddingLeft: inset.left * pxPerSecond + 6 } : undefined}
        >
          {offline && <span className="clip-offline-tag">Offline</span>}
          {clip.groupId && (
            <svg className="clip-group-mark" width="11" height="11" viewBox="0 0 24 24" aria-label="Grouped">
              <path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
            </svg>
          )}
          {clip.kind === 'media' && clip.effects && clip.effects.length > 0 && renderEffectBadge(clip)}
          <span className="clip-title">{headerLabel}</span>
        </div>
        {fxDrop?.resolution.kind === 'attach' && fxDrop.resolution.clipId === clip.id && (
          <div className="clip-drop-chip">+fx {payloadLabel(fxDrop.payload)}</div>
        )}
        {hasWaveform && anyVisible && (
          <WaveformCanvas
            peaks={asset!.waveform!.peaks}
            fullWidth={width}
            height={track.type === 'audio' ? audioWaveHeight : videoWaveHeight}
            startFrac={startFrac}
            endFrac={endFrac}
            visibleStart={visibleStart}
            visibleEnd={visibleEnd}
            gain={clip.kind === 'media' && !clip.volumeKeyframes?.length ? clip.volume : 1}
          />
        )}
        {clip.kind === 'media' && (() => {
          // Shaded triangles over the faded parts, and the two corner handles (CapCut).
          const fi = Math.min(clip.fadeIn ?? 0, clip.duration) * pxPerSecond
          const fo = Math.min(clip.fadeOut ?? 0, clip.duration) * pxPerSecond
          const offset = inset.left * pxPerSecond
          const fiX = Math.max(0, fi - offset)
          const foX = Math.max(0, fo - inset.right * pxPerSecond)
          return (
            <>
              {(fiX > 0 || foX > 0) && (
                <svg className="fade-shade" width={width} height="100%" preserveAspectRatio="none" viewBox={`0 0 ${width} 100`}>
                  {fiX > 0 && <polygon points={`0,0 ${fiX},0 0,100`} />}
                  {foX > 0 && <polygon points={`${width - foX},0 ${width},0 ${width},100`} />}
                </svg>
              )}
              <div
                className={`fade-handle in ${fi > 0 ? 'set' : ''} ${fadeDrag?.clipId === clip.id && !fadeDrag.audio && fadeDrag.which === 'in' ? 'active' : ''}`}
                style={{ left: Math.min(fiX, width - 8) }}
                title={fi > 0 ? `Fade in ${(clip.fadeIn ?? 0).toFixed(1)}s` : 'Drag to fade in'}
                onMouseDown={(e) => onFadePointerDown(e, clip, 'in')}
              />
              <div
                className={`fade-handle out ${fo > 0 ? 'set' : ''} ${fadeDrag?.clipId === clip.id && !fadeDrag.audio && fadeDrag.which === 'out' ? 'active' : ''}`}
                style={{ right: Math.min(foX, width - 8) }}
                title={fo > 0 ? `Fade out ${(clip.fadeOut ?? 0).toFixed(1)}s` : 'Drag to fade out'}
                onMouseDown={(e) => onFadePointerDown(e, clip, 'out')}
              />
              {fadeDrag?.clipId === clip.id && !fadeDrag.audio && (
                <span className="fade-chip" style={fadeDrag.which === 'in' ? { left: fiX + 10 } : { right: foX + 10 }}>
                  Fade {fadeDrag.which} {((fadeDrag.which === 'in' ? clip.fadeIn : clip.fadeOut) ?? 0).toFixed(1)}s
                </span>
              )}
            </>
          )
        })()}
        {track.type !== 'audio' && clip.kind === 'media' && hasWaveform && (() => {
          // The sound of a video clip, on its waveform strip: the same volume line and fade
          // handles a standalone audio clip has (CapCut). These fades are sound-only.
          const af = clipAudioFades(clip)
          const offset = inset.left * pxPerSecond
          const fiX = Math.max(0, Math.min(af.fadeIn, clip.duration) * pxPerSecond - offset)
          const foX = Math.max(0, Math.min(af.fadeOut, clip.duration) * pxPerSecond - inset.right * pxPerSecond)
          const active = (w: 'in' | 'out') => (fadeDrag?.clipId === clip.id && fadeDrag.audio && fadeDrag.which === w ? 'active' : '')
          return (
            <div className="clip-audio-strip" style={{ height: videoWaveHeight }}>
              {(fiX > 0 || foX > 0) && (
                <svg className="fade-shade" width={width} height="100%" preserveAspectRatio="none" viewBox={`0 0 ${width} 100`}>
                  {fiX > 0 && <polygon points={`0,0 ${fiX},0 0,100`} />}
                  {foX > 0 && <polygon points={`${width - foX},0 ${width},0 ${width},100`} />}
                </svg>
              )}
              <div
                className={`fade-handle audio in ${fiX > 0 ? 'set' : ''} ${active('in')}`}
                style={{ left: Math.min(fiX, width - 8) }}
                title={fiX > 0 ? `Sound fade in ${af.fadeIn.toFixed(1)}s` : 'Drag to fade the sound in'}
                onMouseDown={(e) => onFadePointerDown(e, clip, 'in', true)}
              />
              <div
                className={`fade-handle audio out ${foX > 0 ? 'set' : ''} ${active('out')}`}
                style={{ right: Math.min(foX, width - 8) }}
                title={foX > 0 ? `Sound fade out ${af.fadeOut.toFixed(1)}s` : 'Drag to fade the sound out'}
                onMouseDown={(e) => onFadePointerDown(e, clip, 'out', true)}
              />
              {fadeDrag?.clipId === clip.id && fadeDrag.audio && (
                <span className="fade-chip" style={fadeDrag.which === 'in' ? { left: fiX + 10 } : { right: foX + 10 }}>
                  Sound fade {fadeDrag.which} {(fadeDrag.which === 'in' ? af.fadeIn : af.fadeOut).toFixed(1)}s
                </span>
              )}
              {clip.volumeKeyframes?.length ? (
                <VolumeEnvelope clip={clip} insetLeft={inset.left} width={width} pxPerSecond={pxPerSecond} active={volumeDrag?.clipId === clip.id} onLineMouseDown={(e) => onVolumePointerDown(e, clip, videoWaveHeight)} />
              ) : (
                <div
                  className={`volume-line ${volumeDrag?.clipId === clip.id ? 'active' : ''}`}
                  style={{ top: `${(1 - Math.min(2, clip.volume) / 2) * 100}%` }}
                  onMouseDown={(e) => onVolumePointerDown(e, clip, videoWaveHeight)}
                  onDoubleClick={(e) => addVolumeKeyframeAt(e, clip, inset.left, pxPerSecond)}
                  title={`Volume ${Math.round(clip.volume * 100)}%. Drag up or down, double-click to add a point.`}
                >
                  {volumeDrag?.clipId === clip.id && <span className="volume-chip">{Math.round(clip.volume * 100)}%</span>}
                </div>
              )}
            </div>
          )
        })()}
        {track.type === 'audio' && clip.kind === 'media' && !!clip.volumeKeyframes?.length && (
          <VolumeEnvelope clip={clip} insetLeft={inset.left} width={width} pxPerSecond={pxPerSecond} active={volumeDrag?.clipId === clip.id} onLineMouseDown={(e) => onVolumePointerDown(e, clip, (e.currentTarget.closest('.clip')?.clientHeight ?? rowHeight) - 4)} />
        )}
        {track.type === 'audio' && clip.kind === 'media' && !clip.volumeKeyframes?.length && (
          <div
            className={`volume-line ${volumeDrag?.clipId === clip.id ? 'active' : ''}`}
            // Middle = 100%, top = 200%, bottom = muted.
            style={{ top: `${(1 - Math.min(2, clip.volume) / 2) * 100}%` }}
            onMouseDown={(e) => onVolumePointerDown(e, clip, (e.currentTarget.parentElement?.clientHeight ?? rowHeight) - 4)}
            onDoubleClick={(e) => addVolumeKeyframeAt(e, clip, inset.left, pxPerSecond)}
            title={`Volume ${Math.round(clip.volume * 100)}%. Drag up or down, double-click to add a point.`}
          >
            {volumeDrag?.clipId === clip.id && <span className="volume-chip">{Math.round(clip.volume * 100)}%</span>}
          </div>
        )}
        {track.type !== 'audio' && <KeyframeMarkers clip={clip} kind="transform" insetLeft={inset.left} width={width} pxPerSecond={pxPerSecond} />}
        {track.type === 'video' && !hasWaveform && <KeyframeMarkers clip={clip} kind="volume" insetLeft={inset.left} width={width} pxPerSecond={pxPerSecond} />}
        <div className="trim-handle left" style={{ width: Math.min(TRIM_HANDLE_PX, width / 3) }} onMouseDown={(e) => onTrimPointerDown(e, clip, 'start')} />
        <div className="trim-handle right" style={{ width: Math.min(TRIM_HANDLE_PX, width / 3) }} onMouseDown={(e) => onTrimPointerDown(e, clip, 'end')} />
      </div>
    )
  }

  // Adaptive ruler ticks. Pick the smallest "nice" step (in seconds) that keeps tick labels at
  // least MIN_TICK_PX apart at the current zoom, with short unlabeled marks subdividing it. Each
  // entry is [labeled step, minor marks per step], the count chosen so minors land on round times.
  const MIN_TICK_PX = 80
  const STEP_LADDER: [number, number][] = [
    [1, 10], [2, 10], [5, 10], [10, 10], [15, 5], [30, 10], [60, 6], [120, 8], [300, 10], [600, 10], [900, 5], [1800, 6], [3600, 6]
  ]
  const [tickStep, minorPerMajor] = STEP_LADDER.find(([step]) => step * pxPerSecond >= MIN_TICK_PX) ?? STEP_LADDER[STEP_LADDER.length - 1]
  const minorStep = tickStep / minorPerMajor
  // The marks run the full width of the timeline, past the end of the project, like CapCut. Only
  // the ones on screen (plus a label's width either side) are rendered, so any zoom stays cheap.
  const RULER_OVERSCAN_PX = 200
  const rulerWidth = totalWidth - LABEL_WIDTH
  const minorPx = minorStep * pxPerSecond
  const firstMark = Math.max(0, Math.floor((scrollLeft - RULER_OVERSCAN_PX) / minorPx))
  const lastMark = Math.floor(Math.min(rulerWidth, scrollLeft + wrapWidth + RULER_OVERSCAN_PX) / minorPx)
  const marks: { t: number; major: boolean }[] = []
  for (let i = firstMark; i <= lastMark; i++) {
    marks.push({ t: Math.round(i * minorStep * 1000) / 1000, major: i % minorPerMajor === 0 })
  }

  /** Ruler tick label — always zero-padded MM:SS, matching the position/duration readout. */
  function tickLabel(seconds: number): string {
    return formatMMSS(seconds)
  }

  const mainRow = Math.max(0, rowTracks.findIndex((t) => isMainVideoTrack(project, t.id)))
  // While the timeline is empty, the space around the drop area takes drops too.
  const emptyTrack = isEmpty ? rowTracks[mainRow] : undefined
  const emptyDrop = emptyTrack && {
    onDragOver: (e: React.DragEvent) => onLaneDragOver(e, emptyTrack),
    onDragLeave: onLaneDragLeave,
    onDrop: (e: React.DragEvent) => void onLaneDrop(e, emptyTrack)
  }

  // The space above the rows takes effects, as a layer over everything (rows handle their own).
  const aboveRows = (e: React.DragEvent) => isFxDrag(e.dataTransfer) && !(e.target as HTMLElement).closest('.track-row')
  const aboveDrop = emptyDrop || {
    onDragOver: (e: React.DragEvent) => aboveRows(e) && onFxDragOver(e, null),
    onDragLeave: onLaneDragLeave,
    onDrop: (e: React.DragEvent) => aboveRows(e) && onFxDrop(e, null)
  }

  const renderRow = (track: Track) => (
      <div
        className={`track-row th-${trackHeightMode} ${track.locked ? 'is-locked' : ''} ${track.hidden ? 'is-hidden' : ''} ${track.muted ? 'is-muted' : ''} ${dropTrackId === track.id ? 'drop-active' : ''} ${fxDrop?.trackId === track.id && fxDrop.resolution.kind === 'reject' ? 'drop-reject' : ''}`}
        key={track.id}
        // Text/caption and effect rows are thin strips like CapCut's; media rows use the density setting.
        style={{ height: track.type === 'text' || track.type === 'effect' ? Math.min(rowHeight, TEXT_ROW_HEIGHT) : rowHeight }}
        onDragOver={(e) => onLaneDragOver(e, track)}
        onDragLeave={onLaneDragLeave}
        onDrop={(e) => void onLaneDrop(e, track)}
      >
        <TrackHeader track={track} />
        <div
          className="track-lane"
          ref={(el) => {
            if (el) trackRowRefs.current.set(track.id, el)
          }}
          style={{ width: totalWidth - LABEL_WIDTH }}
          onMouseDown={onLanePointerDown}
          onContextMenu={(e) => {
            e.preventDefault()
            setCtxMenu({ x: e.clientX, y: e.clientY, clipId: null })
          }}
        >
          {isEmpty && (
            <div className={`empty-drop ${mediaGhost || dropTrackId ? 'over' : ''}`} style={{ width: Math.max(0, wrapWidth - LABEL_WIDTH - 16) }}>
              {!(mediaGhost && mediaGhost.trackId === track.id) && (
                <>
                  {IconFilm}
                  <span>Drag media here and start creating</span>
                </>
              )}
            </div>
          )}
          {(() => {
            const insets = clipDrawInsets(track)
            return track.clips.map((clip) => renderClip(clip, track, insets.get(clip.id)))
          })()}
          {transitionBlocks(track).map(renderTransitionBlock)}
          {fxDrop?.trackId === track.id && fxDrop.resolution.kind === 'transition' && (() => {
            // CapCut's transition follow item: a rounded block as long as the transition,
            // centred on the cut, with a 16×12 icon shown only when it fits.
            const width = Math.max(fxDrop.resolution.duration * pxPerSecond, 6)
            return (
              <div className="cut-drop-marker" style={{ left: fxDrop.resolution.cutTime * pxPerSecond - width / 2, width }}>
                {width >= 16 && (
                  <svg className="cut-drop-icon" viewBox="0 0 16 12" width="16" height="12" aria-hidden>
                    <path d="M1 3h10l-3-2.5M15 9H5l3 2.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
                <span className="cut-drop-chip">
                  {payloadLabel(fxDrop.payload)} · {fxDrop.resolution.duration.toFixed(1)}s
                </span>
              </div>
            )
          })()}
          {dragTarget && draggedClip && (dragTarget.kind === 'main' || dragTarget.kind === 'free') && dragTarget.trackId === track.id && (
            <div
              className={`drop-ghost ${track.type === 'audio' ? 'audio' : 'video'}`}
              style={{ left: (dragTarget.kind === 'main' ? dragTarget.gapStart : dragTarget.start) * pxPerSecond, width: Math.max(draggedClip.duration * pxPerSecond, 4) }}
            >
              <div className="drop-ghost-chips">
                <span className="drop-ghost-chip">{formatTimecode(dragTarget.kind === 'main' ? dragTarget.gapStart : dragTarget.start)}</span>
              </div>
            </div>
          )}
          {mediaGhost?.trackId === track.id && !mediaGhost.newTrack && (
            <div
              className={`drop-ghost ${mediaGhost.kind}`}
              style={{ left: mediaGhost.start * pxPerSecond, width: Math.max(mediaGhost.duration * pxPerSecond, 4) }}
            >
              <div className="drop-ghost-chips">
                <span className="drop-ghost-chip">{mediaGhost.name}</span>
                <span className="drop-ghost-chip">{formatTimecode(mediaGhost.duration)}</span>
              </div>
            </div>
          )}
          {fxDrop?.resolution.kind === 'layer' && fxDrop.resolution.trackId === track.id && (
            <div className="drop-ghost effect" style={{ left: fxDrop.resolution.start * pxPerSecond, width: Math.max(fxDrop.resolution.duration * pxPerSecond, 4) }}>
              <div className="drop-ghost-chips">
                <span className="drop-ghost-chip">{payloadLabel(fxDrop.payload)}</span>
              </div>
            </div>
          )}
          {fxDrop?.trackId === track.id && fxDrop.resolution.kind === 'reject' && (
            <div className="drop-reject-chip" style={{ left: Math.max(0, fxDrop.laneX) }}>
              {fxDrop.resolution.reason}
            </div>
          )}
        </div>
      </div>
  )

  return (
    <div className="timeline-wrap">
      {ctxMenu && <ClipContextMenu x={ctxMenu.x} y={ctxMenu.y} clipId={ctxMenu.clipId} onClose={() => setCtxMenu(null)} />}
      <div className="timeline-toolbar">
        <div className="tl-tools">
          <ToolButton icon={IconUndo} label="Undo" shortcut="⌘Z" disabled={!canUndo} onClick={undo} />
          <ToolButton icon={IconRedo} label="Redo" shortcut="⌘⇧Z" disabled={!canRedo} onClick={redo} />
          <span className="tl-sep" />
          <ToolButton icon={IconSplit} label="Split" shortcut="⌘B" disabled={!selectedClipId} onClick={splitClipAtPlayhead} />
          <ToolButton icon={IconDelete} label="Delete" shortcut="⌫" disabled={!selectedClipId} onClick={deleteSelection} />
          <span className="tl-sep" />
          <ToolButton icon={IconMirror} label="Mirror" shortcut="⌘M" disabled={!canTransform} onClick={() => selectedClipId && toggleClipFlipH(selectedClipId)} />
          <ToolButton icon={IconRotate} label="Flip" shortcut="⌘⇧F" disabled={!canTransform} onClick={() => selectedClipId && rotateClip(selectedClipId, 90)} />
          <ToolButton icon={IconFreeze} label="Freeze frame" shortcut={keys('⇧F')} disabled={!canFreeze} onClick={() => selectedClipId && insertFreezeFrame(selectedClipId)} />
          <ToolButton icon={IconSplitScreen} label="Split screen (select two clips)" disabled={!canSplit} onClick={splitScreen} />
          <span className="tl-sep" />
          <ToolButton icon={IconAddVideo} label="Add video track" onClick={() => addTrack('video')} />
          <ToolButton icon={IconAddAudio} label="Add audio track" onClick={() => addTrack('audio')} />
          <VoiceoverButton />
        </div>
        <span className="tl-spacer" />
        <div className="tl-tools">
          <ToolButton icon={IconMagnet} label="Main track magnet" shortcut="P" active={magnet} onClick={() => setMainMagnet(!magnet)} />
          <ToolButton icon={IconSnap} label="Auto snapping" shortcut="N" active={snapping} onClick={() => setSnapping(!snapping)} />
          <ToolButton icon={IconLink} label="Linkage" shortcut={keys('⌘L')} active={linkage} onClick={() => setLinkage(!linkage)} />
          <span className="tl-sep" />
          <ToolButton icon={IconZoomFit} label="Zoom to fit" shortcut={keys('⇧Z')} onClick={zoomToFit} />
        </div>
        <span style={{ color: 'var(--text-dim)' }}>Zoom</span>
        <Slider className="tl-zoom" min={minPxPerSecond} max={maxPxPerSecond} value={pxPerSecond} onChange={(v) => setZoom(Math.max(minPxPerSecond, v))} />
        <span className="tl-sep" />
        <div className="tl-rowheight" title="Track row height">
          {(['short', 'default', 'tall'] as TrackHeightMode[]).map((mode) => (
            <button
              key={mode}
              className={`tl-rowheight-btn ${trackHeightMode === mode ? 'active' : ''}`}
              onClick={() => setTrackHeight(mode)}
              title={`${mode[0].toUpperCase()}${mode.slice(1)} rows`}
            >
              {mode === 'short' ? '▬' : mode === 'default' ? '▭' : '▢'}
            </button>
          ))}
        </div>
      </div>
      {/* Only this part scrolls: the toolbar above stays put, and the ruler sticks to its top. */}
      <div className="timeline-scroll" ref={wrapRef}>
      <div className={`timeline-body ${dragTarget || mediaGhost ? 'parting' : ''}`} ref={bodyRef} style={{ width: totalWidth }}>
        <div className="ruler" onMouseDown={onRulerPointerDown}>
          {/* Sticky corner above the track labels, so ticks and the playhead handle slide under it. */}
          <div className="ruler-corner" onMouseDown={(e) => e.stopPropagation()} />
          <div
            className={`playhead-handle ${mediaGhost?.snapKind === 'playhead' ? 'snapped' : ''}`}
            style={{ left: LABEL_WIDTH + playhead * pxPerSecond }}
            onMouseDown={onRulerPointerDown}
            title="Drag to scrub"
          />
          {marks.map(({ t, major }) => (
            <div
              key={t}
              className={`ruler-mark ${major ? 'major' : 'minor'}`}
              style={{ left: LABEL_WIDTH + t * pxPerSecond }}
            >
              {major && <span className="ruler-label">{tickLabel(t)}</span>}
            </div>
          ))}
          <TimelineMarkers pxPerSecond={pxPerSecond} offset={LABEL_WIDTH} viewStart={scrollLeft} viewEnd={scrollLeft + wrapWidth} />
        </div>
        {/* Equal space above and below puts the main track in the vertical middle. The label
            columns carry the header strip through that space. */}
        <div className="track-group above" {...aboveDrop}>
          <div className="track-filler" aria-hidden>
            <div className="track-label" />
          </div>
          {rowTracks.slice(0, mainRow).map(renderRow)}
        </div>
        {rowTracks.slice(mainRow, mainRow + 1).map(renderRow)}
        <div className="track-group" {...emptyDrop}>
          {rowTracks.slice(mainRow + 1).map(renderRow)}
          <div className="track-filler" aria-hidden>
            <div className="track-label" />
          </div>
        </div>
        {dragTarget && (dragTarget.kind === 'free' || dragTarget.kind === 'newTrack') && dragTarget.snapTime != null && (
          <div className="drop-snap-line" style={{ left: LABEL_WIDTH + dragTarget.snapTime * pxPerSecond }} />
        )}
        {trimSnap != null && <div className="drop-snap-line" style={{ left: LABEL_WIDTH + trimSnap * pxPerSecond }} />}
        {(() => {
          // "New track" ghost: a video landing on top of another video (or on a text row) gets its
          // own overlay track, drawn as an insertion line above the topmost video row. A new effect
          // layer shows the same way.
          const layer = fxDrop?.resolution.kind === 'layer' && !fxDrop.resolution.trackId ? fxDrop.resolution : null
          const ghostStart = dragTarget?.kind === 'newTrack' ? dragTarget.start : mediaGhost?.newTrack ? mediaGhost.start : layer ? layer.start : null
          const ghostDur = dragTarget?.kind === 'newTrack' ? draggedClip?.duration ?? 0 : mediaGhost?.newTrack ? mediaGhost.duration : layer?.duration ?? 0
          if (ghostStart == null) return null
          const topVideo = rowTracks.find((t) => t.type === 'video' || t.type === 'effect')
          const lane = topVideo ? trackRowRefs.current.get(topVideo.id) : undefined
          const body = bodyRef.current
          if (!lane || !body) return null
          const y = lane.getBoundingClientRect().top - body.getBoundingClientRect().top
          return (
            <div className="new-track-ghost" style={{ top: y - 2 }}>
              <div className="new-track-ghost-clip" style={{ left: LABEL_WIDTH + ghostStart * pxPerSecond, width: Math.max(ghostDur * pxPerSecond, 4) }}>
                <span className="drop-ghost-chip">{layer && fxDrop ? `${payloadLabel(fxDrop.payload)} over everything below` : 'New track'}</span>
              </div>
            </div>
          )
        })()}
        {drag && dragTarget && draggedClip && bodyRef.current && (() => {
          // The dragged clip itself, glued to the cursor; the grey ghost shows where it will land.
          const b = bodyRef.current.getBoundingClientRect()
          const srcTrack = project.tracks.find((t) => t.id === drag.sourceTrackId)
          const a = draggedClip.kind === 'media' ? project.assets.find((x) => x.id === draggedClip.assetId) : undefined
          return (
            <div
              className={`clip drag-float ${srcTrack ? clipClassName(draggedClip, srcTrack) : ''}`}
              style={{
                left: drag.pointerStartX - b.left + drag.dx - drag.grabX,
                top: drag.pointerY - b.top - drag.grabY,
                width: Math.max(draggedClip.duration * pxPerSecond, 4),
                height: drag.clipHeight,
                bottom: 'auto'
              }}
            >
              <div className="clip-header">
                <span className="clip-title">{draggedClip.kind === 'text' ? draggedClip.text : draggedClip.kind === 'effect' ? effectNames(draggedClip) : a?.name ?? ''}</span>
              </div>
            </div>
          )
        })()}
        {marquee && (
          <div
            className="timeline-marquee"
            style={{ left: Math.min(marquee.x0, marquee.x1), top: Math.min(marquee.y0, marquee.y1), width: Math.abs(marquee.x1 - marquee.x0), height: Math.abs(marquee.y1 - marquee.y0) }}
          />
        )}
        {mediaGhost?.snapTime != null && mediaGhost.snapKind !== 'playhead' && (
          <div className="drop-snap-line" style={{ left: LABEL_WIDTH + mediaGhost.snapTime * pxPerSecond }} />
        )}
        <div className={`playhead ${mediaGhost?.snapKind === 'playhead' ? 'snapped' : ''}`} style={{ left: LABEL_WIDTH + playhead * pxPerSecond }} />
      </div>
      </div>
    </div>
  )
}
