/**
 * e2e case [9]: the plugin survives a full instance restart.
 *
 * `scripts/qa-e2e.sh` runs this file after the download suite because it stops
 * and starts the isolated instance, which would race the other cases. The
 * restart also proves the composition (`cordis.patch.yml` + profile bundles)
 * still loads the plugin from a cold boot, not just from the first boot.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  BASE_URL,
  QA,
  ROOT,
  downloadUrl,
  exchangeLaunchToken,
  fileSha256,
  fixtures,
  parseBootGraph,
  pluginBundle,
  qaBoot,
  request,
  sha256,
} from './lib/harness.mjs'

// `node --test 'test/**'` pulls this file in without a running instance: skip.
const skipReason = process.env.QA_BASE_URL
  ? false
  : 'e2e needs a running isolated instance: run ./scripts/qa-e2e.sh (sets QA_BASE_URL)'

const fx = process.env.QA_BASE_URL
  ? fixtures()
  : { root: ROOT, workspace: {}, main: {}, limits: {}, files: {}, symlinksInTree: 0, limitsFixture: {} }
const test = (name, fn) => nodeTest(name, skipReason ? { skip: skipReason } : {}, fn)

const MAIN = fx.main.sessionId
const FILES = fx.files

/** Restart the isolated instance and re-establish the auth cookie. */
async function restartInstance() {
  qaBoot('stop')
  const started = qaBoot('start')
  // The token exchange retries connection-level failures; qa-boot's own probe
  // already waits for a real 303, so this is only a belt-and-braces retry.
  const token = await exchangeLaunchToken()
  return { started, token }
}

test('[11] after a restart the plugin is still composed and the route still serves files', async () => {
  await restartInstance()

  // Boot graph: the plugin entry is rebuilt from the profile's bundle patch.
  const page = await request('/')
  assert.equal(page.status, 200, `GET / after restart must be 200; got ${page.status}`)
  const boot = parseBootGraph(page.text())
  const { entry, status, text } = await pluginBundle(boot)
  assert.match(entry.url, /^plugins\/\?\?dsh-workspace-transfer\/client\.js&rev=[0-9a-f]+$/u, `plugin entry missing after restart: ${JSON.stringify(entry)}`)
  assert.equal(status, 200, `client bundle after restart must be 200; got ${status}`)
  assert.ok(text.includes('workspaceDownload'), 'client bundle must keep the download tab after restart')

  // The route must still be registered and stream exact bytes.
  const params = { sessionId: MAIN, path: FILES.hello }
  const download = await request(downloadUrl(params))
  assert.equal(download.status, 200, `download after restart must be 200; got ${download.status} body=${download.text().slice(0, 300)}\nrepro: curl -i '${BASE_URL}${downloadUrl(params)}'`)
  assert.equal(sha256(download.bytes), fileSha256(path.join(fx.workspace.main, FILES.hello)), 'bytes must survive the restart unchanged')

  // Anonymous access stays closed after the restart.
  const anonymous = await request(downloadUrl(params), { cookies: false })
  assert.equal(anonymous.status, 401, `anonymous download after restart must be 401; got ${anonymous.status}`)
})

test('[11b] the boot log reports zero activation failures after a restart', () => {
  const log = readFileSync(path.join(QA, 'dsh.log'), 'utf8')
  const activationFailures = (log.match(/did not activate/gu) ?? []).length
  assert.equal(activationFailures, 0, `post-restart boot log must report zero "did not activate" lines; got ${activationFailures}\n${log.slice(-3000)}`)
  assert.doesNotMatch(log, /Failed to load plugins/u, `post-restart boot log must not report "Failed to load plugins"\n${log.slice(-3000)}`)
  assert.doesNotMatch(log, /workspace-download[^\n]*(?:Error|error|did not activate)/u, `boot log must not report a workspace-download activation failure:\n${log.slice(-3000)}`)
  console.log(`[evidence] post-restart boot log: did-not-activate=0, failed-to-load-plugins=0, lines=${log.split('\n').length}`)
})

test('[11c] the composed profile still contains the plugin row after a restart', async () => {
  const dump = await import('node:child_process').then(({ execFileSync }) => {
    try {
      return execFileSync('dsh', ['--profile', 'web', '--dump-config'], {
        cwd: ROOT,
        env: { ...process.env, DSH_HOME: path.join(QA, 'home') },
        encoding: 'utf8',
        timeout: 120000,
      })
    } catch (error) {
      return String(error.stdout ?? '') + String(error.stderr ?? '')
    }
  })
  assert.match(dump, /workspace-download/u, 'dsh --dump-config must still compose the workspace-download row')
  assert.doesNotMatch(dump, /workspace-download.*(warn|error)/iu, 'composition must not warn about the plugin row')
})
