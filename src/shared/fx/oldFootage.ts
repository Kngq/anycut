/**
 * Old Footage: contrasty black and white from a worn camera. The picture smears and settles again as
 * if the shutter stuck, points of light leave trails across it, and grain crawls over everything.
 */
import type { Kit, Level, Recipe, Sheet } from './kit'

export const TRAILS_SHEET: Sheet = { file: 'light-trails.jpg', cols: 6, frames: 36, fps: 12, w: 320, h: 320 }

/** Uneven, repeating wobble of the smear: long at times, gone at others. */
function smear(rate: number, reach: number): Level {
  const waves = [[1.07, 0.9, 0.6], [2.63, 2.1, 0.45], [5.9, 0.3, 0.25]].map(([hz, phase, size]) => [2 * Math.PI * hz * rate, phase, size])
  return {
    at: (t) => reach * Math.max(0, 0.1 + waves.reduce((v, [w, p, s]) => v + s * Math.sin(w * t + p), 0)),
    expr: `${reach.toFixed(5)}*max(0,0.1+${waves.map(([w, p, s]) => `${s}*sin(${w.toFixed(5)}*T+${p})`).join('+')})`
  }
}

export const oldFootage: Recipe = (kit, src, param) => {
  const rate = 0.5 + 1.5 * param('speed')
  const blur = param('blur')
  const smeared = blur > 0 ? kit.streak(src, -14, smear(rate, 0.09 * blur), 'average') : src
  let out = faded(kit, smeared, param('filter'))
  const glow = param('glow')
  if (glow > 0) {
    const [base, light] = kit.fork(out)
    out = kit.mix(base, kit.blur(kit.ramp(kit.shrink(light, 4), 0.35, 1), 0.03), 'screen', glow)
  }
  const trails = param('trails')
  if (trails > 0) out = kit.mix(out, kit.sheet(TRAILS_SHEET, rate), 'screen', trails)
  const grain = param('grain')
  return grain > 0 ? kit.mix(out, kit.grain(), 'overlay', grain * 0.6) : out
}

/** The black and white look, mixed in by `amount`. */
function faded<L>(kit: Kit<L>, l: L, amount: number): L {
  if (amount <= 0) return l
  const [plain, toned] = kit.fork(l)
  return kit.mix(plain, kit.ramp(kit.saturate(toned, 0), 0.08, 0.93), 'normal', amount)
}
