/**
 * The speech models auto-captions can use. Both are Whisper `_timestamped` ONNX exports (they
 * carry the cross-attention outputs word timing needs) run by transformers.js on the CPU.
 *
 * Measured on an M-series Mac (12 s of fast synthetic speech): base takes ~0.9 s and gets
 * names and fast phrases wrong ("poster, sql" for PostgreSQL, "spread retro" for sprint retro);
 * large-v3-turbo takes ~3.8 s and got all of those right, and on a real phone clip it picked up
 * quieter speech base dropped entirely. Its 8-bit encoder gave the same text as fp16 at 3× the
 * speed; fp32 is over Node's 2 GB file limit, and the CoreML provider was slower (fp16) or broke
 * the output (8-bit), so it stays on the CPU.
 */
export type CaptionModelId = 'standard' | 'accurate'

export interface CaptionModel {
  id: CaptionModelId
  label: string
  description: string
  /** Hugging Face repo, also the folder under the model cache. */
  repo: string
  /** Approximate download size, for the UI. */
  sizeMB: number
  /** transformers.js dtype per session; must match the onnx/ files below. */
  dtype: { encoder_model: 'fp32' | 'q8'; decoder_model_merged: 'q8' }
  files: string[]
}

const COMMON_FILES = ['config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer.json', 'tokenizer_config.json']

export const CAPTION_MODELS: Record<CaptionModelId, CaptionModel> = {
  standard: {
    id: 'standard',
    label: 'Standard',
    description: 'Whisper base. Fast, small download.',
    repo: 'onnx-community/whisper-base_timestamped',
    sizeMB: 136,
    // fp32 encoder (quantising base's small encoder costs accuracy), 8-bit decoder.
    dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
    files: [...COMMON_FILES, 'onnx/encoder_model.onnx', 'onnx/decoder_model_merged_quantized.onnx']
  },
  accurate: {
    id: 'accurate',
    label: 'High accuracy',
    description: 'Whisper large-v3-turbo. Much better with fast speech, names and accents; about 4× slower.',
    repo: 'onnx-community/whisper-large-v3-turbo_timestamped',
    sizeMB: 1090,
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    files: [...COMMON_FILES, 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx']
  }
}

export function captionModel(id: string | undefined): CaptionModel {
  return CAPTION_MODELS[id as CaptionModelId] ?? CAPTION_MODELS.standard
}
