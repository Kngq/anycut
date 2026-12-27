import { describe, expect, it, vi } from 'vitest'
import { PretrainedConfig, Tensor, WhisperFeatureExtractor, WhisperForConditionalGeneration } from '@huggingface/transformers'
import { Tensor as OrtTensor } from 'onnxruntime-node' // the class real sessions return
import { detectLanguage, detectionWindows, languageProbabilities, whisperLanguageProbe, type WhisperPipeline } from './languageDetect'

const LANGS = { '<|en|>': 2, '<|es|>': 3, '<|haw|>': 4, '<|yue|>': 5 }

/** Windows of 3 s, one per level given. */
function audioOf(levels: number[]): { audio: Float32Array; windows: [number, number][] } {
  const n = 48000
  const audio = new Float32Array(n * levels.length)
  levels.forEach((level, i) => audio.fill(level, i * n, (i + 1) * n))
  return { audio, windows: levels.map((_, i) => [i * n, (i + 1) * n]) }
}

describe('languageProbabilities', () => {
  it('looks at language tokens only, whatever else scores higher', () => {
    const p = languageProbabilities([99, 50, 1, 3, 0, 20, 70], LANGS)
    expect(Object.keys(p).sort()).toEqual(['en', 'es', 'haw'])
    expect(p.es).toBeCloseTo(Math.exp(3) / (Math.exp(1) + Math.exp(3) + 1))
  })

  it('survives large logits and missing tokens', () => {
    expect(languageProbabilities([0, 0, 1000, 999], LANGS).en).toBeCloseTo(Math.E / (1 + Math.E))
    expect(languageProbabilities([], LANGS)).toEqual({})
  })
})

describe('detectionWindows', () => {
  it('skips silence and leaves quiet windows for last', () => {
    const { audio, windows } = audioOf([0.001, 0.02, 0.5, 0.4])
    expect(detectionWindows(audio, windows)).toEqual([windows[2], windows[3], windows[1]])
  })

  it('spreads its tries over a long recording', () => {
    const { audio, windows } = audioOf(Array(10).fill(0.5))
    expect(detectionWindows(audio, windows)).toEqual([windows[0], windows[3], windows[6], windows[9]])
  })
})

describe('detectLanguage', () => {
  const run = (levels: number[], answers: Record<string, number>[]) => {
    const { audio, windows } = audioOf(levels)
    const probe = vi.fn(async () => answers[probe.mock.calls.length - 1])
    return detectLanguage(audio, windows, probe).then((result) => ({ result, calls: probe.mock.calls.length }))
  }

  it('stops at the first sure window', async () => {
    expect(await run([0.5, 0.5], [{ en: 0.05, es: 0.95 }])).toEqual({ result: { code: 'es', confidence: 0.95, certain: true }, calls: 1 })
  })

  it('an unsure first window is overruled by a sure later one', async () => {
    const { result, calls } = await run([0.5, 0.5, 0.5], [{ en: 0.6, es: 0.4 }, { en: 0.1, es: 0.9 }])
    expect(result).toEqual({ code: 'es', confidence: 0.9, certain: true })
    expect(calls).toBe(2)
  })

  it('averages when none is sure, and says when the average is weak', async () => {
    const mixed = await run([0.5, 0.5], [{ en: 0.4, es: 0.35, haw: 0.25 }, { en: 0.2, es: 0.55, haw: 0.25 }])
    expect(mixed.result).toMatchObject({ code: 'es', certain: false })
    expect(mixed.result!.confidence).toBeCloseTo(0.45)
    expect((await run([0.5, 0.5], [{ en: 0.7, es: 0.3 }, { en: 0.6, es: 0.4 }])).result).toMatchObject({ code: 'en', certain: true })
  })

  it('silence: null, and the model is not run', async () => {
    expect(await run([0, 0.001], [])).toEqual({ result: null, calls: 0 })
  })
})

// The installed transformers.js model and feature-extractor classes, with only the two ONNX
// sessions faked: checks that the single decoder step is asked for the way the library expects.
it('whisperLanguageProbe runs one decoder step through the real library classes', async () => {
  const encoder = { inputNames: ['input_features'], run: vi.fn(async () => ({ last_hidden_state: new OrtTensor('float32', new Float32Array(4), [1, 2, 2]) })) }
  const decoder = {
    inputNames: ['input_ids', 'encoder_hidden_states', 'use_cache_branch', 'past_key_values.0.decoder.key'],
    run: vi.fn(async (_feeds: Record<string, { data: ArrayLike<unknown>; dims: number[] }>) => ({ logits: new OrtTensor('float32', Float32Array.from([9, 9, 0, 4, 0, 0]), [1, 1, 6]) }))
  }
  const config = new PretrainedConfig({
    model_type: 'whisper', is_encoder_decoder: true, d_model: 2,
    decoder_layers: 1, decoder_attention_heads: 1, encoder_layers: 1, encoder_attention_heads: 1
  } as never)
  const model = new WhisperForConditionalGeneration(config, { model: encoder, decoder_model_merged: decoder }, { generation_config: { decoder_start_token_id: 1, lang_to_id: LANGS } })
  const processor = new WhisperFeatureExtractor({ feature_size: 80, n_fft: 400, hop_length: 160, sampling_rate: 16000, n_samples: 480000, nb_max_frames: 3000 } as never)

  const p = await whisperLanguageProbe({ model, processor } as unknown as WhisperPipeline, Tensor as never)(new Float32Array(16000).fill(0.1))
  expect(p.es).toBeGreaterThan(0.9)
  const encoderFeeds = (encoder.run.mock.calls as unknown as [{ input_features: { dims: number[] } }][])[0][0]
  expect(encoderFeeds.input_features.dims).toEqual([1, 80, 3000])
  expect(decoder.run).toHaveBeenCalledTimes(1)
  const feeds = decoder.run.mock.calls[0][0]
  expect(Array.from(feeds.input_ids.data)).toEqual([1n])
  expect(feeds.input_ids.dims).toEqual([1, 1])
  expect(Array.from(feeds.use_cache_branch.data)).toEqual([0]) // no cache yet
})
