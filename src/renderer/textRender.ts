import { packWordTimes, type PackedWord } from '@shared/captions'
import { applyTextCase, fontCatalogEntry, interpolateTransform, stretchOf, type Clip, type Project, type TextBox, type TextClip } from '@shared/types'
import { textPoseAt } from '@shared/textAnimations'
import { trackedObjectAt } from '@shared/tracking'

/**
 * Draws text clips onto a 2D canvas. The live preview and the export (which bakes text into a
 * transparent overlay, see export/textOverlay.ts) both call this, so what you see is what you
 * export: fonts, outlines, shadows, per-word highlight, word-at-a-time pages and animations.
 *
 * Caption templates follow CapCut's caption engine (CaptionModule.lua + TextAnim.lua in its
 * caption animation packages): a caption is split into pages of N words, each word is
 * before/reading/after-read by its packed time (packWordTimes with splitPage(0, 1), so a word
 * stays "reading" until the next starts), and the page plays an entrance animation.
 */

/** Seconds a page's entrance animation runs (CapCut caption anims are authored at 0.5 s). */
const ANIM_SECONDS = 0.5
/** How long the highlight box takes to glide to the next word. */
const SLIDE_SECONDS = 0.15
/** Fade-in for a word appearing when unread words are hidden. */
const REVEAL_SECONDS = 0.08

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
const easeOutCubic = (x: number) => 1 - Math.pow(1 - clamp01(x), 3)
const easeInOutSine = (x: number) => -(Math.cos(Math.PI * clamp01(x)) - 1) / 2

/** Page entrance scale (x, y) at `dt` seconds into the page. */
export function animationScale(kind: string | undefined, dt: number): [number, number] {
  if (dt < 0) return [1, 1]
  switch (kind) {
    case 'pop': {
      // CapCut 3512850 "funcEaseAction3": a damped spring from 0 to 1.
      const p = dt / ANIM_SECONDS
      if (p >= 1) return [1, 1]
      const s = Math.exp(-7 * p) * Math.sin(((p - 0.075) * 2 * Math.PI) / 0.3) + 1
      return [s, s]
    }
    case 'overshoot': {
      // CapCut 3512851 AE keyframes: scale 0 → 120% by frame 6.45, back to 100% by frame 12.1 (30 fps).
      const t1 = 6.451172 / 30
      const t2 = 12.09668 / 30
      if (dt >= t2) return [1, 1]
      const s = dt < t1 ? 1.2 * easeOutCubic(dt / t1) : 1.2 - 0.2 * easeInOutSine((dt - t1) / (t2 - t1))
      return [s, s]
    }
    case 'squash': {
      // CapCut 160095677: horizontal scale snaps from 80% to 100% over the first 0.1 s.
      return [0.8 + 0.2 * clamp01(dt / 0.1), 1]
    }
    default:
      return [1, 1]
  }
}

/** The clip's words with clip-local packed times. Uses the recognised timing when the (possibly
 *  edited) text still has the same number of words, else spreads the words evenly. */
export function clipWords(clip: TextClip): PackedWord[] {
  const tokens = clip.text.split(/\s+/).filter(Boolean)
  const recognised = clip.caption?.words ?? []
  const n = tokens.length
  const base =
    recognised.length === n && n > 0
      ? tokens.map((text, i) => ({ text, start: recognised[i].start, end: recognised[i].end }))
      : tokens.map((text, i) => ({ text, start: (i * clip.duration) / Math.max(n, 1), end: ((i + 1) * clip.duration) / Math.max(n, 1) }))
  return packWordTimes(base, 0, 1, 1)
}

/** The page (group of words) visible at clip-local time t, and when it started. */
export function pageAt(words: PackedWord[], perPage: number, t: number): { words: PackedWord[]; start: number; index: number } {
  if (!perPage || perPage <= 0 || words.length <= perPage) return { words, start: 0, index: 0 }
  let index = 0
  for (let i = 0; i < words.length; i += perPage) {
    if (i === 0 || words[i].packStart <= t) index = i / perPage
  }
  const start = index === 0 ? 0 : words[index * perPage].packStart
  return { words: words.slice(index * perPage, index * perPage + perPage), start, index }
}

interface Placed {
  word: PackedWord
  text: string
  x: number
  y: number // baseline-top of the line box
  w: number
  h: number
  size: number
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function fillBox(ctx: CanvasRenderingContext2D, box: TextBox, x: number, y: number, w: number, h: number, size: number, padBoost = 0) {
  const px = (box.padX + padBoost) * size
  const py = (box.padY + padBoost) * size
  ctx.fillStyle = box.color
  roundRect(ctx, x - px, y - py, w + px * 2, h + py * 2, box.radius * size)
  ctx.fill()
}

/** Where each text clip's block was last laid out (canvas px, before the page entrance
 *  animation), keyed by clip id, with the timeline time it was drawn at. The preview reads it to
 *  hit-test and outline the selected text without re-running the layout. */
export const textBlockBounds = new Map<string, { x: number; y: number; w: number; h: number; t: number }>()

/** Draws one text clip at timeline time `t`. Returns false if nothing was visible. `project`
 *  is needed for motion tracking (the tracked video clip); without it tracking is ignored. */
export function drawTextClip(ctx: CanvasRenderingContext2D, clip: TextClip, t: number, width: number, height: number, project?: Project): boolean {
  if (t < clip.start || t >= clip.start + clip.duration) return false
  const local = t - clip.start
  const tf = interpolateTransform(clip.transform, local)
  const look = clip.look ?? {}
  // In / Out / Loop animation (shared/textAnimations.ts). A font animation swaps the face.
  const pose = textPoseAt(clip.textAnimations, local, clip.duration)
  const swap = pose.font
  const catalogFont = fontCatalogEntry(clip.fontFamily)
  const family = swap?.family ?? catalogFont.family
  const stretch = swap ? swap.stretch ?? 'normal' : catalogFont.stretch ? stretchKeyword(catalogFont.stretch) : 'normal'
  const weight = swap?.weight ?? look.weight ?? (clip.bold ? 700 : 400)
  // Motion tracking: where the tracked object is now vs. on the reference frame.
  const tracked = project && clip.tracking ? trackedObjectAt(project, clip, t) : null
  const trackScale = tracked && clip.tracking?.scale ? tracked.scale : 1
  const baseSize = clip.fontSize * tf.scale * (swap?.scale ?? 1) * trackScale
  const style = clip.italic ? 'italic ' : ''
  const fontFor = (size: number) => `${style}${weight} ${size}px ${family}`
  // letterSpacing / fontStretch are newer than the TS DOM typings in use here.
  const ext = ctx as unknown as { fontStretch: string; letterSpacing: string }
  const setFont = (size: number) => {
    ctx.font = fontFor(size)
    ext.fontStretch = stretch
    ext.letterSpacing = swap?.letterSpacing ? `${swap.letterSpacing * size}px` : '0px'
  }
  const display = (s: string) => applyTextCase(s, look.uppercase ? 'upper' : clip.textCase)

  const words = clipWords(clip)
  if (words.length === 0) return false
  const page = pageAt(words, look.wordsPerPage ?? 0, local)
  const reading = page.words.find((w) => local >= w.packStart && local < w.packEnd) ?? null
  const hlScale = look.highlight?.scale ?? 1

  // ---- Layout: lines of words, measured with the current word at its highlighted size. ----
  setFont(baseSize)
  const space = ctx.measureText(' ').width
  const maxLineWidth = width * 0.9
  // A plain caption too long for the canvas (an imported one, say) wraps instead of running off it.
  const wrapPlain = !clip.look && !!clip.caption && ctx.measureText(page.words.map((w) => display(w.text)).join(' ')).width > width
  const lines: Placed[][] = []
  let line: Placed[] = []
  let lineWidth = 0
  for (const word of page.words) {
    const size = word === reading ? baseSize * hlScale : baseSize
    setFont(size)
    const text = display(word.text)
    const w = ctx.measureText(text).width
    const byCount = look.wordsPerLine ? line.length >= look.wordsPerLine : false
    // Other plain text keeps its old single-line behaviour; templated text wraps to the canvas.
    const byWidth = clip.look || wrapPlain ? line.length > 0 && lineWidth + space + w > maxLineWidth : false
    if (line.length > 0 && (byCount || byWidth)) {
      lines.push(line)
      line = []
      lineWidth = 0
    }
    line.push({ word, text, x: 0, y: 0, w, h: size * 1.2, size })
    lineWidth += (line.length > 1 ? space : 0) + w
  }
  if (line.length > 0) lines.push(line)

  const lineHeights = lines.map((l) => Math.max(...l.map((p) => p.h)))
  const lineWidths = lines.map((l) => l.reduce((sum, p, i) => sum + p.w + (i > 0 ? space : 0), 0))
  const blockW = Math.max(...lineWidths)
  const blockH = lineHeights.reduce((a, b) => a + b, 0)
  // A stretched block takes its place at its stretched size. It's laid out unstretched around the
  // same centre (x0, y0) and drawn through a scale below.
  const { sx: wide, sy: tall } = stretchOf(tf)
  let x0 = (width - blockW * wide) * tf.x + (blockW * (wide - 1)) / 2
  let y0 = (height - blockH * tall) * tf.y + (blockH * (tall - 1)) / 2 + (swap?.dy ?? 0) * height
  if (tracked) {
    // The block centre keeps its offset from the object; with Distance on, that offset scales
    // with the object. (With Scale on, the block was laid out larger around the same anchor.)
    const c0x = x0 + blockW / 2
    const c0y = y0 + blockH / 2
    const k = clip.tracking?.distance ? tracked.scale : 1
    x0 += tracked.cur.x + (c0x - tracked.ref.x) * k - c0x
    y0 += tracked.cur.y + (c0y - tracked.ref.y) * k - c0y
  }
  textBlockBounds.set(clip.id, { x: x0 - (blockW * (wide - 1)) / 2, y: y0 - (blockH * (tall - 1)) / 2, w: blockW * wide, h: blockH * tall, t })
  let y = y0
  for (let i = 0; i < lines.length; i++) {
    let x = x0 + (blockW - lineWidths[i]) / 2
    for (const p of lines[i]) {
      p.x = x
      p.y = y + (lineHeights[i] - p.h) / 2
      x += p.w + space
    }
    y += lineHeights[i]
  }
  const placed = lines.flat()
  const lineEnds = new Set(lines.map((l) => l[l.length - 1]))

  // ---- Page entrance animation and the clip's text animation, about the block's centre. ----
  const [px, py] = animationScale(look.animation, local - page.start)
  const sx = px * pose.scaleX * wide
  const sy = py * pose.scaleY * tall
  const opacity = tf.opacity * pose.opacity
  if (Math.abs(sx) <= 0.001 || Math.abs(sy) <= 0.001 || opacity <= 0.001) {
    ext.letterSpacing = '0px'
    return true
  }
  ctx.save()
  ctx.globalAlpha = opacity
  if (pose.blur > 0) ctx.filter = `blur(${(pose.blur * baseSize).toFixed(2)}px)`
  const cx = x0 + blockW / 2
  const cy = y0 + blockH / 2
  ctx.translate(cx + pose.dx * baseSize, cy + pose.dy * baseSize)
  // The clip's own rotation (keyframed or static), then the text animation's.
  const turn = (tf.rotation ?? clip.transform.rotation ?? 0) + (pose.rotation ?? 0)
  if (turn) ctx.rotate((turn * Math.PI) / 180)
  ctx.scale(sx, sy)
  ctx.translate(-cx, -cy)
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'

  if (look.pageBox) fillBox(ctx, look.pageBox, x0, y0, blockW, blockH, baseSize)

  // ---- Highlight box behind the word being spoken. ----
  const hbox = look.highlight?.box
  if (hbox && reading) {
    const cur = placed.find((p) => p.word === reading)!
    let { x, y: by, w, h } = cur
    if (look.highlight?.slide) {
      const prev = placed[placed.indexOf(cur) - 1]
      const k = easeOutCubic((local - reading.packStart) / SLIDE_SECONDS)
      if (prev && k < 1) {
        x = prev.x + (x - prev.x) * k
        by = prev.y + (by - prev.y) * k
        w = prev.w + (w - prev.w) * k
        h = prev.h + (h - prev.h) * k
      }
    }
    // CapCut's per-word box pops: its padding eases from 0.265 to 0.2 em over 0.5 s.
    const boost = 0.065 * (1 - easeOutCubic((local - reading.packStart) / ANIM_SECONDS))
    fillBox(ctx, hbox, x, by, w, h, cur.size, boost)
  }

  // ---- Words: shadows, then outline, then fill. ----
  const unread = look.unreadOpacity ?? 1
  // Character-level presets (typewriter, waves) number the page's non-space characters.
  const charCount = pose.char ? placed.reduce((n, p) => n + Array.from(p.text).filter((ch) => ch.trim()).length, 0) : 0
  let charIndex = 0
  for (const p of placed) {
    let alpha = 1
    if (local < p.word.packStart) alpha = unread
    else if (unread < 1) alpha = unread + (1 - unread) * clamp01((local - p.word.packStart) / REVEAL_SECONDS)
    if (alpha <= 0.001) {
      if (pose.char) charIndex += Array.from(p.text).filter((ch) => ch.trim()).length
      continue
    }
    const wordAlpha = opacity * alpha
    ctx.globalAlpha = wordAlpha
    setFont(p.size)
    const isReading = p.word === reading
    const fill = isReading && look.highlight?.color ? look.highlight.color : clip.color || 'white'
    const strokeW = clip.stroke && clip.stroke.width > 0 ? clip.stroke.width * (p.size / clip.fontSize) : 0
    // Text sits a little below the line box's top so descenders and outlines fit.
    const ty = p.y + p.size * 0.1

    const paint = (text: string, x: number, y: number) => {
      for (const sh of look.shadows ?? []) {
        // Canvas shadows ignore the transform, so scale offsets/blur by the page animation.
        ctx.shadowColor = sh.color
        ctx.shadowBlur = sh.blur * p.size * (sx / wide) * Math.sqrt(wide * tall)
        ctx.shadowOffsetX = sh.offsetX * p.size * sx
        ctx.shadowOffsetY = sh.offsetY * p.size * sy
        if (strokeW > 0) {
          ctx.lineJoin = 'round'
          ctx.lineWidth = strokeW * 2
          ctx.strokeStyle = clip.stroke!.color
          ctx.strokeText(text, x, y)
        } else {
          ctx.fillStyle = fill
          ctx.fillText(text, x, y)
        }
      }
      ctx.shadowColor = 'transparent'
      ctx.shadowBlur = 0
      ctx.shadowOffsetX = 0
      ctx.shadowOffsetY = 0
      if (strokeW > 0) {
        ctx.lineJoin = 'round'
        ctx.lineWidth = strokeW * 2
        ctx.strokeStyle = clip.stroke!.color
        ctx.strokeText(text, x, y)
      }
      ctx.fillStyle = fill
      ctx.fillText(text, x, y)
    }

    if (pose.char) {
      // One character at a time, each placed at its offset within the word.
      const chars = Array.from(p.text)
      let prefix = ''
      let lastVisible = -1
      for (let k = 0; k < chars.length; k++) {
        const ch = chars[k]
        const cxOff = ctx.measureText(prefix).width
        prefix += ch
        if (!ch.trim()) continue
        const cp = pose.char(charIndex++, charCount)
        if (cp.alpha <= 0.001) continue
        lastVisible = k
        ctx.globalAlpha = wordAlpha * Math.min(1, cp.alpha)
        const chX = p.x + cxOff
        const chY = ty + cp.dy * p.size
        if (cp.scale !== 1) {
          const w = ctx.measureText(ch).width
          ctx.save()
          ctx.translate(chX + w / 2, chY + p.size / 2)
          ctx.scale(cp.scale, cp.scale)
          paint(ch, -w / 2, -p.size / 2)
          ctx.restore()
        } else {
          paint(ch, chX, chY)
        }
      }
      ctx.globalAlpha = wordAlpha
      // Underline only as far as the characters shown so far.
      if (clip.underline && lastVisible >= 0 && lastVisible < chars.length - 1) {
        const w = ctx.measureText(chars.slice(0, lastVisible + 1).join('')).width
        ctx.fillStyle = fill
        ctx.fillRect(p.x, ty + p.size * 0.98, w, Math.max(1, p.size * 0.06))
        continue
      }
      if (lastVisible < 0) continue
    } else {
      paint(p.text, p.x, ty)
    }
    if (clip.underline) {
      // One continuous rule per line: each word's rule runs on through the following space.
      const thick = Math.max(1, p.size * 0.06)
      const uy = ty + p.size * 0.98
      const w = p.w + (lineEnds.has(p) ? 0 : space)
      if (strokeW > 0) {
        ctx.fillStyle = clip.stroke!.color
        ctx.fillRect(p.x - strokeW, uy - strokeW, w + strokeW * 2, thick + strokeW * 2)
        ctx.fillStyle = fill
      }
      ctx.fillRect(p.x, uy, w, thick)
    }
  }
  ctx.restore()
  ext.letterSpacing = '0px'
  return true
}

function stretchKeyword(pct: string): string {
  const n = parseFloat(pct)
  if (n >= 200) return 'ultra-expanded'
  if (n >= 150) return 'extra-expanded'
  if (n >= 125) return 'expanded'
  if (n >= 112.5) return 'semi-expanded'
  if (n <= 50) return 'ultra-condensed'
  if (n <= 62.5) return 'extra-condensed'
  if (n <= 75) return 'condensed'
  if (n <= 87.5) return 'semi-condensed'
  return 'normal'
}

/** Draws every visible text track at time t (later tracks on top). Returns whether anything was drawn. */
export function drawTextLayer(ctx: CanvasRenderingContext2D, project: Project, t: number, width: number, height: number): boolean {
  let drew = false
  for (const track of project.tracks) {
    if (track.type !== 'text' || track.hidden) continue
    for (const clip of track.clips as Clip[]) {
      if (clip.kind === 'text' && !clip.disabled && drawTextClip(ctx, clip, t, width, height, project)) drew = true
    }
  }
  return drew
}

/** Starts loading the bundled caption fonts so the first frames don't draw in a fallback face. */
export function preloadCaptionFonts(): Promise<unknown> {
  const fams = ['"TikTok Sans"', 'Montserrat', 'Archivo', 'Anton', '"Luckiest Guy"', 'Fredoka', 'Rubik', '"Noto Serif"', '"Martel Sans"', '"Alegreya Sans"']
  return Promise.all(fams.flatMap((f) => [400, 700, 900].map((w) => document.fonts.load(`${w} 48px ${f}`)))).catch(() => undefined)
}
