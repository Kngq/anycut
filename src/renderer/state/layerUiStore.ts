import { create } from 'zustand'

/** The clip whose green screen colour is being picked off the preview, if any. */
export const useKeyPicker = create<{ clipId: string | null; pick: (clipId: string | null) => void }>((set) => ({
  clipId: null,
  pick: (clipId) => set({ clipId })
}))

/** The clip whose green screen shows as black (removed) and white (kept) in the preview, if any. */
export const useKeyMatte = create<{ clipId: string | null; show: (clipId: string | null) => void }>((set) => ({
  clipId: null,
  show: (clipId) => set({ clipId })
}))

/** Whether the selected clip's mask shows its handles on the preview. */
export const useMaskUi = create<{ handles: boolean; setHandles: (v: boolean) => void }>((set) => ({
  handles: true,
  setHandles: (handles) => set({ handles })
}))
