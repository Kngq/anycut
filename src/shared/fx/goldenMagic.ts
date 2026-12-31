/**
 * Golden Magic: gold dust spirals into the middle, bursts, and a ring of sparks opens over the
 * picture. Our own particles, drawn by scripts/genParticleSheets.mjs.
 */
import type { Recipe, Sheet } from './kit'

export const GOLDEN_SHEET: Sheet = { file: 'golden-magic.jpg', cols: 8, frames: 72, fps: 24, w: 512, h: 288 }

export const goldenMagic: Recipe = (kit, src, param) => {
  // As in CapCut, a third of the way along the slider is normal speed; the ends are half and double.
  const dust = kit.sheet(GOLDEN_SHEET, 0.5 + 1.5 * param('speed'))
  const [sharp, wide] = kit.fork(dust)
  const light = kit.mix(sharp, kit.blur(kit.shrink(wide, 4), 0.02), 'screen', 0.7)
  return kit.mix(src, light, 'screen', param('brightness'))
}
