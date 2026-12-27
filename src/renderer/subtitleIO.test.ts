import { beforeEach, describe, expect, it, vi } from 'vitest'
import { exportSubtitles, importDroppedSubtitles, importSubtitles } from './subtitleIO'
import { useProjectStore } from './state/projectStore'
import { useToastStore } from './state/toastStore'
import type { TextClip } from '@shared/types'

const SRT = '1\n00:00:01,000 --> 00:00:03,000\n<i>Hello</i> big\nworld\n\n2\n00:00:04,000 --> 00:00:05,000\nBye\n'
const bytes = (s: string) => new TextEncoder().encode(s)
const store = () => useProjectStore.getState()
const captions = () => store().project.tracks.flatMap((t) => t.clips).filter((c): c is TextClip => c.kind === 'text' && !!c.caption)
const lastToast = () => useToastStore.getState().toasts[useToastStore.getState().toasts.length - 1]

beforeEach(() => {
  store().newProject()
  useToastStore.setState({ toasts: [] })
})

describe('importSubtitles', () => {
  it('puts cues on a Captions track with clip-local word times', () => {
    importSubtitles('a.srt', bytes(SRT))
    expect(store().project.tracks.find((t) => t.name === 'Captions')?.clips).toHaveLength(2)
    const [first] = captions()
    expect(first).toMatchObject({ start: 1, duration: 2, text: 'Hello big world' })
    const words = first.caption!.words
    expect(words.map((w) => w.text)).toEqual(['Hello', 'big', 'world'])
    expect(words[0].start).toBe(0)
    expect(words[2].end).toBeCloseTo(2)
  })

  it('replaces existing captions, keeps their style, and is one undo step', () => {
    importSubtitles('a.srt', bytes(SRT), 'basic')
    store().updateTextClip(captions()[0].id, { color: 'red' })
    const before = store().project
    importSubtitles('b.srt', bytes('00:00:00,500 --> 00:00:01,500\nNew'))
    expect(captions().map((c) => [c.text, c.color])).toEqual([['New', 'red']])
    store().undo()
    expect(store().project.tracks).toEqual(before.tracks)
  })

  it('a file without cues changes nothing and says so', () => {
    const before = store().project
    importSubtitles('notes.srt', bytes('hello'))
    expect(store().project).toBe(before)
    expect(lastToast()).toMatchObject({ kind: 'error' })
  })

  it('takes the caption file out of a drop', async () => {
    const drop = (names: string[]) => ({ files: names.map((n) => new File([SRT], n)) }) as unknown as DataTransfer
    expect(importDroppedSubtitles(drop(['clip.mp4']))).toBe(false)
    expect(importDroppedSubtitles(drop(['clip.mp4', 'talk.SRT']))).toBe(true)
    await vi.waitFor(() => expect(captions()).toHaveLength(2))
  })
})

describe('exportSubtitles', () => {
  const saveSubtitleFile = vi.fn(async () => ({ path: '/x/a.srt' }))
  beforeEach(() => {
    saveSubtitleFile.mockClear()
    vi.stubGlobal('window', { api: { saveSubtitleFile } })
  })

  it('says so when there are no captions, without a dialog', async () => {
    await exportSubtitles('srt')
    expect(saveSubtitleFile).not.toHaveBeenCalled()
    expect(lastToast().message).toMatch(/no captions/)
  })

  it('writes edited text and letter case', async () => {
    importSubtitles('a.srt', bytes(SRT))
    store().updateTextClip(captions()[1].id, { text: 'Good night', textCase: 'upper' })
    await exportSubtitles('srt')
    expect(saveSubtitleFile).toHaveBeenLastCalledWith(store().project.name, 'srt', '1\n00:00:01,000 --> 00:00:03,000\nHello big world\n\n2\n00:00:04,000 --> 00:00:05,000\nGOOD NIGHT\n')
    await exportSubtitles('txt')
    expect(saveSubtitleFile).toHaveBeenLastCalledWith(store().project.name, 'txt', 'Hello big world\nGOOD NIGHT\n')
  })
})
