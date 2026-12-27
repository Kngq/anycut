import { create } from 'zustand'

/** The box being placed on the preview for motion tracking, in canvas px (centre + size). */
export interface TrackDraft {
  /** The text or image clip that will follow the box. */
  clipId: string
  videoClipId: string
  cx: number
  cy: number
  w: number
  h: number
}

interface TrackingUiState {
  /** Shown on the preview while the Tracking tab is open and not yet tracked. */
  draft: TrackDraft | null
  running: boolean
  progress: number
  setDraft: (d: TrackDraft | null) => void
  moveDraft: (patch: Partial<Pick<TrackDraft, 'cx' | 'cy' | 'w' | 'h'>>) => void
  setRunning: (running: boolean, progress?: number) => void
}

export const useTrackingUi = create<TrackingUiState>((set) => ({
  draft: null,
  running: false,
  progress: 0,
  setDraft: (draft) => set({ draft }),
  moveDraft: (patch) => set((s) => (s.draft ? { draft: { ...s.draft, ...patch } } : {})),
  setRunning: (running, progress = 0) => set({ running, progress })
}))
