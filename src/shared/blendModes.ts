/**
 * Blend modes for overlay clips (MediaClip.blendMode). The preview uses the browser's compositing
 * modes; export computes the same W3C Compositing formulas with ffmpeg's `lut2` (a 256×256 table
 * per channel), because several of ffmpeg's own `blend` modes are defined differently.
 */
import type { BlendMode } from './types'

export interface BlendModeDef {
  id: BlendMode
  label: string
  canvas: GlobalCompositeOperation
  /** ffmpeg expression: x = what's underneath, y = the clip, both 0..255. */
  expr: string
}

const screen = (a: string, b: string) => `(${a}+${b}-${a}*${b}/255)`
/** Hard light: multiply or screen, chosen by `s`. Overlay is the same with the layers swapped. */
const hard = (d: string, s: string) => `if(lte(${s},127.5),2*${d}*${s}/255,${screen(d, `(2*${s}-255)`)})`

export const BLEND_MODES: BlendModeDef[] = [
  { id: 'normal', label: 'Normal', canvas: 'source-over', expr: 'y' },
  { id: 'darken', label: 'Darken', canvas: 'darken', expr: 'min(x,y)' },
  { id: 'multiply', label: 'Multiply', canvas: 'multiply', expr: 'x*y/255' },
  { id: 'colorBurn', label: 'Color burn', canvas: 'color-burn', expr: 'if(gte(x,255),255,if(lte(y,0),0,255-min(255,(255-x)*255/y)))' },
  { id: 'lighten', label: 'Lighten', canvas: 'lighten', expr: 'max(x,y)' },
  { id: 'screen', label: 'Screen', canvas: 'screen', expr: screen('x', 'y') },
  { id: 'colorDodge', label: 'Color dodge', canvas: 'color-dodge', expr: 'if(lte(x,0),0,if(gte(y,255),255,min(255,x*255/(255-y))))' },
  { id: 'overlay', label: 'Overlay', canvas: 'overlay', expr: hard('y', 'x') },
  {
    id: 'softLight',
    label: 'Soft light',
    canvas: 'soft-light',
    expr: 'if(lte(y,127.5),x-(1-2*y/255)*x*(1-x/255),x+(2*y/255-1)*(if(lte(x,63.75),((16*x/255-12)*x/255+4)*x,255*sqrt(x/255))-x))'
  },
  { id: 'hardLight', label: 'Hard light', canvas: 'hard-light', expr: hard('x', 'y') },
  { id: 'difference', label: 'Difference', canvas: 'difference', expr: 'abs(x-y)' }
]

/** The mode's definition, or null for Normal (and for anything unknown in a newer project). */
export function activeBlend(mode: BlendMode | undefined): BlendModeDef | null {
  if (!mode || mode === 'normal') return null
  return BLEND_MODES.find((m) => m.id === mode) ?? null
}
