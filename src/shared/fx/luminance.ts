/**
 * Luminance: small highlights and bright edges flare into long, straight streaks that all lean the
 * same way, over a cooler, richer picture.
 */
import type { Recipe } from './kit'

export const luminance: Recipe = (kit, src, param) => {
  const angle = -param('angle')
  const [forLight, picture] = kit.fork(src)
  const [colour, forMask] = kit.fork(kit.shrink(forLight, 2))
  const [own, around] = kit.fork(kit.saturate(forMask, 0))
  // Bright, but not in the middle of a large bright area: a white sky would only fog the picture.
  const mask = kit.mix(kit.ramp(own, 0.55, 0.95), kit.invert(kit.ramp(kit.blur(around, 0.03), 0.3, 0.8)), 'multiply', 1)
  const [forth, rest] = kit.fork(kit.mix(colour, mask, 'multiply', 1))
  const [back, core] = kit.fork(rest)
  const length = 0.06 + 0.5 * param('length')
  const streaks = kit.mix(kit.streak(forth, angle, length, 0.04), kit.streak(back, angle + 180, length, 0.04), 'screen', 1)
  const light = kit.mix(kit.blur(kit.ramp(streaks, 0, 0.35), 0.0015), kit.blur(core, 0.012), 'screen', 0.8)
  const tone = param('filter')
  let base = picture
  if (tone > 0) {
    const [plain, toned] = kit.fork(picture)
    base = kit.mix(plain, kit.wash(kit.saturate(kit.ramp(toned, 0.02, 1), 1.25), [0.36, 0.49, 0.66]), 'normal', tone)
  }
  return kit.mix(base, light, 'screen', param('intensity'))
}
