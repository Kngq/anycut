/**
 * Glow 2: a dreamy halo. The bright parts bleed over the picture at several widths at once, from a
 * tight shine to a haze a good part of the frame wide.
 */
import type { Recipe } from './kit'

/** Halo widths (blur sigma) at the middle of the Size slider. */
const WIDTHS = [0.006, 0.018, 0.045, 0.09]

export const glow2: Recipe = (kit, src, param) => {
  const strength = param('brightness')
  if (strength <= 0) return src
  const size = 2 * param('size')
  const [base, light] = kit.fork(src)
  let halo = kit.blur(kit.ramp(kit.shrink(light, 3), 0.28, 1.05), WIDTHS[0] * size)
  // Each step blurs what's there and keeps half of the tighter halo.
  for (const width of WIDTHS.slice(1)) {
    const [tight, wide] = kit.fork(halo)
    halo = kit.mix(tight, kit.blur(wide, width * size), 'normal', 0.6)
  }
  const [once, twice] = kit.fork(halo)
  halo = kit.mix(once, twice, 'screen', strength)
  return kit.mix(base, halo, 'screen', Math.min(1, 0.25 + strength * 0.9))
}
