import { clipVolumeAt, keyframeIndexAt, keyframeTolerance, transformAt, type TransformValues } from '@shared/keyframes'
import type { Clip, MediaClip } from '@shared/types'
import { keyframesOf, toggleKeyframe } from '../state/keyframeStore'
import { useProjectStore } from '../state/projectStore'
import './keyframes.css'

/** The playhead's time in the clip, held at its ends. Only follows the playhead while `live`, so
 *  clips without keyframes don't re-render the Inspector during playback. */
function useLocalTime(clip: Clip, live: boolean): number {
  return useProjectStore((s) => (live ? Math.min(Math.max(s.playhead - clip.start, 0), clip.duration) : 0))
}

/** The transform values to show in the Inspector: interpolated at the playhead. */
export function useTransformAtPlayhead(clip: Clip): TransformValues {
  return transformAt(clip.transform, useLocalTime(clip, keyframesOf(clip, 'transform').length > 0))
}

export function useVolumeAtPlayhead(clip: Clip): number {
  const t = useLocalTime(clip, keyframesOf(clip, 'volume').length > 0)
  return clip.kind === 'media' ? clipVolumeAt(clip as MediaClip, t) : 1
}

/** The preview bar's diamond, for the selected clip: the quickest way to start animating it. */
export function PreviewKeyframeButton({ clip }: { clip: Clip }) {
  const state = useProjectStore((s) => {
    const t = s.playhead - clip.start
    const tol = keyframeTolerance(s.project.canvas.fps)
    if (t < -tol || t > clip.duration + tol) return 'off'
    return keyframeIndexAt(clip.transform.keyframes, t, tol) >= 0 ? 'at' : 'add'
  })
  const keyed = !!clip.transform.keyframes?.length
  const title =
    state === 'off'
      ? 'Move the playhead onto the clip to add a keyframe'
      : state === 'at'
        ? 'Remove this keyframe (K)'
        : keyed
          ? 'Add a keyframe here (K). Moving, resizing or turning the clip also adds one.'
          : 'Animate: add a keyframe here (K), then move the playhead and drag the clip'
  return (
    <button
      className={`pv-tool kf-diamond ${state === 'at' ? 'at' : ''} ${keyed ? 'keyed' : ''}`}
      title={title}
      aria-label={state === 'at' ? 'Remove keyframe' : 'Add keyframe'}
      aria-pressed={state === 'at'}
      disabled={state === 'off'}
      onMouseDown={(e) => e.preventDefault()} // keep Space for play/pause, not the button
      onClick={() => toggleKeyframe(clip.id, 'transform')}
    >
      <svg width="15" height="15" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.2L10.8 6 6 10.8 1.2 6z" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" /></svg>
    </button>
  )
}
