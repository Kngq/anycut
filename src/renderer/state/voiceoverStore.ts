import { v4 as uuid } from 'uuid'
import { create } from 'zustand'
import { projectDuration } from '@shared/types'
import { placeVoiceover } from '@shared/voiceover'
import { editProject } from '../editProject'
import { importAssets } from '../media'
import { useProjectStore } from './projectStore'
import { useToastStore } from './toastStore'

/**
 * Voiceover recording: opens the microphone, counts 3-2-1, records from the playhead while the
 * timeline plays, then saves the take and puts it on an audio track where it was started.
 */
export type VoiceoverPhase = 'closed' | 'opening' | 'ready' | 'countdown' | 'recording' | 'saving'

interface VoiceoverState {
  phase: VoiceoverPhase
  /** Seconds left in the countdown. */
  count: number
  /** performance.now() when recording began. */
  startedAt: number
  /** Silence the project's own sound while recording. */
  muteProject: boolean
  devices: { id: string; label: string }[]
  deviceId: string
}

const PREFS_KEY = 'anycut.voiceover'
function readPrefs(): { muteProject?: boolean; deviceId?: string } {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as { muteProject?: boolean; deviceId?: string }
  } catch {
    return {}
  }
}
function savePrefs() {
  const { muteProject, deviceId } = useVoiceover.getState()
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ muteProject, deviceId }))
  } catch {
    /* convenience only */
  }
}

export const useVoiceover = create<VoiceoverState>(() => ({
  phase: 'closed',
  count: 0,
  startedAt: 0,
  muteProject: readPrefs().muteProject ?? false,
  devices: [],
  deviceId: readPrefs().deviceId ?? ''
}))

const phase = () => useVoiceover.getState().phase
const toast = (kind: 'info' | 'error', message: string, ttl?: number) => useToastStore.getState().push(kind, message, ttl)

let stream: MediaStream | null = null
let audioCtx: AudioContext | null = null
let analyser: AnalyserNode | null = null
let samples = new Float32Array(1024)
let recorder: MediaRecorder | null = null
let chunks: Blob[] = []
let startTime = 0
let timer = 0
let unsubscribe: (() => void) | null = null
/** Goes up whenever the microphone is opened or closed, so a late answer can tell it's stale. */
let session = 0

/** Whether the preview should be silent right now. */
export function voiceoverMutesProject(): boolean {
  const s = useVoiceover.getState()
  return s.muteProject && (s.phase === 'countdown' || s.phase === 'recording')
}

function micProblem(err: unknown): string {
  switch (err instanceof DOMException ? err.name : '') {
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone found. Connect one and try again.'
    case 'NotAllowedError':
    case 'SecurityError':
      return 'anycut isn’t allowed to use the microphone. Allow it in your system’s privacy settings, then try again.'
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone couldn’t be started. Another app may be using it.'
    default:
      return `The microphone couldn’t be started: ${err instanceof Error ? err.message : String(err)}`
  }
}

function releaseMic() {
  session++
  stream?.getTracks().forEach((t) => {
    t.onended = null
    t.stop()
  })
  stream = null
  analyser = null
  void audioCtx?.close().catch(() => undefined)
  audioCtx = null
}

/** Opens the panel: asks for the microphone and starts the level meter. */
export async function openVoiceover(): Promise<void> {
  if (phase() !== 'closed' && phase() !== 'ready') return
  releaseMic()
  const mine = session
  useVoiceover.setState({ phase: 'opening' })
  try {
    if (!(await window.api.microphoneAccess())) throw new DOMException('refused', 'NotAllowedError')
    if (mine !== session) return
    const want = useVoiceover.getState().deviceId
    const media = await navigator.mediaDevices.getUserMedia({
      video: false,
      // `ideal`: a remembered microphone that's unplugged falls back to the default one.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, ...(want ? { deviceId: { ideal: want } } : {}) }
    })
    if (mine !== session) {
      media.getTracks().forEach((t) => t.stop())
      return
    }
    stream = media
    const track = media.getAudioTracks()[0]
    track.onended = onMicLost
    audioCtx = new AudioContext()
    analyser = audioCtx.createAnalyser()
    analyser.fftSize = 1024
    samples = new Float32Array(analyser.fftSize)
    audioCtx.createMediaStreamSource(media).connect(analyser)
    useVoiceover.setState({ phase: 'ready', deviceId: track.getSettings().deviceId ?? '' })
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId)
    if (mine === session) useVoiceover.setState({ devices: inputs.map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` })) })
  } catch (err) {
    if (mine !== session) return
    console.warn('[anycut] microphone unavailable', err)
    releaseMic()
    useVoiceover.setState({ phase: 'closed' })
    toast('error', micProblem(err), 9000)
  }
}

export function closeVoiceover() {
  if (phase() === 'saving') return
  discard()
  releaseMic()
  useVoiceover.setState({ phase: 'closed' })
}

export function setVoiceoverMute(muteProject: boolean) {
  useVoiceover.setState({ muteProject })
  savePrefs()
}

export function setVoiceoverDevice(deviceId: string) {
  useVoiceover.setState({ deviceId })
  savePrefs()
  void openVoiceover()
}

/** Loudest sample of the last moment, 0..1, for the meter. */
export function voiceoverLevel(): number {
  if (!analyser) return 0
  analyser.getFloatTimeDomainData(samples)
  let peak = 0
  for (const v of samples) peak = Math.max(peak, Math.abs(v))
  return Math.min(1, peak)
}

/** Record: 3, 2, 1, go. The take starts where the playhead is now. */
export function startVoiceover() {
  if (phase() !== 'ready' || !stream) return
  const st = useProjectStore.getState()
  st.setIsPlaying(false)
  st.setPlayhead(st.playhead) // also leaves a media-bin preview
  startTime = st.playhead
  const tick = (count: number) => {
    if (count === 0) return beginRecording()
    useVoiceover.setState({ phase: 'countdown', count })
    timer = window.setTimeout(() => tick(count - 1), 1000)
  }
  tick(3)
}

function beginRecording() {
  if (!stream) return
  chunks = []
  try {
    const type = 'audio/webm;codecs=opus'
    recorder = new MediaRecorder(stream, { ...(MediaRecorder.isTypeSupported(type) ? { mimeType: type } : {}), audioBitsPerSecond: 160000 })
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data)
    }
    recorder.onerror = () => stopVoiceover()
    recorder.onstop = () => void save()
    // The timeline starts when the recorder does, so the take lines up with what was playing.
    recorder.onstart = () => {
      const s = useProjectStore.getState()
      useVoiceover.setState({ phase: 'recording', startedAt: performance.now() })
      s.setPlayhead(startTime)
      if (startTime < projectDuration(s.project) - 0.05) s.setIsPlaying(true)
      // Pausing the timeline ends the take. Reaching the end of the project doesn't.
      unsubscribe = useProjectStore.subscribe((now, prev) => {
        if (prev.isPlaying && !now.isPlaying && now.playhead < projectDuration(now.project) - 0.05) stopVoiceover()
      })
    }
    recorder.start(1000)
  } catch (err) {
    recorder = null
    useVoiceover.setState({ phase: 'ready' })
    toast('error', `Couldn’t start recording: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Ends the countdown or the take. The take is kept. */
export function stopVoiceover() {
  window.clearTimeout(timer)
  if (phase() === 'countdown') {
    discard()
    useVoiceover.setState({ phase: 'ready' })
    return
  }
  if (phase() !== 'recording') return
  useVoiceover.setState({ phase: 'saving' })
  stopTimeline()
  // A recorder that already stopped by itself (microphone unplugged) has called onstop already.
  if (recorder && recorder.state !== 'inactive') recorder.stop()
}

/** Throws the countdown or the take away. */
export function cancelVoiceover() {
  if (phase() !== 'countdown' && phase() !== 'recording') return
  discard()
  useVoiceover.setState({ phase: 'ready' })
}

function stopTimeline() {
  unsubscribe?.()
  unsubscribe = null
  useProjectStore.getState().setIsPlaying(false)
}

function discard() {
  window.clearTimeout(timer)
  if (recorder) {
    recorder.onstart = recorder.onstop = recorder.onerror = recorder.ondataavailable = null
    if (recorder.state !== 'inactive') recorder.stop()
    recorder = null
  }
  chunks = []
  if (phase() === 'recording') stopTimeline()
}

/** The microphone was unplugged or taken away. A running take is saved (the recorder stops itself). */
function onMicLost() {
  toast('info', 'The microphone was disconnected.')
  if (phase() === 'recording') stopVoiceover()
  else if (phase() !== 'saving') closeVoiceover()
}

async function save() {
  if (phase() === 'recording') stopTimeline()
  useVoiceover.setState({ phase: 'saving' })
  const take = new Blob(chunks, { type: 'audio/webm' })
  const elapsed = (performance.now() - useVoiceover.getState().startedAt) / 1000
  recorder = null
  chunks = []
  try {
    if (take.size === 0) toast('info', 'Nothing was recorded.')
    else await addTake(take, elapsed)
  } catch (err) {
    toast('error', `Couldn’t save the voiceover: ${err instanceof Error ? err.message : String(err)}`, 12000)
  }
  if (stream?.active) useVoiceover.setState({ phase: 'ready' })
  else {
    releaseMic()
    useVoiceover.setState({ phase: 'closed' })
  }
}

async function addTake(take: Blob, elapsed: number) {
  const res = await window.api.saveVoiceover(new Uint8Array(await take.arrayBuffer()))
  if (!res.ok || !res.outputPath) throw new Error(res.error ?? 'unknown error')
  const { assets, rejected } = await importAssets([res.outputPath])
  if (!assets[0]) throw new Error(`${rejected[0]?.reason ?? 'the file couldn’t be read'} It was kept at ${res.outputPath}`)
  // An unconverted WebM take says neither that it's sound only nor how long it is.
  const asset = { ...assets[0], kind: 'audio' as const, hasAudio: true, duration: assets[0].duration || elapsed }
  let clipId = ''
  editProject((p) => {
    const placed = placeVoiceover(p, asset, startTime, uuid)
    clipId = placed.clipId
    return placed.project
  })
  useProjectStore.getState().selectClip(clipId)
}

/** Keyboard while recording: Space or Enter stops, Esc cancels, anything else is held back so an
 *  edit can't slip in. Returns true when the key was taken. */
export function voiceoverKeyDown(e: KeyboardEvent): boolean {
  const p = phase()
  if (p === 'ready' && e.key === 'Escape') {
    closeVoiceover()
    return true
  }
  if (p !== 'countdown' && p !== 'recording' && p !== 'saving') return false
  e.stopPropagation()
  if (e.metaKey || e.ctrlKey || e.altKey) return true // system shortcuts (quit, switch app) still work
  e.preventDefault()
  if (e.repeat) return true
  if (e.code === 'Space' || e.key === 'Enter') stopVoiceover()
  else if (e.key === 'Escape') cancelVoiceover()
  return true
}
