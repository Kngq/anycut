// Builds the native helpers (macOS only) with Apple's Vision framework:
//   native/matte → native-bin/anycut-matte  (background removal)
//   native/track → native-bin/anycut-track  (text motion tracking)
//   native/subject → native-bin/anycut-subject  (click a subject to cut it out)
// A no-op on other platforms, or for a helper whose binary is newer than its source. Runs as
// part of `npm run build` / `npm run dev`; electron-builder ships native-bin/ on mac.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (process.platform !== 'darwin') process.exit(0)

const mtime = (p) => (fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0)
const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
for (const name of ['matte', 'track', 'subject']) {
  const src = path.join(root, `native/${name}/main.swift`)
  const out = path.join(root, `native-bin/anycut-${name}`)
  if (mtime(out) > mtime(src)) continue
  fs.mkdirSync(path.dirname(out), { recursive: true })
  try {
    execFileSync('xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macos12.0`, src, '-o', out], { stdio: 'inherit' })
    console.log(`built ${path.relative(root, out)} (${arch})`)
  } catch (err) {
    // A release must not go out without one.
    if (process.env.CI) throw err
    // The app falls back without them (ONNX matting, the built-in template tracker); don't fail the build.
    console.warn(`[buildNative] could not build anycut-${name} (Xcode command line tools missing?):`, err.message)
  }
}
