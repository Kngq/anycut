/**
 * Spoken-language detection with the Whisper model that is already loaded for captions.
 *
 * Whisper's first output after <|startoftranscript|> is a language token, so one decoder step
 * gives a probability for every language. transformers.js 3.7 doesn't do this (its
 * _retrieve_init_tokens has a TODO and falls back to English), so it is done here through the
 * model's ordinary forward pass. Everything except whisperLanguageProbe is model-free and
 * unit-tested with made-up numbers.
 */

/** Peak level below which a window counts as silent (nothing to transcribe or detect). */
export const SILENCE_PEAK = 0.01
/** Below this peak, or shorter than this, a window is only used after the better ones. */
const QUIET_PEAK = 0.05
const SHORT_SAMPLES = 2 * 16000
/** One window this sure settles it. */
const SURE = 0.8
/** Average over the windows tried at which the answer still counts as certain. */
const FAIRLY_SURE = 0.5
/** Each window costs one encoder pass, so stop after a few. */
const MAX_WINDOWS = 4

export interface DetectedLanguage {
  /** Whisper code, e.g. 'es'. */
  code: string
  /** 0..1 */
  confidence: number
  certain: boolean
}

type Probabilities = Record<string, number>

/** Softmax over the language tokens only. `langToId` is generation_config.lang_to_id
 *  ({ '<|en|>': 50259, … }). */
export function languageProbabilities(logits: ArrayLike<number>, langToId: Record<string, number>): Probabilities {
  const entries = Object.entries(langToId)
    .map(([token, id]) => [token.replace(/^<\||\|>$/g, ''), logits[id]] as const)
    // large-v3 can answer Cantonese ('yue'), but transformers.js 3.7 refuses it as a language to
    // transcribe in. Without it, Cantonese speech falls to the next best, normally Chinese.
    .filter(([code, v]) => code !== 'yue' && Number.isFinite(v))
  const max = entries.reduce((m, [, v]) => Math.max(m, v), -Infinity)
  const weights = entries.map(([code, v]) => [code, Math.exp(v - max)] as const)
  const total = weights.reduce((sum, [, v]) => sum + v, 0)
  return Object.fromEntries(weights.map(([code, v]) => [code, v / total]))
}

function best(p: Probabilities): { code: string; confidence: number } | null {
  let top: { code: string; confidence: number } | null = null
  for (const [code, confidence] of Object.entries(p)) if (!top || confidence > top.confidence) top = { code, confidence }
  return top
}

/** The windows worth listening to, in the order to try them: clear ones first (the first one,
 *  then ones spread over the rest, in case the start is music), quiet or very short ones last. */
export function detectionWindows(audio: Float32Array, windows: [number, number][]): [number, number][] {
  const clear: [number, number][] = []
  const weak: [number, number][] = []
  for (const w of windows) {
    let peak = 0
    for (let k = w[0]; k < w[1]; k++) peak = Math.max(peak, Math.abs(audio[k]))
    if (peak < SILENCE_PEAK) continue
    if (peak < QUIET_PEAK || w[1] - w[0] < SHORT_SAMPLES) weak.push(w)
    else clear.push(w)
  }
  const spread =
    clear.length > MAX_WINDOWS ? Array.from({ length: MAX_WINDOWS }, (_, i) => clear[Math.round((i * (clear.length - 1)) / (MAX_WINDOWS - 1))]) : clear
  return [...spread, ...weak].slice(0, MAX_WINDOWS)
}

/** Tries windows until one gives a sure answer, else takes the best average over those tried.
 *  Null when there is nothing to hear. */
export async function detectLanguage(audio: Float32Array, windows: [number, number][], probe: (samples: Float32Array) => Promise<Probabilities>): Promise<DetectedLanguage | null> {
  const sum: Probabilities = {}
  let tried = 0
  for (const [s, e] of detectionWindows(audio, windows)) {
    const p = await probe(audio.subarray(s, e))
    const top = best(p)
    if (!top) continue
    if (top.confidence >= SURE) return { ...top, certain: true }
    tried++
    for (const [code, v] of Object.entries(p)) sum[code] = (sum[code] ?? 0) + v
  }
  const top = best(sum)
  if (!top) return null
  const confidence = top.confidence / tried
  return { code: top.code, confidence, certain: confidence >= FAIRLY_SURE }
}

/** The parts of a transformers.js speech-recognition pipeline used here. */
export interface WhisperPipeline {
  processor: (samples: Float32Array) => Promise<{ input_features: unknown }>
  model: ((inputs: Record<string, unknown>) => Promise<{ logits: { data: ArrayLike<number>; dims: number[] } }>) & {
    generation_config: { decoder_start_token_id: number; lang_to_id?: Record<string, number> } | null
  }
}

type TensorClass = new (type: 'int64', data: BigInt64Array, dims: number[]) => unknown

/** Runs the encoder and a single decoder step on <|startoftranscript|>. */
export function whisperLanguageProbe(asr: WhisperPipeline, Tensor: TensorClass): (samples: Float32Array) => Promise<Probabilities> {
  return async (samples) => {
    const config = asr.model.generation_config
    if (!config?.lang_to_id) throw new Error('this speech model has no language tokens')
    const { input_features } = await asr.processor(samples)
    const start = new Tensor('int64', BigInt64Array.from([BigInt(config.decoder_start_token_id)]), [1, 1])
    const { logits } = await asr.model({ input_features, decoder_input_ids: start })
    // [batch, tokens, vocabulary]: one batch, one token.
    const vocab = logits.dims[logits.dims.length - 1]
    return languageProbabilities(Array.prototype.slice.call(logits.data, -vocab), config.lang_to_id)
  }
}
