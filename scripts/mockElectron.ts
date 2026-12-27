/**
 * Lets test scripts run electron/main code outside Electron: `import './mockElectron'` first, then
 * `await import('../electron/main/…')`. userData is a temp folder (ANYCUT_USER_DATA).
 */
import Module from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const userData = process.env.ANYCUT_USER_DATA || fs.mkdtempSync(path.join(os.tmpdir(), "anycut user's data, "))
;(globalThis as Record<string, unknown>).__electronMock = { app: { isPackaged: false, getPath: () => userData, getAppPath: () => process.cwd() } }

type Resolved = { url: string; shortCircuit?: boolean }
const { registerHooks } = Module as unknown as {
  registerHooks: (h: { resolve: (specifier: string, context: unknown, next: (s: string, c: unknown) => Resolved) => Resolved }) => void
}
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'electron' ? { url: 'data:text/javascript,export const app = globalThis.__electronMock.app; export const net = {}', shortCircuit: true } : next(specifier, context)
})
