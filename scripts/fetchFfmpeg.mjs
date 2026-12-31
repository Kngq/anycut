// Makes sure the ffmpeg that ships in the installers is legally redistributable.
//
// ffmpeg-static's macOS binaries are built with --enable-nonfree ("not legally redistributable"),
// so on macOS this replaces node_modules/ffmpeg-static/ffmpeg with Martin Riedl's static GPLv3
// build (https://ffmpeg.martin-riedl.de, no nonfree parts), pinned by URL and SHA-256. On Linux
// x64, ffmpeg-static's 7.0.2 has a `colorspace` filter that gets Rec. 601/2020 colours wrong, so it
// is replaced the same way with BtbN's static GPLv3 build of 9.1. On every platform it then checks
// `ffmpeg -L` and fails if the binary still reports nonfree parts, so a release can never ship one.
// Runs before packaging (`npm run dist`, the release workflow).
//
// Usage: node scripts/fetchFfmpeg.mjs [--arch arm64|x64]
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argArch = process.argv.includes('--arch') ? process.argv[process.argv.indexOf('--arch') + 1] : process.arch

/** ffmpeg 9.1, static, GPLv3 (--enable-gpl --enable-version3, no --enable-nonfree). */
const MAC_BUILDS = {
  arm64: {
    url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip',
    sha256: '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1'
  },
  x64: {
    url: 'https://ffmpeg.martin-riedl.de/download/macos/amd64/1795212433_9.1/ffmpeg.zip',
    sha256: '35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e'
  }
}

/**
 * ffmpeg 9.1, static, GPLv3, needs glibc 2.28 or newer. BtbN deletes daily builds after two weeks but
 * keeps the last build of each month for two years, so pin only month-end builds. This one is due to
 * go around the end of November 2028; if the download gives a 404, pin a newer month-end build.
 */
const LINUX_BUILDS = {
  x64: {
    url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-linux64-gpl-9.1.tar.xz',
    sha256: '1baa4ab43583a6c9882e7c7e61ed3bf16f8f09254c9a4265d616c30fe1fdf173'
  }
}

const ffmpegBin = path.join(root, 'node_modules', 'ffmpeg-static', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
if (!fs.existsSync(ffmpegBin)) {
  console.error(`[fetchFfmpeg] ${ffmpegBin} is missing; run npm install first`)
  process.exit(1)
}

const isMac = process.platform === 'darwin'
if (isMac || (process.platform === 'linux' && LINUX_BUILDS[argArch])) {
  const build = (isMac ? MAC_BUILDS : LINUX_BUILDS)[argArch]
  if (!build) {
    console.error(`[fetchFfmpeg] no macOS ffmpeg pinned for arch "${argArch}"`)
    process.exit(1)
  }
  const marker = path.join(root, 'node_modules', 'ffmpeg-static', `.anycut-gpl-${build.sha256.slice(0, 12)}`)
  if (!fs.existsSync(marker)) {
    const res = await fetch(build.url)
    if (!res.ok) {
      console.error(`[fetchFfmpeg] download failed: HTTP ${res.status} ${build.url}`)
      process.exit(1)
    }
    const archive = Buffer.from(await res.arrayBuffer())
    const sum = crypto.createHash('sha256').update(archive).digest('hex')
    if (sum !== build.sha256) {
      console.error(`[fetchFfmpeg] checksum mismatch for ${build.url}: got ${sum}, expected ${build.sha256}`)
      process.exit(1)
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-ffmpeg-'))
    const file = path.join(tmp, path.basename(build.url))
    fs.writeFileSync(file, archive)
    if (isMac) execFileSync('unzip', ['-oq', file, '-d', tmp])
    else execFileSync('tar', ['-xJf', file, '-C', tmp, '--strip-components=2', '--wildcards', '*/bin/ffmpeg'])
    fs.copyFileSync(path.join(tmp, 'ffmpeg'), ffmpegBin)
    fs.chmodSync(ffmpegBin, 0o755)
    fs.rmSync(tmp, { recursive: true, force: true })
    for (const f of fs.readdirSync(path.dirname(marker))) if (f.startsWith('.anycut-gpl-')) fs.rmSync(path.join(path.dirname(marker), f))
    fs.writeFileSync(marker, `${build.url}\n`)
    console.log(`[fetchFfmpeg] installed GPLv3 ffmpeg (${argArch}) from ${build.url}`)
  }
}

// ffprobe-static's "arm64" macOS ffprobe is really an Intel binary, so on Apple silicon it runs through
// Rosetta and macOS warns that anycut has a component that won't be supported. Replace it with the
// arm64 ffprobe from the same build as the ffmpeg above.
const MAC_ARM64_FFPROBE = {
  url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip',
  sha256: '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd'
}
if (isMac && argArch === 'arm64') {
  const probeBin = path.join(root, 'node_modules', 'ffprobe-static', 'bin', 'darwin', 'arm64', 'ffprobe')
  const archs = () => execFileSync('lipo', ['-archs', probeBin], { encoding: 'utf8' }).trim()
  if (archs() !== 'arm64') {
    const res = await fetch(MAC_ARM64_FFPROBE.url)
    if (!res.ok) {
      console.error(`[fetchFfmpeg] download failed: HTTP ${res.status} ${MAC_ARM64_FFPROBE.url}`)
      process.exit(1)
    }
    const archive = Buffer.from(await res.arrayBuffer())
    const sum = crypto.createHash('sha256').update(archive).digest('hex')
    if (sum !== MAC_ARM64_FFPROBE.sha256) {
      console.error(`[fetchFfmpeg] checksum mismatch for ${MAC_ARM64_FFPROBE.url}: got ${sum}, expected ${MAC_ARM64_FFPROBE.sha256}`)
      process.exit(1)
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-ffprobe-'))
    fs.writeFileSync(path.join(tmp, 'ffprobe.zip'), archive)
    execFileSync('unzip', ['-oq', path.join(tmp, 'ffprobe.zip'), '-d', tmp])
    // Swap in a new file rather than overwriting: macOS can kill a signed program rewritten in place.
    fs.copyFileSync(path.join(tmp, 'ffprobe'), `${probeBin}.new`)
    fs.chmodSync(`${probeBin}.new`, 0o755)
    fs.renameSync(`${probeBin}.new`, probeBin)
    fs.rmSync(tmp, { recursive: true, force: true })
    if (archs() !== 'arm64') {
      console.error('[fetchFfmpeg] the macOS arm64 ffprobe is still not an Apple silicon binary; refusing to package it')
      process.exit(1)
    }
    console.log(`[fetchFfmpeg] installed Apple silicon ffprobe from ${MAC_ARM64_FFPROBE.url}`)
  }
}

// Every platform: never package an ffmpeg that isn't redistributable. (An arm64 Mac can check an
// x64 build through Rosetta.)
const runner = process.platform === 'darwin' && argArch === 'x64' && process.arch === 'arm64' ? ['arch', ['-x86_64', ffmpegBin, '-hide_banner', '-L']] : [ffmpegBin, ['-hide_banner', '-L']]
const license = execFileSync(runner[0], runner[1], { encoding: 'utf8' })
if (/nonfree|not legally redistributable/i.test(license)) {
  console.error('[fetchFfmpeg] the bundled ffmpeg has nonfree parts and is not redistributable; refusing to package it')
  process.exit(1)
}
console.log(`[fetchFfmpeg] ffmpeg license OK: ${license.split('\n')[0].trim()}`)
