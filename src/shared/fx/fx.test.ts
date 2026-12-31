import { describe, expect, it } from 'vitest'
import { createEffect, EFFECT_CATALOG, effectParam, type ClipEffectType } from '../types'
import { effectNeedsSubgraph } from '../effects'
import type { GraphCtx } from '../layerGraph'
import { RECIPES } from '.'
import { recipeGraph } from './kit'

function graph(type: ClipEffectType, params: Record<string, number> = {}) {
  const filters: string[] = []
  let n = 0
  let inputs = 1
  const ctx: GraphCtx = { filters, nextLabel: (p) => `${p}${n++}`, file: (name) => `/tmp/${name}`, input: () => inputs++ }
  const effect = createEffect(type, 'e')
  Object.assign(effect.params, params)
  const out = recipeGraph(RECIPES[type]!, ctx, 'in', (key) => effectParam(effect, key), { w: 1280, h: 720, fps: 30, duration: 3, assetDir: '/fx' })
  return { filters, out }
}

const types = EFFECT_CATALOG.map((e) => e.type).filter((t) => RECIPES[t])

describe('effects written once', () => {
  for (const type of types) {
    const entry = EFFECT_CATALOG.find((e) => e.type === type)!
    const ends = (['min', 'default', 'max'] as const).map((k) => Object.fromEntries(entry.params.map((p) => [p.key, p[k]])))
    it(`${type}: every link of the export graph is made once and read once, at any setting`, () => {
      expect(effectNeedsSubgraph(createEffect(type, 'e'))).toBe(true)
      for (const params of ends) {
        const { filters, out } = graph(type, params)
        const made = filters.flatMap((f) => [...f.matchAll(/\[([a-z]+\d+)\](?=$|\[)/g)].map((m) => m[1]).filter((l) => !f.startsWith(`[${l}]`) && !new RegExp(`^(\\[[^\\]]+\\])*\\[${l}\\][^\\[]`).test(f)))
        const text = filters.join(';')
        for (const label of made) expect(text.split(`[${label}]`).length - 1, label).toBe(label === out ? 1 : 2)
        expect(text).not.toMatch(/NaN|undefined|Infinity/)
      }
    })
  }
})
