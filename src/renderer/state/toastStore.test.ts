import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pushMediaError, REENCODE_HINT, useToastStore } from './toastStore'

describe('pushMediaError', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useToastStore.setState({ toasts: [] })
  })
  afterEach(() => vi.useRealTimers())

  it('shows the error, then a re-encode hint shortly after', () => {
    pushMediaError('Export failed: ffmpeg exited with code 8')
    expect(useToastStore.getState().toasts.map((t) => t.kind)).toEqual(['error'])
    vi.advanceTimersByTime(600)
    const toasts = useToastStore.getState().toasts
    expect(toasts.map((t) => t.kind)).toEqual(['error', 'info'])
    expect(toasts[1].message).toBe(REENCODE_HINT)
  })

  it('does not stack a second hint while one is on screen', () => {
    pushMediaError('a')
    pushMediaError('b')
    vi.advanceTimersByTime(600)
    expect(useToastStore.getState().toasts.filter((t) => t.message === REENCODE_HINT)).toHaveLength(1)
  })
})
