import { setEffectImage } from '@shared/effects'
import { setSheetImage } from '@shared/fx/kit'
import { GOLDEN_SHEET } from '@shared/fx/goldenMagic'
import { TRAILS_SHEET } from '@shared/fx/oldFootage'
import explosionUrl from '../../resources/effects/explosion.png?url'
import goldenUrl from '../../resources/effects/golden-magic.jpg?url'
import trailsUrl from '../../resources/effects/light-trails.jpg?url'

/** Loads the effect sprites (bundled by Vite) and hands them to the shared effect renderer.
 *  Export reads the same files from resources/effects (see electron/main/export.ts). */
function load(url: string): HTMLImageElement {
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  return img
}

setEffectImage('explosion', load(explosionUrl))
setSheetImage(GOLDEN_SHEET.file, load(goldenUrl))
setSheetImage(TRAILS_SHEET.file, load(trailsUrl))
