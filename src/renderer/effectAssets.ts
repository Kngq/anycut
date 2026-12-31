import { setEffectImage } from '@shared/effects'
import { setSheetImage } from '@shared/fx/kit'
import { GOLDEN_SHEET } from '@shared/fx/goldenMagic'
import { TRAILS_SHEET } from '@shared/fx/oldFootage'
import { SKELETON_SHEET } from '@shared/fx/skeletonPull'
import explosionUrl from '../../resources/effects/explosion.png?url'
import goldenUrl from '../../resources/effects/golden-magic.jpg?url'
import trailsUrl from '../../resources/effects/light-trails.jpg?url'
import skeletonUrl from '../../resources/effects/skeleton-pull.png?url'

/** Loads the effect sprites (bundled by Vite) and hands them to the shared effect renderer.
 *  Export reads the same files from resources/effects (see electron/main/export.ts). */
function load(url: string): HTMLImageElement {
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  return img
}

export { skeletonUrl }

setEffectImage('explosion', load(explosionUrl))
setSheetImage(GOLDEN_SHEET.file, load(goldenUrl))
setSheetImage(TRAILS_SHEET.file, load(trailsUrl))
setSheetImage(SKELETON_SHEET.file, load(skeletonUrl))
