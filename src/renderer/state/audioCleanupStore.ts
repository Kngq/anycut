import { create } from 'zustand'
import { cleanedAudioPath, cleanupActive, normalizeCleanup, type CleanupSettings } from '@shared/audioCleanup'
import type { MediaClip, Project } from '@shared/types'
import { editProject, findMediaClip } from '../editProject'
import { useProjectStore } from './projectStore'
import { pushMediaError, useToastStore } from './toastStore'

/**
 * Sound clean-up in the renderer: the bakes in progress (per clip, so they carry on when another
 * clip is selected) and the baked files found to be missing, whose clips play their original sound
 * until redone. Session-only.
 */
interface CleanupJobState {
  jobId: string
  settings: CleanupSettings
  ratio: number
}

interface CleanupState {
  jobs: Record<string, CleanupJobState>
  missing: string[]
}

export const useAudioCleanup = create<CleanupState>(() => ({ jobs: {}, missing: [] }))

/** The cleaned file to play for a clip now, or undefined for the original sound. */
export function playableCleanup(clip: MediaClip): string | undefined {
  const path = cleanedAudioPath(clip)
  return path && !useAudioCleanup.getState().missing.includes(path) ? path : undefined
}

/** The clip has clean-up turned on but its file is gone. */
export function needsCleanupRedo(clip: MediaClip): boolean {
  return cleanupActive(clip.audioCleanup) && !playableCleanup(clip)
}

let listening = false
function listen() {
  if (listening) return
  listening = true
  window.api.onCleanAudioProgress((jobId, ratio) =>
    useAudioCleanup.setState((s) => {
      const entry = Object.entries(s.jobs).find(([, j]) => j.jobId === jobId)
      return entry ? { jobs: { ...s.jobs, [entry[0]]: { ...entry[1], ratio } } } : {}
    })
  )
}

const assetPathOf = (project: Project, clip: MediaClip) => project.assets.find((a) => a.id === clip.assetId)?.path

/**
 * Bakes the clip's sound with `settings` and switches the clip to it when done (one undo step, or
 * none for `redo`, which only brings back a lost file). Both settings off = back to the original.
 */
export async function applyCleanup(clipId: string, wanted: CleanupSettings, redo = false): Promise<boolean> {
  const settings = normalizeCleanup(wanted)
  cancelCleanup(clipId)
  const { project } = useProjectStore.getState()
  const clip = findMediaClip(project, clipId)
  const source = clip && assetPathOf(project, clip)
  if (!clip || !source) return false
  if (!cleanupActive(settings)) {
    setCleanup(clipId, undefined, true)
    return true
  }
  listen()
  const jobId = `${clipId}:${Date.now()}`
  useAudioCleanup.setState((s) => ({ jobs: { ...s.jobs, [clipId]: { jobId, settings, ratio: 0 } } }))
  const res = await window.api.cleanAudio(jobId, source, settings).catch((err: unknown) => ({ ok: false, error: String(err), cancelled: false, outputPath: undefined }))
  // Cancelled, or replaced by a newer request for the same clip.
  if (useAudioCleanup.getState().jobs[clipId]?.jobId !== jobId) return false
  endJob(clipId)
  if (res.cancelled) return false
  if (!res.ok || !res.outputPath) {
    console.error('[anycut] sound clean-up failed:', res.error)
    pushMediaError('Couldn’t clean up the sound. Try again.')
    return false
  }
  const path = res.outputPath
  useAudioCleanup.setState((s) => ({ missing: s.missing.filter((p) => p !== path) }))
  // The clip may have been deleted, replaced or relinked in the meantime.
  const now = useProjectStore.getState().project
  const current = findMediaClip(now, clipId)
  if (!current || assetPathOf(now, current) !== source) return false
  setCleanup(clipId, { ...settings, path }, !redo)
  return true
}

function setCleanup(clipId: string, audioCleanup: MediaClip['audioCleanup'], record: boolean) {
  editProject((p) => {
    const old = findMediaClip(p, clipId)?.audioCleanup
    if (old?.path === audioCleanup?.path && old?.denoise === audioCleanup?.denoise && old?.normalize === audioCleanup?.normalize) return null
    return { ...p, tracks: p.tracks.map((t) => (t.clips.some((c) => c.id === clipId) ? { ...t, clips: t.clips.map((c) => (c.id === clipId && c.kind === 'media' ? { ...c, audioCleanup } : c)) } : t)) }
  }, record)
}

function endJob(clipId: string) {
  useAudioCleanup.setState((s) => {
    const { [clipId]: _ended, ...jobs } = s.jobs
    return { jobs }
  })
}

export function cancelCleanup(clipId: string) {
  const job = useAudioCleanup.getState().jobs[clipId]
  if (!job) return
  endJob(clipId)
  void window.api.cancelCleanAudio(job.jobId)
}

function clipsToRedo(): MediaClip[] {
  const { project, missingAssetIds } = useProjectStore.getState()
  return project.tracks.flatMap((t) => t.clips).filter((c): c is MediaClip => c.kind === 'media' && needsCleanupRedo(c) && !missingAssetIds.includes(c.assetId))
}

/** One after another; clips that share a file are done by the first of them. */
export async function redoMissingCleanup() {
  for (const { id } of clipsToRedo()) {
    const clip = findMediaClip(useProjectStore.getState().project, id)
    if (clip?.audioCleanup && needsCleanupRedo(clip)) await applyCleanup(id, clip.audioCleanup, true)
  }
}

function offerRedo() {
  const n = clipsToRedo().length
  if (n === 0) return
  const whose = n === 1 ? 'A clip’s cleaned-up sound is missing, so its original sound is used.' : `The cleaned-up sound of ${n} clips is missing, so their original sound is used.`
  useToastStore.getState().push('info', whose, 15000, { label: 'Redo', run: () => void redoMissingCleanup() })
}

/** After opening or relinking: which cleaned files are gone (cache cleaned, another computer)? */
export async function checkCleanedAudio() {
  const paths = new Set<string>()
  for (const t of useProjectStore.getState().project.tracks)
    for (const c of t.clips) {
      const p = c.kind === 'media' ? cleanedAudioPath(c) : undefined
      if (p) paths.add(p)
    }
  const missing = paths.size > 0 ? await window.api.findMissingMedia([...paths]) : []
  useAudioCleanup.setState({ missing })
  offerRedo()
}

/** The preview couldn't load a cleaned file: fall back to the original sound and say so, once. */
export function reportMissingCleanup(path: string) {
  if (useAudioCleanup.getState().missing.includes(path)) return
  useAudioCleanup.setState((s) => ({ missing: [...s.missing, path] }))
  offerRedo()
}
