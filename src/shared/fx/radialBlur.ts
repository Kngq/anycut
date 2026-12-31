/**
 * Radial blur: the picture is whirled around a point (Spin) or streaks away from it (Zoom), while the
 * middle stays sharp. A little glow comes with it.
 */
import type { Recipe } from './kit'

/** Arc, in degrees, that Spin smears over at full strength; Zoom's reach. */
const MAX_SPIN = 22
const MAX_REACH = 0.45

export const radialBlur: Recipe = (kit, src, param) => {
  const [cx, cy, strength] = [param('x'), param('y'), param('intensity')]
  const [clear, toBlur] = kit.fork(src)
  const blurred = param('style') >= 0.5 ? kit.zoom(toBlur, cx, cy, strength * MAX_REACH, 'average') : kit.spin(toBlur, cx, cy, strength * MAX_SPIN)
  const middle = param('clear')
  const out = kit.within(clear, blurred, cx, cy, middle * 0.5, middle * 0.5 + 0.15 + middle * 0.4)
  const glow = param('glow')
  if (glow <= 0) return out
  const [base, light] = kit.fork(out)
  return kit.mix(base, kit.blur(kit.ramp(kit.shrink(light, 4), 0.35, 1), 0.035), 'screen', glow)
}
