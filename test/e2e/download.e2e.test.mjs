/**
 * e2e suite against the isolated QA instance (`DSH_HOME=.qa/home`, port 46050).
 *
 * Coverage maps to task-3: anonymous 401, cross-site 403, single-file bytes +
 * Chinese filename, directory ZIP (`unzip -t`, entry set, UTF-8 names, symlink skip),
 * workspace fence, size/entry limits, invalid parameters, unknown session, HEAD,
 * and the page boot graph.
 *
 * Each case prints `[case] ...` and names the exact curl command in its failure
 * message, so a red run is directly reproducible.
 */
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  ARTIFACTS,
  BASE_URL,
  COOKIE_JAR,
  QA,
  ROOT,
  LIMITS,
  downloadUrl,
  extractZip,
  fileSha256,
  fixtures,
  listZipEntries,
  parseDisposition,
  pluginBundle,
  request,
  run,
  sha256,
  bootGraph,
} from './lib/harness.mjs'

// `node --test 'test/**'` pulls this file in without a running instance. Skip the
// whole suite there instead of failing: the suite needs `scripts/qa-e2e.sh` (or a
// manual `qa-boot.sh start`) to provide the instance and the cookie jar.
const INSTANCE_ENV = 'QA_BASE_URL'
const skipReason = process.env[INSTANCE_ENV]
  ? false
  : 'e2e needs a running isolated instance: run ./scripts/qa-e2e.sh (sets QA_BASE_URL)'

const INSTANCE = Boolean(process.env[INSTANCE_ENV])
const fx = INSTANCE ? fixtures() : { root: ROOT, workspace: {}, main: {}, limits: {}, files: {}, symlinksInTree: 0, symlinksInWorkspace: 0, limitsFixture: {} }
const MAIN = fx.main.sessionId
const LIMITS_SESSION = fx.limits.sessionId
/** Session whose cwd is the repository itself (the real GUI workspace root). */
const ROOT_SESSION = fx.rootSession?.sessionId
const WORKSPACE = fx.workspace.main
const LIMITS_WORKSPACE = fx.workspace.limits
const FILES = fx.files

// Every case is skipped (not failed) when no instance is configured.
const test = (name, fn) => nodeTest(name, skipReason ? { skip: skipReason } : {}, fn)
const testWithOptions = (name, options, fn) =>
  nodeTest(name, skipReason ? { skip: skipReason } : options, fn)

if (INSTANCE) mkdirSync(ARTIFACTS, { recursive: true })

/** A curl command that reproduces one case by hand. */
function repro(params, { cookies = true, method = 'GET', headers = {} } = {}) {
  const flags = cookies ? `-b ${COOKIE_JAR}` : ''
  const extra = Object.entries(headers)
    .map(([name, value]) => `-H '${name}: ${value}'`)
    .join(' ')
  return `curl -i ${method === 'HEAD' ? '-I ' : ''}${flags} ${extra} '${BASE_URL}${downloadUrl(params)}'`.replace(/\s+/gu, ' ')
}

/** Parse an error body as SPEC §2.6 requires. */
function errorBody(response) {
  const text = response.text()
  assert.match(response.header('content-type') ?? '', /application\/json/u, `error response must be JSON, got: ${text.slice(0, 200)}`)
  const body = JSON.parse(text)
  assert.equal(typeof body.error, 'string', `error body has no "error" code: ${text}`)
  assert.equal(typeof body.message, 'string', `error body has no "message": ${text}`)
  assert.doesNotMatch(text, /\n\s+at\s/u, `error body leaks a stack trace: ${text}`)
  return body
}

/** Assert one error response has the expected status and error code. */
function assertError(response, status, code, params) {
  assert.equal(response.status, status, `expected HTTP ${status} (${code}); got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  return errorBody(response)
}

/** Compute the exact entry set a ZIP of `root` must carry (symlinks skipped). */
function expectedEntries(root) {
  const entries = new Set()
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel.length === 0 ? entry.name : `${rel}/${entry.name}`
      const absolute = path.join(dir, entry.name)
      const info = lstatSync(absolute)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        entries.add(`${relPath}/`)
        walk(absolute, relPath)
      } else if (info.isFile()) {
        entries.add(relPath)
      }
    }
  }
  walk(root, '')
  return entries
}

/**
 * Assert SPEC §3 ordering: within one parent directory entries are directories
 * first, then files, each group ascending by name.
 */
function assertEntryOrder(entries) {
  const layers = new Map()
  for (const entry of entries) {
    const isDirectory = entry.endsWith('/')
    const trimmed = isDirectory ? entry.slice(0, -1) : entry
    const slash = trimmed.lastIndexOf('/')
    const parent = slash < 0 ? '' : trimmed.slice(0, slash)
    const name = slash < 0 ? trimmed : trimmed.slice(slash + 1)
    if (!layers.has(parent)) layers.set(parent, [])
    layers.get(parent).push({ name, isDirectory })
  }
  for (const [parent, items] of layers) {
    const directories = items.filter((item) => item.isDirectory)
    const files = items.filter((item) => !item.isDirectory)
    assert.deepEqual(
      items.slice(0, directories.length).map((item) => item.isDirectory),
      directories.map(() => true),
      `layer "${parent}" must list directories before files: ${JSON.stringify(items)}\nrepro: re-run this suite`,
    )
    for (const group of [directories, files]) {
      const names = group.map((item) => item.name)
      assert.deepEqual(
        names,
        [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
        `layer "${parent}" must be name-sorted: ${JSON.stringify(names)}`,
      )
    }
  }
}

/** Download a URL into `.qa/e2e-artifacts` and return the path. */
function saveArtifact(name, bytes) {
  const target = path.join(ARTIFACTS, name)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, bytes)
  return target
}

// --- [1] authentication ------------------------------------------------------

test('[1] anonymous GET and HEAD of the download route answer 401', async () => {
  const params = { sessionId: MAIN, path: FILES.hello }
  for (const method of ['GET', 'HEAD']) {
    const response = await request(downloadUrl(params), { method, cookies: false })
    assert.equal(response.status, 401, `anonymous ${method} must be 401; got ${response.status}\nrepro: ${repro(params, { method, cookies: false })}`)
  }
})

test('[1b] a cookie with a cross-site Origin or foreign Host is rejected with 403', async () => {
  const params = { sessionId: MAIN, path: FILES.hello }
  const crossSite = await request(downloadUrl(params), { headers: { Origin: 'https://evil.example' } })
  assert.equal(crossSite.status, 403, `cross-site Origin must be 403; got ${crossSite.status}\nrepro: ${repro(params, { headers: { Origin: 'https://evil.example' } })}`)
  const foreignHost = await request(downloadUrl(params), { headers: { Host: 'evil.example' } })
  assert.equal(foreignHost.status, 403, `foreign Host must be 403; got ${foreignHost.status}\nrepro: ${repro(params, { headers: { Host: 'evil.example' } })}`)
})

// --- [2] single-file download -------------------------------------------------

test('[2] GET a file streams the exact bytes with download headers', async () => {
  const params = { sessionId: MAIN, path: FILES.hello }
  const response = await request(downloadUrl(params))
  assert.equal(response.status, 200, `expected 200; got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  const expected = readFileSync(path.join(WORKSPACE, FILES.hello))
  assert.equal(sha256(response.bytes), sha256(expected), 'downloaded bytes must hash-equal the source file')
  assert.equal(response.header('content-type'), 'application/octet-stream', 'content-type must be application/octet-stream')
  assert.equal(response.header('content-length'), String(expected.length), 'content-length must equal stat.bytes')
  assert.equal(response.header('cache-control'), 'no-store')
  assert.equal(response.header('x-content-type-options'), 'nosniff')
  const disposition = parseDisposition(response.header('content-disposition'))
  assert.equal(disposition.extended, 'hello.txt', `filename* must be hello.txt; got ${response.header('content-disposition')}`)
  assert.equal(disposition.fallback, 'hello.txt')
})

test('[2b] an absolute path and a Chinese file name download with RFC 5987 headers', async () => {
  const absolute = path.join(WORKSPACE, FILES.chinese)
  const params = { sessionId: MAIN, path: absolute }
  const response = await request(downloadUrl(params))
  assert.equal(response.status, 200, `expected 200; got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  const expected = readFileSync(absolute)
  assert.equal(sha256(response.bytes), sha256(expected), 'downloaded bytes must hash-equal the source file')
  const raw = response.header('content-disposition') ?? ''
  const disposition = parseDisposition(raw)
  assert.equal(disposition.extended, FILES.chineseBaseName, `filename* must decode to the Chinese basename; got ${raw}`)
  assert.ok(disposition.fallback !== undefined && /^[\x20-\x7e]*$/u.test(disposition.fallback), `filename fallback must be ASCII; got ${raw}`)
  assert.ok(!raw.includes('\n') && !raw.includes('\r'), 'content-disposition must not carry CR/LF')
  assert.equal(response.header('x-content-type-options'), 'nosniff')
  assert.equal(response.header('cache-control'), 'no-store')
})

test('[2c] a nested file downloads with its exact bytes', async () => {
  const params = { sessionId: MAIN, path: FILES.nested }
  const response = await request(downloadUrl(params))
  assert.equal(response.status, 200, `expected 200; got ${response.status}\nrepro: ${repro(params)}`)
  assert.equal(sha256(response.bytes), fileSha256(path.join(WORKSPACE, FILES.nested)))
})

// --- [3] directory ZIP -------------------------------------------------------

test('[3] ZIP of the whole workspace passes unzip -t with the exact entry set', async () => {
  // The file-tree header entry passes an absolute path, so the archive name is the
  // workspace basename; the relative form is asserted for its entry set below.
  const params = { sessionId: MAIN, path: WORKSPACE }
  const response = await request(downloadUrl(params))
  assert.equal(response.status, 200, `expected 200; got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  assert.equal(response.header('content-type'), 'application/zip')
  assert.equal(response.header('cache-control'), 'no-store')
  assert.equal(response.header('x-content-type-options'), 'nosniff')
  const disposition = parseDisposition(response.header('content-disposition'))
  assert.equal(disposition.extended, `${path.basename(WORKSPACE)}.zip`, `filename* must be <workspace>.zip; got ${response.header('content-disposition')}`)

  const zipPath = saveArtifact('workspace.zip', response.bytes)
  const unzipTest = run('unzip', ['-t', zipPath])
  assert.equal(unzipTest.status, 0, `unzip -t failed:\n${unzipTest.stdout.toString('utf8')}\nrepro: unzip -t ${zipPath}`)

  const entries = listZipEntries(zipPath)
  const expected = expectedEntries(WORKSPACE)
  assert.deepEqual(new Set(entries), expected, `entry set mismatch\nactual=${JSON.stringify(entries)}\nexpected=${JSON.stringify([...expected])}\nrepro: unzip -Z1 ${zipPath}`)
  assertEntryOrder(entries)
  assert.equal(response.header('x-workspace-download-skipped-symlinks'), String(fx.symlinksInWorkspace ?? fx.symlinksInTree), 'symlink skip count header must report every skipped link in the workspace (tree + v5)')
  console.log(`[evidence] zip whole workspace: unzip -t ok, entries=${entries.length}, skipped-symlinks=${response.header('x-workspace-download-skipped-symlinks')}, filename*=UTF-8''${parseDisposition(response.header('content-disposition')).extended}`)

  const extractDir = path.join(ARTIFACTS, 'workspace-extract')
  rmSync(extractDir, { recursive: true, force: true })
  mkdirSync(extractDir, { recursive: true })
  const extracted = extractZip(zipPath, extractDir)
  assert.deepEqual(new Set(extracted), new Set([...expected].map((entry) => entry.replace(/\/$/u, ''))), 'extracted paths must match the entry set')
  assert.equal(readFileSync(path.join(extractDir, 'tree', FILES.chineseBaseName), 'utf8'), '中文内容\n', 'Chinese file name must extract with its content')

  // Relative workspace root ('.') must resolve to the same tree.
  const relative = await request(downloadUrl({ sessionId: MAIN, path: '.' }))
  assert.equal(relative.status, 200, `relative workspace root must be 200; got ${relative.status}\nrepro: ${repro({ sessionId: MAIN, path: '.' })}`)
  const relativeZip = saveArtifact('workspace-relative.zip', relative.bytes)
  assert.deepEqual(new Set(listZipEntries(relativeZip)), expected, 'relative workspace root must archive the same tree')
})

testWithOptions('[3d] the whole workspace root ZIP is 200 with a verified archive (the real GUI case)', {
  skip: ROOT_SESSION ? false : 'fixture manifest has no root session: rebuild with scripts/qa-fixtures.mjs',
}, async () => {
  // The real file-tree header entry downloads the *workspace root* (the repository),
  // which is where a fixture-heavy repo used to push the request into 413. This case
  // pins the acceptance criterion: 200, unzip -t clean, names UTF-8, no path escapes.
  const params = { sessionId: ROOT_SESSION, path: fx.workspace.root, kind: 'zip' }
  // The repository is a few thousand entries; on a cold cache the pre-scan plus the
  // streamed archive can take tens of seconds on this sandboxed filesystem.
  const response = await request(downloadUrl(params), { timeoutSeconds: 180 })
  assert.equal(response.status, 200, `the whole workspace ZIP must be 200, not ${response.status}: ${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  assert.equal(response.header('content-type'), 'application/zip')
  const disposition = parseDisposition(response.header('content-disposition'))
  assert.equal(disposition.extended, `${path.basename(fx.workspace.root)}.zip`, `filename* must be <repo>.zip; got ${response.header('content-disposition')}`)

  const zipPath = saveArtifact('workspace-root.zip', response.bytes)
  const unzipTest = run('unzip', ['-t', zipPath])
  assert.equal(unzipTest.status, 0, `unzip -t failed:\n${unzipTest.stdout.toString('utf8')}\nrepro: unzip -t ${zipPath}`)
  const entries = listZipEntries(zipPath)
  assert.ok(entries.length > 0, 'the workspace archive must not be empty')
  for (const required of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'client/client.js']) {
    assert.ok(entries.includes(required), `the workspace archive must contain ${required}; got ${entries.length} entries`)
  }
  for (const entry of entries) {
    assert.ok(!entry.startsWith('/') && !entry.split('/').includes('..'), `entry must stay archive-relative: ${entry}`)
    // Regression guard for the bug this case exists for: QA fixtures must never live
    // under the repository again, or the real workspace download would hit the caps.
    assert.doesNotMatch(entry, /(^|\/)workspace-limits\//u, `QA limit fixtures must not be inside the workspace archive: ${entry}`)
  }
  const skipped = Number(response.header('x-workspace-download-skipped-symlinks') ?? '0')
  assert.ok(Number.isInteger(skipped) && skipped >= 0, `skipped-symlinks header must be a count; got ${response.header('x-workspace-download-skipped-symlinks')}`)
  console.log(`[evidence] whole workspace root ZIP: 200, entries=${entries.length}, bytes=${response.bytes.length}, skipped-symlinks=${skipped}, filename*=UTF-8''${disposition.extended}`)
})

test('[3b] ZIP of a subdirectory uses subdirectory-relative names and keeps the empty dir', async () => {
  const params = { sessionId: MAIN, path: FILES.zipTarget }
  const response = await request(downloadUrl(params))
  assert.equal(response.status, 200, `expected 200; got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  const zipPath = saveArtifact('tree.zip', response.bytes)
  const unzipTest = run('unzip', ['-t', zipPath])
  assert.equal(unzipTest.status, 0, `unzip -t failed:\n${unzipTest.stdout.toString('utf8')}`)

  const entries = listZipEntries(zipPath)
  const expected = expectedEntries(path.join(WORKSPACE, FILES.zipTarget))
  assert.deepEqual(new Set(entries), expected, `entry set mismatch\nactual=${JSON.stringify(entries)}\nexpected=${JSON.stringify([...expected])}`)
  assertEntryOrder(entries)
  assert.ok(entries.includes('empty-dir/'), 'the empty directory must be an entry')
  assert.ok(entries.includes(FILES.chineseBaseName), 'the Chinese file name must be a UTF-8 entry')
  assert.equal(response.header('x-workspace-download-skipped-symlinks'), String(fx.symlinksInTree))
})

// --- [3c] symlink handling --------------------------------------------------

test('[3c] symlinks are skipped by ZIP and rejected as direct targets', async () => {
  const direct = await request(downloadUrl({ sessionId: MAIN, path: FILES.symlink }))
  assert.equal(direct.status, 409, `symlink auto must be 409; got ${direct.status}\nrepro: ${repro({ sessionId: MAIN, path: FILES.symlink })}`)
  const body = errorBody(direct)
  assert.equal(body.error, 'not-regular-file')
  assert.equal(body.kind, 'symlink', 'the 409 body must name the symlink kind')
  assertError(await request(downloadUrl({ sessionId: MAIN, path: FILES.symlink, kind: 'file' })), 409, 'not-regular-file', { sessionId: MAIN, path: FILES.symlink, kind: 'file' })
  assertError(await request(downloadUrl({ sessionId: MAIN, path: FILES.symlink, kind: 'zip' })), 409, 'not-directory', { sessionId: MAIN, path: FILES.symlink, kind: 'zip' })
})

// --- [4] workspace fence -----------------------------------------------------

test('[4] a directory outside the session workspace is 403', async () => {
  const relative = { sessionId: MAIN, path: FILES.outsideDir, kind: 'zip' }
  assertError(await request(downloadUrl(relative)), 403, 'outside-workspace', relative)
  const absolute = { sessionId: MAIN, path: path.join(fx.workspace.outside), kind: 'zip' }
  assertError(await request(downloadUrl(absolute)), 403, 'outside-workspace', absolute)
  const parent = { sessionId: MAIN, path: '..', kind: 'zip' }
  assertError(await request(downloadUrl(parent)), 403, 'outside-workspace', parent)
})

test('[4b] a single file outside the workspace follows preview permission (no extra fence)', async () => {
  const params = { sessionId: MAIN, path: FILES.outsideFile, kind: 'file' }
  const response = await request(downloadUrl(params))
  assert.equal(response.status, 200, `SPEC §2.3: single files carry no extra containment check, so this must be 200; got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(params)}`)
  assert.equal(response.text(), 'secret\n')
})

test('[4c] kind mismatches answer 409 with the SPEC codes', async () => {
  const directoryAsFile = { sessionId: MAIN, path: FILES.zipTarget, kind: 'file' }
  const fileAsZip = { sessionId: MAIN, path: FILES.hello, kind: 'zip' }
  assertError(await request(downloadUrl(directoryAsFile)), 409, 'not-regular-file', directoryAsFile)
  assertError(await request(downloadUrl(fileAsZip)), 409, 'not-directory', fileAsZip)
})

// --- [5] limits --------------------------------------------------------------

test('[5] a file over MAX_FILE_BYTES answers 413 too-large', async () => {
  const params = { sessionId: LIMITS_SESSION, path: path.join(LIMITS_WORKSPACE, 'huge-sparse.bin'), kind: 'file' }
  const response = await request(downloadUrl(params))
  const body = assertError(response, 413, 'too-large', params)
  assert.ok('limit' in body, `413 body must carry "limit": ${JSON.stringify(body)}`)
  assert.ok(response.bytes.length < 4096, '413 must not stream a body')
  console.log(`[evidence] 413 sparse file: body=${JSON.stringify(body)}`)
})

testWithOptions('[5b] a directory over MAX_ENTRIES answers 413 too-large', { skip: !skipReason && !fx.limitsFixture.manyReady ? 'MAX_ENTRIES fixture not built (opt-in: QA_E2E_MANY=1 ./scripts/qa-e2e.sh; one-time multi-minute build on this FS)' : false }, async () => {
  const params = { sessionId: LIMITS_SESSION, path: path.join(LIMITS_WORKSPACE, 'many'), kind: 'zip' }
  // 20001 entries pre-scan: stat-bound on the NFS-backed /tmp. Measured 5s when quiet and
  // 128s+ under host load (load average 130 on this shared box), so allow a long budget.
  const body = assertError(await request(downloadUrl(params), { timeoutSeconds: 480 }), 413, 'too-large', params)
  assert.ok('limit' in body, `413 body must carry "limit": ${JSON.stringify(body)}`)
})

test('[5c] a directory over MAX_TOTAL_BYTES answers 413 too-large', async () => {
  const params = { sessionId: LIMITS_SESSION, path: path.join(LIMITS_WORKSPACE, 'oversize'), kind: 'zip' }
  const body = assertError(await request(downloadUrl(params)), 413, 'too-large', params)
  assert.ok('limit' in body, `413 body must carry "limit": ${JSON.stringify(body)}`)
})

test('[5d] the instance stays healthy after every 413', async () => {
  const page = await request('/')
  assert.equal(page.status, 200, 'GET / must still answer 200 after limit rejections')
  const params = { sessionId: MAIN, path: FILES.hello }
  const download = await request(downloadUrl(params))
  assert.equal(download.status, 200, `a normal download must still work after 413s\nrepro: ${repro(params)}`)
})

// --- [6] invalid parameters --------------------------------------------------

test('[6] missing, empty, NUL, and invalid-kind parameters answer 400', async () => {
  const cases = [
    ['missing sessionId', { path: FILES.hello }],
    ['empty sessionId', { sessionId: '', path: FILES.hello }],
    ['missing path', { sessionId: MAIN }],
    ['empty path', { sessionId: MAIN, path: '' }],
    ['invalid kind', { sessionId: MAIN, path: FILES.hello, kind: 'banana' }],
    ['NUL in path', { sessionId: MAIN, path: 'tree/hello\u0000.txt' }],
  ]
  for (const [label, params] of cases) {
    assertError(await request(downloadUrl(params)), 400, 'invalid-params', params)
  }
})

// --- [7] unknown session -----------------------------------------------------

test('[7] an unknown session answers 404 session-not-found', async () => {
  const params = { sessionId: 'session-qa-does-not-exist', path: FILES.hello }
  const body = assertError(await request(downloadUrl(params)), 404, 'session-not-found', params)
  assert.match(body.message, /\S/u)
})

test('[7b] a missing target answers 404 not-found', async () => {
  const params = { sessionId: MAIN, path: 'tree/does-not-exist.txt' }
  assertError(await request(downloadUrl(params)), 404, 'not-found', params)
})

// --- [10] startup log: zero activation failures -------------------------------

test('[10] the startup log reports zero plugin activation failures', () => {
  // Client boot is all-or-nothing: one throwing registration keeps the user out of
  // DSH. The persisted boot log is the only post-hoc evidence that every plugin
  // activated, so assert it explicitly instead of only scanning it in the restart case.
  const log = readFileSync(path.join(QA, 'dsh.log'), 'utf8')
  const activationFailures = (log.match(/did not activate/gu) ?? []).length
  assert.equal(activationFailures, 0, `startup log must report zero "did not activate" lines; got ${activationFailures}\n${log.slice(-3000)}`)
  assert.doesNotMatch(log, /Failed to load plugins/u, `startup log must not report "Failed to load plugins"\n${log.slice(-3000)}`)
  assert.match(log, /dsh web: http:\/\/127\.0\.0\.1/u, 'startup log must contain the boot banner')
  console.log(`[evidence] startup log: did-not-activate=0, failed-to-load-plugins=0, lines=${log.split('\n').length}`)
})

// --- [8] boot graph ---------------------------------------------------------

test('[8] the boot graph loads the plugin bundle and all three entry points', async () => {
  const boot = await bootGraph()
  const { entry, status, text } = await pluginBundle(boot)
  // The boot graph entry is keyed by the npm package name (dsh-workspace-transfer);
  // the bundle's module-loader id is the npm package name (dsh-workspace-transfer).
  assert.match(entry.url, /^plugins\/\?\?dsh-workspace-transfer\/client\.js&rev=[0-9a-f]+$/u, `unexpected combo URL: ${entry.url}`)
  assert.equal(status, 200, `client bundle must be 200; got ${status} (${entry.url})`)
  for (const marker of ['workspaceDownload', 'dsh-workspace-download/files', 'sidebar.right.tab.document.actions', 'sidebar.right.pane.tab']) {
    assert.ok(text.includes(marker), `client bundle must reference "${marker}"`)
  }
  assert.ok(text.includes('workspace-download'), 'client bundle must keep the plugin id')
  // The client half only registers slots once its own sub-services resolve; a P0 once
  // shipped a bundle that loaded but never registered. Require the guard and the
  // container-level entry points explicitly.
  assert.ok(text.includes('whenAvailable'), 'client bundle must gate its slots on whenAvailable (sub-service availability)')
  // The tree takeover renders the shipped header seat but must never DECLARE it: a
  // second declaration throws in the slot runtime and, client boot being all-or-nothing,
  // took the whole page down once.
  assert.ok(
    !/children:\s*\{[^}]*sidebar\.right\.tab\.files\.actions/u.test(text),
    'client bundle must not declare the shipped files action seat',
  )
  assert.ok(text.includes('sidebarRightTabs'), 'client bundle must register the workspaceDownload tab type')
  assert.ok(text.includes('tabs.register'), 'client bundle must call the tab-type registry')
  assert.ok(text.includes('inject('), 'client bundle must declare its injections')
  // The exact wording is product copy and may be refined; the zh/en pair must both
  // exist and name the whole-workspace download (v0.4.0 copy: 下载整个工作区（ZIP）/
  // Download the whole workspace (ZIP)).
  assert.match(text, /下载整个工作区/u, 'the files-header entry must offer the whole-workspace download copy')
  assert.match(text, /Download the whole workspace/u, 'the English locale must carry the whole-workspace copy')
  assert.ok(text.includes('aria-busy'), 'download controls must expose aria-busy')
  console.log(`[evidence] boot graph entry: ${JSON.stringify(entry)}`)
  const anonymous = await request(`/${entry.url}`, { cookies: false })
  console.log(`[evidence] combo bundle anonymous GET: HTTP ${anonymous.status} (static asset, same as DSH built-in plugins; /api/* stays cookie-gated)`)
})

// --- [8b] v1.1 file-tree takeover ----------------------------------------------

test('[8b] the v1.1 takeover bundle is served and registers the files extension', async () => {
  // v1.1 replaces the sidebar file tree with this plugin's own extension. The browser
  // cannot be driven here, so this pins the composition: the boot graph still serves
  // our bundle and the bundle carries the takeover registration identity.
  const boot = await bootGraph()
  const { entry, status, text, contentType } = await pluginBundle(boot)
  assert.equal(status, 200, `takeover bundle must be served; got ${status} (${entry.url})`)
  assert.match(contentType ?? '', /javascript/u, `bundle must be served as JavaScript; got ${contentType}`)

  assert.ok(text.includes('dsh-workspace-download/files'), 'bundle must register the "files" view kind under the plugin namespace')
  assert.ok(text.includes('dsh-workspace-download/ui'), 'bundle must keep the standalone download page kind')
  assert.ok(text.includes('__ModuleLoader__.load'), 'bundle must keep the DSH client-bundle entry shape')
  assert.match(text, /id: *'dsh-workspace-transfer'|"id": *"dsh-workspace-transfer"/u, 'bundle must register under the npm package id')

  // The takeover must keep the two contract-level behaviours the review fixed:
  // sub-service gating and bilingual copy.
  assert.ok(text.includes('whenAvailable'), 'takeover must gate on whenAvailable')
  assert.match(text, /下载/u, 'takeover must keep Chinese copy')
  assert.match(text, /Download/u, 'takeover must keep English copy')

  const anonymous = await request(`/${entry.url}`, { cookies: false })
  assert.equal(anonymous.status, 200, 'the bundle is a static asset and stays fetchable like DSH built-in bundles')
  console.log(`[evidence] v1.1 takeover: combo ${entry.url} 200, ${text.length} bytes, files-kind marker present`)
})

// --- [9] HEAD -----------------------------------------------------------------

test('[9] HEAD mirrors GET headers without a body', async () => {
  const fileParams = { sessionId: MAIN, path: FILES.hello }
  const headFile = await request(downloadUrl(fileParams), { method: 'HEAD' })
  assert.equal(headFile.status, 200, `HEAD file must be 200; got ${headFile.status}\nrepro: ${repro(fileParams, { method: 'HEAD' })}`)
  assert.equal(headFile.bytes.length, 0, 'HEAD must not return a body')
  assert.equal(headFile.header('content-type'), 'application/octet-stream')
  assert.equal(headFile.header('content-length'), String(readFileSync(path.join(WORKSPACE, FILES.hello)).length))
  assert.equal(parseDisposition(headFile.header('content-disposition')).extended, 'hello.txt')

  const zipParams = { sessionId: MAIN, path: FILES.zipTarget }
  const headZip = await request(downloadUrl(zipParams), { method: 'HEAD' })
  assert.equal(headZip.status, 200, `HEAD zip must be 200; got ${headZip.status}\nrepro: ${repro(zipParams, { method: 'HEAD' })}`)
  assert.equal(headZip.bytes.length, 0, 'HEAD ZIP must not return a body')
  assert.equal(headZip.header('content-type'), 'application/zip')
  const zipLength = headZip.header('content-length')
  assert.ok(zipLength === undefined || /^\d+$/u.test(zipLength), `unknown ZIP length must omit content-length; got ${zipLength}`)

  const badParams = { sessionId: MAIN, path: FILES.hello, kind: 'banana' }
  assert.equal((await request(downloadUrl(badParams), { method: 'HEAD' })).status, 400, `HEAD bad params must be 400\nrepro: ${repro(badParams, { method: 'HEAD' })}`)
  const anonymous = await request(downloadUrl(fileParams), { method: 'HEAD', cookies: false })
  assert.equal(anonymous.status, 401, 'anonymous HEAD must be 401')
})
