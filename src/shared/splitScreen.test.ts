import { describe, expect, it } from 'vitest'
import { canSplitScreen, createSplit, editSplit, paneRect, panPane, removeSplit, settleSplits, splitAt, splitClips, type SplitTools } from './splitScreen'
import { createEmptyProject, defaultTransform, type MediaAsset, type MediaClip, type Project, type Track } from './types'

const asset = (id: string, width: number, height: number, kind: MediaAsset['kind'] = 'video'): MediaAsset => ({ id, path: `/${id}`, kind, name: id, duration: 60, width, height, hasAudio: true })
const clip = (id: string, start: number, duration: number, assetId = 'wide', extra: Partial<MediaClip> = {}): MediaClip => ({
  id, kind: 'media', trackId: '', start, duration, assetId, trimIn: 0, trimOut: duration, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...extra
})
const track = (id: string, type: Track['type'], clips: Track['clips'] = [], extra: Partial<Track> = {}): Track => ({ id, type, name: id, clips, muted: false, hidden: false, ...extra })
function project(...tracks: Track[]): Project {
  const p = { ...createEmptyProject('p'), tracks, assets: [asset('wide', 1280, 720), asset('tall', 720, 1280), asset('sound', 0, 0, 'audio')] }
  p.canvas = { width: 1080, height: 1920, fps: 30 }
  return p
}
let n = 0
const tools: SplitTools = {
  newId: () => `n${n++}`,
  cut: (c, at) => ({
    first: { ...c, duration: at, trimOut: c.trimIn + at },
    second: { ...c, id: `${c.id}'`, start: c.start + at, duration: c.duration - at, trimIn: c.trimIn + at }
  }),
  // The main track closes up; the others keep their starts.
  repack: (p, t) => {
    if (t.id !== p.tracks.find((x) => x.type === 'video')!.id) return { ...t, clips: [...t.clips].sort((a, b) => a.start - b.start) }
    let end = 0
    return { ...t, clips: t.clips.map((c) => ({ ...c, start: (end += c.duration) - c.duration })) }
  }
}
const lay = (p: Project) => p.tracks.map((t) => t.clips.map((c) => `${c.id}:${c.start}-${c.start + c.duration}${c.kind === 'media' && c.split ? `/${c.split.slot}` : ''}`).join(' '))
/** Where the picture lands on the canvas. */
function shown(p: Project, c: MediaClip) {
  const a = p.assets.find((x) => x.id === c.assetId)!
  const [w, h] = [a.width! * c.crop!.w, a.height! * c.crop!.h]
  const k = Math.min(p.canvas.width / w, p.canvas.height / h) * c.transform.scale
  const [dw, dh] = (c.transform.rotation ?? 0) % 180 ? [h * k, w * k] : [w * k, h * k]
  const [cx, cy] = [c.transform.x * p.canvas.width, c.transform.y * p.canvas.height]
  return { left: cx - dw / 2, right: cx + dw / 2, top: cy - dh / 2, bottom: cy + dh / 2 }
}
function expectFilled(p: Project, id: string) {
  for (const c of splitClips(p, id)) {
    const r = paneRect(p.canvas, c.split!)
    const s = shown(p, c)
    for (const gap of [r.x - s.left, s.right - r.x - r.w, r.y - s.top, s.bottom - r.y - r.h]) {
      expect(gap).toBeGreaterThan(4)
      expect(gap).toBeLessThan(4 + 1.5 * 6)
    }
  }
}

describe('createSplit', () => {
  it('takes two clips of the main track: the longer stays, its rest goes back to the whole canvas', () => {
    const p = project(track('v', 'video', [clip('talk', 0, 5, 'tall'), clip('tut', 5, 8), clip('end', 13, 2)]), track('fx', 'effect'))
    const made = createSplit(p, ['tut', 'talk'], tools)!
    expect(lay(made.project)).toEqual(["tut:0-5/1 tut':5-8 end:8-10", 'talk:0-5/0', ''])
    expect(made.project.tracks.map((t) => t.type)).toEqual(['video', 'video', 'effect'])
    expectFilled(made.project, made.splitId)
  })
  it('cuts clips that already overlap to the part they share, losing nothing', () => {
    const p = project(track('v', 'video', [clip('m', 0, 10)]), track('o', 'video', [clip('a', 2, 3, 'tall')]))
    expect(lay(createSplit(p, ['a', 'm'], tools)!.project)).toEqual(["m:0-2 m':2-5/0 m'':5-10", 'a:2-5/1'])
    const q = project(track('v', 'video', [clip('m', 0, 4), clip('k', 4, 4)]), track('o', 'video', [clip('a', 2, 5, 'tall')]))
    expect(lay(createSplit(q, ['a', 'm'], tools)!.project)).toEqual(["m:0-2 m':2-4/0 k:4-8", "a:2-4/1 a':4-7"])
  })
  it('lines up clips that do not overlap, trimming the one that moves', () => {
    const p = project(track('v', 'video', [clip('m', 0, 4), clip('k', 4, 9)]), track('o', 'video', [clip('a', 6, 6, 'tall')]))
    expect(lay(createSplit(p, ['m', 'a'], tools)!.project)).toEqual(['m:0-4/0 k:4-13', 'a:0-4/1'])
  })
  it('uses an overlay row with room, else makes one', () => {
    const p = project(track('v', 'video', [clip('m', 0, 4), clip('k', 4, 4)]), track('o', 'video', [clip('x', 1, 1)]))
    expect(lay(createSplit(p, ['m', 'k'], tools)!.project)).toEqual(['m:0-4/0', 'x:1-2', 'k:0-4/1'])
  })
  it('stacks on tall canvases and goes side by side on wide ones', () => {
    const p = project(track('v', 'video', [clip('m', 0, 4), clip('k', 4, 4, 'tall')]))
    const tall = createSplit(p, ['m', 'k'], tools)!
    expect(splitAt(tall.project, 1)?.layout).toBe('rows')
    const wide = createSplit({ ...p, canvas: { width: 1920, height: 1080, fps: 30 } }, ['m', 'k'], tools)!
    expect(splitAt(wide.project, 1)?.layout).toBe('columns')
    expectFilled(wide.project, wide.splitId)
  })
  it('needs exactly two pictures on unlocked video tracks', () => {
    const p = project(track('v', 'video', [clip('m', 0, 4), clip('k', 4, 4)]), track('l', 'video', [clip('z', 0, 1)], { locked: true }), track('a', 'audio', [clip('s', 0, 4, 'sound')]))
    expect(canSplitScreen(p, ['m', 'k'])).toBe(true)
    for (const ids of [['m'], ['m', 'z'], ['m', 's'], ['m', 'nope'], ['m', 'k', 'z']]) expect(canSplitScreen(p, ids)).toBe(false)
  })
})

describe('editing a split screen', () => {
  const start = () => createSplit(project(track('v', 'video', [clip('m', 0, 4), clip('k', 4, 4, 'tall')])), ['m', 'k'], tools)!
  it('keeps both sides filled at any divider, layout, zoom, pan, turn and canvas', () => {
    const { project: p, splitId } = start()
    for (const layout of ['rows', 'columns'] as const)
      for (const ratio of [0.01, 0.3, 0.85])
        for (const rotation of [0, 90, 180])
          for (const canvas of [p.canvas, { width: 1920, height: 1080, fps: 30 }]) {
            const q = editSplit({ ...p, canvas }, splitId, { ratio, layout })
            const turned = { ...q, tracks: q.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c, transform: { ...c.transform, rotation }, ...(c.kind === 'media' && c.split ? { split: { ...c.split, zoom: 2, fx: 0, fy: 1 } } : {}) }) as MediaClip) })) }
            expectFilled(settleSplits(turned), splitId)
          }
  })
  it('swaps sides', () => {
    const { project: p, splitId } = start()
    expect(splitClips(settleSplits(editSplit(p, splitId, { swap: true })), splitId).map((c) => `${c.id}${c.split!.slot}`)).toEqual(['m1', 'k0'])
  })
  it('drags the picture with the pointer, whichever way it is turned or mirrored', () => {
    const { project: p, splitId } = start()
    const m = splitClips(p, splitId)[0]
    const wide = p.assets[0]
    expect(panPane(m, wide, p.canvas, 100, 0).fx).toBeLessThan(0.5)
    expect(panPane({ ...m, transform: { ...m.transform, flipH: true } }, wide, p.canvas, 100, 0).fx).toBeGreaterThan(0.5)
    const turned = { ...m, split: { ...m.split!, zoom: 2 }, transform: { ...m.transform, rotation: 90 } }
    const moved = panPane(turned, wide, p.canvas, 100, 0)
    expect(moved.fx).toBeCloseTo(0.5)
    expect(moved.fy).toBeGreaterThan(0.5)
    expect(panPane(m, wide, p.canvas, 9999, 0).fx).toBe(0)
  })
  it('gives the clips back as they were, also when the other side is deleted', () => {
    const { project: p, splitId } = start()
    const off = removeSplit(p, splitId)
    for (const c of off.tracks.flatMap((t) => t.clips) as MediaClip[]) {
      expect(c.split).toBeUndefined()
      expect(c.crop).toBeUndefined()
      expect(c.transform).toMatchObject(defaultTransform())
    }
    const alone = settleSplits({ ...p, tracks: p.tracks.map((t) => ({ ...t, clips: t.clips.filter((c) => c.id !== 'k') })) })
    expect((alone.tracks[0].clips[0] as MediaClip).split).toBeUndefined()
  })
  it('leaves projects without a split, and settled ones, untouched', () => {
    const p = project(track('v', 'video', [clip('m', 0, 4)]))
    expect(settleSplits(p)).toBe(p)
    const { project: q } = start()
    expect(settleSplits(q)).toBe(q)
  })
})
