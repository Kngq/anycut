import { applyTextCase, type Project, type TextClip } from './types'
import { spreadPhraseWords, type CaptionLine } from './captions'

/**
 * Caption files: reads SubRip (.srt) and WebVTT (.vtt), writes .srt and plain text. Real files are
 * rarely clean, so the reader accepts what players accept: byte-order marks, any line ending,
 * missing or wrong numbering, `.` or `,` before the milliseconds, missing blank lines between
 * cues, cues out of order. Pure and unit-tested.
 */

/** One cue. Times are seconds; `text` may have several lines. */
export interface SubtitleCue {
  start: number
  end: number
  text: string
}

export type SubtitleFormat = 'srt' | 'txt'

export const SUBTITLE_EXTENSIONS = ['srt', 'vtt']

export function isSubtitleFile(name: string): boolean {
  return SUBTITLE_EXTENSIONS.includes(name.split('.').pop()?.toLowerCase() ?? '')
}

/** Bytes → text: a byte-order mark decides, else UTF-8 if it is valid, else Windows-1252 (what
 *  older Windows subtitle tools wrote). */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

// Hours are optional (WebVTT). Anything after the end time (cue settings, coordinates) is ignored.
const TIME = String.raw`(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,]\s?(\d+))?`
const TIMING = new RegExp(String.raw`^\s*${TIME}\s*-{1,3}>\s*${TIME}(?:\s.*)?$`)

/** Length given to a cue whose end is not after its start. */
const FALLBACK_SECONDS = 2

function seconds(h: string | undefined, m: string, s: string, fraction: string | undefined): number {
  return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + (fraction ? Number(`0.${fraction}`) : 0)
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: ' ', lrm: '\u200e', rlm: '\u200f' }

/** Removes styling markup. Only known tags go, so "<3" and "<laughs>" stay. */
function stripMarkup(text: string, vtt: boolean): string {
  const plain = text
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<\/?(?:i|b|u|s|c|v|font|span|lang|ruby|rt)(?:[\s.][^<>]*)?>/gi, '')
    .replace(vtt ? /<\d[\d:.]*>/g : /(?!)/g, '')
  return vtt ? plain.replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (_, name: string) => ENTITIES[name]) : plain
}

/** Cues in time order, markup stripped, empty ones dropped. Overlapping cues are kept as written.
 *  Returns [] when the text isn't a caption file. */
export function parseSubtitles(source: string): SubtitleCue[] {
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const vtt = /^WEBVTT(\s|$)/.test(lines[0])
  const found: { start: number; end: number; body: string[] }[] = []
  let open = false
  for (const line of lines) {
    const m = TIMING.exec(line)
    if (m) {
      // The line just above is the new cue's number, not the previous cue's text. (Unless it is
      // all the text the previous cue has: a file without numbers can have a cue that says "42".)
      const previous = found[found.length - 1]?.body
      if (open && previous.length > 1 && /^\s*\d+\s*$/.test(previous[previous.length - 1])) previous.pop()
      const start = seconds(m[1], m[2], m[3], m[4])
      const end = seconds(m[5], m[6], m[7], m[8])
      found.push({ start, end: end > start ? end : start + FALLBACK_SECONDS, body: [] })
      open = true
    } else if (open) {
      // A blank line ends a WebVTT cue (a comment or a cue name may follow). In .srt files, stray
      // blank lines inside a cue are common, so there the text runs on to the next timing line.
      if (vtt && !line.trim()) open = false
      else found[found.length - 1].body.push(line)
    }
  }
  return found
    .map(({ start, end, body }) => {
      const text = stripMarkup(body.join('\n'), vtt)
      return { start, end, text: text.split('\n').map((l) => l.trim()).filter(Boolean).join('\n') }
    })
    .filter((c) => c.text)
    .sort((a, b) => a.start - b.start)
}

/** Shortest caption the timeline makes (setAutoCaptions). Cues starting closer than this merge. */
const MIN_SECONDS = 0.2

/**
 * Cues → caption lines for the timeline, one per cue. Captions share one track, so a cue still
 * showing when the next one starts ends there; cues that start together (two people talking)
 * become one caption. Line breaks become spaces, because captions wrap to the canvas themselves.
 * Each cue's time is shared out over its words, by length, for word highlights.
 */
export function cuesToCaptionLines(cues: SubtitleCue[]): CaptionLine[] {
  const merged: SubtitleCue[] = []
  for (const cue of [...cues].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1]
    if (last && cue.start - last.start < MIN_SECONDS) {
      last.text += `\n${cue.text}`
      last.end = Math.max(last.end, cue.end)
      continue
    }
    if (last) last.end = Math.min(last.end, cue.start)
    merged.push({ ...cue })
  }
  return merged.map((cue) => {
    const text = cue.text.replace(/\s+/g, ' ').trim()
    const end = Math.max(cue.end, cue.start + MIN_SECONDS)
    return { start: cue.start, end, text, words: spreadPhraseWords([{ text, timestamp: [0, end - cue.start] }], cue.start, end - cue.start) }
  })
}

/** A caption's text as the renderer shows it: edits included, letter case applied word by word. */
function shownText(clip: TextClip): string {
  const textCase = clip.look?.uppercase ? 'upper' : clip.textCase
  return clip.text.split(/\s+/).filter(Boolean).map((w) => applyTextCase(w, textCase)).join(' ')
}

/** The project's captions in timeline order. Deactivated captions are left out. Captions on a
 *  hidden track are included: hiding them is how you export a clean video plus a caption file. */
export function captionCues(project: Project): SubtitleCue[] {
  return project.tracks
    .flatMap((t) => t.clips)
    .filter((c): c is TextClip => c.kind === 'text' && !!c.caption && !c.disabled)
    .map((c) => ({ start: c.start, end: c.start + c.duration, text: shownText(c) }))
    .filter((c) => c.text)
    .sort((a, b) => a.start - b.start)
}

function srtTime(ms: number): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`
}

export function formatSrt(cues: SubtitleCue[]): string {
  return cues
    .map((c, i) => {
      const start = Math.max(0, Math.round(c.start * 1000))
      const end = Math.max(start + 1, Math.round(c.end * 1000))
      // A blank line would end the cue early in most players.
      const text = c.text.split('\n').filter((l) => l.trim()).join('\n')
      return `${i + 1}\n${srtTime(start)} --> ${srtTime(end)}\n${text}\n`
    })
    .join('\n')
}

/** Just the words, one caption per line. */
export function formatPlainText(cues: SubtitleCue[]): string {
  return cues.map((c) => `${c.text.replace(/\s+/g, ' ').trim()}\n`).join('')
}
