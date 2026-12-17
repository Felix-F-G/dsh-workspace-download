/**
 * e2e suite for v0.6.0 host features (SPEC.md §2.14/§2.15/§2.16):
 *
 * - `compression=store`: ZIP entries are written uncompressed (method 0), single and
 *   multi-selection; `deflate` stays the default; invalid values are 400 for every kind;
 *   HEAD follows the same decision; `kind=file` ignores the effect.
 * - `maxFileBytes` / `maxTotalBytes` config: live patch edit (HMR, no restart) moves the
 *   413 `limit` values; the two caps are independent; invalid values fall back to the
 *   defaults.
 * - `kind=deliverable`: the presented-file fixture event at seq 0 resolves its declared
 *   files (plain, UTF-8 name, directory 409, missing 404); Range/HEAD work; coordinates
 *   are validated (400/404); `path` is ignored; changed-file lookups without a summary
 *   answer 404.
 *
 * The suite owns the isolated profile's `cordis.patch.yml` while it switches byte caps
 * (the marker and maxEntries suites own it at other times); every test restores `[]`.
 */
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  BASE_URL,
  COOKIE_JAR,
  LIMITS,
  QA,
  ROOT,
  ROUTE,
  fixtures,
  parseDisposition,
  request,
  run,
  sha256,
} from './lib/harness.mjs'

const skipReason = process.env.QA_BASE_URL
  ? false
  : 'e2e needs a running isolated instance: run ./scripts/qa-e2e.sh (sets QA_BASE_URL)'
const INSTANCE = Boolean(process.env.QA_BASE_URL)
const test = (name, fn) => nodeTest(name, skipReason ? { skip: skipReason } : {}, fn)

const fx = INSTANCE ? fixtures() : { root: '', workspace: {}, main: {}, limits: {}, files: {}, deliverable: {} }
const MAIN = fx.main.sessionId
const LIMITS_SESSION = fx.limits.sessionId
const WORKSPACE = fx.workspace.main
const LIMITS_WORKSPACE = fx.workspace.limits
const FILES = fx.files ?? {}
const V5 = path.join(WORKSPACE, 'v5')
const TREE = path.join(WORKSPACE, 'tree')
const HELLO = path.join(TREE, 'hello.txt')
const HELLO_BYTES = readFileSync(INSTANCE ? HELLO : '/dev/null')
const PATCH_FILE = path.join(QA, 'home', 'profiles', 'web', 'cordis.patch.yml')
const DEFAULT_PATCH = '[]\n'
const BOOT_LOG = path.join(QA, 'dsh.log')
const PID_FILE = path.join(QA, 'dsh.pid')

// --- helpers -------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Build a download URL with repeated `path`/`exclude` and optional extra parameters. */
function buildUrl({ sessionId, paths = [], kind, excludes = [], compression, extra = {} }) {
  const search = new URLSearchParams()
  if (sessionId !== undefined) search.set('sessionId', sessionId)
  for (const targetPath of paths) search.append('path', targetPath)
  if (kind !== undefined) search.set('kind', kind)
  for (const name of excludes) search.append('exclude', name)
  if (compression !== undefined) search.set('compression', compression)
  for (const [key, value] of Object.entries(extra)) search.set(key, value)
  return `${ROUTE}?${search.toString()}`
}

/** Build a `kind=deliverable` URL. */
function deliverableUrl({ sessionId = MAIN, seq, index, source, extra = {} }) {
  const search = new URLSearchParams()
  search.set('sessionId', sessionId)
  search.set('kind', 'deliverable')
  if (seq !== undefined) search.set('seq', String(seq))
  if (index !== undefined) search.set('index', String(index))
  if (source !== undefined) search.set('source', source)
  for (const [key, value] of Object.entries(extra)) search.set(key, value)
  return `${ROUTE}?${search.toString()}`
}

/** A curl command that reproduces one request by hand. */
function repro(url, { method = 'GET', headers = {} } = {}) {
  const extra = Object.entries(headers).map(([name, value]) => `-H '${name}: ${value}' `).join('')
  return `curl -i ${method === 'HEAD' ? '-I ' : ''}-b ${COOKIE_JAR} ${extra}'${BASE_URL}${url}'`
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
function assertError(response, status, code, url, options) {
  assert.equal(response.status, status, `expected HTTP ${status} (${code}); got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(url, options)}`)
  return errorBody(response)
}

function instancePid() {
  return readFileSync(PID_FILE, 'utf8').trim()
}

function restorePatch() {
  writeFileSync(PATCH_FILE, DEFAULT_PATCH)
}

function writeWorkspaceConfig(configLines) {
  writeFileSync(PATCH_FILE, `- id: workspace-download\n  config:\n${configLines.map((line) => `    ${line}\n`).join('')}`)
}

/**
 * Link the QA-only `workspaceChanges` stub package into the isolated profile's
 * node_modules so the loader can import it by name (v0.7.0 changed-file cases).
 */
function ensureChangesStubLinked() {
  const link = path.join(QA, 'home', 'profiles', 'web', 'node_modules', 'dsh-qa-workspace-changes-stub')
  const target = path.join(ROOT, 'scripts', 'qa-workspace-changes-stub')
  let linked = false
  try {
    linked = lstatSync(link).isSymbolicLink()
  } catch {
    linked = false
  }
  if (!linked && !existsSync(link)) symlinkSync(target, link, 'dir')
}

/** Write the patch that disables the real workspace-changes and inserts the QA stub. */
function writeChangesStubPatch() {
  writeFileSync(PATCH_FILE, [
    '- id: workspace-changes',
    '  disabled: true',
    '- insert:',
    '    - id: qa-workspace-changes',
    '      name: dsh-qa-workspace-changes-stub',
    '',
  ].join('\n'))
}

/** Assert the boot log still shows zero activation failures. */
function assertCleanBootLog(stage) {
  const log = readFileSync(BOOT_LOG, 'utf8')
  const activationFailures = (log.match(/did not activate/gu) ?? []).length
  assert.equal(activationFailures, 0, `${stage}: boot log must report zero "did not activate" lines; got ${activationFailures}\n${log.slice(-3000)}`)
  assert.doesNotMatch(log, /Failed to load plugins/u, `${stage}: boot log must not report "Failed to load plugins"`)
  return log
}

/** Wait until a request satisfies `accept`, polling through an HMR reload. */
async function waitFor(label, makeUrl, accept, { timeoutMs = 25000 } = {}) {
  const started = Date.now()
  let last
  for (;;) {
    const response = await request(makeUrl())
    last = response
    if (accept(response)) return { response, waitedMs: Date.now() - started }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: condition never matched within ${timeoutMs}ms; last status=${last === undefined ? 'none' : last.status} body=${last === undefined ? '' : last.text().slice(0, 200)}\nrepro: ${repro(makeUrl())}`)
    }
    await sleep(200)
  }
}

/** Assert the JSON listing of `dirAbs` answers 200 with the default caps. */
async function listV5() {
  const url = buildUrl({ sessionId: MAIN, paths: [V5], kind: 'list' })
  const response = await request(url)
  assert.equal(response.status, 200, `kind=list on v5 must be 200; got ${response.status}\nrepro: ${repro(url)}`)
  return JSON.parse(response.text())
}

// A failure in the middle of a config switch must not leave the isolated profile on a
// non-default config: restore `[]` on exit. Only arm when the suite actually runs.
if (INSTANCE) {
  process.on('exit', () => {
    try {
      if (readFileSync(PATCH_FILE, 'utf8') !== DEFAULT_PATCH) writeFileSync(PATCH_FILE, DEFAULT_PATCH)
    } catch {
      // best effort only; qa-e2e.sh also restores the patch in its trap
    }
  })
}

// --- [39] compression=store ---------------------------------------------------

test('[39] compression=store writes stored ZIP entries; deflate stays the default', async () => {
  // Single directory: default (deflate) has at least one Deflated entry; store has none.
  const deflateUrl = buildUrl({ sessionId: MAIN, paths: [V5], kind: 'zip' })
  const deflate = await request(deflateUrl)
  assert.equal(deflate.status, 200, `deflate ZIP must be 200; got ${deflate.status}\nrepro: ${repro(deflateUrl)}`)
  const deflateZip = path.join(QA, 'e2e-artifacts', 'v06-deflate.zip')
  writeFileSync(deflateZip, deflate.bytes)
  assert.equal(run('unzip', ['-t', deflateZip]).status, 0, 'deflate ZIP must pass unzip -t')
  const deflateList = run('unzip', ['-lv', deflateZip]).stdout.toString('utf8')
  assert.match(deflateList, /Defl/u, 'default ZIP must contain Deflated entries')

  const storeUrl = buildUrl({ sessionId: MAIN, paths: [V5], kind: 'zip', compression: 'store' })
  const store = await request(storeUrl)
  assert.equal(store.status, 200, `store ZIP must be 200; got ${store.status}\nrepro: ${repro(storeUrl)}`)
  const storeZip = path.join(QA, 'e2e-artifacts', 'v06-store.zip')
  writeFileSync(storeZip, store.bytes)
  assert.equal(run('unzip', ['-t', storeZip]).status, 0, 'store ZIP must pass unzip -t')
  const storeList = run('unzip', ['-lv', storeZip]).stdout.toString('utf8')
  assert.doesNotMatch(storeList, /Defl/u, `store ZIP must not contain Deflated entries:\n${storeList}`)
  assert.match(storeList, /Stored/u, 'store ZIP must list Stored entries')

  // The archive content and the statistics headers are identical to the deflate build.
  const entriesOf = (zipPath) => run('unzip', ['-Z1', zipPath]).stdout.toString('utf8').trim().split('\n').filter(Boolean)
  assert.deepEqual(entriesOf(storeZip), entriesOf(deflateZip), 'store and deflate archives must hold the same entries in the same order')
  for (const name of ['x-workspace-download-entries', 'x-workspace-download-total-bytes', 'x-workspace-download-skipped-symlinks', 'x-workspace-download-excluded']) {
    assert.equal(store.header(name), deflate.header(name), `store ZIP ${name} must match the deflate build`)
  }

  // Multi-selection: also stored.
  const multiUrl = buildUrl({ sessionId: MAIN, paths: [V5, TREE], kind: 'zip', compression: 'store' })
  const multi = await request(multiUrl)
  assert.equal(multi.status, 200, `store multi ZIP must be 200; got ${multi.status}\nrepro: ${repro(multiUrl)}`)
  const multiZip = path.join(QA, 'e2e-artifacts', 'v06-store-multi.zip')
  writeFileSync(multiZip, multi.bytes)
  assert.equal(run('unzip', ['-t', multiZip]).status, 0, 'store multi ZIP must pass unzip -t')
  assert.doesNotMatch(run('unzip', ['-lv', multiZip]).stdout.toString('utf8'), /Defl/u, 'store multi ZIP must not contain Deflated entries')

  // HEAD follows the same decision: 200, no body, same headers as GET.
  const head = await request(storeUrl, { method: 'HEAD' })
  assert.equal(head.status, 200, `HEAD store ZIP must be 200; got ${head.status}`)
  assert.equal(head.bytes.length, 0, 'HEAD must have no body')
  for (const name of ['content-type', 'x-content-type-options', 'cache-control', 'x-workspace-download-entries']) {
    assert.equal(head.header(name), store.header(name), `HEAD ${name} must match GET`)
  }

  // kind=file ignores the compression effect.
  const fileUrl = buildUrl({ sessionId: MAIN, paths: [FILES.hello], kind: 'file', compression: 'store' })
  const file = await request(fileUrl)
  assert.equal(file.status, 200, `kind=file with compression=store must be 200; got ${file.status}`)
  assert.equal(sha256(file.bytes), sha256(HELLO_BYTES), 'kind=file body must be unchanged by compression=store')

  console.log(`[evidence] compression=store: v5 ZIP ${store.bytes.length}B stored, unzip -lv all Stored; deflate default has Defl; multi-selection stored; HEAD same headers; kind=file unchanged`)
})

// --- [40] invalid compression values ------------------------------------------

test('[40] an invalid compression value answers 400 for every kind', async () => {
  const cases = [
    ['zip', buildUrl({ sessionId: MAIN, paths: [V5], kind: 'zip', compression: 'gzip' })],
    ['list', buildUrl({ sessionId: MAIN, paths: [V5], kind: 'list', compression: 'gzip' })],
    ['file', buildUrl({ sessionId: MAIN, paths: [FILES.hello], kind: 'file', compression: 'gzip' })],
    ['deliverable', deliverableUrl({ seq: fx.deliverable?.seq ?? 0, index: 0, source: 'presented', extra: { compression: 'gzip' } })],
  ]
  for (const [label, url] of cases) {
    const response = await request(url)
    assertError(response, 400, 'invalid-params', url)
    console.log(`[evidence] compression=gzip on kind=${label}: 400 invalid-params`)
  }
})

// --- [41] kind=deliverable: presented success ---------------------------------

test('[41] kind=deliverable downloads the presented files at their coordinates', async () => {
  const seq = fx.deliverable?.seq ?? 0
  const indexes = fx.deliverable?.indexes ?? { report: 0, chinese: 1, dir: 2, missing: 3 }
  const reportPath = path.join(WORKSPACE, FILES.deliverableReport)
  const chinesePath = path.join(WORKSPACE, FILES.deliverableChinese)
  const reportBytes = readFileSync(reportPath)
  const chineseBytes = readFileSync(chinesePath)

  const reportUrl = deliverableUrl({ seq, index: indexes.report, source: 'presented' })
  const report = await request(reportUrl)
  assert.equal(report.status, 200, `presented report must be 200; got ${report.status} body=${report.text().slice(0, 200)}\nrepro: ${repro(reportUrl)}`)
  assert.equal(sha256(report.bytes), sha256(reportBytes), 'presented report bytes must match the fixture file')
  assert.equal(report.header('content-type'), 'application/octet-stream', 'presented file content-type')
  assert.equal(report.header('accept-ranges'), 'bytes', 'presented file must advertise Range support')
  const reportDisposition = parseDisposition(report.header('content-disposition'))
  assert.equal(reportDisposition.extended ?? reportDisposition.fallback, 'report.txt', `presented report filename must be report.txt; got ${report.header('content-disposition')}`)
  assert.equal(report.header('x-workspace-download-entries'), undefined, 'single-file deliverable must carry no ZIP statistics headers')

  // UTF-8 file name in both content-disposition forms.
  const chineseUrl = deliverableUrl({ seq, index: indexes.chinese, source: 'presented' })
  const chinese = await request(chineseUrl)
  assert.equal(chinese.status, 200, `presented UTF-8 file must be 200; got ${chinese.status}\nrepro: ${repro(chineseUrl)}`)
  assert.equal(sha256(chinese.bytes), sha256(chineseBytes), 'presented UTF-8 file bytes must match the fixture file')
  const chineseDisposition = parseDisposition(chinese.header('content-disposition'))
  assert.equal(chineseDisposition.extended, FILES.deliverableChineseBaseName, 'presented UTF-8 filename* must carry the UTF-8 name')
  assert.equal(chineseDisposition.fallback, '__ ___.txt', 'presented UTF-8 filename fallback')

  // Range on a deliverable: 206 with the byte window.
  const range = await request(reportUrl, { headers: { Range: 'bytes=0-5' } })
  assert.equal(range.status, 206, `presented Range must be 206; got ${range.status}\nrepro: ${repro(reportUrl, { headers: { Range: 'bytes=0-5' } })}`)
  assert.equal(range.text(), reportBytes.subarray(0, 6).toString('utf8'), 'presented Range body must be the requested window')
  assert.equal(range.header('content-range'), `bytes 0-5/${reportBytes.length}`, 'presented Range content-range')

  // HEAD mirrors GET with no body.
  const head = await request(reportUrl, { method: 'HEAD' })
  assert.equal(head.status, 200, `HEAD presented file must be 200; got ${head.status}`)
  assert.equal(head.bytes.length, 0, 'HEAD must have no body')
  for (const name of ['content-type', 'content-disposition', 'accept-ranges']) {
    assert.equal(head.header(name), report.header(name), `HEAD ${name} must match GET`)
  }

  // `path` is ignored for kind=deliverable (the coordinates decide the file).
  const withPath = await request(deliverableUrl({ seq, index: indexes.report, source: 'presented', extra: { path: 'tree/hello.txt' } }))
  assert.equal(withPath.status, 200, 'a stray path must not break kind=deliverable')
  assert.equal(sha256(withPath.bytes), sha256(reportBytes), 'a stray path must be ignored (coordinates decide)')

  console.log(`[evidence] kind=deliverable presented: report.txt ${reportBytes.length}B, UTF-8 name, Range 206, HEAD parity, path ignored`)
})

// --- [42] kind=deliverable: errors -------------------------------------------

test('[42] kind=deliverable validates coordinates and target kinds', async () => {
  const seq = fx.deliverable?.seq ?? 0
  const indexes = fx.deliverable?.indexes ?? { report: 0, chinese: 1, dir: 2, missing: 3 }

  // Directory declaration: 409 not-regular-file with kind.
  const dirUrl = deliverableUrl({ seq, index: indexes.dir, source: 'presented' })
  const dirBody = assertError(await request(dirUrl), 409, 'not-regular-file', dirUrl)
  assert.equal(dirBody.kind, 'directory', `directory deliverable must report kind=directory: ${JSON.stringify(dirBody)}`)

  // Missing declared path: 404 not-found.
  const missingUrl = deliverableUrl({ seq, index: indexes.missing, source: 'presented' })
  assertError(await request(missingUrl), 404, 'not-found', missingUrl)

  // Unknown index / seq: 404 not-found.
  const badIndexUrl = deliverableUrl({ seq, index: 99, source: 'presented' })
  assertError(await request(badIndexUrl), 404, 'not-found', badIndexUrl)
  const badSeqUrl = deliverableUrl({ seq: 9999, index: 0, source: 'presented' })
  assertError(await request(badSeqUrl), 404, 'not-found', badSeqUrl)

  // Unknown session: 404 session-not-found (checked before coordinates).
  const noSessionUrl = deliverableUrl({ sessionId: 'session-qa-missing-0001', seq, index: 0, source: 'presented' })
  assertError(await request(noSessionUrl), 404, 'session-not-found', noSessionUrl)

  // Bad coordinates: 400 invalid-params.
  const badCases = [
    ['missing source', `${ROUTE}?sessionId=${MAIN}&kind=deliverable&seq=${seq}&index=0`],
    ['bad source', deliverableUrl({ seq, index: 0, source: 'other' })],
    ['missing seq', `${ROUTE}?sessionId=${MAIN}&kind=deliverable&source=presented&index=0`],
    ['missing index', `${ROUTE}?sessionId=${MAIN}&kind=deliverable&source=presented&seq=${seq}`],
    ['non-numeric seq', deliverableUrl({ seq: 'abc', index: 0, source: 'presented' })],
    ['negative index', deliverableUrl({ seq, index: -1, source: 'presented' })],
    ['fractional index', deliverableUrl({ seq, index: '1.5', source: 'presented' })],
  ]
  for (const [label, url] of badCases) {
    const response = await request(url)
    assertError(response, 400, 'invalid-params', url)
    console.log(`[evidence] deliverable bad coordinates (${label}): 400 invalid-params`)
  }
})

// --- [43] kind=deliverable: changed-file source errors -------------------------

test('[43] kind=deliverable changed source without a summary answers 404', async () => {
  const seq = fx.deliverable?.seq ?? 0
  // The fixture session has no workspace/changes summary: the lookup answers 404.
  const url = deliverableUrl({ seq, index: 0, source: 'changed' })
  assertError(await request(url), 404, 'not-found', url)

  // Bad coordinates are 400 for the changed source too.
  const bad = deliverableUrl({ seq: 'abc', index: 0, source: 'changed' })
  assertError(await request(bad), 400, 'invalid-params', bad)

  // HEAD mirrors the 404 without a body.
  const head = await request(url, { method: 'HEAD' })
  assert.equal(head.status, 404, `HEAD changed-without-summary must be 404; got ${head.status}`)
  assert.equal(head.bytes.length, 0, 'HEAD must have no body')

  console.log('[evidence] kind=deliverable changed: no summary -> 404 not-found; bad seq -> 400; HEAD 404')
})

// --- [44] maxFileBytes / maxTotalBytes config ---------------------------------

test('[44] maxFileBytes and maxTotalBytes move the 413 limits through a live patch edit', async () => {
  const pidBefore = instancePid()
  const bigFileUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: [path.join(LIMITS_WORKSPACE, 'huge-sparse.bin')], kind: 'file' })
  const oversizeDirUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: [path.join(LIMITS_WORKSPACE, 'oversize')], kind: 'zip' })
  const treeUrl = buildUrl({ sessionId: MAIN, paths: [TREE], kind: 'zip', excludes: fx.excludeFixture?.defaultExcludes ?? ['node_modules', '.git', '__pycache__'] })

  // Baseline: the default caps.
  const baseFile = assertError(await request(bigFileUrl), 413, 'too-large', bigFileUrl)
  assert.equal(baseFile.limit, 536870912, 'default maxFileBytes limit must be 512 MiB')
  const baseDir = assertError(await request(oversizeDirUrl), 413, 'too-large', oversizeDirUrl)
  assert.equal(baseDir.limit, 2147483648, 'default maxTotalBytes limit must be 2 GiB')

  // Configure both caps: the 413 limits follow (HMR, no restart).
  writeWorkspaceConfig(['maxFileBytes: 100', 'maxTotalBytes: 500'])
  const limitOf = (response) => {
    try { return JSON.parse(response.text()).limit } catch { return undefined }
  }
  const fileResult = await waitFor('maxFileBytes=100', () => bigFileUrl, (response) => response.status === 413 && limitOf(response) === 100)
  const fileBody = assertError(fileResult.response, 413, 'too-large', bigFileUrl)
  assert.equal(fileBody.limit, 100, 'configured maxFileBytes must be the 413 limit')
  const dirResult = await waitFor('maxTotalBytes=500', () => oversizeDirUrl, (response) => response.status === 413 && limitOf(response) === 500)
  const dirBody = assertError(dirResult.response, 413, 'too-large', oversizeDirUrl)
  assert.equal(dirBody.limit, 500, 'configured maxTotalBytes must be the 413 limit')
  assert.equal(instancePid(), pidBefore, 'the config must reload through HMR without a restart')

  // A small directory under both caps still downloads.
  const tree = await request(treeUrl)
  assert.equal(tree.status, 200, `a small directory under the configured caps must be 200; got ${tree.status}`)
  // Range does not exempt a file from maxFileBytes (full size is checked first).
  const rangeUrl = bigFileUrl
  const range = await request(rangeUrl, { headers: { Range: 'bytes=0-1' } })
  assertError(range, 413, 'too-large', rangeUrl, { headers: { Range: 'bytes=0-1' } })

  // The caps are independent: lowering only maxTotalBytes keeps the default maxFileBytes.
  writeWorkspaceConfig(['maxTotalBytes: 500'])
  const fileDefault = await waitFor('maxFileBytes default after maxTotalBytes only', () => bigFileUrl, (response) => response.status === 413 && limitOf(response) === 536870912)
  assert.equal(assertError(fileDefault.response, 413, 'too-large', bigFileUrl).limit, 536870912, 'maxTotalBytes must not change the maxFileBytes limit')
  const dirLow = await waitFor('maxTotalBytes=500 again', () => oversizeDirUrl, (response) => response.status === 413 && limitOf(response) === 500)
  assert.equal(assertError(dirLow.response, 413, 'too-large', oversizeDirUrl).limit, 500, 'maxTotalBytes=500 must still be the directory limit')

  // Lowering only maxFileBytes keeps the default maxTotalBytes.
  writeWorkspaceConfig(['maxFileBytes: 100'])
  const fileLow = await waitFor('maxFileBytes=100 again', () => bigFileUrl, (response) => response.status === 413 && limitOf(response) === 100)
  assert.equal(assertError(fileLow.response, 413, 'too-large', bigFileUrl).limit, 100, 'maxFileBytes=100 must be the file limit')
  const dirDefault = await waitFor('maxTotalBytes default after maxFileBytes only', () => oversizeDirUrl, (response) => response.status === 413 && limitOf(response) === 2147483648)
  assert.equal(assertError(dirDefault.response, 413, 'too-large', oversizeDirUrl).limit, 2147483648, 'maxFileBytes must not change the maxTotalBytes limit')

  // Invalid values fall back to the defaults.
  for (const [yaml, label] of [['0', '0'], ["'abc'", 'abc'], ['null', 'null']]) {
    writeWorkspaceConfig([`maxFileBytes: ${yaml}`, `maxTotalBytes: ${yaml}`])
    const fileFallback = await waitFor(`invalid caps=${label} file fallback`, () => bigFileUrl, (response) => response.status === 413 && limitOf(response) === 536870912)
    assert.equal(assertError(fileFallback.response, 413, 'too-large', bigFileUrl).limit, 536870912, `invalid maxFileBytes=${label} must fall back to 512 MiB`)
    const dirFallback = await waitFor(`invalid caps=${label} dir fallback`, () => oversizeDirUrl, (response) => response.status === 413 && limitOf(response) === 2147483648)
    assert.equal(assertError(dirFallback.response, 413, 'too-large', oversizeDirUrl).limit, 2147483648, `invalid maxTotalBytes=${label} must fall back to 2 GiB`)
    assertCleanBootLog(`invalid caps=${label}`)
    // v0.8.0: the fallback warning is mirrored to console.warn and reaches the host log.
    const log = readFileSync(BOOT_LOG, 'utf8')
    assert.match(log, new RegExp(`\\[workspace-download\\] the maxFileBytes config value must be an integer between 1 and 9007199254740991; using 536870912`, 'u'), `invalid caps=${label}: the maxFileBytes warning must appear in the host log`)
    assert.match(log, new RegExp(`\\[workspace-download\\] the maxTotalBytes config value must be an integer between 1 and 9007199254740991; using 2147483648`, 'u'), `invalid caps=${label}: the maxTotalBytes warning must appear in the host log`)
  }

  restorePatch()
  const restoredFile = await waitFor('restore after byte caps', () => bigFileUrl, (response) => response.status === 413 && limitOf(response) === 536870912)
  assert.equal(assertError(restoredFile.response, 413, 'too-large', bigFileUrl).limit, 536870912, 'restored default maxFileBytes')
  const restoredDir = await waitFor('restore after byte caps (dir)', () => oversizeDirUrl, (response) => response.status === 413 && limitOf(response) === 2147483648)
  assert.equal(assertError(restoredDir.response, 413, 'too-large', oversizeDirUrl).limit, 2147483648, 'restored default maxTotalBytes')
  assertCleanBootLog('byte caps restore')
  console.log('[evidence] maxFileBytes/maxTotalBytes: limits 100/500 via HMR (pid unchanged); independent; Range still 413; invalid values fall back to 512MiB/2GiB; [] restored')
})

// --- [45] kind=deliverable: changed-file success through the QA stub ----------

test('[45] kind=deliverable changed source downloads the summarized file (QA workspaceChanges stub)', async () => {
  ensureChangesStubLinked()
  const pidBefore = instancePid()
  const seq = 2
  const reportUrl = deliverableUrl({ seq, index: 0, source: 'changed' })
  const chineseUrl = deliverableUrl({ seq, index: 1, source: 'changed' })
  const dirUrl = deliverableUrl({ seq, index: 2, source: 'changed' })
  const missingUrl = deliverableUrl({ seq, index: 3, source: 'changed' })
  const reportBytes = readFileSync(path.join(WORKSPACE, FILES.deliverableReport))
  const chineseBytes = readFileSync(path.join(WORKSPACE, FILES.deliverableChinese))

  // Before the stub patch the real service has no summary for the fixture session.
  assertError(await request(reportUrl), 404, 'not-found', reportUrl)
  // The stub summary's cwd is `workspace/deliverables` — different from the fixture
  // session's cwd (`workspace`). A relative `report.txt` resolving to 200 proves the
  // route really uses `summary.cwd` as the root (not the session scope root).

  writeChangesStubPatch()
  const live = await waitFor('changed summary via QA stub', () => reportUrl, (response) => response.status === 200)
  assert.equal(live.response.status, 200, `changed report must be 200; got ${live.response.status}\nrepro: ${repro(reportUrl)}`)
  assert.equal(sha256(live.response.bytes), sha256(reportBytes), 'changed report bytes must match the fixture file')
  assert.equal(live.response.header('content-type'), 'application/octet-stream', 'changed file content-type')
  assert.equal(live.response.header('accept-ranges'), 'bytes', 'changed file advertises Range support')
  const disposition = parseDisposition(live.response.header('content-disposition'))
  assert.equal(disposition.extended ?? disposition.fallback, 'report.txt', `changed report filename must be report.txt; got ${live.response.header('content-disposition')}`)
  assert.equal(instancePid(), pidBefore, 'the stub patch must reload through HMR without a restart')

  // UTF-8 name, directory 409, missing 404.
  const chinese = await request(chineseUrl)
  assert.equal(chinese.status, 200, `changed UTF-8 file must be 200; got ${chinese.status}`)
  assert.equal(sha256(chinese.bytes), sha256(chineseBytes), 'changed UTF-8 bytes must match')
  assert.equal(parseDisposition(chinese.header('content-disposition')).extended, FILES.deliverableChineseBaseName, 'changed UTF-8 filename*')
  assertError(await request(dirUrl), 409, 'not-regular-file', dirUrl)
  assertError(await request(missingUrl), 404, 'not-found', missingUrl)

  // Range + HEAD parity on the changed file.
  const range = await request(reportUrl, { headers: { Range: 'bytes=0-5' } })
  assert.equal(range.status, 206, `changed Range must be 206; got ${range.status}`)
  assert.equal(range.text(), reportBytes.subarray(0, 6).toString('utf8'), 'changed Range body window')
  assert.equal(range.header('content-range'), `bytes 0-5/${reportBytes.length}`, 'changed Range content-range')
  const head = await request(reportUrl, { method: 'HEAD' })
  assert.equal(head.status, 200, `HEAD changed file must be 200; got ${head.status}`)
  assert.equal(head.bytes.length, 0, 'HEAD must have no body')
  for (const name of ['content-type', 'content-disposition', 'accept-ranges']) {
    assert.equal(head.header(name), live.response.header(name), `HEAD ${name} must match GET`)
  }
  assertCleanBootLog('changed stub active')

  // Restore the default patch: the real service returns and the summary disappears.
  restorePatch()
  const restored = await waitFor('changed summary gone after restore', () => reportUrl, (response) => response.status === 404)
  assert.equal(restored.response.status, 404, 'restored default must answer 404 again')
  assertCleanBootLog('changed stub restored')
  assert.equal(instancePid(), pidBefore, 'restoring the patch must not restart the instance')
  console.log('[evidence] kind=deliverable changed (QA workspaceChanges stub, cwd=workspace/deliverables != session cwd): 200 report/UTF-8, dir 409, missing 404, Range 206, HEAD parity; [] restored')
})
