import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import { keyframeIndexAt, keyframeTolerance, transformAt } from '@shared/keyframes'
import { motionPath, type MotionPath } from '@shared/motionPath'
import type { CanvasBox } from '@shared/transformEdit'
import type { Clip, Project } from '@shared/types'
import { openKeyframeMenu, useKeyframeSelection } from '../state/keyframeStore'
import './keyframes.css'

export interface MotionPathRef {
  /** Called every rendered frame with the selected clip, its box (canvas px) and CSS px per canvas px. */
  sync: (project: Project, clip: Clip | null, box: CanvasBox | null, k: number, localT: number) => void
}

interface Shown {
  clipId: string
  path: MotionPath
  k: number
  /** Index of the keyframe at the playhead, or -1. */
  at: number
}

/** The selected clip's keyframes on the preview: the line it travels along with a dot per
 *  keyframe. Dragging a dot (Preview's own press handler, by data-keyframe) moves that keyframe. */
const MotionPathOverlay = forwardRef<MotionPathRef>(function MotionPathOverlay(_props, ref) {
  const [shown, setShown] = useState<Shown | null>(null)
  const keyRef = useRef<unknown[]>([])
  const selected = useKeyframeSelection((s) => s.selected)

  useImperativeHandle(ref, () => ({
    sync: (project, clip, box, k, localT) => {
      const show = clip && box && (clip.transform.keyframes?.length ?? 0) > 1 ? clip : null
      const at = show ? keyframeIndexAt(show.transform.keyframes, localT, keyframeTolerance(project.canvas.fps)) : -1
      // Text is measured as drawn now; its size at scale 1, unstretched, is what the path needs.
      const scale = show ? Math.max(1e-3, transformAt(show.transform, localT).scale) : 1
      const block = show && box ? { w: Math.round(box.w / scale / (box.sx ?? 1)), h: Math.round(box.h / scale / (box.sy ?? 1)) } : { w: 0, h: 0 }
      const text = show?.kind === 'text'
      const key = show ? [show.id, show.transform, show.duration, project.canvas, k, at, text && block.w, text && block.h] : []
      const old = keyRef.current
      if (key.length === old.length && key.every((v, i) => v === old[i])) return
      keyRef.current = key
      const path = show && motionPath(show, project.canvas, block)
      setShown(show && path ? { clipId: show.id, path, k, at } : null)
    }
  }))

  if (!shown) return null
  const { clipId, path, k, at } = shown
  const px = (v: number) => (v * k).toFixed(1)
  // The one at the playhead last, so it's on top where the path crosses itself.
  const dots = [...path.keyframes].sort((a, b) => Number(a.index === at) - Number(b.index === at))
  return (
    <div className="motion-path">
      <svg aria-hidden="true">
        <polyline className="under" points={path.keyframes.map((p) => `${px(p.x)},${px(p.y)}`).join(' ')} />
        <polyline points={path.keyframes.map((p) => `${px(p.x)},${px(p.y)}`).join(' ')} />
        {path.steps.map((p, i) => (
          <circle key={i} cx={px(p.x)} cy={px(p.y)} r={1.6} />
        ))}
      </svg>
      {dots.map((d) => {
        const picked = selected?.clipId === clipId && selected.kind === 'transform' && Math.abs(selected.time - d.time) < 1e-3
        return (
          <div
            key={d.index}
            data-keyframe={d.index}
            className={`motion-dot ${d.index === at ? 'at' : ''} ${picked ? 'picked' : ''}`}
            style={{ left: `${px(d.x)}px`, top: `${px(d.y)}px` }}
            title={`Keyframe at ${d.time.toFixed(2)}s. Drag to change where the clip is, right-click for more.`}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              openKeyframeMenu({ clipId, kind: 'transform', time: d.time, x: e.clientX, y: e.clientY })
            }}
          />
        )
      })}
    </div>
  )
})
export default MotionPathOverlay
