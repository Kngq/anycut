import { describe, expect, it } from 'vitest'
import { adjustColorFn, adjustSpatial, curveFn, isAdjustEmpty, parse3dl, parseCube, sampleLut, skinWeight, vignetteEdges } from './adjust'
import { clipGrade } from './grade'
import { buildFfmpegPlan } from './ffmpegGraph'
import { defaultTransform, type ClipAdjust, type Project } from './types'
import type { Rgb } from './filters'

const run = (adj: ClipAdjust, c: Rgb) => adjustColorFn(adj)!(c)
const grey = (v: number): Rgb => [v, v, v]

describe('adjust colour (CapCut adjustColor port)', () => {
  it('is absent when nothing changes colour', () => {
    expect(adjustColorFn({})).toBeNull()
    expect(adjustColorFn({ sharpen: 40 })).toBeNull()
    expect(isAdjustEmpty({ temperature: 0 })).toBe(true)
  })

  it('temperature warms / cools and tint goes magenta / green', () => {
    const warm = run({ temperature: 40 }, grey(0.5))
    expect(warm[0]).toBeGreaterThan(warm[2])
    const cool = run({ temperature: -40 }, grey(0.5))
    expect(cool[2]).toBeGreaterThan(cool[0])
    const magenta = run({ tint: 40 }, grey(0.5))
    expect(magenta[1]).toBeLessThan(magenta[0])
    const green = run({ tint: -40 }, grey(0.5))
    expect(green[1]).toBeGreaterThan(green[0])
  })

  it('exposure brightens and darkens without moving black', () => {
    expect(run({ exposure: 30 }, grey(0.4))[1]).toBeGreaterThan(0.45)
    expect(run({ exposure: -30 }, grey(0.4))[1]).toBeLessThan(0.38)
    expect(run({ exposure: 30 }, grey(0))[1]).toBeCloseTo(0, 5)
  })

  it('contrast spreads around the pivot; saturation −50 is grey', () => {
    const hi = run({ contrast: 50 }, grey(0.8))[0]
    const lo = run({ contrast: 50 }, grey(0.15))[0]
    expect(hi).toBeGreaterThan(0.8)
    expect(lo).toBeLessThan(0.15)
    const g = run({ saturation: -50 }, [0.9, 0.3, 0.1])
    expect(Math.abs(g[0] - g[2])).toBeLessThan(1e-6)
  })

  it('highlight / shadow / whites / blacks act on their ends of the range', () => {
    expect(run({ shadow: 50 }, grey(0.15))[0]).toBeGreaterThan(0.17)
    expect(run({ highlight: -50 }, grey(0.9))[0]).toBeLessThan(0.89)
    // Full strength (±50) moves the black / white point by half the range.
    expect(run({ blacks: 25 }, grey(0))[0]).toBeCloseTo(0.25, 5)
    expect(run({ whites: 25 }, grey(0.75))[0]).toBeCloseTo(1, 5)
  })

  it('brilliance lifts shadows (+) and deepens mids (−); fade lifts blacks', () => {
    expect(run({ brilliance: 50 }, grey(0.25))[1]).toBeGreaterThan(0.33)
    expect(run({ brilliance: -50 }, grey(0.5))[1]).toBeLessThan(0.48)
    expect(run({ fade: 100 }, grey(0))[1]).toBeGreaterThan(0.1)
  })

  it('HSL shifts only the chosen colour range', () => {
    const adj: ClipAdjust = { hsl: { red: { h: 0, s: -100, l: 0 } } }
    const red = run(adj, [0.9, 0.1, 0.1])
    expect(red[0] - red[1]).toBeLessThan(0.05) // desaturated
    const blue = run(adj, [0.1, 0.2, 0.9])
    expect(blue[2]).toBeCloseTo(0.9, 2)
    expect(blue[0]).toBeCloseTo(0.1, 2)
  })

  it('curves: identity is a no-op, a raised midpoint brightens', () => {
    expect(adjustColorFn({ curves: { y: [[0, 0], [1, 1]] } })).toBeNull()
    const up = run({ curves: { y: [[0, 0], [0.5, 0.7], [1, 1]] } }, grey(0.5))
    expect(up[0]).toBeCloseTo(0.7, 2)
    const red = run({ curves: { r: [[0, 0], [0.5, 0.3], [1, 1]] } }, grey(0.5))
    expect(red[0]).toBeCloseTo(0.3, 2)
    expect(red[1]).toBeCloseTo(0.5, 2)
    const f = curveFn([[0, 0], [0.3, 0.6], [1, 1]])
    for (let x = 0; x <= 1; x += 0.05) expect(f(x)).toBeLessThanOrEqual(1.0001) // monotone, no overshoot
  })

  it('skin tone protection keeps skin hue while a LUT-free grade shifts the rest', () => {
    const skin: Rgb = [0.85, 0.62, 0.5]
    expect(skinWeight(skin)).toBeGreaterThan(0.8)
    expect(skinWeight([0.2, 0.4, 0.9])).toBe(0)
    expect(skinWeight(grey(0.5))).toBe(0)
    const shifted = run({ tint: -50 }, skin)
    const kept = run({ tint: -50, skinProtect: true }, skin)
    const hueGap = (c: Rgb) => Math.abs(c[0] - c[1] - (skin[0] - skin[1]))
    expect(hueGap(kept)).toBeLessThan(hueGap(shifted))
  })
})

describe('LUT files', () => {
  const identityCube = (n: number) => {
    const lines = ['TITLE "id"', `LUT_3D_SIZE ${n}`]
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) lines.push(`${r / (n - 1)} ${g / (n - 1)} ${b / (n - 1)}`)
    return lines.join('\n')
  }

  it('parses .cube (red fastest) and samples trilinearly', () => {
    const lut = parseCube(identityCube(5))
    expect(lut.size).toBe(5)
    const o = sampleLut(lut, [0.3, 0.55, 0.9])
    expect(o[0]).toBeCloseTo(0.3, 5)
    expect(o[1]).toBeCloseTo(0.55, 5)
    expect(o[2]).toBeCloseTo(0.9, 5)
  })

  it('parses .3dl (blue fastest, integer output) into the same layout', () => {
    const n = 3
    const rows = ['0 512 1023']
    for (let r = 0; r < n; r++) for (let g = 0; g < n; g++) for (let b = 0; b < n; b++) rows.push(`${r * 2047} ${g * 2047} ${b * 2047}`)
    const lut = parse3dl(rows.join('\n'))
    expect(lut.size).toBe(3)
    const o = sampleLut(lut, [1, 0, 0.5])
    expect(o[0]).toBeCloseTo(1, 3)
    expect(o[1]).toBeCloseTo(0, 3)
    expect(o[2]).toBeCloseTo(0.5, 3)
  })

  it('a LUT at intensity 50 lands halfway', () => {
    const invert = parseCube(['LUT_3D_SIZE 2', '1 1 1', '0 1 1', '1 0 1', '0 0 1', '1 1 0', '0 1 0', '1 0 0', '0 0 0'].join('\n'))
    const f = adjustColorFn({ lut: { path: '/x.cube', name: 'x', intensity: 50 } }, invert)!
    expect(f(grey(0.2))[0]).toBeCloseTo(0.5, 5)
  })
})

describe('adjust effects (spatial)', () => {
  it('maps the sliders to the shared pass strengths', () => {
    const sp = adjustSpatial({ sharpen: 100, clarity: 50, particles: 100, vignette: 50 })!
    expect(sp.sharpen).toBeCloseTo(4.8, 5)
    expect(sp.clarity).toBeCloseTo(0.275, 5)
    expect(sp.particles).toBeCloseTo(0.125, 5)
    expect(sp.vignette!.toWhite).toBe(false)
    expect(sp.vignette!.e0).toBeLessThan(sp.vignette!.e1)
    expect(vignetteEdges(-0.5)!.toWhite).toBe(true)
    expect(vignetteEdges(0)).toBeNull()
  })

  it('export grades in one LUT and runs clarity / vignette / particles after it', () => {
    const project: Project = {
      id: 'p',
      name: 't',
      createdAt: 0,
      updatedAt: 0,
      canvas: { width: 1080, height: 1920, fps: 30 },
      assets: [{ id: 'a', path: '/tmp/a.mp4', kind: 'video', name: 'a', duration: 4, hasAudio: false, width: 1080, height: 1920 }],
      tracks: [
        {
          id: 'v',
          type: 'video',
          name: 'V',
          muted: false,
          hidden: false,
          clips: [
            {
              kind: 'media', id: 'c', trackId: 'v', start: 0, duration: 4, assetId: 'a', trimIn: 0, trimOut: 4, volume: 1, muted: false, speed: 1, reversed: false, frozen: false,
              transform: defaultTransform(),
              filter: { id: 'clear_ii', intensity: 0.8 },
              adjust: { temperature: 20, clarity: 40, vignette: 30, particles: 20, sharpen: 30 }
            }
          ]
        }
      ]
    }
    const plan = buildFfmpegPlan(project, { lutDir: '/luts' })
    expect(plan.files).toHaveLength(1)
    expect(plan.files![0].path).toMatch(/^\/luts\/grade-.*\.cube$/)
    const fc = plan.filterComplex
    expect(fc).toContain('lut3d=')
    // Windows folders: the drive colon and backslashes must reach ffmpeg.
    const win = buildFfmpegPlan(project, { lutDir: 'C:\\Users\\me\\luts' })
    expect(win.filterComplex).toContain('lut3d=file=C\\\\:\\\\\\\\Users')
    expect(fc).toContain('unsharp=3:3:1.440:3:3:0')
    expect(fc).toContain('gblur=sigma=38.40:planes=1')
    expect(fc).toContain('scale2ref=w=iw:h=ih')
    expect(fc).toContain('c0_mode=multiply')
    expect(fc).toMatch(/noise=c0s=\d+:c0f=t\+u/)
    // One colour LUT holds both the filter and the Adjust colour.
    expect(clipGrade(project.tracks[0].clips[0].kind === 'media' ? project.tracks[0].clips[0].filter : undefined, { temperature: 20 })!.color).not.toBeNull()
  })
})
