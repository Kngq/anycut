/**
 * God rays: beams of light pour out of a point near the top of the frame, made from the picture's own
 * highlights, with dust floating in them. The frame's edges go a little soft.
 */
import { seeded, type Dot, type Recipe } from './kit'

/** Dust: a few motes and some fine specks, drifting upwards for as long as the clip lasts. */
export function dust(duration: number, size: number): Dot[] {
  const rnd = seeded(83)
  const dots: Dot[] = []
  const AT_ONCE = 34
  for (let i = 0; i < AT_ONCE; i++) {
    const large = i % 4 === 0
    for (let t = -4 * rnd(); t < duration; ) {
      const life = 2.5 + 2.5 * rnd()
      const [x, y] = [rnd(), rnd()]
      const speed = (large ? 0.05 : 0.03) * life
      if (t + life > 0) {
        dots.push({
          t0: Math.max(0, t), t1: t + life, x0: x, y0: y, x1: x + (rnd() - 0.4) * speed, y1: y - (0.2 + rnd()) * speed,
          r: (large ? 0.006 + 0.007 * rnd() : 0.0014 + 0.0016 * rnd()) * (0.4 + 0.6 * size),
          alpha: large ? 0.1 + 0.12 * rnd() : 0.45 + 0.5 * rnd()
        })
      }
      t += life
    }
  }
  return dots
}

export const godRays: Recipe = (kit, src, param) => {
  const [cx, cy] = [param('x'), param('y')]
  const [forBeams, picture] = kit.fork(src)
  // More range lets darker parts of the picture shine too.
  const from = 0.95 - 0.7 * param('range')
  const [colour, forMask] = kit.fork(kit.shrink(forBeams, 2))
  // Chosen by brightness, not per channel: warm skin would throw plain red beams.
  const lights = kit.mix(kit.saturate(colour, 0.7), kit.ramp(kit.saturate(forMask, 0), from, from + 0.3), 'multiply', 1)
  const beams = kit.blur(kit.ramp(kit.zoom(kit.blur(lights, 0.003), cx, cy, 0.3 + 2.4 * param('length'), 0.2), 0, 0.24), 0.004)
  const soft = param('blur')
  let base = picture
  if (soft > 0) {
    const [sharp, blurry] = kit.fork(picture)
    base = kit.within(sharp, kit.blur(kit.shrink(blurry, 2), soft * 0.016), 0.5, 0.5, 0.3, 1)
  }
  const tone = param('filter')
  if (tone > 0) {
    const [plain, toned] = kit.fork(base)
    base = kit.mix(plain, kit.wash(kit.saturate(kit.ramp(toned, 0.03, 0.97), 1.15), [0.5, 0.51, 0.55]), 'normal', tone)
  }
  const lit = kit.mix(base, beams, 'screen', param('brightness'))
  const motes = param('dust')
  return motes > 0 ? kit.dots(lit, dust(kit.duration, param('dustSize')).map((d) => ({ ...d, alpha: d.alpha * motes }))) : lit
}
