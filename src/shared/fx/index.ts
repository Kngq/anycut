/** Effects written once for preview and export (see kit.ts), by type. */
import type { ClipEffectType } from '../types'
import type { Recipe } from './kit'
import { radialBlur } from './radialBlur'

export const RECIPES: Partial<Record<ClipEffectType, Recipe>> = {
  radialBlur
}
