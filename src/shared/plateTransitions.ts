import { framesWhere, spliceCut, stepExpr, type CutSplice } from './cutSplice'

/**
 * Film flare, Film erase and Paper ball: transitions made of a short run of drawn frames ("plates")
 * laid over the cut. The plates are our own drawings (scripts/genTransitionPlates.mjs), one sheet
 * per transition with its frames in a grid.
 *
 *   Film flare   a strip of film whips past the gate and burns out to white
 *   Film erase   red glow → white → flashes of coloured leader → light leaks over the new clip
 *   Paper ball   a crumpled ball tears open; the new clip grows inside the hole until the paper has
 *                left the frame
 *
 * This file holds the numbers and the ffmpeg form (export); renderer/plateTransitions.ts draws the
 * same steps with Canvas 2D (preview). Change them together.
 */
export type PlateTransitionType = 'filmFlare' | 'filmErase' | 'paperBall'

interface PlateSpec {
  /** Length a new one gets. */
  seconds: number
  cols: number
  rows: number
  steps: number
  /** First step that shows the incoming clip under the plate. */
  cut: number
  /** The incoming clip's size inside the opening, per step. Only when there is an opening. */
  zoom?: number[]
}

export const PLATES: Record<PlateTransitionType, PlateSpec> = {
  filmFlare: { seconds: 0.4, cols: 4, rows: 2, steps: 7, cut: 3 },
  filmErase: { seconds: 0.5, cols: 4, rows: 3, steps: 11, cut: 3 },
  paperBall: { seconds: 0.6, cols: 4, rows: 3, steps: 12, cut: 12, zoom: [0.36, 0.36, 0.36, 0.36, 0.38, 0.52, 0.74, 0.94, 1, 1, 1, 1] }
}

export const isPlateTransition = (type: string): type is PlateTransitionType => type in PLATES

/** Which frame of the sheet shows at progress p. The nudge keeps a moment that lands exactly on a
 *  boundary on the same side in preview (a time in seconds) and export (a frame count). */
export function plateStep(type: PlateTransitionType, p: number): number {
  const { steps } = PLATES[type]
  return Math.min(steps - 1, Math.max(0, Math.floor(p * steps + 1e-6)))
}

export interface PlateFiles {
  plate: string
  /** Paper ball: where the incoming clip shows through (its alpha). */
  hole?: string
  /** The sheet is landscape: turn it on its diagonal for a portrait canvas. */
  transpose: boolean
}

/** Paper keeps its proportions, so it's drawn for wide and for square canvases; film just stretches. */
export function plateFiles(type: PlateTransitionType, width: number, height: number): PlateFiles {
  if (type === 'filmFlare') return { plate: 'film-flare.png', transpose: false }
  if (type === 'filmErase') return { plate: 'film-erase.png', transpose: false }
  const wide = Math.max(width, height) / Math.min(width, height) > 4 / 3
  const name = wide ? 'paper-wide' : 'paper-square'
  return { plate: `${name}.png`, hole: `${name}-hole.png`, transpose: wide && height > width }
}

/** Export form. `input` adds an ffmpeg input and returns its index. */
export function plateSubgraph(type: PlateTransitionType, o: CutSplice & { assetDir: string; input: (...args: string[]) => number }): string[] {
  const { width: w, height: h, fps } = o
  const spec = PLATES[type]
  const files = plateFiles(type, w, h)
  return spliceCut(o, ({ lines, clipA, clipB, frames, built, label }) => {
    const step = (p: number) => plateStep(type, p)
    const x = stepExpr(frames, (p) => step(p) % spec.cols)
    const y = stepExpr(frames, (p) => Math.floor(step(p) / spec.cols))
    /** One sheet as a stream of its frames, sized to the canvas. */
    const sheet = (file: string, tail: string) => {
      const index = o.input('-framerate', String(fps), '-i', `${o.assetDir}/${file}`)
      const out = label('plate')
      lines.push(
        `[${index}:v]format=rgba,loop=loop=-1:size=1,setpts=N/${fps}/TB,trim=end_frame=${built},` +
          `crop=w=iw/${spec.cols}:h=ih/${spec.rows}:x='iw/${spec.cols}*(${x})':y='ih/${spec.rows}*(${y})',` +
          `${files.transpose ? 'transpose=cclock_flip,' : ''}scale=${w}:${h}:flags=bilinear,setsar=1${tail}[${out}]`
      )
      return out
    }

    let under = label('mix')
    if (files.hole && spec.zoom) {
      const zoom = spec.zoom
      const z = stepExpr(frames, (p) => zoom[step(p)])
      const [back, front, black, small, framed, seen] = [label('zb'), label('zf'), label('zk'), label('zs'), label('zp'), label('seen')]
      lines.push(`[${clipB}]split[${back}][${front}]`)
      lines.push(`[${back}]lutrgb=r=0:g=0:b=0[${black}]`)
      lines.push(`[${front}]scale=w='2*trunc(${w}*(${z})/2)':h='2*trunc(${h}*(${z})/2)':eval=frame:flags=bilinear[${small}]`)
      lines.push(`[${black}][${small}]overlay=x='(W-w)/2':y='(H-h)/2':eval=frame:format=gbrp[${framed}]`)
      lines.push(`[${framed}][${sheet(files.hole, ',format=rgba,alphaextract,format=gray')}]alphamerge[${seen}]`)
      lines.push(`[${clipA}][${seen}]overlay=format=gbrp[${under}]`)
    } else {
      lines.push(`[${clipA}][${clipB}]overlay=format=gbrp:enable=${framesWhere(frames, (p) => step(p) >= spec.cut)}[${under}]`)
    }
    const out = label('mix')
    lines.push(`[${under}][${sheet(files.plate, '')}]overlay=format=gbrp[${out}]`)
    return out
  })
}
