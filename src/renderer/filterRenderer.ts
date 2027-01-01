/**
 * Preview side of Filters + Adjust (shared/grade.ts): grades a clip's frame on the GPU with the
 * same 3D LUT export feeds to ffmpeg's lut3d, so the colour matches. The LUT is a WebGL2
 * TEXTURE_3D sampled with hardware trilinear filtering (lut3d uses interp=trilinear). After it,
 * the same spatial passes export runs, in the same order:
 *   filter: glow (before the LUT: a blurred copy screened over the picture)
 *   filter: soften / sharpen / wash / vignette / grain   (export: gblur / unsharp / blend / vignette / noise)
 *   adjust: sharpen (3×3 luma unsharp), clarity (luma vs a Gaussian blur), vignette (CapCut's
 *           smoothstep mask), particles (uniform luma noise)
 *
 * One shared offscreen canvas: renderGraded() draws into it and the caller immediately
 * drawImage()s it onto the preview canvas. Also used by the Filters / Adjust tiles.
 */
import { buildLutFrom, HALFTONE_HARDNESS, HALFTONE_PITCH, LUT_SIZE, vignetteAngle } from '@shared/filters'
import { CLARITY_FALLOFF, CLARITY_SIGMA } from '@shared/adjust'
import type { ClipGrade } from '@shared/grade'

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

const FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform sampler3D uLut;
uniform sampler2D uBlur;  // blurred copy for clarity and glow (same sigma) of the output region
uniform float uHasLut;
uniform vec4 uRect;      // source sub-rect (crop) in 0..1 UVs: x, y, w, h
uniform vec2 uTexel;     // one output pixel in source UVs
uniform float uSharpen;
uniform float uGlow;
uniform float uHalftone;
uniform float uHasWash;
uniform vec3 uWash[3];   // light at the top left, middle and bottom right
uniform float uSoften;   // blur radius in output pixels
uniform float uGrain;
uniform float uVignette; // ffmpeg vignette angle
uniform float uSeed;
uniform float uLutSize;
uniform float uAspect;  // output width / height
uniform float uAdjSharpen;
uniform float uClarity;
uniform float uClaritySat;
uniform float uClarityFalloff;
uniform vec3 uAdjVig;   // e0, e1, mode (0 off, 1 darken, 2 lighten)
uniform float uParticles;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

vec3 grade(vec3 c) {
  if (uHasLut < 0.5) return c;
  float n = uLutSize;
  vec3 uvw = c * ((n - 1.0) / n) + 0.5 / n;
  return texture(uLut, uvw).rgb;
}
// A blurred copy screened on. at = the position in the output region, top-down.
vec3 glow(vec3 c, vec2 at) {
  if (uGlow <= 0.0) return c;
  vec4 b = texture(uBlur, at);
  return c + uGlow * b.rgb * b.a * (1.0 - c);
}
vec4 tap(vec2 uv) {
  vec4 s = texture(uSrc, uv);
  s.rgb = glow(s.rgb, (uv - uRect.xy) / uRect.zw);
  return vec4(grade(s.rgb), s.a);
}
float hash(vec2 p, float seed) {
  p = fract(p * vec2(123.34, 456.21) + seed);
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
void main() {
  // The 2D canvas uploads top-down; flip so the output isn't upside down.
  vec2 uv = uRect.xy + vec2(vUv.x, 1.0 - vUv.y) * uRect.zw;
  vec4 c = tap(uv);
  if (uSoften > 0.0) {
    vec4 acc = vec4(0.0);
    float wsum = 0.0;
    for (int y = -2; y <= 2; y++) {
      for (int x = -2; x <= 2; x++) {
        vec2 o = vec2(float(x), float(y)) * uSoften * 0.5;
        float w = exp(-dot(vec2(x, y), vec2(x, y)) / 4.0);
        acc += tap(uv + o * uTexel) * w;
        wsum += w;
      }
    }
    c = acc / wsum;
  }
  if (uSharpen > 0.0) {
    vec4 blur = (tap(uv + vec2(uTexel.x, 0.0)) + tap(uv - vec2(uTexel.x, 0.0)) + tap(uv + vec2(0.0, uTexel.y)) + tap(uv - vec2(0.0, uTexel.y))) * 0.25;
    c.rgb = c.rgb + (c.rgb - blur.rgb) * uSharpen;
  }
  if (uHalftone > 0.0) {
    // halftoneMask() in shared/filters.ts, averaged over the pixel so small previews don't moiré.
    float y = dot(clamp(c.rgb, 0.0, 1.0), LUMA);
    vec2 cells = vec2(uAspect, 1.0) / (min(uAspect, 1.0) * ${HALFTONE_PITCH.toFixed(5)});
    vec2 at = vec2(vUv.x, 1.0 - vUv.y);
    vec2 px = vec2(uTexel.x / uRect.z, uTexel.y / uRect.w);
    float m = 0.0;
    for (int j = -1; j <= 1; j++)
      for (int i = -1; i <= 1; i++) {
        vec2 p = (at + vec2(float(i), float(j)) * px / 3.0) * cells;
        float s = 0.5 + 0.25 * (cos((p.x + p.y) * 4.442883) + cos((p.x - p.y) * 4.442883));
        m += clamp((y + s - 1.0) * ${HALFTONE_HARDNESS.toFixed(2)} + 0.5, 0.0, 1.0);
      }
    c.rgb *= 1.0 - uHalftone + uHalftone * m / 9.0;
  }
  if (uHasWash > 0.5) {
    // washLight() in shared/filters.ts.
    float t = vUv.x + 1.0 - vUv.y;
    vec3 light = t < 1.0 ? mix(uWash[0], uWash[1], t) : mix(uWash[1], uWash[2], t - 1.0);
    c.rgb = clamp(c.rgb, 0.0, 1.0);
    c.rgb += light * (1.0 - c.rgb);
  }
  if (uVignette > 0.0) {
    vec2 d = (vUv - 0.5);
    // Pixel distance over the half-diagonal, as ffmpeg's vignette measures it.
    float dist = length(d * vec2(uAspect, 1.0)) / length(vec2(uAspect * 0.5, 0.5));
    float f = cos(uVignette * dist);
    c.rgb *= f * f * f * f;
  }
  if (uGrain > 0.0) {
    c.rgb += (hash(gl_FragCoord.xy, uSeed) - 0.5) * uGrain;
  }
  // ── Adjust ──
  if (uAdjSharpen > 0.0) {
    // ffmpeg unsharp 3x3 on luma: Y + a·(Y − mean of the 3×3 box).
    float sum = 0.0;
    for (int y = -1; y <= 1; y++)
      for (int x = -1; x <= 1; x++) sum += dot(tap(uv + vec2(float(x), float(y)) * uTexel).rgb, LUMA);
    float yc = dot(c.rgb, LUMA);
    c.rgb += uAdjSharpen * (yc - sum / 9.0);
  }
  if (uClarity > 0.0) {
    vec2 at = vec2(vUv.x, 1.0 - vUv.y);
    vec3 b = grade(glow(texture(uBlur, at).rgb, at));
    float y = dot(c.rgb, LUMA);
    float d = y - dot(b, LUMA);
    float y2 = clamp(y + uClarity * d * exp(-d * d / uClarityFalloff), 0.0, 1.0);
    c.rgb += y2 - y;
    c.rgb = y2 + (c.rgb - y2) * uClaritySat;
  }
  if (uAdjVig.z > 0.5) {
    float t = clamp((length(vUv * 2.0 - 1.0) - uAdjVig.x) / (uAdjVig.y - uAdjVig.x), 0.0, 1.0);
    float w = t * t * (3.0 - 2.0 * t);
    c.rgb = mix(clamp(c.rgb, 0.0, 1.0), vec3(uAdjVig.z > 1.5 ? 1.0 : 0.0), w);
  }
  if (uParticles > 0.0) {
    c.rgb += (hash(gl_FragCoord.xy, fract(uSeed * 7.31 + 0.17)) - 0.5) * 2.0 * uParticles;
  }
  outColor = vec4(clamp(c.rgb, 0.0, 1.0) * c.a, c.a);
}`

const UNIFORMS = [
  'uSrc',
  'uLut',
  'uBlur',
  'uHasLut',
  'uRect',
  'uTexel',
  'uSharpen',
  'uGlow',
  'uHalftone',
  'uHasWash',
  'uWash',
  'uSoften',
  'uGrain',
  'uVignette',
  'uSeed',
  'uLutSize',
  'uAspect',
  'uAdjSharpen',
  'uClarity',
  'uClaritySat',
  'uClarityFalloff',
  'uAdjVig',
  'uParticles'
] as const

interface Gl {
  canvas: HTMLCanvasElement
  gl: WebGL2RenderingContext
  prog: WebGLProgram
  srcTex: WebGLTexture
  blurTex: WebGLTexture
  luts: Map<string, WebGLTexture>
  u: Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>
}

let state: Gl | null | undefined

function texture2d(gl: WebGL2RenderingContext): WebGLTexture {
  const t = gl.createTexture()!
  gl.bindTexture(gl.TEXTURE_2D, t)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return t
}

function init(): Gl | null {
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true, alpha: true })
  if (!gl) return null
  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type)!
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? 'shader error')
    return sh
  }
  const prog = gl.createProgram()!
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT))
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG))
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link error')
  gl.useProgram(prog)
  const buf = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buf)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(prog, 'aPos')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  gl.activeTexture(gl.TEXTURE2)
  const blurTex = texture2d(gl)
  gl.activeTexture(gl.TEXTURE0)
  const srcTex = texture2d(gl)
  const u = {} as Gl['u']
  for (const name of UNIFORMS) u[name] = gl.getUniformLocation(prog, name)
  gl.uniform1i(u.uSrc, 0)
  gl.uniform1i(u.uLut, 1)
  gl.uniform1i(u.uBlur, 2)
  gl.uniform1f(u.uLutSize, LUT_SIZE)
  gl.uniform1f(u.uClarityFalloff, CLARITY_FALLOFF)
  return { canvas, gl, prog, srcTex, blurTex, luts: new Map(), u }
}

function lutTexture(s: Gl, grade: ClipGrade): WebGLTexture {
  let tex = s.luts.get(grade.lutKey)
  if (tex) {
    // Most recently used goes last, so eviction drops the oldest.
    s.luts.delete(grade.lutKey)
    s.luts.set(grade.lutKey, tex)
    return tex
  }
  const { gl } = s
  const lut = buildLutFrom(grade.color!)
  tex = gl.createTexture()!
  gl.activeTexture(gl.TEXTURE1)
  gl.bindTexture(gl.TEXTURE_3D, tex)
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE)
  // RGB32F isn't filterable everywhere; RGBA16F is, and is plenty for a colour LUT.
  const rgba = new Float32Array((lut.length / 3) * 4)
  for (let i = 0, j = 0; i < lut.length; i += 3, j += 4) {
    rgba[j] = lut[i]
    rgba[j + 1] = lut[i + 1]
    rgba[j + 2] = lut[i + 2]
    rgba[j + 3] = 1
  }
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, LUT_SIZE, LUT_SIZE, LUT_SIZE, 0, gl.RGBA, gl.FLOAT, rgba)
  gl.activeTexture(gl.TEXTURE0)
  if (s.luts.size > 24) {
    const [oldKey, old] = s.luts.entries().next().value as [string, WebGLTexture]
    gl.deleteTexture(old)
    s.luts.delete(oldKey)
  }
  s.luts.set(grade.lutKey, tex)
  return tex
}

// Clarity's Gaussian: drawn at quarter size with canvas `blur()` (a true Gaussian with that
// standard deviation), edges clamped by padding with stretched border strips first, so the
// blur doesn't pull in transparent black at the frame edges (ffmpeg's gblur clamps too).
let padCanvas: HTMLCanvasElement | null = null
let blurCanvas: HTMLCanvasElement | null = null
function clarityBase(src: CanvasImageSource, rect: { sx: number; sy: number; sw: number; sh: number }, outW: number, outH: number): HTMLCanvasElement {
  const w = Math.max(4, Math.round(outW / 4))
  const h = Math.max(4, Math.round(outH / 4))
  const sigma = (CLARITY_SIGMA * outH) / 4
  const p = Math.ceil(sigma * 3)
  padCanvas ??= document.createElement('canvas')
  blurCanvas ??= document.createElement('canvas')
  padCanvas.width = w + 2 * p
  padCanvas.height = h + 2 * p
  const g = padCanvas.getContext('2d')!
  g.drawImage(src, rect.sx, rect.sy, rect.sw, rect.sh, p, p, w, h)
  const pc = padCanvas
  // Edge strips and corners, stretched from the outermost pixels.
  g.drawImage(pc, p, p, 1, h, 0, p, p, h)
  g.drawImage(pc, p + w - 1, p, 1, h, p + w, p, p, h)
  g.drawImage(pc, 0, p, w + 2 * p, 1, 0, 0, w + 2 * p, p)
  g.drawImage(pc, 0, p + h - 1, w + 2 * p, 1, 0, p + h, w + 2 * p, p)
  blurCanvas.width = w
  blurCanvas.height = h
  const b = blurCanvas.getContext('2d')!
  b.filter = `blur(${sigma.toFixed(2)}px)`
  b.drawImage(pc, -p, -p)
  b.filter = 'none'
  return blurCanvas
}

/**
 * Grades `src` (its sub-rect sx,sy,sw,sh in source pixels) into an outW×outH canvas. Returns
 * null when WebGL2 isn't available (the caller then draws the ungraded frame).
 */
export function renderGraded(
  src: TexImageSource & CanvasImageSource,
  srcW: number,
  srcH: number,
  rect: { sx: number; sy: number; sw: number; sh: number },
  outW: number,
  outH: number,
  grade: ClipGrade,
  timeSec: number
): HTMLCanvasElement | null {
  if (state === undefined) {
    try {
      state = init()
    } catch (err) {
      console.warn('[filters] WebGL2 unavailable, filters show ungraded in preview', err)
      state = null
    }
  }
  if (!state) return null
  const s = state
  const { gl, u } = s
  const w = Math.max(1, Math.round(outW))
  const h = Math.max(1, Math.round(outH))
  const canvas = s.canvas
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  gl.viewport(0, 0, w, h)
  gl.uniform1f(u.uHasLut, grade.color ? 1 : 0)
  if (grade.color) {
    const lut = lutTexture(s, grade)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_3D, lut)
  }
  const sp = grade.spatial
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  if ((sp && sp.clarity > 0) || grade.finish.glow > 0) {
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, s.blurTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, clarityBase(src, rect, w, h))
  }
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, s.srcTex)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
  const fin = grade.finish
  gl.uniform4f(u.uRect, rect.sx / srcW, rect.sy / srcH, rect.sw / srcW, rect.sh / srcH)
  gl.uniform2f(u.uTexel, rect.sw / srcW / w, rect.sh / srcH / h)
  gl.uniform1f(u.uSharpen, fin.sharpen * 1.6)
  gl.uniform1f(u.uGlow, fin.glow)
  gl.uniform1f(u.uHalftone, fin.halftone)
  gl.uniform1f(u.uHasWash, fin.wash ? 1 : 0)
  if (fin.wash) gl.uniform3fv(u.uWash, fin.wash.flat())
  // Export blurs with sigma = soften·0.4 % of the source height; same fraction of the output.
  gl.uniform1f(u.uSoften, fin.soften * 0.004 * h)
  gl.uniform1f(u.uGrain, (fin.grain * 22) / 255)
  gl.uniform1f(u.uVignette, fin.vignette > 0 ? vignetteAngle(fin.vignette) : 0)
  gl.uniform1f(u.uAspect, w / h)
  gl.uniform1f(u.uSeed, (Math.floor(timeSec * 30) % 997) / 997)
  gl.uniform1f(u.uAdjSharpen, sp?.sharpen ?? 0)
  gl.uniform1f(u.uClarity, sp?.clarity ?? 0)
  gl.uniform1f(u.uClaritySat, sp?.claritySat ?? 1)
  const vg = sp?.vignette
  gl.uniform3f(u.uAdjVig, vg?.e0 ?? 0, vg?.e1 ?? 1, vg ? (vg.toWhite ? 2 : 1) : 0)
  gl.uniform1f(u.uParticles, sp?.particles ?? 0)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  return canvas
}
