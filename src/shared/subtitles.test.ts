import { describe, expect, it } from 'vitest'
import { captionCues, cuesToCaptionLines, decodeSubtitleBytes, formatPlainText, formatSrt, isSubtitleFile, parseSubtitles, type SubtitleCue } from './subtitles'
import { createEmptyProject, defaultTransform, type TextClip } from './types'

const cue = (start: number, end: number, text: string): SubtitleCue => ({ start, end, text })

describe('parseSubtitles', () => {
  it('reads a normal file, with multi-line cues', () => {
    expect(parseSubtitles('1\n00:00:01,000 --> 00:00:02,500\nHello\nthere\n\n2\n01:02:03,004 --> 01:02:04,000\nBye\n')).toEqual([
      cue(1, 2.5, 'Hello\nthere'),
      cue(3723.004, 3724, 'Bye')
    ])
  })

  it('tolerates a BOM, CRLF or CR endings, missing numbers, and dots before the milliseconds', () => {
    const expected = [cue(1, 2, 'One'), cue(3, 4, 'Two')]
    const text = '\uFEFF00:00:01.000 --> 00:00:02.000\r\nOne\r\n\r\n00:00:03,000-->00:00:04,000\r\nTwo'
    expect(parseSubtitles(text)).toEqual(expected)
    expect(parseSubtitles(text.replace(/\r\n/g, '\r'))).toEqual(expected)
  })

  it('separates cues with no blank line between them, and keeps text that is a number', () => {
    expect(parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:03,000 --> 00:00:04,000\n42\n\n3\n00:00:05,000 --> 00:00:06,000\n7')).toEqual([
      cue(1, 2, 'One'), cue(3, 4, '42'), cue(5, 6, '7')
    ])
    expect(parseSubtitles('00:00:01,000 --> 00:00:02,000\n42\n00:00:03,000 --> 00:00:04,000\nx')[0].text).toBe('42')
  })

  it('drops an empty cue without turning the next number into text; keeps text after a stray blank line', () => {
    expect(parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\n\n2\n00:00:03,000 --> 00:00:04,000\nA\n\nB\n\n3\n00:00:05,000 --> 00:00:06,000\nC')).toEqual([
      cue(3, 4, 'A\nB'), cue(5, 6, 'C')
    ])
  })

  it('strips basic tags but not text that only looks like one', () => {
    const [c] = parseSubtitles('1\n00:00:01,000 --> 00:00:02,000 X1:10 X2:20\n{\\an8}<i>Hi</i> <b>you</b> <font color="#fff">red</font> <3 <laughs>')
    expect(c.text).toBe('Hi you red <3 <laughs>')
  })

  it('sorts out-of-order cues, keeps overlaps, and repairs an end before its start', () => {
    expect(parseSubtitles('00:00:05,000 --> 00:00:04,000\nLate\n\n00:00:01,000 --> 00:00:06,000\nEarly')).toEqual([cue(1, 6, 'Early'), cue(5, 7, 'Late')])
  })

  it('reads WebVTT: header, notes, cue names, settings, voices, entities, no hours', () => {
    const vtt = 'WEBVTT - title\nKind: captions\n\nNOTE a comment\n\nintro\n00:01.500 --> 00:02.000 align:start position:10%\n<v Ann>Fish &amp; <00:01.700>chips</v>\n\nNOTE more\n\n2\n01:00:03.000 --> 01:00:04.000\nTwo'
    expect(parseSubtitles(vtt)).toEqual([cue(1.5, 2, 'Fish & chips'), cue(3603, 3604, 'Two')])
  })

  it('returns nothing for other text', () => {
    expect(parseSubtitles('just some notes\n\n12\n')).toEqual([])
    expect(parseSubtitles('')).toEqual([])
  })
})

describe('decodeSubtitleBytes', () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,000\nCafé “é”\n'
  it('UTF-8 with and without BOM, UTF-16 by BOM, else Windows-1252', () => {
    const utf16 = Buffer.from(`\uFEFF${srt}`, 'utf16le')
    const files = [
      Buffer.from(srt),
      Buffer.from(`\uFEFF${srt}`),
      utf16,
      Buffer.from(utf16).swap16(),
      Buffer.from(srt.replace('“', '\x93').replace('”', '\x94'), 'latin1')
    ]
    for (const f of files) expect(parseSubtitles(decodeSubtitleBytes(f))).toEqual([cue(1, 2, 'Café “é”')])
  })
})

describe('writing', () => {
  it('round-trips through .srt', () => {
    const cues = [cue(0, 1.234, 'One\ntwo'), cue(1.234, 59.9996, 'Ünï “q” 日本語'), cue(3661.05, 3662, '12')]
    const back = parseSubtitles(formatSrt(cues))
    expect(back.map((c) => c.text)).toEqual(cues.map((c) => c.text))
    back.forEach((c, i) => {
      expect(c.start).toBeCloseTo(cues[i].start, 3)
      expect(c.end).toBeCloseTo(cues[i].end, 3)
    })
    expect(formatSrt(back)).toBe(formatSrt(cues))
    expect(formatSrt(cues)).toContain('00:00:01,234 --> 00:01:00,000')
  })

  it('never writes a blank line inside a cue; plain text is one caption per line', () => {
    expect(formatSrt([cue(0, 1, 'a\n\nb')])).toBe('1\n00:00:00,000 --> 00:00:01,000\na\nb\n')
    expect(formatPlainText([cue(0, 1, 'a\nb'), cue(1, 2, 'c')])).toBe('a b\nc\n')
  })
})

describe('cuesToCaptionLines', () => {
  it('spreads word times across the cue', () => {
    const [line] = cuesToCaptionLines([cue(10, 12, 'ab\ncd')])
    expect(line).toEqual({ start: 10, end: 12, text: 'ab cd', words: [{ text: 'ab', start: 10, end: 11 }, { text: 'cd', start: 11, end: 12 }] })
  })

  it('one track: overlaps end at the next cue, simultaneous cues merge, words stay inside', () => {
    const lines = cuesToCaptionLines([cue(0, 5, 'A a'), cue(3, 6, 'B'), cue(3, 7, 'C'), cue(8, 8.05, 'D')])
    expect(lines.map((l) => [l.start, l.end, l.text])).toEqual([[0, 3, 'A a'], [3, 7, 'B C'], [8, 8.2, 'D']])
    for (const l of lines) for (const w of l.words) expect(w.start >= l.start && w.end <= l.end + 1e-9).toBe(true)
  })
})

describe('captionCues', () => {
  it('takes captions only, in timeline order, as shown; hidden track yes, deactivated no', () => {
    const p = createEmptyProject('t')
    const clip = (start: number, text: string, extra: Partial<TextClip> = {}): TextClip => ({
      id: text, kind: 'text', trackId: 't', start, duration: 1, text, fontSize: 60, color: 'white', bold: true, transform: defaultTransform(), caption: { words: [] }, ...extra
    })
    p.tracks.push({
      id: 't', type: 'text', name: 'Captions', muted: false, hidden: true,
      clips: [clip(5, 'second one', { textCase: 'title' }), clip(1, 'first', { look: { uppercase: true } }), clip(2, 'title', { caption: undefined }), clip(3, 'off', { disabled: true }), clip(4, '  ')]
    })
    expect(captionCues(p)).toEqual([cue(1, 2, 'FIRST'), cue(5, 6, 'Second One')])
  })
})

it('isSubtitleFile', () => {
  expect(['a.srt', 'B.SRT', 'c.vtt', 'srt.mp4', 'x'].map(isSubtitleFile)).toEqual([true, true, true, false, false])
})
