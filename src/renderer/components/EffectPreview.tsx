import { useEffect, useRef } from 'react'
import { applyPostEffects, effectGeometry } from '@shared/effects'
import { choppyHeldFrame } from '@shared/choppy'
import '../effectAssets'
import { createEffect, type ClipEffectType, type TransitionType } from '@shared/types'
import { drawStockCover, type StockName } from '../stockImages'
import { compositeTransition } from '../transitions'
import { isPlateTransition } from '@shared/plateTransitions'
import type { PopLayers } from '../popshots'
import portraitShapeUrl from '../assets/stock/portrait-shape.png?inline'

/** The portrait photo's cut-out, for the Popshots card. */
const portraitShape = new Image()
portraitShape.src = portraitShapeUrl

/** A tiny looping preview canvas that renders a stock photo with ONE effect applied — so
 *  effects can be previewed without a real clip on the timeline. Reuses the exact shared
 *  effect math (effectGeometry + applyPostEffects) the live Preview uses, so what you see here
 *  matches what the effect does on an actual clip. */
export function EffectPreview({ type, size = 72 }: { type: ClipEffectType; size?: number }) {
  const ref = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const c: CanvasRenderingContext2D = ctx
    const dpr = window.devicePixelRatio || 1
    canvas.width = size * dpr
    canvas.height = size * dpr
    c.setTransform(dpr, 0, 0, dpr, 0, 0)

    const effect = createEffect(type, 'preview')
    const DURATION = 3 // seconds; effects loop over this window
    let raf = 0
    const start = performance.now()

    function drawSample(g: { scale: number; dx: number; dy: number }) {
      // The stock photo, drawn into the geometry transform (scale/offset) from effectGeometry.
      c.save()
      c.translate((g.dx + 0.5) * size, (g.dy + 0.5) * size)
      c.scale(g.scale, g.scale)
      c.translate(-size / 2, -size / 2)
      drawStockCover(c, 'field', 0, 0, size, size)
      c.restore()
    }

    function frame(now: number) {
      const localT = ((now - start) / 1000) % DURATION
      c.clearRect(0, 0, size, size)
      c.fillStyle = '#000'
      c.fillRect(0, 0, size, size)
      if (type === 'choppy') {
        // It needs something moving: sway the photo, and stick on (smeared) moments of that.
        const held = choppyHeldFrame(effect, Math.floor(localT * 30), 30) / 30
        const SMEAR = 6
        for (let i = 0; i < SMEAR; i++) {
          const a = ((held - i * 0.018) / DURATION) * Math.PI * 2
          c.globalAlpha = 1 / (i + 1)
          drawSample({ scale: 1.5, dx: Math.sin(a) * 0.2, dy: Math.sin(a * 2) * 0.08 })
        }
        c.globalAlpha = 1
      } else if (type === 'moveTrack') {
        // It needs something moving too.
        const a = (localT / DURATION) * Math.PI * 2
        drawSample({ scale: 1.5, dx: Math.sin(a) * 0.2, dy: Math.sin(a * 2) * 0.08 })
      } else drawSample(effectGeometry([effect], localT, DURATION))
      applyPostEffects(c, [effect], { x: 0, y: 0, w: size, h: size }, localT, DURATION)
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [type, size])

  return <canvas ref={ref} className="fx-preview-canvas" />
}

/** A looping preview of a TRANSITION between two sample frames. Transitions on export are ffmpeg
 *  xfade filters (no Canvas-2D helper), so this is a faithful JS APPROXIMATION of the common
 *  families (fade/slide/wipe/circle) — enough to communicate what each one does at a glance. */
export function TransitionPreview({ type, size = 72 }: { type: TransitionType; size?: number }) {
  const ref = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const c: CanvasRenderingContext2D = ctx
    const dpr = window.devicePixelRatio || 1
    canvas.width = size * dpr
    canvas.height = size * dpr
    c.setTransform(dpr, 0, 0, dpr, 0, 0)

    const PERIOD = 2.2 // seconds for a full A→B→A loop (transition runs over the middle second)
    // Transitions with too many parts to approximate: their cards run the real thing on two stills.
    const real = type === 'shutter' || type === 'popshots' || isPlateTransition(type)
    const layer = (name: StockName) => {
      const l = document.createElement('canvas')
      l.width = canvas.width
      l.height = canvas.height
      const lc = l.getContext('2d')
      if (lc) drawStockCover(lc, name, 0, 0, l.width, l.height)
      return l
    }
    /** The portrait and its shape, cropped alike. */
    const popLayers = (still: HTMLCanvasElement): PopLayers => {
      const shape = document.createElement('canvas')
      shape.width = still.width
      shape.height = still.height
      const sc = shape.getContext('2d')
      if (portraitShape.complete && portraitShape.naturalWidth) {
        const side = Math.min(portraitShape.naturalWidth, portraitShape.naturalHeight)
        sc?.drawImage(portraitShape, (portraitShape.naturalWidth - side) / 2, (portraitShape.naturalHeight - side) / 2, side, side, 0, 0, shape.width, shape.height)
      }
      return { still, shape }
    }
    let raf = 0
    const start = performance.now()

    function drawA() {
      drawStockCover(c, 'field', 0, 0, size, size)
    }
    function drawB(clip?: () => void) {
      c.save()
      if (clip) {
        c.beginPath()
        clip()
        c.clip()
      }
      c.fillStyle = '#000'
      c.fillRect(0, 0, size, size)
      drawStockCover(c, 'portrait' satisfies StockName, 0, 0, size, size)
      c.restore()
    }

    function frame(now: number) {
      const tt = ((now - start) / 1000) % PERIOD
      // progress 0..1 over the middle ~1s; A before, B after.
      const p = Math.max(0, Math.min(1, (tt - 0.6) / 1.0))
      c.clearRect(0, 0, size, size)
      drawA()
      if (p <= 0) {
        // all A
      } else if (p >= 1) {
        drawB()
      } else if (real) {
        c.save()
        c.setTransform(1, 0, 0, 1, 0, 0)
        const b = layer('portrait')
        compositeTransition(c, layer('field'), b, type, p, canvas!.width, canvas!.height, type === 'popshots' ? popLayers(b) : null)
        c.restore()
      } else if (type === 'crossfade' || type === 'dissolve' || type === 'dipToBlack' || type === 'dipToWhite' || type === 'zoomIn') {
        if (type === 'dipToBlack' || type === 'dipToWhite') {
          // fade A out to black/white then B in
          c.globalAlpha = 1
          drawB()
          c.globalAlpha = p < 0.5 ? 1 - p * 2 : 0
          drawA()
          c.globalAlpha = Math.abs(p - 0.5) < 0.5 ? 1 - Math.abs(p - 0.5) * 2 : 0
          c.fillStyle = type === 'dipToBlack' ? '#000' : '#fff'
          c.fillRect(0, 0, size, size)
          c.globalAlpha = 1
        } else {
          drawB()
          c.globalAlpha = 1 - p
          drawA()
          c.globalAlpha = 1
        }
      } else if (type.startsWith('slide')) {
        // B slides in from a direction, pushing nothing (overlay)
        const off = (1 - p) * size
        c.save()
        if (type === 'slideLeft') c.translate(off, 0)
        else if (type === 'slideRight') c.translate(-off, 0)
        else if (type === 'slideUp') c.translate(0, off)
        else c.translate(0, -off)
        drawB()
        c.restore()
      } else if (type.startsWith('wipe')) {
        drawB(() => {
          if (type === 'wipeLeft') c.rect(0, 0, size * p, size)
          else if (type === 'wipeRight') c.rect(size * (1 - p), 0, size * p, size)
          else if (type === 'wipeUp') c.rect(0, 0, size, size * p)
          else c.rect(0, size * (1 - p), size, size * p)
        })
      } else if (type === 'circleOpen' || type === 'circleClose') {
        const r = (type === 'circleOpen' ? p : 1 - p) * size * 0.75
        drawB(() => c.arc(size / 2, size / 2, r, 0, Math.PI * 2))
      } else {
        // fallback: crossfade
        drawB()
        c.globalAlpha = 1 - p
        drawA()
        c.globalAlpha = 1
      }
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [type, size])

  return <canvas ref={ref} className="fx-preview-canvas" style={{ width: size, height: size }} />
}
