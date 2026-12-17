/**
 * e2e case [12]: the `filesTree` boot marker under both profile configurations.
 *
 * `filesTree` used to be a no-op: the client boot graph carries no config and
 * `apply(ctx, config)` receives `undefined` in the browser half. The host now injects
 * `globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree, precheckEntries, precheckBytes, compression }` through
 * `webserver/index-inject`; the client publishes the runtime-only
 * `globalThis.__DSH_WORKSPACE_DOWNLOAD_STATE__ = { filesTree, takeover }`.
 *
 * This suite owns the isolated profile's `cordis.patch.yml` for the duration of the
 * marker switch: it writes the takeover patch, waits for the page to pick it up,
 * asserts both configurations, and always restores `[]` (a `try/finally` plus the
 * `qa-e2e.sh` trap). The takeover switch is a *live* patch edit: the instance is
 * never restarted, which is exactly the question the report must answer.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  QA,
  ROOT,
  downloadUrl,
  markerRaw,
  fileSha256,
  parseFilesTreeMarker,
  pluginBundle,
  request,
  sha256,
  bootGraph,
  waitForFilesTreeMarker,
} from './lib/harness.mjs'

const skipReason = process.env.QA_BASE_URL
  ? false
  : 'e2e needs a running isolated instance: run ./scripts/qa-e2e.sh (sets QA_BASE_URL)'
const test = (name, fn) => nodeTest(name, skipReason ? { skip: skipReason } : {}, fn)

const PATCH_FILE = path.join(QA, 'home', 'profiles', 'web', 'cordis.patch.yml')
const DEFAULT_PATCH = '[]\n'
const TAKEOVER_PATCH = '- id: workspace-download\n  config:\n    filesTree: takeover\n'
const SAFE_PATCH = '- id: workspace-download\n  config:\n    filesTree: safe\n'
const BOOT_LOG = path.join(QA, 'dsh.log')
const PID_FILE = path.join(QA, 'dsh.pid')
const STATE_MARKER = '__DSH_WORKSPACE_DOWNLOAD_STATE__'

const fx = process.env.QA_BASE_URL ? fixturesSafe() : null

/** Fixture manifest; only read when an instance is configured. */
function fixturesSafe() {
  return JSON.parse(readFileSync(path.join(QA, 'fixtures.json'), 'utf8'))
}

/** Read the isolated instance's PID (used to prove no restart happened). */
function instancePid() {
  return readFileSync(PID_FILE, 'utf8').trim()
}

/** Restore the profile patch to the shipped default `[]`. */
function restorePatch() {
  writeFileSync(PATCH_FILE, DEFAULT_PATCH)
}

/** Assert the boot log has no activation failures and no load-plugins failure. */
function assertCleanBootLog(stage) {
  const log = readFileSync(BOOT_LOG, 'utf8')
  const activationFailures = (log.match(/did not activate/gu) ?? []).length
  assert.equal(activationFailures, 0, `${stage}: boot log must report zero "did not activate" lines; got ${activationFailures}\n${log.slice(-3000)}`)
  assert.doesNotMatch(log, /Failed to load plugins/u, `${stage}: boot log must not report "Failed to load plugins"\n${log.slice(-3000)}`)
  return log
}

// A failure in the middle of the switch must not leave the takeover patch behind:
// the next run (and the safe assertions above) expect the shipped default. Only arm
// this when the suite actually runs against an instance, so a plain
// `node --test 'test/**'` (which skips every e2e case) never touches the profile.
if (process.env.QA_BASE_URL) {
  process.on('exit', () => {
    try {
      if (readFileSync(PATCH_FILE, 'utf8') !== DEFAULT_PATCH) writeFileSync(PATCH_FILE, DEFAULT_PATCH)
    } catch {
      // best effort only; qa-e2e.sh also restores the patch in its trap
    }
  })
}

test('[12] default config: the page carries the safe boot marker and a clean boot log', async () => {
  // The suite starts from the shipped default: a leftover takeover patch from an
  // interrupted run would silently invert every expectation below.
  writeFileSync(PATCH_FILE, DEFAULT_PATCH)
  const marker = await waitForFilesTreeMarker('safe', { timeoutMs: 10000 })
  assert.equal(marker.filesTree, 'safe', `default patch must yield filesTree=safe; got ${marker.raw}`)
  assert.equal(marker.raw, markerRaw('safe'), `the injected global must be exactly ${markerRaw('safe')}; got ${marker.raw}`)

  // `__DSH_WORKSPACE_DOWNLOAD_STATE__` is a runtime global published by the client
  // bundle: it is NOT in the HTML (only the host boot marker is), so the page check
  // above can only pin the boot marker. The bundle text proves the client half that
  // publishes the state is the one being served.
  const html = (await request('/')).text()
  assert.ok(!html.includes(STATE_MARKER), 'the state marker is a runtime global and must not be rendered into the HTML')
  const boot = await bootGraph()
  const { status, text } = await pluginBundle(boot)
  assert.equal(status, 200, `client bundle must be served; got ${status}`)
  assert.ok(text.includes(STATE_MARKER), 'the served bundle must publish __DSH_WORKSPACE_DOWNLOAD_STATE__')
  assert.ok(text.includes('__DSH_WORKSPACE_DOWNLOAD__'), 'the served bundle must read the host boot marker')
  assertCleanBootLog('safe config')

  console.log(`[evidence] filesTree=safe: HTML marker ${marker.raw} (waited ${marker.waitedMs}ms), bundle ${text.length} bytes with STATE marker, boot log clean`)
})

test('[13] takeover config via live patch edit: marker flips without an instance restart', async () => {
  const pidBefore = instancePid()
  // Record what the page says *before* the edit: the probe below only proves the
  // marker changed without a restart if the starting point was the safe value.
  const before = parseFilesTreeMarker((await request('/')).text())
  assert.equal(before.filesTree, 'safe', `precondition: page must start in safe mode; got ${before.raw}`)

  writeFileSync(PATCH_FILE, TAKEOVER_PATCH)
  const marker = await waitForFilesTreeMarker('takeover', { timeoutMs: 15000 })
  assert.equal(marker.filesTree, 'takeover', `takeover patch must yield filesTree=takeover; got ${marker.raw}`)
  assert.equal(marker.raw, markerRaw('takeover'), `the injected global must be exactly ${markerRaw('takeover')}; got ${marker.raw}`)

  // No restart happened: the same process that served `safe` now serves `takeover`.
  // That is the HMR path from the configuration doc; the report records the timing.
  assert.equal(instancePid(), pidBefore, 'the marker must flip through a live patch edit without restarting the instance')
  assert.ok(marker.waitedMs <= 15000, `marker flip took ${marker.waitedMs}ms`)
  assertCleanBootLog('takeover config (HMR reload)')

  // The bundle is unchanged by the config (the mode travels through the HTML global).
  const boot = await bootGraph()
  const { status, text } = await pluginBundle(boot)
  assert.equal(status, 200, `client bundle must stay served under takeover; got ${status}`)
  assert.ok(text.includes(STATE_MARKER), 'the served bundle must publish __DSH_WORKSPACE_DOWNLOAD_STATE__')

  // The switch is client-only: the host route keeps working under takeover.
  const params = { sessionId: fx.main.sessionId, path: fx.files.hello }
  const download = await request(downloadUrl(params))
  assert.equal(download.status, 200, `host download route must stay 200 under takeover; got ${download.status}\nrepro: curl -i -b ${process.env.QA_COOKIE_JAR} '${process.env.QA_BASE_URL}${downloadUrl(params)}'`)
  assert.equal(sha256(download.bytes), fileSha256(path.join(fx.workspace.main, fx.files.hello)), 'bytes must be unchanged under takeover')
  const anonymous = await request(downloadUrl(params), { cookies: false })
  assert.equal(anonymous.status, 401, 'anonymous access must stay 401 under takeover')
  const outside = { sessionId: fx.main.sessionId, path: fx.files.outsideDir, kind: 'zip' }
  const fence = await request(downloadUrl(outside))
  assert.equal(fence.status, 403, `workspace fence must stay 403 under takeover; got ${fence.status}`)

  console.log(`[evidence] filesTree=takeover: HTML marker ${marker.raw} after ${marker.waitedMs}ms live HMR edit (pid ${pidBefore} unchanged, no restart), bundle still served with STATE marker, host route/fence/auth unchanged`)
})

test('[14] restoring the default patch brings the page back to the safe marker', async () => {
  // Explicit `safe` config first: proves the value is honoured, not only the default.
  writeFileSync(PATCH_FILE, SAFE_PATCH)
  const safe = await waitForFilesTreeMarker('safe', { timeoutMs: 15000 })
  assert.equal(safe.raw, markerRaw('safe'), `explicit safe config must inject ${markerRaw('safe')}; got ${safe.raw}`)
  assertCleanBootLog('explicit safe config (HMR reload)')

  // And the shipped default `[]` (no config row) yields the same safe marker.
  restorePatch()
  const restored = await waitForFilesTreeMarker('safe', { timeoutMs: 15000 })
  assert.equal(restored.raw, markerRaw('safe'), `default [] patch must inject ${markerRaw('safe')}; got ${restored.raw}`)
  assert.equal(readFileSync(PATCH_FILE, 'utf8'), DEFAULT_PATCH, 'the isolated profile patch must be left as the shipped default []')
  assertCleanBootLog('restored default config')

  console.log(`[evidence] patch restored: explicit safe -> ${safe.raw} (${safe.waitedMs}ms), default [] -> ${restored.raw} (${restored.waitedMs}ms), boot log clean`)
})
