/** Effects written once for preview and export (see kit.ts), by type. */
import type { ClipEffectType } from '../types'
import type { Recipe } from './kit'
import { glow2 } from './glow2'
import { goldenMagic } from './goldenMagic'
import { godRays } from './godRays'
import { luminance } from './luminance'
import { oldFootage } from './oldFootage'
import { radialBlur } from './radialBlur'

export const RECIPES: Partial<Record<ClipEffectType, Recipe>> = {
  godRays,
  glow2,
  goldenMagic,
  luminance,
  oldFootage,
  radialBlur
}
