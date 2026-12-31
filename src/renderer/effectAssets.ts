import { setEffectImage } from '@shared/effects'
import explosionUrl from '../../resources/effects/explosion.png?url'

/** Loads the effect sprites (bundled by Vite) and hands them to the shared effect renderer.
 *  Export reads the same files from resources/effects (see electron/main/export.ts). */
function load(url: string): HTMLImageElement {
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  return img
}

setEffectImage('explosion', load(explosionUrl))
