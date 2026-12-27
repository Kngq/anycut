/**
 * Caption files against the real ffmpeg: it must read the .srt we write with the same times and
 * text, and we must read what it writes (.srt and .vtt).   npx tsx scripts/testExportCaptions.ts
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { decodeSubtitleBytes, formatSrt, parseSubtitles, type SubtitleCue } from '../src/shared/subtitles'

const ffmpeg = ffmpegStatic as unknown as string
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-captions-test-'))
let failed = 0

const cues: SubtitleCue[] = [
  { start: 0.5, end: 1.75, text: 'Hello there' },
  { start: 1.75, end: 3.001, text: 'Two lines\nÜnï “q” 日本語' },
  { start: 3725.25, end: 3726, text: '42' }
]

function check(name: string, got: SubtitleCue[]) {
  const same = got.length === cues.length && got.every((c, i) => c.text === cues[i].text && Math.abs(c.start - cues[i].start) < 0.0015 && Math.abs(c.end - cues[i].end) < 0.0015)
  console.log(`${same ? 'PASS' : 'FAIL'}  ${name}${same ? '' : `\n${JSON.stringify(got, null, 1)}`}`)
  if (!same) failed++
}

try {
  const ours = path.join(dir, 'ours.srt')
  fs.writeFileSync(ours, formatSrt(cues))
  for (const ext of ['srt', 'vtt']) {
    const theirs = path.join(dir, `theirs.${ext}`)
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', ours, theirs])
    check(`our .srt → ffmpeg → .${ext} → our reader`, parseSubtitles(decodeSubtitleBytes(fs.readFileSync(theirs))))
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
