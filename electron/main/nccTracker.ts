/**
 * The text-tracking fallback where Apple Vision isn't available (Windows, Linux, or a missing
 * helper): template matching by normalized cross-correlation on a quarter-size grayscale frame,
 * searching a window around the last position at three scales. No Electron imports, so it can be
 * tested on its own.
 */
import type { NormBox } from '@shared/tracking'

export interface Tracker {
  /** Feeds the next BGRA frame (the first is the reference frame); resolves with the box there. */
  next(frame: Buffer): Promise<{ box: NormBox; confidence: number }>
  close(): void
}

/** Template-matching fallback: normalized cross-correlation on a 1/4-size grayscale frame. */
export function nccTracker(size: { w: number; h: number }, box: NormBox): Tracker {
  const ds = 4
  const gw = Math.max(1, Math.floor(size.w / ds))
  const gh = Math.max(1, Math.floor(size.h / ds))
  const gray = (f: Buffer) => {
    const g = new Float32Array(gw * gh)
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const i = ((y * ds) * size.w + x * ds) * 4
        g[y * gw + x] = 0.114 * f[i] + 0.587 * f[i + 1] + 0.299 * f[i + 2]
      }
    }
    return g
  }
  let template: Float32Array | null = null
  let tw = Math.max(4, Math.round(box.w * gw))
  let th = Math.max(4, Math.round(box.h * gh))
  let cx = (box.x + box.w / 2) * gw
  let cy = (box.y + box.h / 2) * gh
  const sample = (g: Float32Array, x0: number, y0: number, w: number, h: number) => {
    // Resample the w×h window at (x0, y0) to tw×th (nearest), mean-removed and unit-norm.
    const out = new Float32Array(tw * th)
    let mean = 0
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        const sx = Math.min(gw - 1, Math.max(0, Math.round(x0 + ((x + 0.5) * w) / tw)))
        const sy = Math.min(gh - 1, Math.max(0, Math.round(y0 + ((y + 0.5) * h) / th)))
        const v = g[sy * gw + sx]
        out[y * tw + x] = v
        mean += v
      }
    }
    mean /= out.length
    let norm = 0
    for (let i = 0; i < out.length; i++) {
      out[i] -= mean
      norm += out[i] * out[i]
    }
    norm = Math.sqrt(norm) || 1
    for (let i = 0; i < out.length; i++) out[i] /= norm
    return out
  }
  let curW = tw
  let curH = th
  return {
    async next(frame) {
      const g = gray(frame)
      if (!template) {
        template = sample(g, cx - curW / 2, cy - curH / 2, curW, curH)
        return { box, confidence: 1 }
      }
      let best = { score: -2, cx, cy, w: curW, h: curH }
      const radius = Math.max(4, Math.round(Math.max(curW, curH) * 0.6))
      for (const k of [0.95, 1, 1.05]) {
        const w = curW * k
        const h = curH * k
        for (let dy = -radius; dy <= radius; dy += 1) {
          for (let dx = -radius; dx <= radius; dx += 1) {
            const px = cx + dx
            const py = cy + dy
            const win = sample(g, px - w / 2, py - h / 2, w, h)
            let score = 0
            for (let i = 0; i < win.length; i++) score += win[i] * template[i]
            if (score > best.score) best = { score, cx: px, cy: py, w, h }
          }
        }
      }
      cx = best.cx
      cy = best.cy
      curW = best.w
      curH = best.h
      // Adapt the template slowly so gradual appearance changes don't lose the target.
      if (best.score > 0.8) {
        const now = sample(g, cx - curW / 2, cy - curH / 2, curW, curH)
        for (let i = 0; i < template.length; i++) template[i] = template[i] * 0.9 + now[i] * 0.1
      }
      return { box: { x: (cx - curW / 2) / gw, y: (cy - curH / 2) / gh, w: curW / gw, h: curH / gh }, confidence: Math.max(0, best.score) }
    },
    close() {
      tw = th = 0
    }
  }
}

