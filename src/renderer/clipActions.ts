/**
 * The timeline clip menu's actions that need more than a store update: rendering (export
 * selected / compound clip), file dialogs (replace), the main process (extract audio, reveal in
 * Finder) or other panels (transcript). Synchronous edits live in projectStore.
 */
import { clipsRange, isolateClips } from '@shared/clipOps'
import { interpolateTransform, stretchOf, type MediaAsset, type MediaClip, type TextClip, type TransformKeyframe } from '@shared/types'
import { drawTextClip, textBlockBounds } from './textRender'
import { runExport } from './export/runExport'
import { importAssets } from './media'
import { selectionOf, useProjectStore } from './state/projectStore'
import { useBinRequest } from './state/layoutStore'
import { pushMediaError, useToastStore } from './state/toastStore'

const toast = (kind: 'info' | 'error', msg: string) => useToastStore.getState().push(kind, msg)

function assetOf(clipId: string): { clip: MediaClip; asset: MediaAsset } | null {
  const { project } = useProjectStore.getState()
  for (const t of project.tracks) {
    const clip = t.clips.find((c) => c.id === clipId)
    if (clip?.kind === 'media') {
      const asset = project.assets.find((a) => a.id === clip.assetId)
      return asset ? { clip, asset } : null
    }
  }
  return null
}

/** Renders only the selected clips (others deactivated, so timing and layering are exact),
 *  trimmed to the span they cover. */
async function renderSelection(outputPath: string, label: string): Promise<{ ok: boolean; outputPath?: string; error?: string; cancelled?: boolean; range?: { start: number; end: number } }> {
  const s = useProjectStore.getState()
  const ids = selectionOf(s)
  const range = clipsRange(s.project, ids)
  if (!range) return { ok: false, error: 'nothing selected' }
  const result = await runExport(isolateClips(s.project, ids), outputPath, label, range)
  return { ...result, range }
}

export async function exportSelectedClips() {
  const s = useProjectStore.getState()
  const path = await window.api.exportDialog(`${s.project.name} (selection)`)
  if (!path) return
  const res = await renderSelection(path, 'Exporting selected clips')
  if (res.ok) toast('info', 'Selected clips exported.')
  else if (res.cancelled) toast('info', 'Export canceled.')
  else pushMediaError(`Export failed: ${res.error}`)
}

/**
 * "Create compound clip": the selection is rendered to one file (kept under the app's data
 * folder) and replaced on the timeline by a single clip of it. Undo restores the originals.
 */
export async function createCompoundClip() {
  const st = useProjectStore.getState()
  const ids = selectionOf(st)
  const texts = ids.map((id) => st.project.tracks.flatMap((t) => t.clips).find((c) => c.id === id)).filter((c): c is TextClip => c?.kind === 'text')
  // Only text selected: each text becomes a transparent PNG image clip.
  if (ids.length > 0 && texts.length === ids.length) {
    for (const t of texts) await textToImageClip(t.id)
    return
  }
  if (ids.length < 2) return toast('info', 'Select two or more clips (Cmd-click), or a text, to create a compound clip.')
  const out = await window.api.compoundPath()
  const res = await renderSelection(out, 'Creating compound clip')
  if (res.cancelled) return toast('info', 'Compound clip canceled.')
  if (!res.ok) return pushMediaError(`Couldn't create the compound clip: ${res.error}`)
  const { assets, rejected } = await importAssets([out])
  const asset = assets[0]
  if (!asset) return toast('error', `Couldn't read the compound clip: ${rejected[0]?.reason ?? 'unknown error'}`)
  const n = useProjectStore.getState().project.assets.filter((a) => a.name.startsWith('Compound clip')).length + 1
  useProjectStore.getState().applyCompound(ids, { ...asset, name: `Compound clip ${n}` })
}

export async function extractAudioToBin(clipId: string) {
  const found = assetOf(clipId)
  if (!found) return
  const res = await window.api.extractAudio(found.asset.path)
  if (!res.ok || !res.outputPath) return pushMediaError(`Couldn't extract audio: ${res.error ?? 'unknown error'}`)
  const { assets } = await importAssets([res.outputPath])
  if (assets[0]) {
    useProjectStore.getState().addAsset(assets[0])
    toast('info', `Extracted audio added to Media: ${assets[0].name}`)
  }
}

export async function replaceClip(clipId: string) {
  const paths = await window.api.openMediaDialog()
  if (!paths || paths.length === 0) return
  const { assets, rejected } = await importAssets([paths[0]])
  if (!assets[0]) return toast('error', `Couldn't use that file: ${rejected[0]?.reason ?? 'unknown error'}`)
  useProjectStore.getState().replaceClipMedia(clipId, assets[0])
}

export function openFileLocation(clipId: string) {
  const found = assetOf(clipId)
  if (found) void window.api.showInFolder(found.clip.sourceOverride?.path ?? found.asset.path)
}

export function openTranscript(clipId: string) {
  useProjectStore.getState().selectClip(clipId)
  useBinRequest.getState().open('captions', 'selected')
}

/** Supersampling for text compound PNGs, so they stay sharp when scaled up a little. */
const TEXT_PNG_SCALE = 2

/** Bounding box of the non-transparent pixels, or null when the canvas is empty. */
function opaqueBounds(c: HTMLCanvasElement): { x0: number; y0: number; x1: number; y1: number } | null {
  const { width: w, height: h } = c
  const d = c.getContext('2d')!.getImageData(0, 0, w, h).data
  let x0 = w
  let y0 = h
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < h; y++) {
    const row = y * w * 4
    for (let x = 0; x < w; x++) {
      if (d[row + x * 4 + 3] > 2) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        y1 = y
      }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 }
}

/**
 * "Create compound clip" on a text: the text is drawn (as the preview draws it, without its
 * In/Out/Loop animation) to a transparent PNG cropped to its pixels, and the text clip is
 * replaced by an image clip of it in the same place and time. From then on it's ordinary media:
 * effects, filters, Adjust, masks, rotation and tracking all apply. Position keyframes and motion
 * tracking carry over; undo restores the text.
 */
export async function textToImageClip(clipId: string) {
  const st = useProjectStore.getState()
  const text = st.project.tracks.flatMap((t) => t.clips).find((c): c is TextClip => c.id === clipId && c.kind === 'text')
  if (!text) return
  const { width: W, height: H } = st.project.canvas
  const base = interpolateTransform(text.transform, 0)
  const still: TextClip = {
    ...text,
    textAnimations: undefined,
    tracking: undefined,
    transform: { ...text.transform, x: base.x, y: base.y, scale: base.scale, stretchX: undefined, stretchY: undefined, opacity: 1, rotation: 0, keyframes: undefined }
  }
  // Drawn at the playhead when it's on the text (what you see), else halfway through.
  const inside = st.playhead >= text.start && st.playhead < text.start + text.duration
  const local = inside ? st.playhead - text.start : text.duration / 2
  await document.fonts.ready

  // Word highlights / pages change over time; an image can only keep one moment of them.
  const probe = document.createElement('canvas')
  probe.width = Math.max(1, Math.round(W / 4))
  probe.height = Math.max(1, Math.round(H / 4))
  const pctx = probe.getContext('2d', { willReadFrequently: true })!
  let firstSig: string | null = null
  let changes = false
  for (let i = 0; i < 6 && !changes; i++) {
    pctx.setTransform(1, 0, 0, 1, 0, 0)
    pctx.clearRect(0, 0, probe.width, probe.height)
    pctx.scale(probe.width / W, probe.height / H)
    drawTextClip(pctx, still, text.start + (text.duration * (i + 0.5)) / 6, W, H)
    const d = pctx.getImageData(0, 0, probe.width, probe.height).data
    let h = 2166136261
    for (let k = 3; k < d.length; k += 16) h = Math.imul(h ^ d[k], 16777619)
    const sig = String(h >>> 0)
    if (firstSig === null) firstSig = sig
    else if (sig !== firstSig) changes = true
  }

  const S = TEXT_PNG_SCALE
  const full = document.createElement('canvas')
  full.width = W * S
  full.height = H * S
  const ctx = full.getContext('2d', { willReadFrequently: true })!
  ctx.scale(S, S)
  if (!drawTextClip(ctx, still, text.start + local, W, H)) return toast('info', 'This text has nothing visible to turn into an image.')
  const block = textBlockBounds.get(text.id)
  const b = opaqueBounds(full)
  if (!b || !block) return toast('info', 'This text has nothing visible to turn into an image.')
  const pad = 2 * S
  const x0 = Math.max(0, b.x0 - pad)
  const y0 = Math.max(0, b.y0 - pad)
  const x1 = Math.min(full.width, b.x1 + pad)
  const y1 = Math.min(full.height, b.y1 + pad)
  const crop = document.createElement('canvas')
  crop.width = x1 - x0
  crop.height = y1 - y0
  crop.getContext('2d')!.drawImage(full, x0, y0, crop.width, crop.height, 0, 0, crop.width, crop.height)
  const blob = await new Promise<Blob | null>((resolve) => crop.toBlob(resolve, 'image/png'))
  if (!blob) return pushMediaError("Couldn't render the text to an image.")
  let path: string
  try {
    path = await window.api.saveCompoundImage(new Uint8Array(await blob.arrayBuffer()))
  } catch (err) {
    return pushMediaError(`Couldn't save the text image: ${err instanceof Error ? err.message : String(err)}`)
  }
  const { assets, rejected } = await importAssets([path])
  const asset = assets[0]
  if (!asset) return toast('error', `Couldn't read the text image: ${rejected[0]?.reason ?? 'unknown error'}`)

  // Placement: an image is contain-fitted to the canvas, then scaled; pick the scale that shows
  // it at its drawn size, centred where its pixels were.
  const iw = crop.width
  const ih = crop.height
  const fit = Math.min(W / iw, H / ih)
  const imgScale = 1 / (S * fit)
  const cx = (x0 + x1) / 2 / S
  const cy = (y0 + y1) / 2 / S
  // Offset of the pixels' centre from the text block's centre (shadows, outlines, boxes).
  const offX = cx - (block.x + block.w / 2)
  const offY = cy - (block.y + block.h / 2)
  // Text keyframes place the block's top-left at (canvas − block) × fraction and scale the font;
  // re-express them as the image's centre and scale.
  const kfs = text.transform.keyframes ?? []
  const staticRotation = text.transform.rotation ?? 0
  const rotation = base.rotation ?? staticRotation
  /** The pixels' offset from the block's centre once the text is stretched and rotated about that centre. */
  const turned = (deg: number, sx: number, sy: number): [number, number] => {
    const [c, s] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)]
    return [offX * sx * c - offY * sy * s, offX * sx * s + offY * sy * c]
  }
  // The picture is of the unstretched text; its clip carries the stretch.
  const { sx: baseSx, sy: baseSy } = stretchOf(base)
  const [baseX, baseY] = turned(rotation, baseSx, baseSy)
  const blockX = (W - block.w * baseSx) * base.x + (block.w * baseSx) / 2
  const blockY = cy - offY + (block.h * (baseSy - 1) * (1 - 2 * base.y)) / 2
  const keyframes: TransformKeyframe[] | undefined =
    kfs.length >= 2
      ? kfs.map((k) => {
          const r = k.scale / Math.max(1e-6, base.scale)
          const sx = k.stretchX ?? text.transform.stretchX ?? 1
          const sy = k.stretchY ?? text.transform.stretchY ?? 1
          const bw = block.w * r * sx
          const bh = block.h * r * sy
          const [ox, oy] = turned(k.rotation ?? staticRotation, sx, sy)
          return {
            ...k,
            x: ((W - bw) * k.x + bw / 2 + ox * r) / W,
            y: ((H - bh) * k.y + bh / 2 + oy * r) / H,
            scale: imgScale * r
          }
        })
      : undefined
  const n = useProjectStore.getState().project.assets.filter((a) => a.name.startsWith('Text compound')).length + 1
  const label = text.text.trim().replace(/\s+/g, ' ')
  useProjectStore.getState().replaceTextWithImage(
    text.id,
    { ...asset, name: `Text compound ${n}${label ? ` (${label.length > 24 ? label.slice(0, 23) + '…' : label})` : ''}` },
    {
      transform: { x: (blockX + baseX) / W, y: (blockY + baseY) / H, scale: imgScale, stretchX: base.stretchX, stretchY: base.stretchY, opacity: base.opacity, rotation, flipH: false, ...(keyframes ? { keyframes } : {}) },
      ...(text.tracking ? { tracking: text.tracking } : {})
    }
  )
  const lost = [text.textAnimations && Object.values(text.textAnimations).some(Boolean) ? 'its text animation' : null, changes ? 'word-by-word changes (it keeps how it looks at the playhead)' : null].filter(Boolean)
  toast('info', lost.length ? `Text turned into an image clip. An image can't keep ${lost.join(' or ')}.` : 'Text turned into an image clip. Undo brings the text back.')
}
