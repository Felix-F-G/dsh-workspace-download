/**
 * e2e suite for v0.9.0 client settings (SPEC.md §2.17 / §4.7):
 *
 * - `precheckEntries` / `precheckBytes` / `compression` are read by the host and
 *   carried to the browser through the boot marker (`__DSH_WORKSPACE_DOWNLOAD__`), the
 *   same mechanism as `filesTree`;
 * - the marker follows the configured values through HMR without a restart;
 * - invalid values fall back to the defaults and the fallback warnings reach the host
 *   log (`[workspace-download] …`, mirrored to console.warn).
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  QA,
  markerRaw,
  request,
  waitForFilesTreeMarker,
} from './lib/harness.mjs'

const skipReason = process.env.QA_BASE_URL
  ? false
  : 'e2e needs a running isolated instance: run ./scripts/qa-e2e.sh (sets QA_BASE_URL)'
const INSTANCE = Boolean(process.env.QA_BASE_URL)
const test = (name, fn) => nodeTest(name, skipReason ? { skip: skipReason } : {}, fn)

const PATCH_FILE = path.join(QA, 'home', 'profiles', 'web', 'cordis.patch.yml')
const DEFAULT_PATCH = '[]\n'
const BOOT_LOG = path.join(QA, 'dsh.log')
const PID_FILE = path.join(QA, 'dsh.pid')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function instancePid() {
  return readFileSync(PID_FILE, 'utf8').trim()
}

function writeConfig(configLines) {
  writeFileSync(PATCH_FILE, `- id: workspace-download\n  config:\n${configLines.map((line) => `    ${line}\n`).join('')}`)
}

function restorePatch() {
  writeFileSync(PATCH_FILE, DEFAULT_PATCH)
}

/** Assert the boot log still shows zero activation failures. */
function assertCleanBootLog(stage) {
  const log = readFileSync(BOOT_LOG, 'utf8')
  const activationFailures = (log.match(/did not activate/gu) ?? []).length
  assert.equal(activationFailures, 0, `${stage}: boot log must report zero "did not activate" lines; got ${activationFailures}\n${log.slice(-3000)}`)
  assert.doesNotMatch(log, /Failed to load plugins/u, `${stage}: boot log must not report "Failed to load plugins"`)
  return log
}

// A failure in the middle of a config switch must not leave the isolated profile on a
// non-default config: restore `[]` on exit.
if (INSTANCE) {
  process.on('exit', () => {
    try {
      if (readFileSync(PATCH_FILE, 'utf8') !== DEFAULT_PATCH) writeFileSync(PATCH_FILE, DEFAULT_PATCH)
    } catch {
      // best effort only; qa-e2e.sh also restores the patch in its trap
    }
  })
}

/** Wait until the page marker equals `expected` (HMR reload), with a budget. */
async function waitForMarker(expected, { timeoutMs = 20000 } = {}) {
  const started = Date.now()
  let last = ''
  for (;;) {
    const page = await request('/')
    const match = /globalThis\["__DSH_WORKSPACE_DOWNLOAD__"\]\s*=\s*(\{[^<]*?\})/u.exec(page.text())
    last = match !== null ? match[1] : ''
    if (last === expected) return { raw: last, waitedMs: Date.now() - started }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`boot marker never became ${expected} within ${timeoutMs}ms; last=${last}`)
    }
    await sleep(200)
  }
}

test('[46] precheck thresholds and default compression reach the boot marker through config', async () => {
  const pidBefore = instancePid()
  const safe = await waitForFilesTreeMarker('safe', { timeoutMs: 15000 })
  assert.equal(safe.raw, markerRaw('safe'), `default patch must inject the default settings; got ${safe.raw}`)

  // Configure all three client settings: the marker carries them (HMR, no restart).
  writeConfig(['precheckEntries: 100', 'precheckBytes: 2048', 'compression: store'])
  const configured = await waitForMarker(markerRaw('safe', { precheckEntries: 100, precheckBytes: 2048, compression: 'store' }))
  assert.equal(configured.raw, markerRaw('safe', { precheckEntries: 100, precheckBytes: 2048, compression: 'store' }))
  assert.equal(instancePid(), pidBefore, 'the settings must reload through HMR without a restart')
  assertCleanBootLog('configured precheck/compression')

  // Invalid values fall back to the defaults and the warnings reach the host log.
  writeConfig(['precheckEntries: 0', 'precheckBytes: -1', "compression: 'gzip'"])
  const fallback = await waitForMarker(markerRaw('safe'))
  assert.equal(fallback.raw, markerRaw('safe'), 'invalid settings must fall back to the defaults')
  const log = assertCleanBootLog('invalid precheck/compression fallback')
  assert.match(log, /\[workspace-download\] the precheckEntries config value must be a positive integer; using 5000/u, 'the precheckEntries warning must reach the host log')
  assert.match(log, /\[workspace-download\] the precheckBytes config value must be a positive integer; using 1073741824/u, 'the precheckBytes warning must reach the host log')
  assert.match(log, /\[workspace-download\] the compression config value is not one of deflate\|store; using deflate/u, 'the compression warning must reach the host log')

  restorePatch()
  assert.equal(readFileSync(PATCH_FILE, 'utf8'), DEFAULT_PATCH, 'the patch file must be restored to []')
  const restored = await waitForMarker(markerRaw('safe'))
  assert.equal(restored.raw, markerRaw('safe'), 'restoring [] must bring the defaults back')
  assert.equal(instancePid(), pidBefore, 'restoring the patch must not restart the instance')
  console.log('[evidence] precheckEntries/precheckBytes/compression: marker carries configured 100/2048/store; invalid values fall back to 5000/1073741824/deflate with log warnings; [] restored')
})
