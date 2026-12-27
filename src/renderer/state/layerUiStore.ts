import { create } from 'zustand'

/** The clip whose green screen colour is being picked off the preview, if any. */
export const useKeyPicker = create<{ clipId: string | null; pick: (clipId: string | null) => void }>((set) => ({
  clipId: null,
  pick: (clipId) => set({ clipId })
}))

/** Whether the selected clip's mask shows its handles on the preview. */
export const useMaskUi = create<{ handles: boolean; setHandles: (v: boolean) => void }>((set) => ({
  handles: true,
  setHandles: (handles) => set({ handles })
}))
