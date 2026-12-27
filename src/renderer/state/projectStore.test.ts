import { beforeEach, describe, expect, it } from 'vitest'
import { useLayoutStore } from './layoutStore'
import { useProjectStore } from './projectStore'
import { deleteSelectedKeyframe, useKeyframeSelection } from './keyframeStore'
import { transformAt } from '@shared/keyframes'
import { createEmptyProject, defaultTransform, type MediaAsset, type MediaClip } from '@shared/types'

/** Seeds a clean project with one media clip on the video track and selects it. Returns the
 *  clip id. Each test starts from here so history is empty and deterministic. */
function seedOneClip(): string {
  const project = createEmptyProject('test')
  useProjectStore.getState().setProject(project)
  const asset: MediaAsset = { id: 'a', path: '/tmp/a.mp4', kind: 'video', name: 'a.mp4', duration: 10, width: 1920, height: 1080, hasAudio: false }
  const vt = useProjectStore.getState().project.tracks.find((t) => t.type === 'video')!
  useProjectStore.getState().addAsset(asset)
  useProjectStore.getState().addMediaClipToTrack(vt.id, asset, 0)
  const clipId = useProjectStore.getState().selectedClipId!
  return clipId
}

function selectedClipTransform() {
  const st = useProjectStore.getState()
  const clip = st.project.tracks.flatMap((t) => t.clips).find((c) => c.id === st.selectedClipId)
  return clip?.transform
}

describe('projectStore — rotate / mirror', () => {
  beforeEach(() => {
    useProjectStore.getState().newProject()
  })

  it('rotateClip adds to rotation and wraps at 360', () => {
    const id = seedOneClip()
    useProjectStore.getState().rotateClip(id, 90)
    expect(selectedClipTransform()?.rotation).toBe(90)
    useProjectStore.getState().rotateClip(id, 90)
    useProjectStore.getState().rotateClip(id, 90)
    useProjectStore.getState().rotateClip(id, 90)
    expect(selectedClipTransform()?.rotation).toBe(0) // 360 wraps to 0
  })

  it('toggleClipFlipH flips the horizontal mirror on and off', () => {
    const id = seedOneClip()
    expect(selectedClipTransform()?.flipH).toBe(false)
    useProjectStore.getState().toggleClipFlipH(id)
    expect(selectedClipTransform()?.flipH).toBe(true)
    useProjectStore.getState().toggleClipFlipH(id)
    expect(selectedClipTransform()?.flipH).toBe(false)
  })
})

describe('projectStore — undo / redo', () => {
  beforeEach(() => {
    useProjectStore.getState().newProject()
  })

  it('undo reverts the last mutation and redo re-applies it', () => {
    const id = seedOneClip()
    useProjectStore.getState().rotateClip(id, 90)
    expect(selectedClipTransform()?.rotation).toBe(90)

    useProjectStore.getState().undo()
    expect(selectedClipTransform()?.rotation).toBe(0)

    useProjectStore.getState().redo()
    expect(selectedClipTransform()?.rotation).toBe(90)
  })

  it('undo is a no-op once history is exhausted', () => {
    seedOneClip()
    // Drain the history accumulated by seeding, then an extra undo must not change anything.
    while (useProjectStore.getState().past.length > 0) useProjectStore.getState().undo()
    const drained = JSON.stringify(useProjectStore.getState().project)
    useProjectStore.getState().undo()
    expect(JSON.stringify(useProjectStore.getState().project)).toBe(drained)
  })

  it('a new mutation after undo clears the redo stack', () => {
    const id = seedOneClip()
    useProjectStore.getState().rotateClip(id, 90) // rotation 90
    useProjectStore.getState().undo() // back to 0, future has the 90 state
    expect(useProjectStore.getState().future.length).toBeGreaterThan(0)
    useProjectStore.getState().toggleClipFlipH(id) // a new edit
    expect(useProjectStore.getState().future.length).toBe(0) // redo stack invalidated
  })

  it('removeClip is undoable', () => {
    const id = seedOneClip()
    const countBefore = useProjectStore.getState().project.tracks.flatMap((t) => t.clips).length
    useProjectStore.getState().removeClip(id)
    expect(useProjectStore.getState().project.tracks.flatMap((t) => t.clips).length).toBe(countBefore - 1)
    useProjectStore.getState().undo()
    expect(useProjectStore.getState().project.tracks.flatMap((t) => t.clips).length).toBe(countBefore)
  })
})

describe('projectStore — media management', () => {
  beforeEach(() => {
    useProjectStore.getState().newProject()
  })

  it('relinkAssets repoints the asset, drops derived artifacts, clears offline, keeps clips', () => {
    const id = seedOneClip()
    useProjectStore.getState().patchAsset('a', { previewPath: '/cache/p.mp4', waveform: { peaks: [0.5] } })
    useProjectStore.getState().setMissingAssets(['a'])
    useProjectStore.getState().relinkAssets({ '/tmp/a.mp4': '/new/place/a.mp4' })
    const st = useProjectStore.getState()
    const asset = st.project.assets.find((x) => x.id === 'a')!
    expect(asset.path).toBe('/new/place/a.mp4')
    expect(asset.previewPath).toBeUndefined()
    expect(asset.waveform).toBeUndefined()
    expect(st.missingAssetIds).toEqual([])
    // The timeline clip still references the same asset id.
    const clip = st.project.tracks.flatMap((t) => t.clips).find((c) => c.id === id)!
    expect(clip.kind === 'media' && clip.assetId).toBe('a')
  })

  it('relinkAssets is undoable', () => {
    seedOneClip()
    useProjectStore.getState().relinkAssets({ '/tmp/a.mp4': '/new/a.mp4' })
    useProjectStore.getState().undo()
    expect(useProjectStore.getState().project.assets[0].path).toBe('/tmp/a.mp4')
  })

  it('patchAsset attaches artifacts without dirtying or adding undo history', () => {
    seedOneClip()
    useProjectStore.setState({ dirty: false })
    const pastLen = useProjectStore.getState().past.length
    useProjectStore.getState().patchAsset('a', { previewPath: '/cache/p.mp4' })
    expect(useProjectStore.getState().project.assets[0].previewPath).toBe('/cache/p.mp4')
    expect(useProjectStore.getState().dirty).toBe(false)
    expect(useProjectStore.getState().past.length).toBe(pastLen)
  })

  it('setClipSourceOverride applies to one clip only and is undoable', () => {
    const id = seedOneClip()
    useProjectStore.getState().setClipSourceOverride(id, { path: '/cache/m.mov', kind: 'backgroundRemoved', hasAlpha: true })
    const override = () => {
      const c = useProjectStore.getState().project.tracks.flatMap((t) => t.clips).find((x) => x.id === id)!
      return c.kind === 'media' ? c.sourceOverride : 'not-media'
    }
    expect(override()).toMatchObject({ path: '/cache/m.mov' })
    expect(useProjectStore.getState().project.assets[0].path).toBe('/tmp/a.mp4')
    useProjectStore.getState().undo()
    expect(override()).toBeUndefined()
  })
})

describe('projectStore — transitions', () => {
  beforeEach(() => {
    useProjectStore.getState().newProject()
  })

  /** Two back-to-back clips on the main video track; returns the second (transition-eligible) clip id. */
  function seedTwoClips(): string {
    seedOneClip()
    const st = useProjectStore.getState()
    const vt = st.project.tracks.find((t) => t.type === 'video')!
    st.addMediaClipToTrack(vt.id, st.project.assets[0], 10)
    return useProjectStore.getState().selectedClipId!
  }

  function transitionOf(clipId: string) {
    return useProjectStore.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)?.transitionIn
  }

  it('setClipTransition sets type and duration as ONE undo step', () => {
    const id = seedTwoClips()
    const pastBefore = useProjectStore.getState().past.length
    useProjectStore.getState().setClipTransition(id, { type: 'wipeLeft', duration: 0.5 })
    expect(transitionOf(id)).toEqual({ type: 'wipeLeft', duration: 0.5 })
    expect(useProjectStore.getState().past.length).toBe(pastBefore + 1)
    useProjectStore.getState().undo()
    expect(transitionOf(id)).toBeUndefined()
  })

  it('setClipTransition is a no-op on the first clip', () => {
    const first = seedOneClip()
    useProjectStore.getState().setClipTransition(first, { type: 'crossfade', duration: 0.5 })
    expect(transitionOf(first)).toBeUndefined()
  })

  it('setTransition changes the duration but keeps the type', () => {
    const id = seedTwoClips()
    useProjectStore.getState().setClipTransition(id, { type: 'dipToBlack', duration: 0.5 })
    useProjectStore.getState().setTransition(id, 1.2)
    expect(transitionOf(id)).toEqual({ type: 'dipToBlack', duration: 1.2 })
  })
})

describe('projectStore — overlay clips collide', () => {
  beforeEach(() => {
    useProjectStore.getState().newProject()
  })

  /** An overlay track with two images at 0–5 and 8–13. Returns [trackId, firstId, secondId]. */
  function seedOverlay(): [string, string, string] {
    const st = useProjectStore.getState()
    st.setProject(createEmptyProject('test'))
    const img: MediaAsset = { id: 'i', path: '/tmp/i.png', kind: 'image', name: 'i.png', duration: 5, width: 100, height: 100, hasAudio: false }
    useProjectStore.getState().addAsset(img)
    useProjectStore.getState().addMediaClipToNewTrack(img, 0)
    const first = useProjectStore.getState().selectedClipId!
    const track = useProjectStore.getState().project.tracks.find((t) => t.clips.some((c) => c.id === first))!
    useProjectStore.getState().addMediaClipToTrack(track.id, img, 8)
    return [track.id, first, useProjectStore.getState().selectedClipId!]
  }
  const clips = (trackId: string) => useProjectStore.getState().project.tracks.find((t) => t.id === trackId)!.clips
  const span = (trackId: string, id: string) => {
    const c = clips(trackId).find((x) => x.id === id)!
    return [c.start, c.start + c.duration]
  }

  it('trimming an edge stops at the neighbour', () => {
    const [tid, a, b] = seedOverlay()
    useProjectStore.getState().trimClip(a, 'end', 11)
    expect(span(tid, a)).toEqual([0, 8])
    useProjectStore.getState().trimClip(b, 'start', 2)
    expect(span(tid, b)[0]).toBe(8)
  })

  it('adding on top of another clip goes to a new overlay track', () => {
    const [tid] = seedOverlay()
    const st = useProjectStore.getState()
    const tracksBefore = st.project.tracks.length
    st.addMediaClipToTrack(tid, st.project.assets[0], 2)
    expect(useProjectStore.getState().project.tracks.length).toBe(tracksBefore + 1)
    expect(clips(tid)).toHaveLength(2)
  })

  it('a clip that grows pushes the later clips right instead of overlapping', () => {
    const [tid, a, b] = seedOverlay()
    useProjectStore.getState().setClipSpeed(a, 0.25)
    const [, aEnd] = span(tid, a)
    const [bStart] = span(tid, b)
    expect(aEnd).toBeGreaterThan(8) // it really grew into the second clip
    expect(bStart).toBeGreaterThanOrEqual(aEnd - 1e-6)
  })
})

describe('projectStore — track buttons, magnet and linkage', () => {
  const st = () => useProjectStore.getState()
  const asset: MediaAsset = { id: 'a', path: '/tmp/a.mp4', kind: 'video', name: 'a.mp4', duration: 4, width: 1920, height: 1080, hasAudio: true }
  const trackOf = (type: string) => st().project.tracks.find((t) => t.type === type)!
  const mainStarts = () => trackOf('video').clips.map((c) => c.start)
  let ids: string[] = []

  /** Three 4 s clips on the main track, and a text over the second and the third. */
  beforeEach(() => {
    useLayoutStore.setState({ linkage: true })
    st().setProject(createEmptyProject('test'))
    st().addAsset(asset)
    ids = [0, 1, 2].map(() => {
      st().addMediaClipToTrack(trackOf('video').id, asset, 0)
      return st().selectedClipId!
    })
    st().addTextClipToTrack(trackOf('text').id, 5)
    st().addTextClipToTrack(trackOf('text').id, 9)
  })
  const textStarts = () => trackOf('text').clips.map((c) => c.start)

  it('refuses every edit to a locked track, and undo unlocks it', () => {
    st().selectClip(ids[0])
    st().setTrackState(trackOf('video').id, { locked: true })
    expect(st().selectedClipId).toBeNull()
    const before = st().project
    st().removeClip(ids[0])
    st().rotateClip(ids[0], 90)
    st().addMediaClipToTrack(trackOf('video').id, asset, 0)
    st().selectClip(ids[0])
    expect(st().project).toBe(before)
    expect(st().selectedClipId).toBeNull()
    st().undo()
    expect(trackOf('video').locked).toBeFalsy()
  })

  it('deleting a main clip takes its linked text and pulls the rest along', () => {
    st().removeClip(ids[1])
    expect(mainStarts()).toEqual([0, 4])
    expect(textStarts()).toEqual([5])
  })

  it('with linkage off, only the clip goes', () => {
    useLayoutStore.setState({ linkage: false })
    st().removeClip(ids[1])
    expect(textStarts()).toEqual([5, 9])
  })

  it('a trim drag returns linked text to where it was', () => {
    st().beginLinkedDrag()
    for (const end of [3, 1, 2.5, 4]) {
      st().trimClip(ids[0], 'end', end)
      expect(textStarts()).toEqual([end + 1, end + 5])
    }
    st().endLinkedDrag()
  })

  it('magnet off: deleting leaves a gap, moving is free, and switching on closes up', () => {
    st().setMainMagnet(false)
    st().removeClip(ids[1])
    expect(mainStarts()).toEqual([0, 8])
    st().moveFreeClip(ids[2], 6)
    expect(mainStarts()).toEqual([0, 6])
    expect(textStarts()).toEqual([7])
    st().setClipTransition(ids[2], { type: 'crossfade', duration: 1 })
    expect(mainStarts()).toEqual([0, 6]) // not touching: no transition
    st().setMainMagnet(true)
    expect(mainStarts()).toEqual([0, 4])
    expect(textStarts()).toEqual([5])
    st().undo()
    expect(mainStarts()).toEqual([0, 6])
  })

  it('magnet off: trimming the start leaves the rest in place', () => {
    st().setMainMagnet(false)
    st().trimClip(ids[1], 'start', 5)
    expect(mainStarts()).toEqual([0, 5, 8])
    st().trimClip(ids[0], 'end', 20)
    expect(trackOf('video').clips[0].duration).toBe(4)
  })
})

describe('projectStore — keyframes through clip edits', () => {
  const store = () => useProjectStore.getState()
  const clips = () => store().project.tracks.find((t) => t.type === 'video')!.clips as MediaClip[]
  const x = (c: MediaClip, t: number) => transformAt(c.transform, t).x
  const keyframes = [
    { time: 0, x: 0, y: 0.5, scale: 1, opacity: 1 },
    { time: 10, x: 1, y: 0.5, scale: 2, opacity: 1 }
  ]
  function seedKeyed() {
    const id = seedOneClip()
    store().setClipTransform(id, { ...defaultTransform(), keyframes })
    return id
  }

  it('split continues the motion, and merge restores it', () => {
    const id = seedKeyed()
    store().setPlayhead(4)
    store().splitClipAtPlayhead()
    const [a, b] = clips()
    expect(x(a, 4)).toBeCloseTo(0.4)
    expect(x(b, 0)).toBeCloseTo(0.4)
    expect(x(b, 6)).toBeCloseTo(1)
    store().mergeWithNext(id)
    expect(clips()).toHaveLength(1)
    expect(clips()[0].transform.keyframes).toEqual(keyframes)
  })

  it('splitting a sped-up curve clip keeps keyframes on their frames', () => {
    const id = seedKeyed()
    store().setClipSpeedKeyframes(id, [{ time: 0, speed: 2 }, { time: 5, speed: 1 }])
    expect(clips()[0].duration).toBeCloseTo(7.5)
    expect(x(clips()[0], 7.5)).toBeCloseTo(1)
    store().setPlayhead(2.5)
    store().splitClipAtPlayhead()
    // Both halves fall back to 1x: 5 s each.
    expect(clips().map((c) => c.duration)).toEqual([5, 5])
    expect(clips()[0].transform.keyframes![0].time).toBeCloseTo(0)
    expect(x(clips()[1], 5)).toBeCloseTo(1)
  })

  it('trimming the start moves keyframes with the picture', () => {
    const id = seedKeyed()
    store().trimClip(id, 'start', 3)
    expect(x(clips()[0], 0)).toBeCloseTo(0.3)
    expect(x(clips()[0], 7)).toBeCloseTo(1)
    // The one trimmed off is kept outside the clip, so the motion doesn't change.
    expect(clips()[0].transform.keyframes!.map((k) => k.time)).toEqual([-3, 7])
  })

  it('speed and reverse retime them', () => {
    const id = seedKeyed()
    store().setClipSpeed(id, 2)
    expect(clips()[0].transform.keyframes!.map((k) => k.time)).toEqual([0, 5])
    store().setClipReversed(id, true)
    expect(x(clips()[0], 0)).toBeCloseTo(1)
    expect(x(clips()[0], 5)).toBeCloseTo(0)
  })

  it('a freeze frame keeps the pose at the cut', () => {
    const id = seedKeyed()
    store().setPlayhead(4)
    store().insertFreezeFrame(id)
    expect(clips()[1].frozen).toBe(true)
    expect(clips()[1].transform.keyframes).toBeUndefined()
    expect(clips()[1].transform.x).toBeCloseTo(0.4)
    expect(clips()[1].transform.scale).toBeCloseTo(1.4)
  })

  it('the rotate button turns every keyframe', () => {
    const id = seedOneClip()
    store().setClipTransform(id, { ...defaultTransform(), keyframes: keyframes.map((k, i) => ({ ...k, rotation: i * 10 })) })
    store().rotateClip(id, 90)
    expect(clips()[0].transform.keyframes!.map((k) => k.rotation)).toEqual([90, 100])
  })

  it('Delete removes a picked keyframe and not the clip, in one undo step', () => {
    const id = seedKeyed()
    const past = store().past.length
    expect(deleteSelectedKeyframe()).toBe(false)
    useKeyframeSelection.setState({ selected: { clipId: id, kind: 'transform', time: 10 } })
    expect(deleteSelectedKeyframe()).toBe(true)
    expect(clips()[0].transform.keyframes).toHaveLength(1)
    expect(store().past.length).toBe(past + 1)
    store().undo()
    expect(clips()[0].transform.keyframes).toHaveLength(2)
  })
})

describe('projectStore — export settings', () => {
  it('are kept with the project, add no undo step, and survive undo', () => {
    const id = seedOneClip()
    useProjectStore.getState().rotateClip(id, 90)
    const steps = useProjectStore.getState().past.length
    const settings = { format: 'mov', codec: 'hevc', quality: 'higher', resolution: 720 } as const
    useProjectStore.getState().setExportSettings(settings)
    expect(useProjectStore.getState().past.length).toBe(steps)
    expect(useProjectStore.getState().dirty).toBe(true)
    useProjectStore.getState().undo()
    expect(selectedClipTransform()?.rotation).toBe(0)
    expect(useProjectStore.getState().project.exportSettings).toEqual(settings)
    useProjectStore.getState().redo()
    expect(useProjectStore.getState().project.exportSettings).toEqual(settings)
  })
})
