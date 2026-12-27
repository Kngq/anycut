import type { ClipEffectType } from '@shared/types'
import { hasPersonInFront, personSource } from '@shared/personInFront'
import { keepPersonInFront, usePersonBusy } from '../personInFront'
import { useProjectStore } from '../state/projectStore'

/** On an effect's row: leaves the person in the shot out of the effect. Gone once they are. */
export function PersonInFrontButton({ clipId, effect }: { clipId: string; effect: ClipEffectType }) {
  const busy = usePersonBusy()
  const done = useProjectStore((s) => {
    const source = personSource(s.project, clipId, s.playhead)
    return !!source && hasPersonInFront(s.project, clipId, source)
  })
  if (done) return null
  return (
    <button style={{ width: '100%', marginTop: 3 }} disabled={busy.clipId !== null} title="Cuts the person out and lays them over the effect, on their own track" onClick={() => void keepPersonInFront(clipId, effect)}>
      {busy.clipId === clipId ? `Cutting out the person… ${Math.round(busy.progress * 100)}%` : 'Keep person in front'}
    </button>
  )
}
