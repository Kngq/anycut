import { fileURLToPath } from 'node:url'
import path from 'node:path'

/**
 * Which web permissions the app's window gets. The microphone (audio only) is for voiceovers; the
 * rest is what the editor already uses. Everything else, and every other page, is refused.
 */
const APP_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write'])

/** Where the app's own page lives: the dev server, or the built index.html. */
export interface AppPage {
  devServerUrl?: string
  indexFile: string
}

export function isAppPage(url: string | undefined, page: AppPage): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    if (page.devServerUrl) return u.origin === new URL(page.devServerUrl).origin
    return u.protocol === 'file:' && path.normalize(fileURLToPath(u)) === path.normalize(page.indexFile)
  } catch {
    return false
  }
}

/** A page asking for a permission. `mediaTypes`: what a 'media' request wants to capture. */
export function allowRequest(permission: string, url: string | undefined, isMainFrame: boolean, mediaTypes: readonly string[] | undefined, page: AppPage): boolean {
  if (!isMainFrame || !isAppPage(url, page)) return false
  if (permission === 'media') return !!mediaTypes && mediaTypes.length > 0 && mediaTypes.every((t) => t === 'audio')
  return APP_PERMISSIONS.has(permission)
}
