/**
 * A clip's whole colour treatment, Filter + Adjust, as preview and export both run it:
 *
 *   1. one 3D LUT: the filter's grade, then Adjust's colour stage (curves → Basic → HSL →
 *      imported LUT → skin tone protection), sampled at LUT_SIZE³ and trilinear-interpolated
 *   2. the filter's spatial finish (sharpen / soften / wash / grain / vignette, shared/filters.ts);
 *      its glow is the exception, and goes on before the LUT
 *   3. Adjust's spatial passes: clarity → sharpen → vignette → particles (shared/adjust.ts)
 */
import { filterDef, filterFinish, gradeColor, type Rgb } from './filters'
import { adjustColorFn, adjustColorKey, adjustSpatial, hashKey, type AdjustSpatial, type ParsedLut } from './adjust'
import type { ClipAdjust, ClipFilter } from './types'

export interface ClipGrade {
  /** Identifies the colour LUT (empty when there's no colour change). */
  lutKey: string
  color: ((c: Rgb) => Rgb) | null
  finish: ReturnType<typeof filterFinish>
  spatial: AdjustSpatial | null
}

const NO_FINISH = { sharpen: 0, soften: 0, glow: 0, halftone: 0, wash: null, grain: 0, vignette: 0 }

/** Null when the clip has neither a filter nor any Adjust change. `userLut` is the parsed
 *  adjust.lut file (missing / still loading = that LUT is left out). */
export function clipGrade(filter: ClipFilter | undefined, adjust: ClipAdjust | undefined, userLut?: ParsedLut | null): ClipGrade | null {
  const def = filter && filter.intensity > 0 ? filterDef(filter.id) : undefined
  const intensity = filter ? Math.min(1, Math.max(0, filter.intensity)) : 0
  const adjColor = adjustColorFn(adjust, userLut)
  const spatial = adjustSpatial(adjust)
  if (!def && !adjColor && !spatial) return null
  const filterColor = def ? (c: Rgb) => gradeColor(def, c, intensity) : null
  const color = filterColor && adjColor ? (c: Rgb) => adjColor(filterColor(c)) : filterColor ?? adjColor
  const key = color ? `${def ? `${def.id}@${Math.round(intensity * 100)}` : ''}|${adjColor ? adjustColorKey(adjust, !!userLut) : ''}` : ''
  return { lutKey: key, color, finish: def ? filterFinish(def, intensity) : NO_FINISH, spatial }
}

/** The .cube file name export writes for a grade's LUT. */
export function gradeLutFileName(lutKey: string): string {
  return `grade-${hashKey(lutKey)}.cube`
}
