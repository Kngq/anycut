import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { allowRequest, isAppPage } from './micPermission'

const dev = { devServerUrl: 'http://localhost:5173/', indexFile: '/app/dist/index.html' }
// resolve() adds the drive letter on Windows, as the app's own path has.
const built = { indexFile: path.resolve('/Applications/any cut.app/dist/index.html') }
const builtUrl = pathToFileURL(built.indexFile).href

describe('microphone permission', () => {
  it('allows audio capture for the app page only', () => {
    expect(allowRequest('media', 'http://localhost:5173/', true, ['audio'], dev)).toBe(true)
    expect(allowRequest('media', `${builtUrl}#x`, true, ['audio'], built)).toBe(true)
    expect(allowRequest('media', 'https://example.com/', true, ['audio'], dev)).toBe(false)
    expect(allowRequest('media', 'file:///tmp/other.html', true, ['audio'], built)).toBe(false)
    expect(allowRequest('media', 'http://localhost:5173/', false, ['audio'], dev)).toBe(false)
  })

  it('never allows the camera, or a request that does not say what it captures', () => {
    for (const types of [['video'], ['audio', 'video'], [], undefined]) expect(allowRequest('media', builtUrl, true, types, built)).toBe(false)
  })

  it('keeps full screen working and refuses the rest', () => {
    expect(allowRequest('fullscreen', builtUrl, true, undefined, built)).toBe(true)
    for (const p of ['geolocation', 'notifications', 'display-capture', 'openExternal']) expect(allowRequest(p, builtUrl, true, undefined, built)).toBe(false)
  })

  it('does not take a broken URL for the app', () => {
    expect(isAppPage('', built)).toBe(false)
    expect(isAppPage('not a url', built)).toBe(false)
  })
})
