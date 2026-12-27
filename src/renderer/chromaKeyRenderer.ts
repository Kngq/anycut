/**
 * Preview side of green screen (shared/chromaKey.ts): keys a clip's frame on the GPU, the same maths
 * export runs through ffmpeg. It works on the clip's own pixels, before Filter / Adjust, so
 * renderGraded() takes this canvas as its source. One shared canvas, consumed by the caller right away.
 */
import { KEY_GLSL, keyParams } from '@shared/chromaKey'
import type { ChromaKey } from '@shared/types'

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

const FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec4 uRect;   // source sub-rect (crop) in 0..1 UVs: x, y, w, h
uniform vec2 uTexel;  // one source pixel in UVs
uniform vec4 uKey;    // key U, V (8-bit), similarity, blend
uniform float uSpill;
${KEY_GLSL}
void main() {
  vec2 uv = uRect.xy + vec2(vUv.x, 1.0 - vUv.y) * uRect.zw;
  vec4 c = texture(uSrc, uv);
  float d = 0.0;
  for (int y = -1; y <= 1; y++)
    for (int x = -1; x <= 1; x++) d += keyDistance(texture(uSrc, uv + vec2(float(x), float(y)) * uTexel).rgb);
  float a = keyRamp(d / 9.0) * c.a;
  outColor = vec4(despill(c.rgb) * a, a);
}`

interface Gl {
  canvas: HTMLCanvasElement
  gl: WebGL2RenderingContext
  u: Record<'uRect' | 'uTexel' | 'uKey' | 'uSpill', WebGLUniformLocation | null>
}
let state: Gl | null | undefined

function init(): Gl | null {
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true, alpha: true })
  if (!gl) return null
  const prog = gl.createProgram()!
  for (const [type, src] of [
    [gl.VERTEX_SHADER, VERT],
    [gl.FRAGMENT_SHADER, FRAG]
  ] as const) {
    const sh = gl.createShader(type)!
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? 'shader error')
    gl.attachShader(prog, sh)
  }
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error')
  gl.useProgram(prog)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(prog, 'aPos')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.uniform1i(gl.getUniformLocation(prog, 'uSrc'), 0)
  const at = (n: string) => gl.getUniformLocation(prog, n)
  return { canvas, gl, u: { uRect: at('uRect'), uTexel: at('uTexel'), uKey: at('uKey'), uSpill: at('uSpill') } }
}

/** Longest side keyed; bigger sources are keyed at this size (the canvas shows no more anyway). */
const MAX_SIDE = 1920

/** Keys the sub-rect of `src` at source size. Null when the key does nothing or WebGL2 is missing
 *  (the caller then draws the frame as it is). */
export function renderKeyed(
  src: TexImageSource,
  srcW: number,
  srcH: number,
  rect: { sx: number; sy: number; sw: number; sh: number },
  key: ChromaKey
): HTMLCanvasElement | null {
  const p = keyParams(key)
  if (!p) return null
  if (state === undefined) {
    try {
      state = init()
    } catch (err) {
      console.warn('[green screen] WebGL2 unavailable, the key does not show in preview', err)
      state = null
    }
  }
  if (!state) return null
  const { canvas, gl, u } = state
  const k = Math.min(1, MAX_SIDE / Math.max(rect.sw, rect.sh))
  const w = Math.max(1, Math.round(rect.sw * k))
  const h = Math.max(1, Math.round(rect.sh * k))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  gl.viewport(0, 0, w, h)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
  gl.uniform4f(u.uRect, rect.sx / srcW, rect.sy / srcH, rect.sw / srcW, rect.sh / srcH)
  gl.uniform2f(u.uTexel, 1 / srcW, 1 / srcH)
  gl.uniform4f(u.uKey, p.u, p.v, p.similarity, p.blend)
  gl.uniform1f(u.uSpill, p.spill)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  return canvas
}
