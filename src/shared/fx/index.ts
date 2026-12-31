/** Effects written once for preview and export (see kit.ts), by type. */
import type { ClipEffectType } from '../types'
import type { Level, Recipe } from './kit'
import { glow2 } from './glow2'
import { goldenMagic } from './goldenMagic'
import { godRays } from './godRays'
import { luminance } from './luminance'
import { oldFootage } from './oldFootage'
import { radialBlur } from './radialBlur'
import { skeletonEdge, skeletonPull } from './skeletonPull'

export const RECIPES: Partial<Record<ClipEffectType, Recipe>> = {
  godRays,
  glow2,
  goldenMagic,
  luminance,
  oldFootage,
  radialBlur,
  skeletonPull
}

/** Effects that take the top of the picture away: how far down, over the clip's time. A clip above
 *  others is see-through there. */
export const CUTS: Partial<Record<ClipEffectType, (param: (key: string) => number) => Level>> = {
  skeletonPull: skeletonEdge
}
