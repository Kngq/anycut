import { describe, expect, it } from 'vitest'
import { fittedInOut, textPoseAt, TEXT_ANIMATIONS } from './textAnimations'

describe('textPoseAt', () => {
  it('is the identity without animations', () => {
    expect(textPoseAt(undefined, 1, 3).opacity).toBe(1)
  })

  it('plays In at the start and Out at the end', () => {
    const anims = { in: { id: 'fade-in', duration: 0.5 }, out: { id: 'fade-out', duration: 0.5 } }
    expect(textPoseAt(anims, 0, 3).opacity).toBeCloseTo(0)
    expect(textPoseAt(anims, 1.5, 3).opacity).toBe(1)
    expect(textPoseAt(anims, 2.999, 3).opacity).toBeLessThan(0.01)
  })

  it('cycles fonts in CapCut Font Cycle order (8 slots: 1,2,3,1,4,2,1,1), only between In and Out', () => {
    const anims = { in: { id: 'fade-in', duration: 0.5 }, loop: { id: 'font-cycle', duration: 0.8 } }
    const fam = (t: number) => textPoseAt(anims, t, 10).font?.family.split(',')[0]
    expect(fam(0.2)).toBeUndefined() // still in the In
    const slots = Array.from({ length: 8 }, (_, i) => fam(0.5 + i * 0.1 + 0.05))
    expect(slots).toEqual(['"Noto Serif"', 'Montserrat', '"Martel Sans"', '"Noto Serif"', '"Alegreya Sans"', 'Montserrat', '"Noto Serif"', '"Noto Serif"'])
    // Repeats with period 0.8 s.
    expect(fam(0.5 + 0.8 + 0.15)).toBe('Montserrat')
  })

  it('shrinks In and Out proportionally when they would overlap', () => {
    const { inDur, outDur } = fittedInOut({ in: { id: 'fade-in', duration: 2 }, out: { id: 'fade-out', duration: 2 } }, 2)
    expect(inDur).toBeCloseTo(1)
    expect(outDur).toBeCloseTo(1)
  })

  it('every In ends at rest and every Out starts at rest', () => {
    for (const def of TEXT_ANIMATIONS) {
      if (def.kind === 'loop') continue
      const q = def.pose(def.kind === 'in' ? 1 : 0)
      expect(q.opacity ?? 1, def.id).toBeCloseTo(1)
      expect(q.scaleX ?? 1, def.id).toBeCloseTo(1)
      expect(q.dx ?? 0, def.id).toBeCloseTo(0)
      expect(q.dy ?? 0, def.id).toBeCloseTo(0)
      expect(q.rotation ?? 0, def.id).toBeCloseTo(0)
      expect(q.blur ?? 0, def.id).toBeCloseTo(0)
      if (q.char) for (let i = 0; i < 5; i++) expect(q.char(i, 5).alpha, def.id).toBeGreaterThan(0.99)
    }
  })
})
