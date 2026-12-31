/**
 * Clip masks (MediaClip.mask): one coverage function for preview and export. Both rasterise it to a
 * greyscale image of the clip's own (cropped, un-flipped, un-rotated) frame; the preview uses that as
 * canvas alpha, export writes it as a PGM file and merges it as the clip's alpha channel.
 */
import type { ClipMask, MaskShape } from './types'

export const MASK_SHAPES: { id: MaskShape; label: string }[] = [
  { id: 'line', label: 'Line' },
  { id: 'mirror', label: 'Mirror' },
  { id: 'circle', label: 'Circle' },
  { id: 'rectangle', label: 'Rectangle' },
  { id: 'heart', label: 'Heart' },
  { id: 'star', label: 'Star' }
]

/** Which size fields a shape uses. */
export const maskHasWidth = (s: MaskShape) => s !== 'line' && s !== 'mirror'
export const maskHasHeight = (s: MaskShape) => s !== 'line'

export const MIN_MASK_SIZE = 0.02
export const MAX_MASK_SIZE = 3

/** A freshly picked mask, centred, evenly proportioned whatever the frame's aspect. */
export function defaultMask(shape: MaskShape, frameW: number, frameH: number): ClipMask {
  const side = Math.min(frameW, frameH) * 0.6
  const wide = shape === 'rectangle' ? 1.4 : 1
  return { shape, x: 0.5, y: 0.5, w: Math.min(0.9, (side * wide) / frameW), h: shape === 'mirror' ? 0.4 : side / frameH, rotation: 0, feather: 0 }
}

/** Heart and star outlines as flat x,y lists filling the -1..1 box (y down). */
function fitBox(pts: number[][]): Float64Array {
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  return Float64Array.from(pts.flatMap(([x, y]) => [((x - x0) / (x1 - x0)) * 2 - 1, ((y - y0) / (y1 - y0)) * 2 - 1]))
}
const STAR = fitBox(
  Array.from({ length: 10 }, (_, i) => {
    const r = i % 2 === 0 ? 1 : 0.42
    const a = (i * Math.PI) / 5
    return [r * Math.sin(a), -r * Math.cos(a)]
  })
)
/** Two round lobes over a point: the textbook parametric heart curve. */
const HEART = fitBox(
  Array.from({ length: 48 }, (_, i) => {
    const t = (i * Math.PI) / 24
    return [16 * Math.sin(t) ** 3, -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t))]
  })
)

/** Outline of the polygon shapes in the -1..1 box, for drawing them (tiles, preview handles). */
export function maskPolygon(shape: MaskShape): Float64Array | null {
  return shape === 'star' ? STAR : shape === 'heart' ? HEART : null
}

/** Signed distance (negative inside) to a polygon given as flat x,y pairs. */
function polygonDistance(p: Float64Array, x: number, y: number): number {
  let best = Infinity
  let inside = false
  const n = p.length
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const ax = p[i]
    const ay = p[i + 1]
    const ex = p[j] - ax
    const ey = p[j + 1] - ay
    const wx = x - ax
    const wy = y - ay
    let t = (wx * ex + wy * ey) / (ex * ex + ey * ey)
    t = t < 0 ? 0 : t > 1 ? 1 : t
    const dx = wx - ex * t
    const dy = wy - ey * t
    const d = dx * dx + dy * dy
    if (d < best) best = d
    if (ay > y !== p[j + 1] > y && x < (ex * (y - ay)) / ey + ax) inside = !inside
  }
  return inside ? -Math.sqrt(best) : Math.sqrt(best)
}

/**
 * Returns the mask's coverage (0 hidden … 1 shown) at a point of a frameW × frameH frame, in frame
 * pixels. The edge is a smooth ramp `feather` wide centred on the outline, and never narrower than a
 * pixel, so hard edges come out anti-aliased.
 */
export function maskCoverage(mask: ClipMask, frameW: number, frameH: number): (px: number, py: number) => number {
  const cx = mask.x * frameW
  const cy = mask.y * frameH
  const a = (mask.rotation * Math.PI) / 180
  const cos = Math.cos(a)
  const sin = Math.sin(a)
  const hw = Math.max(0.5, (Math.abs(mask.w) * frameW) / 2)
  const hh = Math.max(0.5, (Math.abs(mask.h) * frameH) / 2)
  const width = Math.max(1, (Math.min(1, Math.max(0, mask.feather)) * Math.min(frameW, frameH)) / 2)
  const corner = Math.min(1, Math.max(0, mask.radius ?? 0)) * Math.min(hw, hh)
  const unit = maskPolygon(mask.shape)
  const poly = unit?.map((v, i) => v * (i % 2 === 0 ? hw : hh))
  const reach = width / 2

  const distance = (x: number, y: number): number => {
    switch (mask.shape) {
      case 'line':
        return y // shows the side above the line
      case 'mirror':
        return Math.abs(y) - hh
      case 'circle': {
        // Ellipse distance to first order: the implicit value over its gradient.
        const k0 = Math.hypot(x / hw, y / hh)
        const k1 = Math.hypot(x / (hw * hw), y / (hh * hh))
        return k1 < 1e-9 ? -Math.min(hw, hh) : (k0 * (k0 - 1)) / k1
      }
      case 'rectangle': {
        const qx = Math.abs(x) - hw + corner
        const qy = Math.abs(y) - hh + corner
        return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - corner
      }
      default:
        // Cheap reject: well outside the box is outside the shape.
        if (Math.abs(x) > hw + reach || Math.abs(y) > hh + reach) return reach
        return polygonDistance(poly!, x, y)
    }
  }
  return (px, py) => {
    const dx = px - cx
    const dy = py - cy
    const d = distance(dx * cos + dy * sin, dy * cos - dx * sin)
    const t = Math.min(1, Math.max(0, 0.5 - d / width))
    const c = t * t * (3 - 2 * t)
    return mask.invert ? 1 - c : c
  }
}

/** The mask as w × h 8-bit coverage values, for a frame of that shape. */
export function rasterizeMask(mask: ClipMask, w: number, h: number, out: Uint8Array | Uint8ClampedArray = new Uint8Array(w * h), stride = 1, offset = 0): typeof out {
  const at = maskCoverage(mask, w, h)
  let i = offset
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++, i += stride) out[i] = Math.round(at(x + 0.5, y + 0.5) * 255)
  return out
}

/** Longest side of the image export writes; ffmpeg scales it to the clip. */
const EXPORT_MASK_MAX = 1920
export function maskImageSize(frameW: number, frameH: number, max = EXPORT_MASK_MAX): { w: number; h: number } {
  const k = Math.min(1, max / Math.max(frameW, frameH))
  return { w: Math.max(2, Math.round(frameW * k)), h: Math.max(2, Math.round(frameH * k)) }
}

/** The mask as a binary greyscale PGM file. */
export function maskPgm(mask: ClipMask, w: number, h: number): Uint8Array {
  const head = new TextEncoder().encode(`P5\n${w} ${h}\n255\n`)
  const file = new Uint8Array(head.length + w * h)
  file.set(head)
  rasterizeMask(mask, w, h, file, 1, head.length)
  return file
}

export function maskKey(mask: ClipMask): string {
  return [mask.shape, mask.x, mask.y, mask.w, mask.h, mask.rotation, mask.feather, mask.radius ?? 0, mask.invert ? 1 : 0].join(',')
}

// ── Geometry for the on-canvas handles ──

/** Where the clip's frame sits on the canvas (CanvasBox) plus its mirror. */
export interface FramePlacement {
  cx: number
  cy: number
  w: number
  h: number
  rot: number
  flipH: boolean
  /** The clip's stretch; w and h are without it. */
  sx?: number
  sy?: number
}

/** Canvas point → point in the clip's own (unstretched) frame, in canvas-sized pixels from the frame's top left. */
export function canvasToFrame(f: FramePlacement, px: number, py: number): { x: number; y: number } {
  const a = (-f.rot * Math.PI) / 180
  const dx = px - f.cx
  const dy = py - f.cy
  const x = (dx * Math.cos(a) - dy * Math.sin(a)) / (f.sx ?? 1)
  const y = (dx * Math.sin(a) + dy * Math.cos(a)) / (f.sy ?? 1)
  return { x: (f.flipH ? -x : x) + f.w / 2, y: y + f.h / 2 }
}

export type MaskHandle = 'move' | 'corner' | 'width' | 'height' | 'rotate' | 'feather'
const clampSize = (v: number) => Math.min(MAX_MASK_SIZE, Math.max(MIN_MASK_SIZE, v))
const round = (v: number, n = 4) => Number(v.toFixed(n))

/** The mask after dragging `handle` from frame point `from` to `to` (canvasToFrame points). Sizes
 *  grow around the centre. `snap` steps rotation by 15°. */
export function dragMask(start: ClipMask, handle: MaskHandle, from: { x: number; y: number }, to: { x: number; y: number }, frameW: number, frameH: number, snap = false): ClipMask {
  const cx = start.x * frameW
  const cy = start.y * frameH
  const a = (start.rotation * Math.PI) / 180
  // Pointer in the mask's own axes, relative to its centre.
  const local = (p: { x: number; y: number }) => ({
    x: (p.x - cx) * Math.cos(a) + (p.y - cy) * Math.sin(a),
    y: (p.y - cy) * Math.cos(a) - (p.x - cx) * Math.sin(a)
  })
  const l0 = local(from)
  const l1 = local(to)
  switch (handle) {
    case 'move':
      return { ...start, x: round(Math.min(1.5, Math.max(-0.5, start.x + (to.x - from.x) / frameW))), y: round(Math.min(1.5, Math.max(-0.5, start.y + (to.y - from.y) / frameH))) }
    case 'corner': {
      // Keeps the shape's proportions.
      let k = Math.hypot(l1.x, l1.y) / Math.max(1, Math.hypot(l0.x, l0.y))
      const lo = MIN_MASK_SIZE / Math.min(start.w, start.h)
      const hi = MAX_MASK_SIZE / Math.max(start.w, start.h)
      k = Math.min(hi, Math.max(lo, k))
      return { ...start, w: round(start.w * k), h: round(start.h * k) }
    }
    case 'width':
      return { ...start, w: round(clampSize(start.w + (2 * (Math.abs(l1.x) - Math.abs(l0.x))) / frameW)) }
    case 'height':
      return { ...start, h: round(clampSize(start.h + (2 * (Math.abs(l1.y) - Math.abs(l0.y))) / frameH)) }
    case 'rotate': {
      const turn = ((Math.atan2(to.y - cy, to.x - cx) - Math.atan2(from.y - cy, from.x - cx)) * 180) / Math.PI
      let deg = start.rotation + turn
      const step = snap ? 15 : 90
      const near = Math.round(deg / step) * step
      if (snap || Math.abs(deg - near) < 3) deg = near
      deg = ((((deg + 180) % 360) + 360) % 360) - 180
      return { ...start, rotation: round(deg, 1) }
    }
    case 'feather':
      // The handle sits above the shape; pulling it away softens.
      return { ...start, feather: round(Math.min(1, Math.max(0, start.feather + (l0.y - l1.y) / (Math.min(frameW, frameH) / 2))), 3) }
  }
}
