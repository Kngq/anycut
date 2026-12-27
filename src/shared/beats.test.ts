import { describe, expect, it } from 'vitest'
import { BEAT_SAMPLE_RATE as SR, beatsFromOnsets, beatsOnTimeline, detectBeats, OnsetAnalyzer, timelineTimeOfSource } from './beats'
import { defaultTransform, sourceTimeFor, type MediaClip } from './types'

let seed = 1
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1

type Hit = (pcm: Float32Array, at: number, gain: number) => void
const click: Hit = (pcm, at, gain) => {
  for (let i = 0; i < 0.03 * SR && at + i < pcm.length; i++) pcm[at + i] += gain * Math.sin((2 * Math.PI * 1500 * i) / SR) * Math.exp(-i / (0.006 * SR))
}
const kick: Hit = (pcm, at, gain) => {
  for (let i = 0; i < 0.2 * SR && at + i < pcm.length; i++) pcm[at + i] += gain * Math.sin((2 * Math.PI * 60 * i) / SR) * Math.exp(-i / (0.05 * SR))
}
const hat: Hit = (pcm, at, gain) => {
  for (let i = 0; i < 0.04 * SR && at + i < pcm.length; i++) pcm[at + i] += gain * rnd() * Math.exp(-i / (0.01 * SR))
}

function track(bpm: number, offset: number, seconds: number, hit: Hit, noise = 0) {
  seed = 1
  const pcm = new Float32Array(Math.round(seconds * SR))
  const truth: number[] = []
  for (let t = offset; t < seconds - 0.05; t += 60 / bpm) {
    truth.push(t)
    hit(pcm, Math.round(t * SR), 0.6)
  }
  if (noise) for (let i = 0; i < pcm.length; i++) pcm[i] += noise * rnd()
  return { pcm, truth }
}

/** Share of true beats found within `tol`, and share of found beats that are true. */
function match(truth: number[], found: number[], tol = 0.025) {
  const hit = (a: number[], b: number[]) => a.filter((x) => b.some((y) => Math.abs(x - y) <= tol)).length / Math.max(1, a.length)
  return { recall: hit(truth, found), precision: hit(found, truth) }
}

describe('detectBeats', () => {
  for (const bpm of [62, 84, 100, 120, 128, 143.5, 174, 190]) {
    it(`finds a ${bpm} BPM click track that starts late and has noise on it`, () => {
      const { pcm, truth } = track(bpm, 0.37, 20, click, 0.02)
      const r = detectBeats(pcm)
      expect(Math.abs(r.bpm - bpm)).toBeLessThan(bpm * 0.015)
      const m = match(truth, r.beats)
      expect(m.recall).toBeGreaterThan(0.95)
      expect(m.precision).toBeGreaterThan(0.95)
    })
  }

  it('lands on the hits without a constant lead or lag, for clicks and kicks', () => {
    for (const hit of [click, kick]) {
      const { pcm, truth } = track(120, 0.5, 20, hit)
      const errs = detectBeats(pcm).beats.map((b) => b - truth.reduce((p, t) => (Math.abs(t - b) < Math.abs(p - b) ? t : p), Infinity))
      const mean = errs.reduce((a, b) => a + b, 0) / errs.length
      expect(Math.abs(mean)).toBeLessThan(0.012)
    }
  })

  it('takes the kick, not the off-beat hats', () => {
    const { pcm, truth } = track(100, 0.2, 20, kick)
    for (const t of truth) for (const o of [0, 0.3]) hat(pcm, Math.round((t + o) * SR), 0.12)
    const r = detectBeats(pcm)
    expect(match(truth, r.beats).recall).toBeGreaterThan(0.95)
    expect(Math.abs(r.bpm - 100)).toBeLessThan(2)
  })

  it('works with loud noise, follows a slow tempo change, and skips a silent start', () => {
    const loud = track(110, 0.1, 20, click, 0.12)
    expect(match(loud.truth, detectBeats(loud.pcm).beats).recall).toBeGreaterThan(0.9)

    const pcm = new Float32Array(30 * SR)
    const truth: number[] = []
    for (let t = 5; t < 29.9; t += 60 / (118 + (t / 30) * 6)) {
      truth.push(t)
      click(pcm, Math.round(t * SR), 0.6)
    }
    const beats = detectBeats(pcm).beats
    expect(match(truth, beats).recall).toBeGreaterThan(0.95)
    expect(beats[0]).toBeGreaterThan(4.9)
  })

  it('counts a beat on the very first sample', () => {
    const { pcm, truth } = track(120, 0, 10, click)
    const beats = detectBeats(pcm).beats
    expect(beats[0]).toBeLessThan(0.03)
    expect(beats).toHaveLength(truth.length)
  })

  it('finds nothing in silence, noise, a steady tone or a very short sound', () => {
    expect(detectBeats(new Float32Array(10 * SR)).beats).toEqual([])
    seed = 7
    expect(detectBeats(Float32Array.from({ length: 20 * SR }, () => 0.3 * rnd())).beats).toEqual([])
    expect(detectBeats(Float32Array.from({ length: 10 * SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR))).beats).toEqual([])
    expect(detectBeats(track(120, 0, 2, click).pcm).beats).toEqual([])
  })

  it('gives the same result however the PCM is chunked', () => {
    const { pcm } = track(120, 0.3, 8, click)
    const a = new OnsetAnalyzer()
    for (let i = 0; i < pcm.length; i += 777) a.push(pcm.subarray(i, i + 777))
    expect(beatsFromOnsets(a.finish())).toEqual(detectBeats(pcm))
  })
})

describe('beats on the timeline', () => {
  const clip = (patch: Partial<MediaClip>): MediaClip => ({
    id: 'c', kind: 'media', trackId: 't', start: 10, duration: 4, assetId: 'a', trimIn: 2, trimOut: 6, volume: 1, muted: false, speed: 1,
    reversed: false, frozen: false, transform: defaultTransform(), ...patch
  })

  it('maps through trim and speed, dropping trimmed-off beats', () => {
    expect(beatsOnTimeline(clip({}), [1, 2, 3.5, 6, 7])).toEqual([10, 11.5, 14])
    expect(beatsOnTimeline(clip({ speed: 2, duration: 2 }), [3, 5])).toEqual([10.5, 11.5])
  })

  it('is the inverse of what the preview plays, for reverse and speed curves', () => {
    const curve = [{ time: 2, speed: 0.5 }, { time: 3, speed: 2 }, { time: 5, speed: 1 }]
    for (const c of [clip({ reversed: true }), clip({ speedKeyframes: curve }), clip({ speedKeyframes: curve, reversed: true })])
      for (const s of [2.2, 3, 4.1, 5.9]) expect(sourceTimeFor(c, timelineTimeOfSource(c, s)! - c.start)).toBeCloseTo(s, 6)
    expect(timelineTimeOfSource(clip({ frozen: true }), 2)).toBeNull()
  })
})
