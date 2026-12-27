/**
 * Runs every export test (scripts/testExport*.ts and testStabilize.ts) through the real ffmpeg and
 * exits 1 if any of them fails. The release workflow runs this before packaging, so a failing
 * export stops the release.
 *
 *   npm run test:export                     all of them
 *   npm run test:export -- Speed Tracks     only scripts whose name contains one of these words
 *   npm run test:export -- --jobs 1         one at a time (default 2)
 *
 * New scripts named testExport*.ts are picked up on their own. FFMPEG_BIN=/path/to/ffmpeg tests
 * another ffmpeg than the bundled one.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const TIMEOUT_MS = 10 * 60 * 1000
const here = path.dirname(fileURLToPath(import.meta.url))
const tsx = createRequire(import.meta.url).resolve('tsx/cli')

const words = process.argv.slice(2)
let jobs = 2
const jobsAt = words.indexOf('--jobs')
if (jobsAt >= 0) jobs = Number(words.splice(jobsAt, 2)[1])
if (!Number.isInteger(jobs) || jobs < 1) {
  console.error('--jobs needs a whole number of 1 or more')
  process.exit(1)
}

const scripts = fs
  .readdirSync(here)
  .filter((f) => /^test(Export.*|Stabilize)\.ts$/.test(f))
  .filter((f) => words.length === 0 || words.some((w) => f.toLowerCase().includes(w.toLowerCase())))
  .sort()
if (scripts.length === 0) {
  console.error(`No export test matches: ${words.join(' ')}`)
  process.exit(1)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'anycut-export-tests-'))

function runScript(file) {
  const name = path.basename(file, '.ts')
  const dir = path.join(work, name)
  fs.mkdirSync(dir)
  const started = Date.now()
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [tsx, path.join(here, file)], {
      cwd: path.resolve(here, '..'),
      env: { ...process.env, ANYCUT_TEST_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    let timedOut = false
    proc.stdout.on('data', (c) => (output += c))
    proc.stderr.on('data', (c) => (output += c))
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGKILL')
    }, TIMEOUT_MS)
    proc.on('error', (err) => (output += `\n${err.message}`))
    proc.on('close', (code) => {
      clearTimeout(timer)
      const ok = code === 0
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${((Date.now() - started) / 1000).toFixed(1)} s)`)
      if (!ok) {
        if (timedOut) output += `\nstopped after ${TIMEOUT_MS / 60000} minutes`
        console.log(output.trimEnd().split('\n').slice(-60).map((l) => `      ${l}`).join('\n'))
      }
      resolve({ name, ok })
    })
  })
}

const results = []
const queue = [...scripts]
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length > 0) results.push(await runScript(queue.shift()))
  })
)
fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })

const failed = results.filter((r) => !r.ok).map((r) => r.name).sort()
console.log(failed.length ? `\n${failed.length} of ${results.length} export tests failed: ${failed.join(', ')}` : `\nAll ${results.length} export tests passed`)
process.exit(failed.length ? 1 : 0)
