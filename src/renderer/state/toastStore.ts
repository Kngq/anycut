import { create } from 'zustand'

export type ToastKind = 'error' | 'info' | 'success'

export interface Toast {
  id: string
  kind: ToastKind
  message: string
  /** Optional button on the toast (e.g. "Show in Finder"). */
  action?: { label: string; run: () => void }
}

interface ToastState {
  toasts: Toast[]
  /** Shows a toast; auto-dismisses after `ttlMs` (default 7s for errors so there's time to read). */
  push: (kind: ToastKind, message: string, ttlMs?: number, action?: Toast['action']) => void
  dismiss: (id: string) => void
}

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],
  push: (kind, message, ttlMs = 7000, action) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    set((s) => ({ toasts: [...s.toasts, { id, kind, message, action }] }))
    if (ttlMs > 0) {
      setTimeout(() => get().dismiss(id), ttlMs)
    }
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
}))

/** Shown after errors that usually come from the source file itself (odd codecs, variable frame
 *  rate, broken timestamps). The raw ffmpeg message is cryptic; re-encoding fixes most of these. */
export const REENCODE_HINT =
  'Tip: try re-encoding the video (e.g. to an H.264 MP4 with HandBrake or ffmpeg), then import it again and retry.'

/** Error toast for a failed media operation, followed by a short "try re-encoding" hint.
 *  The hint is not repeated while one is still on screen. */
export function pushMediaError(message: string, ttlMs?: number): void {
  const store = useToastStore.getState()
  store.push('error', message, ttlMs)
  setTimeout(() => {
    const s = useToastStore.getState()
    if (s.toasts.some((t) => t.message === REENCODE_HINT)) return
    s.push('info', REENCODE_HINT, Math.max(ttlMs ?? 7000, 9000))
  }, 600)
}
