import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// The worker's own message loop with a stand-in speech model: checks that the detected language
// is the one transcription then runs with.
let onMessage: (e: { data: unknown }) => void
const posted: Record<string, unknown>[] = []
const asr = Object.assign(
  vi.fn(async (_audio: Float32Array, _opts: Record<string, unknown>) => ({ text: 'hola', chunks: [{ text: 'hola', timestamp: [0.1, 0.5] }] })),
  {
    processor: async () => ({ input_features: {} }),
    model: Object.assign(vi.fn(), { generation_config: { decoder_start_token_id: 0, lang_to_id: { '<|en|>': 1, '<|es|>': 2, '<|fr|>': 3 } } as Record<string, unknown> })
  }
)
vi.mock('./whisperModel', () => ({ ensureWhisperModel: async () => undefined }))
vi.mock('@huggingface/transformers', () => ({ env: {}, pipeline: async () => asr, Tensor: class {} }))

let dir: string
beforeAll(async () => {
  Object.assign(process, { parentPort: { on: (_: string, cb: typeof onMessage) => (onMessage = cb), postMessage: (m: Record<string, unknown>) => posted.push(m) } })
  await import('./captionWorker')
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anycut-worker-test-'))
  await fs.writeFile(path.join(dir, 'loud.f32'), Buffer.from(new Float32Array(48000).fill(0.5).buffer))
  await fs.writeFile(path.join(dir, 'silent.f32'), Buffer.from(new Float32Array(48000).buffer))
})
afterAll(() => fs.rm(dir, { recursive: true, force: true }))
beforeEach(() => {
  posted.length = 0
  asr.mockClear()
  asr.model.mockReset()
})

async function run(logits: number[] | Error, extra: Record<string, unknown> = {}, file = 'loud.f32') {
  asr.model.mockImplementation(async () => {
    if (logits instanceof Error) throw logits
    return { logits: { data: Float32Array.from(logits), dims: [1, 1, logits.length] } }
  })
  onMessage({ data: { type: 'transcribe', id: 'j', samplesPath: path.join(dir, file), language: 'auto', cacheDir: dir, model: 'standard', ...extra } })
  await vi.waitFor(() => expect(posted.some((m) => m.type !== 'progress')).toBe(true))
  return { result: posted.find((m) => m.type !== 'progress')!, usedLanguage: asr.mock.calls[0]?.[1].language }
}

it('auto: transcribes in the detected language and reports it', async () => {
  const { result, usedLanguage } = await run([0, 1, 9, 1])
  expect(usedLanguage).toBe('es')
  expect(result).toMatchObject({ type: 'result', detected: { code: 'es', certain: true }, words: [{ text: 'hola' }] })
})

it('auto and unclear: uses the language heard in earlier clips', async () => {
  const { result, usedLanguage } = await run([0, 1.1, 1, 1], { fallbackLanguage: 'fr' })
  expect(usedLanguage).toBe('fr')
  expect(result.detected).toMatchObject({ code: 'fr', certain: false })
})

it('a chosen language skips detection', async () => {
  expect((await run([0, 1, 9, 1], { language: 'en' })).usedLanguage).toBe('en')
  expect(asr.model).not.toHaveBeenCalled()
})

it('a failed detection still transcribes; silence runs nothing', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  expect(await run(new Error('boom'))).toMatchObject({ result: { type: 'result', detected: null }, usedLanguage: undefined })
  warn.mockRestore()
  posted.length = 0
  asr.mockClear()
  expect((await run([0, 1, 9, 1], {}, 'silent.f32')).result).toMatchObject({ words: [], detected: null })
  expect(asr).not.toHaveBeenCalled()
})
