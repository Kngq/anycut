/**
 * Preview side of green screen (shared/chromaKey.ts): keys a clip's frame on the GPU, the same maths
 * export runs through ffmpeg. It works on the clip's own pixels, before Filter / Adjust, so
 * renderGraded() takes this canvas as its source. One shared canvas, consumed by the caller right away.
 */
import { KEY_GLSL, keyParams, trimPixels } from '@shared/chromaKey'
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
uniform int uPass;       // 0: all in one; with Trim edge 1: alpha, 2: trim it one way, 3: the other way, and the colour
uniform sampler2D uAlpha; // passes 2, 3: the alpha so far
uniform vec2 uStep;      // passes 2, 3: one pixel of it, along the trim
uniform float uTrim;     // passes 2, 3: pixels to trim
uniform bool uMatte;     // show the alpha itself, white on black
${KEY_GLSL}
// The lowest alpha within uTrim pixels: ffmpeg's erosion, repeated. A part of a pixel (a source shown
// smaller) counts in part.
float trimmed() {
  float a = texture(uAlpha, vUv).r;
  for (float i = 1.0; i < uTrim + 1.0; i++) {
    float b = min(a, min(texture(uAlpha, vUv + i * uStep).r, texture(uAlpha, vUv - i * uStep).r));
    a = mix(a, b, min(1.0, uTrim + 1.0 - i));
  }
  return a;
}
void main() {
  if (uPass == 2) {
    outColor = vec4(trimmed(), 0.0, 0.0, 1.0);
    return;
  }
  vec2 uv = uRect.xy + vec2(vUv.x, 1.0 - vUv.y) * uRect.zw;
  vec4 c = texture(uSrc, uv);
  float a;
  if (uPass == 3) a = trimmed();
  else {
    float d = 0.0;
    for (int y = -1; y <= 1; y++)
      for (int x = -1; x <= 1; x++) d += keyDistance(texture(uSrc, uv + vec2(float(x), float(y)) * uTexel).rgb);
    a = keyRamp(d / 9.0);
    if (uPass == 1) {
      outColor = vec4(a, 0.0, 0.0, 1.0);
      return;
    }
  }
  a *= c.a;
  outColor = uMatte ? vec4(vec3(a), 1.0) : vec4(despill(c.rgb) * a, a);
}`

const UNIFORMS = ['uRect', 'uTexel', 'uKey', 'uSpill', 'uPass', 'uStep', 'uTrim', 'uMatte'] as const
interface Gl {
  canvas: HTMLCanvasElement
  gl: WebGL2RenderingContext
  u: Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>
  src: WebGLTexture
  /** Where Trim edge's passes keep the alpha. */
  alpha: { tex: WebGLTexture; fb: WebGLFramebuffer }[]
  size: string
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
  const texture = (filter: number) => {
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }
  const src = texture(gl.LINEAR)
  const alpha = [0, 1].map(() => {
    const tex = texture(gl.NEAREST)
    const fb = gl.createFramebuffer()!
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { tex, fb }
  })
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.uniform1i(gl.getUniformLocation(prog, 'uAlpha'), 1)
  gl.uniform1i(gl.getUniformLocation(prog, 'uSrc'), 0)
  const u = Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(prog, n)])) as Gl['u']
  return { canvas, gl, u, src, alpha, size: '' }
}

/** Longest side keyed; bigger sources are keyed at this size (the canvas shows no more anyway). */
const MAX_SIDE = 1920

/** Keys the sub-rect of `src` at source size. Null when the key does nothing or WebGL2 is missing
 *  (the caller then draws the frame as it is). `matte`: what's kept in white, what's removed in black. */
export function renderKeyed(
  src: TexImageSource,
  srcW: number,
  srcH: number,
  rect: { sx: number; sy: number; sw: number; sh: number },
  key: ChromaKey,
  matte = false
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
  const { canvas, gl, u, src: source, alpha } = state
  const k = Math.min(1, MAX_SIDE / Math.max(rect.sw, rect.sh))
  const w = Math.max(1, Math.round(rect.sw * k))
  const h = Math.max(1, Math.round(rect.sh * k))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const trim = trimPixels(key, rect.sw, rect.sh) * k
  const size = `${w}x${h}`
  gl.activeTexture(gl.TEXTURE0)
  if (trim > 0 && state.size !== size) {
    for (const { tex } of alpha) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
    state.size = size
  }
  gl.bindTexture(gl.TEXTURE_2D, source)
  gl.viewport(0, 0, w, h)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
  gl.uniform4f(u.uRect, rect.sx / srcW, rect.sy / srcH, rect.sw / srcW, rect.sh / srcH)
  gl.uniform2f(u.uTexel, 1 / srcW, 1 / srcH)
  gl.uniform4f(u.uKey, p.u, p.v, p.similarity, p.blend)
  gl.uniform1f(u.uSpill, p.spill)
  gl.uniform1i(u.uMatte, matte ? 1 : 0)
  gl.uniform1f(u.uTrim, trim)
  gl.clearColor(0, 0, 0, 0)
  /** `from` → `to`: indexes into `alpha`; to -1 is the canvas. */
  const run = (pass: number, from: number, to: number) => {
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, from < 0 ? null : alpha[from].tex)
    gl.bindFramebuffer(gl.FRAMEBUFFER, to < 0 ? null : alpha[to].fb)
    gl.uniform1i(u.uPass, pass)
    gl.uniform2f(u.uStep, pass === 2 ? 1 / w : 0, pass === 3 ? 1 / h : 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }
  if (trim > 0) {
    run(1, -1, 0)
    run(2, 0, 1)
    run(3, 1, -1)
  } else run(0, -1, -1)
  gl.activeTexture(gl.TEXTURE0)
  return canvas
}
