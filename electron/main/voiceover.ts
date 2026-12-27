import { app, session, systemPreferences } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { VoiceoverResult } from '@shared/ipc'
import { ffmpegPath } from './binaries'
import { allowRequest, isAppPage, type AppPage } from './micPermission'

/** Lets the app's own page use the microphone (never the camera or screen), for voiceovers. */
export function installMicPermission(page: AppPage): void {
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes
    callback(allowRequest(permission, details.requestingUrl || wc?.getURL(), details.isMainFrame, mediaTypes, page))
  })
  // Checks (as opposed to requests) stay as permissive as Electron's default, except for capture.
  ses.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if (permission !== 'media') return true
    return details.mediaType === 'audio' && isAppPage(details.requestingUrl || wc?.getURL(), page)
  })
}

/** macOS asks the person once and remembers; other systems have no such prompt for desktop apps. */
export async function microphoneAccess(): Promise<boolean> {
  if (process.platform !== 'darwin') return true
  return systemPreferences.askForMediaAccess('microphone')
}

/**
 * Turns a finished recording (WebM/Opus from MediaRecorder) into `<userData>/Voiceovers/Voiceover
 * N.wav`. These are the person's own media, so they live beside the app's data, not in the cache.
 * If converting fails the raw recording is kept there and used as is: a take can't be repeated.
 */
export async function saveVoiceover(data: Uint8Array): Promise<VoiceoverResult> {
  try {
    const dir = path.join(app.getPath('userData'), 'Voiceovers')
    await fs.mkdir(dir, { recursive: true })
    const taken = (await fs.readdir(dir)).map((f) => Number(/^Voiceover (\d+)\./.exec(f)?.[1] ?? 0))
    const base = path.join(dir, `Voiceover ${Math.max(0, ...taken) + 1}`)
    const raw = `${base}.webm`
    const wav = `${base}.wav`
    await fs.writeFile(raw, Buffer.from(data))
    const error = await convertRecording(raw, wav)
    if (error) {
      console.error('[anycut] voiceover conversion failed:', error)
      await fs.unlink(wav).catch(() => {})
      return { ok: true, outputPath: raw }
    }
    await fs.unlink(raw).catch(() => {})
    return { ok: true, outputPath: wav }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Null on success, else what went wrong. */
function convertRecording(input: string, output: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve('ffmpeg not available')
    const proc = spawn(ffmpegPath, ['-y', '-v', 'error', '-i', input, '-map', '0:a:0', '-af', 'aresample=48000:async=1:first_pts=0', '-c:a', 'pcm_s16le', output])
    let log = ''
    proc.stderr.on('data', (c: Buffer) => (log = (log + c).slice(-1000)))
    proc.on('error', (err) => resolve(err.message))
    proc.on('close', (code) => resolve(code === 0 ? null : log.trim() || `ffmpeg exited ${code}`))
  })
}
