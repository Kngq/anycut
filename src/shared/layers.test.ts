import { describe, expect, it } from 'vitest'
import { BLEND_MODES, activeBlend } from './blendModes'
import { autoStrength, DEFAULT_CHROMA_KEY, despill, findBackdrop, isGreyish, keyAlpha, keyParams, parseHex, toHex } from './chromaKey'
import { copyAttributes, pasteAttributes } from './clipOps'
import { buildFfmpegPlan } from './ffmpegGraph'
import { canvasToFrame, defaultMask, dragMask, maskCoverage, maskPgm, MASK_SHAPES } from './mask'
import { createEmptyProject, defaultTransform, type ClipMask, type MediaClip } from './types'

/** Runs one of the ffmpeg expressions as JS. */
function evalExpr(expr: string, x: number, y: number): number {
  const js = expr.replace(/\bif\(/g, 'iff(')
  const fn = new Function('x', 'y', 'iff', 'lte', 'gte', 'min', 'max', 'abs', 'sqrt', `return ${js}`)
  const r = fn(x, y, (c: number, a: number, b: number) => (c ? a : b), (a: number, b: number) => +(a <= b), (a: number, b: number) => +(a >= b), Math.min, Math.max, Math.abs, Math.sqrt) as number
  return Math.min(255, Math.max(0, r))
}

describe('blend modes', () => {
  // W3C Compositing Level 1 formulas, b = backdrop, s = source.
  const hard = (b: number, s: number): number => (s <= 0.5 ? b * 2 * s : b + (2 * s - 1) - b * (2 * s - 1))
  const w3c: Record<string, (b: number, s: number) => number> = {
    normal: (_b, s) => s,
    multiply: (b, s) => b * s,
    screen: (b, s) => b + s - b * s,
    overlay: (b, s) => hard(s, b),
    hardLight: hard,
    darken: Math.min,
    lighten: Math.max,
    difference: (b, s) => Math.abs(b - s),
    colorDodge: (b, s) => (b === 0 ? 0 : s === 1 ? 1 : Math.min(1, b / (1 - s))),
    colorBurn: (b, s) => (b === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
    softLight: (b, s) => {
      const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)
      return s <= 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * (d - b)
    }
  }
  it.each(BLEND_MODES.map((m) => [m.id, m] as const))('%s matches the canvas formula', (id, m) => {
    for (let x = 0; x <= 255; x += 15) for (let y = 0; y <= 255; y += 15) expect(evalExpr(m.expr, x, y)).toBeCloseTo(255 * w3c[id](x / 255, y / 255), 6)
  })
  it('normal and unknown modes need no blending', () => {
    expect(activeBlend('normal')).toBeNull()
    expect(activeBlend(undefined)).toBeNull()
    expect(activeBlend('someday' as never)).toBeNull()
  })
})

describe('green screen', () => {
  const p = keyParams(DEFAULT_CHROMA_KEY)!
  it('removes the key colour and shades of it, keeps greys, skin and other hues', () => {
    expect(keyAlpha(p, parseHex(DEFAULT_CHROMA_KEY.color))).toBe(0)
    expect(keyAlpha(p, parseHex('#109a40'))).toBe(0)
    for (const c of ['#ffffff', '#000000', '#808080', '#e0ac69', '#8d5524', '#2040c0', '#d02020']) expect(keyAlpha(p, parseHex(c))).toBe(1)
  })
  it('strength 0 keys nothing; more strength never keys less', () => {
    expect(keyParams({ ...DEFAULT_CHROMA_KEY, strength: 0 })).toBeNull()
    const c = parseHex('#60a070')
    let last = 1
    for (let s = 0.05; s <= 1; s += 0.05) {
      const a = keyAlpha(keyParams({ ...DEFAULT_CHROMA_KEY, strength: s })!, c)
      expect(a).toBeLessThanOrEqual(last + 1e-9)
      last = a
    }
    expect(last).toBeLessThan(0.1)
  })
  it('spill turns the key grey, leaves skin and greys alone, keeps brightness', () => {
    const full = keyParams({ ...DEFAULT_CHROMA_KEY, spill: 1 })!
    const [r, g, b] = despill(full, parseHex(DEFAULT_CHROMA_KEY.color))
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(0.02)
    for (const c of ['#e0ac69', '#777777', '#d02020']) despill(full, parseHex(c)).forEach((v, i) => expect(v).toBeCloseTo(parseHex(c)[i], 5))
    const spilled = parseHex('#a0c080')
    const clean = despill(full, spilled)
    expect(clean[1] - (clean[0] + clean[2]) / 2).toBeLessThan(spilled[1] - (spilled[0] + spilled[2]) / 2)
  })
  describe('setting itself up', () => {
    const [W, H] = [60, 40]
    /** A subject in the middle of a backdrop. */
    const frame = (back: (x: number, y: number) => string, subject = '#e0ac69') => {
      const px: number[] = []
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) px.push(...parseHex(x > 20 && x < 40 && y > 10 ? subject : back(x, y)).map((v) => v * 255), 255)
      return px
    }
    const alphaOf = (color: string, strength: number, c: string) => keyAlpha(keyParams({ ...DEFAULT_CHROMA_KEY, color, strength })!, parseHex(c))
    it('finds green, blue and dim uneven backdrops, not plain rooms', () => {
      expect(findBackdrop(frame(() => '#00b140'), W, H)).toBe('#00b140')
      expect(findBackdrop(frame(() => '#1040c0'), W, H)).toBe('#1040c0')
      expect(findBackdrop(frame((x) => (x < 30 ? '#22a040' : '#1c7c34')), W, H)).toMatch(/^#[12]/)
      expect(findBackdrop(frame(() => '#b8b0a8'), W, H)).toBeNull()
      expect(findBackdrop(frame((x) => ['#c02020', '#2020c0', '#20c020', '#c0c020'][Math.floor(x / 4) % 4]), W, H)).toBeNull()
    })
    it('Strength lands between backdrop and subject', () => {
      for (const subject of ['#e0ac69', '#6b8f60', '#254595']) {
        const f = frame(() => '#22a040', subject)
        const s = autoStrength('#22a040', f)
        expect(alphaOf('#22a040', s, '#22a040')).toBe(0)
        expect(alphaOf('#22a040', s, subject)).toBeGreaterThan(0.9)
      }
    })
    it('a drag over the backdrop takes all its shades along', () => {
      const f = frame((x) => (x < 30 ? '#00b140' : '#4c9a62'))
      const picked = ['#00b140', '#4c9a62'].flatMap((c) => [...parseHex(c).map((v) => v * 255), 255])
      const s = autoStrength('#00b140', f, picked)
      expect(alphaOf('#00b140', s, '#4c9a62')).toBe(0)
      expect(s).toBeGreaterThan(0.4)
    })
    it('warns about greys only', () => {
      expect(['#777777', '#f0f0ec', '#101010'].every(isGreyish)).toBe(true)
      expect(['#00b140', '#1c7c34', '#254595', '#c02020'].some(isGreyish)).toBe(false)
    })
  })
  it('hex round trip', () => expect(toHex(...(parseHex('#12ab9f').map((v) => v * 255) as [number, number, number]))).toBe('#12ab9f'))
})

describe('mask', () => {
  const W = 320
  const H = 200
  it.each(MASK_SHAPES.map((s) => s.id))('%s: inside, outside, inverted', (shape) => {
    const m = defaultMask(shape, W, H)
    const at = maskCoverage(m, W, H)
    const probe = shape === 'line' ? ([W / 2, 20] as const) : ([W / 2, H / 2] as const)
    expect(at(...probe)).toBe(1)
    expect(at(1, H - 1)).toBe(0)
    expect(maskCoverage({ ...m, invert: true }, W, H)(...probe)).toBe(0)
  })
  it('the edge is half covered with and without feather; feather widens it', () => {
    for (const feather of [0, 0.4]) {
      const at = maskCoverage({ shape: 'rectangle', x: 0.5, y: 0.5, w: 0.5, h: 0.5, rotation: 0, feather }, W, H)
      expect(at(W * 0.25, H / 2)).toBeCloseTo(0.5, 5)
      expect(at(W * 0.25 + 10, H / 2) < 1).toBe(feather > 0)
    }
  })
  it('rotation is clockwise and radius cuts the corners', () => {
    const line: ClipMask = { shape: 'line', x: 0.5, y: 0.5, w: 1, h: 1, rotation: 90, feather: 0 }
    expect(maskCoverage(line, W, H)(W - 5, H / 2)).toBe(1)
    expect(maskCoverage(line, W, H)(5, H / 2)).toBe(0)
    const r: ClipMask = { shape: 'rectangle', x: 0.5, y: 0.5, w: 0.5, h: 0.5, rotation: 0, feather: 0 }
    expect(maskCoverage(r, W, H)(W * 0.25 + 3, H * 0.25 + 3)).toBe(1)
    expect(maskCoverage({ ...r, radius: 1 }, W, H)(W * 0.25 + 3, H * 0.25 + 3)).toBe(0)
  })
  it('writes a binary PGM', () => {
    const f = maskPgm(defaultMask('circle', 20, 10), 20, 10)
    expect(new TextDecoder().decode(f.slice(0, 13))).toBe('P5\n20 10\n255\n')
    expect(f.length).toBe(13 + 200)
  })
  it('handles: canvas points map through rotation and mirror, drags do what they say', () => {
    const f = { cx: 100, cy: 100, w: 80, h: 40, rot: 90, flipH: false }
    // 90° clockwise: the frame's right side points down.
    expect(canvasToFrame(f, 100, 130).x).toBeCloseTo(70)
    expect(canvasToFrame({ ...f, flipH: true }, 100, 130).x).toBeCloseTo(10)
    const m = defaultMask('circle', W, H)
    const c = { x: W / 2, y: H / 2 }
    expect(dragMask(m, 'move', c, { x: c.x + 32, y: c.y - 20 }, W, H)).toMatchObject({ x: 0.6, y: 0.4 })
    expect(dragMask(m, 'width', { x: c.x + 40, y: c.y }, { x: c.x + 56, y: c.y }, W, H).w).toBeCloseTo(m.w + 0.1)
    const big = dragMask(m, 'corner', { x: c.x + 10, y: c.y + 10 }, { x: c.x + 20, y: c.y + 20 }, W, H)
    expect(big.w / m.w).toBeCloseTo(2, 2)
    expect(dragMask(m, 'rotate', { x: c.x, y: c.y + 50 }, { x: c.x - 50, y: c.y }, W, H).rotation).toBe(90)
    expect(dragMask(m, 'feather', { x: c.x, y: 20 }, { x: c.x, y: -30 }, W, H).feather).toBe(0.5)
  })
})

describe('export graph', () => {
  const clip = (id: string, over: Partial<MediaClip> = {}): MediaClip => ({
    id, kind: 'media', trackId: '', start: 0, duration: 2, assetId: 'a', trimIn: 0, trimOut: 2, volume: 1, muted: false, speed: 1, reversed: false, frozen: false, transform: defaultTransform(), ...over
  })
  const project = (main: Partial<MediaClip>, over: Partial<MediaClip>) => {
    const p = createEmptyProject('t')
    p.assets = [{ id: 'a', path: '/a.mp4', kind: 'video', name: 'a', duration: 2, width: 320, height: 240, hasAudio: false }]
    const main0 = p.tracks.find((t) => t.type === 'video')!
    main0.clips = [clip('m', main)]
    p.tracks = [...p.tracks.filter((t) => t !== main0 && t.type !== 'video'), main0, { ...main0, id: 'ov', clips: [clip('o', over)] }]
    return p
  }
  it('"normal", a strength-0 mask-less clip and a blend mode on the main track change nothing', () => {
    const plain = buildFfmpegPlan(project({}, {})).filterComplex
    expect(buildFfmpegPlan(project({ blendMode: 'screen' }, { blendMode: 'normal' })).filterComplex).toBe(plain)
  })
  it('writes one mask file for clips sharing a mask', () => {
    const mask = defaultMask('star', 320, 240)
    const plan = buildFfmpegPlan(project({ mask }, { mask }), { lutDir: '/luts' })
    expect(plan.files?.map((f) => f.path.replace(/mask-.*\.pgm/, 'mask.pgm'))).toEqual(['/luts/mask.pgm'])
    expect(plan.filterComplex.match(/alphamerge/g)).toHaveLength(2)
  })
  it('copy / paste attributes carries key, mask and blend mode', () => {
    const look = { chromaKey: DEFAULT_CHROMA_KEY, mask: defaultMask('heart', 320, 240), blendMode: 'screen' as const }
    const p = project({}, look)
    const src = p.tracks.find((t) => t.id === 'ov')!.clips[0]
    const out = pasteAttributes(p, ['m'], copyAttributes(src), (t) => t)
    expect(out.tracks.flatMap((t) => t.clips).find((c) => c.id === 'm')).toMatchObject(look)
  })
})
