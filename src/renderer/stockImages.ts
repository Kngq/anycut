/**
 * Stock photos for effect / transition / filter / adjust previews (CC0, see
 * assets/stock/CREDITS.md). Inlined as data URLs so canvases that draw them stay readable
 * (getImageData) in the packaged app, which loads from file://.
 */
import fieldUrl from './assets/stock/field.jpg?inline'
import portraitUrl from './assets/stock/portrait.jpg?inline'

export type StockName = 'field' | 'portrait'

const URLS: Record<StockName, string> = { field: fieldUrl, portrait: portraitUrl }
const images = new Map<StockName, HTMLImageElement>()

/** The stock photo element; draw it once `complete && naturalWidth`. */
export function stockImage(name: StockName): HTMLImageElement {
  let img = images.get(name)
  if (!img) {
    img = new Image()
    img.decoding = 'async'
    img.src = URLS[name]
    images.set(name, img)
  }
  return img
}

/** Resolves when the photo has decoded. */
export function stockReady(name: StockName): Promise<HTMLImageElement> {
  const img = stockImage(name)
  if (img.complete && img.naturalWidth) return Promise.resolve(img)
  return new Promise((resolve) => {
    img.addEventListener('load', () => resolve(img), { once: true })
    img.addEventListener('error', () => resolve(img), { once: true })
  })
}

/** Draws the photo centre-cropped to fill (x, y, w, h). No-op until it has loaded. */
export function drawStockCover(ctx: CanvasRenderingContext2D, name: StockName, x: number, y: number, w: number, h: number) {
  const img = stockImage(name)
  if (!img.complete || !img.naturalWidth) return
  const k = Math.max(w / img.naturalWidth, h / img.naturalHeight)
  const sw = w / k
  const sh = h / k
  ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, x, y, w, h)
}
