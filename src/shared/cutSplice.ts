/**
 * Export helper for transitions that aren't an `xfade`: cuts the overlap of two clips out with
 * frame-exact trims, hands it to `build`, and joins the result back between the untouched parts.
 */
export interface CutSplice {
  /** Everything before the cut, and the incoming clip. They overlap by `duration` from `offset`,
   *  exactly like xfade. */
  a: string
  b: string
  out: string
  width: number
  height: number
  fps: number
  offset: number
  duration: number
  /** Length of the incoming clip, in seconds. */
  incomingDuration: number
  nextLabel: (prefix: string) => string
}

export interface Overlap {
  lines: string[]
  /** The overlap's part of each clip: `built` RGB (gbrp) frames, numbered from 0. */
  clipA: string
  clipB: string
  /** Frames of the overlap that are kept. */
  frames: number
  /** One more than that: some filters drop the last frame, so it must be a spare. */
  built: number
  label: (name: string) => string
}

export function spliceCut(o: CutSplice, build: (overlap: Overlap) => string): string[] {
  const { fps } = o
  const frames = Math.max(1, Math.round(o.duration * fps))
  const first = Math.max(0, Math.round(o.offset * fps))
  const built = frames + 1
  const label = (name: string) => o.nextLabel(`cut${name}`)
  const lines: string[] = []
  const [aAll, aEnd, bAll, bStart] = [label('a'), label('a'), label('b'), label('b')]
  const [head, tail, body, clipA, clipB] = [label('head'), label('tail'), label('body'), label('clipa'), label('clipb')]
  const toYuv = 'format=yuv420p,setsar=1'
  const toRgb = `tpad=stop_mode=clone:stop=3,trim=end_frame=${built},scale=in_color_matrix=bt709:in_range=tv,format=gbrp`

  lines.push(`[${o.a}]split[${aAll}][${aEnd}]`, `[${o.b}]split[${bAll}][${bStart}]`)
  lines.push(first > 0 ? `[${aAll}]trim=end_frame=${first},fps=${fps},${toYuv}[${head}]` : `[${aAll}]nullsink`)
  lines.push(`[${aEnd}]trim=start_frame=${first},setpts=PTS-STARTPTS,fps=${fps},${toRgb}[${clipA}]`)
  lines.push(`[${bStart}]trim=end_frame=${built},setpts=PTS-STARTPTS,fps=${fps},${toRgb}[${clipB}]`)
  // Joining on an empty stream costs a frame, so skip the rest when the overlap uses it all up.
  const hasTail = Math.round(o.incomingDuration * fps) > frames
  lines.push(hasTail ? `[${bAll}]trim=start_frame=${frames},setpts=PTS-STARTPTS,fps=${fps},${toYuv}[${tail}]` : `[${bAll}]nullsink`)

  const result = build({ lines, clipA, clipB, frames, built, label })
  lines.push(`[${result}]scale=out_color_matrix=bt709:out_range=tv,${toYuv},fps=${fps},trim=end_frame=${frames}[${body}]`)
  const parts = [...(first > 0 ? [head] : []), body, ...(hasTail ? [tail] : [])]
  lines.push(`${parts.map((p) => `[${p}]`).join('')}concat=n=${parts.length}:v=1:a=0,fps=${fps}[${o.out}]`)
  return lines
}

/** Runs of equal value over the overlap's frames, as [first, last, value]. The last run also covers
 *  the spare frame. */
export function frameRuns<T>(frames: number, valueAt: (progress: number) => T): [number, number, T][] {
  const runs: [number, number, T][] = []
  for (let n = 0; n < frames; n++) {
    const v = valueAt(n / frames)
    const last = runs[runs.length - 1]
    if (last && last[2] === v) last[1] = n
    else runs.push([n, n, v])
  }
  runs[runs.length - 1][1] = frames
  return runs
}

/** `enable` expression for the frames where `on` holds. */
export function framesWhere(frames: number, on: (progress: number) => boolean): string {
  const runs = frameRuns(frames, on).filter((r) => r[2])
  return runs.length ? `'${runs.map(([from, to]) => `between(n,${from},${to})`).join('+')}'` : '0'
}

/** Expression in `n` for a number that changes from step to step. */
export function stepExpr(frames: number, valueAt: (progress: number) => number): string {
  return frameRuns(frames, valueAt)
    .map(([from, to, v]) => `${v}*between(n,${from},${to})`)
    .join('+')
}
