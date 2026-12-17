/**
 * e2e suite for v0.5.0 host features (SPEC.md §2.11/§2.12/§2.13):
 *
 * - Range on single-file downloads: 206 forms, clamping, 416 refusals, ignored syntax /
 *   multi-range / non-file targets, HEAD parity, caps and auth unchanged;
 * - `kind=list` directory details: JSON shape, code-point ordering, target types for
 *   symlinks, `size` only on files, `mtimeMs` against a pinned fixture mtime, fence and
 *   error rules, HEAD parity, `exclude`/`Range` ignored, no `x-workspace-download-*`;
 * - `maxEntries` config: live patch edit (HMR, no restart) capping `kind=list` and the
 *   ZIP pre-scan, coexistence with `filesTree: takeover`, invalid values falling back to
 *   the default cap.
 *
 * The suite owns the isolated profile's `cordis.patch.yml` while it switches `maxEntries`
 * (the filesTree marker suite owns it at another time); every test restores `[]` and waits
 * for the default behaviour to come back, plus a process-exit hook and the qa-e2e trap.
 */
import assert from 'node:assert/strict'
import { lstatSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  BASE_URL,
  COOKIE_JAR,
  LIMITS,
  QA,
  ROOT,
  ROUTE,
  fileSha256,
  fixtures,
  markerRaw,
  parseDisposition,
  request,
  run,
  sha256,
  waitForFilesTreeMarker,
} from './lib/harness.mjs'

const skipReason = process.env.QA_BASE_URL
  ? false
  : 'e2e needs a running isolated instance: run ./scripts/qa-e2e.sh (sets QA_BASE_URL)'
const INSTANCE = Boolean(process.env.QA_BASE_URL)
const test = (name, fn) => nodeTest(name, skipReason ? { skip: skipReason } : {}, fn)

const fx = INSTANCE ? fixtures() : { root: ROOT, workspace: {}, main: {}, limits: {}, files: {} }
const MAIN = fx.main.sessionId
const LIMITS_SESSION = fx.limits.sessionId
const WORKSPACE = fx.workspace.main
const LIMITS_WORKSPACE = fx.workspace.limits
const FILES = fx.files ?? {}
const TREE = path.join(WORKSPACE, 'tree')
const V5 = path.join(WORKSPACE, 'v5')
const HELLO = path.join(TREE, 'hello.txt')
const HELLO_BYTES = readFileSync(INSTANCE ? HELLO : '/dev/null')
const EMPTY = path.join(V5, 'empty.txt')
const KNOWN_MTIME_MS = 1700000000000
const PATCH_FILE = path.join(QA, 'home', 'profiles', 'web', 'cordis.patch.yml')
const DEFAULT_PATCH = '[]\n'
const BOOT_LOG = path.join(QA, 'dsh.log')
const PID_FILE = path.join(QA, 'dsh.pid')
const RANGE_HEADERS = [
  'accept-ranges',
  'content-range',
  'x-workspace-download-entries',
  'x-workspace-download-total-bytes',
  'x-workspace-download-skipped-symlinks',
  'x-workspace-download-excluded',
]

// --- helpers -------------------------------------------------------------------

const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Build a download URL with repeated `path`/`exclude` parameters. */
function buildUrl({ sessionId, paths, kind, excludes = [] }) {
  const search = new URLSearchParams()
  search.set('sessionId', sessionId)
  for (const targetPath of paths) search.append('path', targetPath)
  if (kind !== undefined) search.set('kind', kind)
  for (const name of excludes) search.append('exclude', name)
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

/** Assert none of the ZIP/Range statistics headers are present (file/list responses). */
function assertNoDownloadHeaders(response, label) {
  for (const name of RANGE_HEADERS) {
    assert.equal(response.header(name), undefined, `${label}: ${name} must be absent; got ${response.header(name)}`)
  }
}

/** The read-only expectation for one `kind=list` payload: names, types and sizes. */
function expectedListing(dirAbs) {
  return readdirSync(dirAbs)
    .sort(compare)
    .map((name) => {
      const absolute = path.join(dirAbs, name)
      const link = lstatSync(absolute)
      if (link.isSymbolicLink()) {
        try {
          const target = statSync(absolute)
          if (target.isDirectory()) return { name, type: 'directory' }
          if (target.isFile()) return { name, type: 'file', size: target.size }
          return { name, type: 'other' }
        } catch {
          return { name, type: 'other' }
        }
      }
      if (link.isDirectory()) return { name, type: 'directory' }
      if (link.isFile()) return { name, type: 'file', size: link.size }
      return { name, type: 'other' }
    })
}

/** Project a server listing entry to the comparable `{ name, type, size? }` shape. */
function listingShape(entries) {
  return entries.map((entry) => {
    const shape = { name: entry.name, type: entry.type }
    if (entry.size !== undefined) shape.size = entry.size
    return shape
  })
}

/** Read the isolated instance's PID (used to prove a live edit needed no restart). */
function instancePid() {
  return readFileSync(PID_FILE, 'utf8').trim()
}

/** Restore the profile patch to the shipped default `[]`. */
function restorePatch() {
  writeFileSync(PATCH_FILE, DEFAULT_PATCH)
}

/** Write one `workspace-download` config row into the isolated profile patch. */
function writeWorkspaceConfig(configLines) {
  writeFileSync(PATCH_FILE, `- id: workspace-download\n  config:\n${configLines.map((line) => `    ${line}\n`).join('')}`)
}

/**
 * Poll `kind=list` on the v5 fixture until the listing satisfies `accept`.
 * @returns the accepted listing and how long the HMR reload took.
 */
async function waitForListing(accept, { label, timeoutMs = 20000, target = V5 } = {}) {
  const started = Date.now()
  let last
  for (;;) {
    const url = buildUrl({ sessionId: MAIN, paths: [target], kind: 'list' })
    const response = await request(url)
    if (response.status === 200) {
      last = JSON.parse(response.text())
      if (accept(last)) return { listing: last, waitedMs: Date.now() - started }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: listing never matched within ${timeoutMs}ms; last=${last === undefined ? 'no 200' : JSON.stringify({ entries: last.entries?.length, truncated: last.truncated })}\nrepro: ${repro(buildUrl({ sessionId: MAIN, paths: [target], kind: 'list' }))}`)
    }
    await sleep(200)
  }
}

/** Wait until `kind=list` reports the default cap again (12 v5 children, not truncated). */
async function waitForDefaultCap(label) {
  return waitForListing((listing) => listing.truncated === false && listing.entries.length === 12, { label })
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

// --- [28] Range: 206 forms ----------------------------------------------------

test('[28] Range on a file answers 206 with the requested byte window', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.hello] })
  const total = HELLO_BYTES.length
  const cases = [
    ['bytes=0-3', 0, 3],
    ['bytes=2-', 2, total - 1],
    ['bytes=-3', total - 3, total - 1],
    ['bytes=0-999', 0, total - 1], // end clamped to total-1
    ['BYTES=0-3', 0, 3], // unit is case-insensitive
    ['bytes=-100', 0, total - 1], // suffix larger than the file = whole file
    ['bytes=5-5', 5, 5],
  ]
  for (const [range, start, end] of cases) {
    const response = await request(url, { headers: { Range: range } })
    const expected = HELLO_BYTES.subarray(start, end + 1)
    assert.equal(response.status, 206, `Range ${range} must be 206; got ${response.status}\nrepro: ${repro(url, { headers: { Range: range } })}`)
    assert.equal(response.header('content-range'), `bytes ${start}-${end}/${total}`, `Range ${range}: content-range`)
    assert.equal(response.header('content-length'), String(expected.length), `Range ${range}: content-length`)
    assert.equal(response.header('accept-ranges'), 'bytes', `Range ${range}: accept-ranges`)
    assert.equal(response.header('content-type'), 'application/octet-stream', `Range ${range}: content-type`)
    assert.equal(response.header('cache-control'), 'no-store')
    assert.equal(response.header('x-content-type-options'), 'nosniff')
    assert.equal(parseDisposition(response.header('content-disposition')).extended, 'hello.txt', `Range ${range}: content-disposition must match the full response`)
    assert.deepEqual(Buffer.from(response.bytes), Buffer.from(expected), `Range ${range}: body bytes must equal source[${start}..${end}]`)
  }

  // A plain 200 file response advertises range support too, and an explicit kind=file /
  // absolute path / kind=auto all take the same branch.
  const plain = await request(url)
  assert.equal(plain.status, 200, `no-Range file must be 200; got ${plain.status}`)
  assert.equal(plain.header('accept-ranges'), 'bytes', '200 file response must advertise accept-ranges: bytes')
  assert.equal(plain.header('content-range'), undefined, '200 file response must not carry content-range')
  assert.equal(plain.header('content-length'), String(total))
  const explicit = await request(buildUrl({ sessionId: MAIN, paths: [FILES.hello], kind: 'file' }), { headers: { Range: 'bytes=0-3' } })
  assert.equal(explicit.status, 206, 'kind=file + Range must be 206')
  assert.deepEqual(Buffer.from(explicit.bytes), Buffer.from('hell'), 'kind=file + Range bytes')
  const absolute = await request(buildUrl({ sessionId: MAIN, paths: [HELLO], kind: 'auto' }), { headers: { Range: 'bytes=0-3' } })
  assert.equal(absolute.status, 206, 'absolute path + Range must be 206')
  const nested = await request(buildUrl({ sessionId: MAIN, paths: [FILES.nested] }), { headers: { Range: 'bytes=0-0' } })
  assert.equal(nested.status, 206, 'nested file + Range must be 206')
  assert.equal(nested.header('content-range'), 'bytes 0-0/2', 'nested file range')
  assert.equal(nested.text(), 'b', 'nested file first byte')
  console.log(`[evidence] Range 206: ${cases.length} forms on hello.txt (${total}B) -> content-range/content-length/bytes match; 200 advertises accept-ranges: bytes`)
})

// --- [29] Range: 416 refusals -------------------------------------------------

test('[29] unsatisfiable ranges answer 416 with content-range and range-not-satisfiable', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.hello] })
  const total = HELLO_BYTES.length
  const unsatisfiable = [
    ['bytes=12-', total],
    ['bytes=5-2', total],
    ['bytes=-0', total],
    ['bytes=999-', total],
  ]
  for (const [range, size] of unsatisfiable) {
    const response = await request(url, { headers: { Range: range } })
    const body = assertError(response, 416, 'range-not-satisfiable', url, { headers: { Range: range } })
    assert.equal(response.header('content-range'), `bytes */${size}`, `Range ${range}: 416 must carry content-range bytes */${size}`)
    assert.equal(response.header('accept-ranges'), 'bytes', `Range ${range}: 416 must carry accept-ranges: bytes`)
    assert.ok(body.message.length > 0, `Range ${range}: 416 body needs a message`)
  }

  // Empty file: every syntactically valid range is unsatisfiable (total = 0).
  const emptyUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v5Empty] })
  for (const range of ['bytes=0-0', 'bytes=0-', 'bytes=-1']) {
    const response = await request(emptyUrl, { headers: { Range: range } })
    assertError(response, 416, 'range-not-satisfiable', emptyUrl, { headers: { Range: range } })
    assert.equal(response.header('content-range'), 'bytes */0', `empty file + Range ${range}: content-range must be bytes */0`)
    assert.equal(response.header('accept-ranges'), 'bytes')
  }

  // HEAD mirrors 416 with the same headers and no body.
  for (const [range, size] of [['bytes=12-', total], ['bytes=0-0', 0]]) {
    const target = range === 'bytes=12-' ? url : emptyUrl
    const head = await request(target, { method: 'HEAD', headers: { Range: range } })
    assert.equal(head.status, 416, `HEAD Range ${range} must be 416; got ${head.status}`)
    assert.equal(head.header('content-range'), `bytes */${size}`, `HEAD 416 Range ${range}: content-range`)
    assert.equal(head.header('accept-ranges'), 'bytes', `HEAD 416 Range ${range}: accept-ranges`)
    assert.equal(head.bytes.length, 0, 'HEAD 416 must not return a body')
  }
  console.log(`[evidence] Range 416: ${unsatisfiable.length} refusals + empty-file forms (content-range bytes */total, range-not-satisfiable); HEAD mirrors`)
})

// --- [30] Range ignored: bad syntax, multi-range, non-file targets ---------------

test('[30] malformed or multi-range headers and non-file targets ignore Range and answer 200', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.hello] })
  for (const range of ['bytes=abc', 'items=0-3', 'bytes=', 'bytes=--', 'bytes=0-3,5-6', 'bytes=5-2,8-9']) {
    const response = await request(url, { headers: { Range: range } })
    assert.equal(response.status, 200, `ignored Range ${range} must answer 200; got ${response.status}\nrepro: ${repro(url, { headers: { Range: range } })}`)
    assert.deepEqual(Buffer.from(response.bytes), Buffer.from(HELLO_BYTES), `ignored Range ${range}: full file bytes`)
    assert.equal(response.header('content-length'), String(HELLO_BYTES.length), `ignored Range ${range}: content-length`)
    assert.equal(response.header('content-range'), undefined, `ignored Range ${range}: no content-range on 200`)
    assert.equal(response.header('accept-ranges'), 'bytes', `ignored Range ${range}: accept-ranges`)
  }

  // Directory ZIP ignores Range: full archive, 200, no content-range.
  const zipUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget] })
  const zip = await request(zipUrl, { headers: { Range: 'bytes=0-3' } })
  assert.equal(zip.status, 200, `ZIP + Range must be 200; got ${zip.status}\nrepro: ${repro(zipUrl, { headers: { Range: 'bytes=0-3' } })}`)
  assert.equal(zip.header('content-type'), 'application/zip')
  assert.equal(zip.header('content-range'), undefined, 'ZIP + Range must not carry content-range')
  const zipPath = path.join(QA, 'e2e-artifacts', 'v05-zip-with-range.zip')
  writeFileSync(zipPath, zip.bytes)
  const unzipTest = run('unzip', ['-t', zipPath])
  assert.equal(unzipTest.status, 0, `ZIP + Range must still be a complete archive:\n${unzipTest.stdout.toString('utf8')}`)

  // Multi-selection ZIP ignores Range as well.
  const multiUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v4Alpha, FILES.v4Nested] })
  const multi = await request(multiUrl, { headers: { Range: 'bytes=0-3' } })
  assert.equal(multi.status, 200, `multi ZIP + Range must be 200; got ${multi.status}`)
  assert.equal(parseDisposition(multi.header('content-disposition')).extended, 'selection.zip')
  assert.equal(multi.header('content-range'), undefined, 'multi ZIP + Range must not carry content-range')
  const multiPath = path.join(QA, 'e2e-artifacts', 'v05-multi-with-range.zip')
  writeFileSync(multiPath, multi.bytes)
  assert.equal(run('unzip', ['-t', multiPath]).status, 0, 'multi ZIP + Range must still pass unzip -t')
  console.log(`[evidence] Range ignored: 6 malformed/multi-range headers + ZIP + multi-selection ZIP all answer 200 with full bodies`)
})

// --- [31] Range: HEAD parity ---------------------------------------------------

test('[31] HEAD with Range mirrors 206/416/200 headers without a body', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.hello] })
  const get206 = await request(url, { headers: { Range: 'bytes=0-3' } })
  const head206 = await request(url, { method: 'HEAD', headers: { Range: 'bytes=0-3' } })
  assert.equal(head206.status, 206, `HEAD Range must be 206; got ${head206.status}\nrepro: ${repro(url, { method: 'HEAD', headers: { Range: 'bytes=0-3' } })}`)
  assert.equal(head206.bytes.length, 0, 'HEAD 206 must not return a body')
  for (const name of ['content-range', 'content-length', 'accept-ranges', 'content-type', 'content-disposition', 'cache-control', 'x-content-type-options']) {
    assert.equal(head206.header(name), get206.header(name), `HEAD 206 must repeat GET's ${name}`)
  }

  const head416 = await request(url, { method: 'HEAD', headers: { Range: 'bytes=12-' } })
  assert.equal(head416.status, 416, `HEAD unsatisfiable range must be 416; got ${head416.status}`)
  assert.equal(head416.header('content-range'), 'bytes */12', 'HEAD 416 content-range')
  assert.equal(head416.header('accept-ranges'), 'bytes', 'HEAD 416 accept-ranges')
  assert.equal(head416.bytes.length, 0, 'HEAD 416 must not return a body')

  const headIgnored = await request(url, { method: 'HEAD', headers: { Range: 'bytes=abc' } })
  assert.equal(headIgnored.status, 200, 'HEAD malformed Range must be 200')
  assert.equal(headIgnored.header('content-length'), String(HELLO_BYTES.length), 'HEAD malformed Range: full content-length')
  assert.equal(headIgnored.header('content-range'), undefined, 'HEAD malformed Range: no content-range')
  assert.equal(headIgnored.bytes.length, 0, 'HEAD must not return a body')

  const zipUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget] })
  const headZip = await request(zipUrl, { method: 'HEAD', headers: { Range: 'bytes=0-3' } })
  assert.equal(headZip.status, 200, 'HEAD ZIP + Range must be 200')
  assert.equal(headZip.header('content-type'), 'application/zip')
  assert.equal(headZip.header('content-range'), undefined, 'HEAD ZIP + Range must not carry content-range')
  assert.equal(headZip.bytes.length, 0, 'HEAD ZIP must not return a body')
  console.log('[evidence] HEAD + Range: 206/416/200 headers match GET, zero body')
})

// --- [32] Range: caps, auth and preview permission unchanged -------------------

test('[32] Range leaves caps, authentication and single-file preview permission unchanged', async () => {
  // A huge file stays 413 even when only one byte is requested (the cap is on the full size).
  const hugeUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['huge-sparse.bin'] })
  const huge = await request(hugeUrl, { headers: { Range: 'bytes=0-0' } })
  const hugeBody = assertError(huge, 413, 'too-large', hugeUrl, { headers: { Range: 'bytes=0-0' } })
  assert.equal(hugeBody.limit, LIMITS.maxFileBytes, 'huge file + Range still reports the file limit')
  assert.equal(huge.header('content-range'), undefined, '413 must not carry content-range')

  // Anonymous Range is still 401.
  const anon = await request(buildUrl({ sessionId: MAIN, paths: [FILES.hello] }), { headers: { Range: 'bytes=0-3' }, cookies: false })
  assert.equal(anon.status, 401, `anonymous Range must be 401; got ${anon.status}`)

  // A file outside the workspace keeps preview permission, so Range works on it too.
  const outsideUrl = buildUrl({ sessionId: MAIN, paths: [FILES.outsideFile] })
  const outside = await request(outsideUrl, { headers: { Range: 'bytes=0-2' } })
  assert.equal(outside.status, 206, `outside file + Range must be 206 (preview permission); got ${outside.status}\nrepro: ${repro(outsideUrl, { headers: { Range: 'bytes=0-2' } })}`)
  assert.equal(outside.header('content-range'), 'bytes 0-2/7', 'outside file range content-range')
  assert.equal(outside.text(), 'sec', 'outside file range bytes')
  console.log('[evidence] Range constraints: huge file + Range -> 413 (limit 512MiB); anon -> 401; outside preview file -> 206')
})

// --- [33] kind=list: structure, ordering, types, mtime ---------------------------

test('[33] kind=list returns the directory details in code-point order with sizes and mtimes', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.v5], kind: 'list' })
  const response = await request(url)
  assert.equal(response.status, 200, `kind=list must be 200; got ${response.status} body=${response.text().slice(0, 200)}\nrepro: ${repro(url)}`)
  assert.match(response.header('content-type') ?? '', /^application\/json/u, 'list must be JSON')
  assert.equal(response.header('cache-control'), 'no-store', 'list must be no-store')
  assert.equal(response.header('x-content-type-options'), 'nosniff', 'list must be nosniff')
  const bodyText = response.text()
  assert.equal(response.header('content-length'), String(Buffer.byteLength(bodyText, 'utf8')), 'list must carry content-length equal to the JSON body')
  assertNoDownloadHeaders(response, 'kind=list')

  const listing = JSON.parse(bodyText)
  assert.equal(listing.path, V5, 'list path must be the canonical absolute path of the target')
  assert.equal(listing.truncated, false, 'v5 has 12 children, below the default cap: truncated must be false')

  const expected = expectedListing(V5)
  assert.deepEqual(expected.map((entry) => entry.name), ['B.txt', 'Z.txt', 'a.txt', 'alpha.txt', 'broken-link', 'dir-a', 'dir-b', 'empty.txt', 'known.txt', 'link-to-dir', 'link-to-file', '中文.txt'], 'fixture anchor: code-point order (B < Z < a < 中文)')
  assert.deepEqual(listingShape(listing.entries), expected, 'entries must match the filesystem model: names, types, sizes')
  assert.deepEqual(expected.map((entry) => entry.type), ['file', 'file', 'file', 'file', 'other', 'directory', 'directory', 'file', 'file', 'directory', 'file', 'file'], 'fixture anchor: symlinks report the target type, broken links are other')

  // size only on regular files (symlinks to a file report the target size).
  for (const entry of listing.entries) {
    if (entry.type === 'file') {
      assert.equal(typeof entry.size, 'number', `file entry ${entry.name} must carry a numeric size`)
    } else {
      assert.equal(entry.size, undefined, `${entry.type} entry ${entry.name} must not carry size`)
    }
  }

  // mtimeMs: the pinned fixture file matches exactly; every entry with a resolvable
  // target carries a finite epoch-ms number; the broken link's target cannot be stat'ed.
  const byName = new Map(listing.entries.map((entry) => [entry.name, entry]))
  assert.equal(byName.get('known.txt').mtimeMs, KNOWN_MTIME_MS, 'known.txt mtimeMs must equal the pinned fixture mtime')
  for (const entry of listing.entries) {
    if (entry.name === 'broken-link') {
      assert.equal(entry.mtimeMs, undefined, 'broken-link has no target mtime and must omit mtimeMs')
    } else {
      assert.equal(typeof entry.mtimeMs, 'number', `${entry.name} must carry a numeric mtimeMs`)
      assert.ok(Number.isFinite(entry.mtimeMs) && entry.mtimeMs > 1e12, `${entry.name}: mtimeMs must be a plausible epoch-ms value; got ${entry.mtimeMs}`)
    }
  }
  // The symlink entries report the target's metadata (same mtime as the target file).
  assert.equal(byName.get('link-to-file').mtimeMs, byName.get('a.txt').mtimeMs, 'link-to-file reports the target file mtime')
  assert.equal(byName.get('link-to-dir').mtimeMs, byName.get('dir-a').mtimeMs, 'link-to-dir reports the target directory mtime')

  // Absolute path spelling reaches the same listing.
  const absoluteUrl = buildUrl({ sessionId: MAIN, paths: [V5], kind: 'list' })
  const absolute = await request(absoluteUrl)
  assert.equal(absolute.status, 200, 'kind=list with an absolute path must be 200')
  assert.deepEqual(JSON.parse(absolute.text()), listing, 'absolute and relative spellings must return the same listing')

  // tree: symlinks to files (including one pointing outside the workspace) are listed
  // as files with the target's size; directories carry no size.
  const treeUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], kind: 'list' })
  const tree = await request(treeUrl)
  assert.equal(tree.status, 200, `kind=list on tree must be 200; got ${tree.status}`)
  const treeListing = JSON.parse(tree.text())
  assert.deepEqual(listingShape(treeListing.entries), expectedListing(TREE), 'tree listing must match the filesystem model')
  assert.equal(treeListing.truncated, false, 'tree has 10 children, below the default cap')
  const treeByName = new Map(treeListing.entries.map((entry) => [entry.name, entry]))
  assert.equal(treeByName.get('link-to-hello.txt').type, 'file', 'a symlink to a file is reported as file')
  assert.equal(treeByName.get('link-to-hello.txt').size, 12, 'a symlink to a file reports the target size')
  assert.equal(treeByName.get('escape-link.txt').type, 'file', 'a symlink outside the workspace still reports its target type')
  console.log(`[evidence] kind=list: v5 -> ${listing.entries.length} entries in code-point order, known.txt mtimeMs=${byName.get('known.txt').mtimeMs}, symlink types + sizes match, tree -> ${treeListing.entries.length} entries`)
})

// --- [34] kind=list: fence, errors, HEAD ---------------------------------------

test('[34] kind=list is fenced to the workspace and mirrors its errors on HEAD', async () => {
  const cases = [
    ['outside directory (relative)', { sessionId: MAIN, paths: ['../outside'], kind: 'list' }, 403, 'outside-workspace'],
    ['parent directory', { sessionId: MAIN, paths: ['..'], kind: 'list' }, 403, 'outside-workspace'],
    ['outside directory (absolute)', { sessionId: MAIN, paths: [fx.workspace.outside], kind: 'list' }, 403, 'outside-workspace'],
    ['missing directory', { sessionId: MAIN, paths: ['v5/nope'], kind: 'list' }, 404, 'not-found'],
    ['regular file', { sessionId: MAIN, paths: [FILES.hello], kind: 'list' }, 409, 'not-directory'],
    ['symlink to a file', { sessionId: MAIN, paths: [FILES.symlink], kind: 'list' }, 409, 'not-directory'],
    ['two paths', { sessionId: MAIN, paths: [FILES.v5, FILES.zipTarget], kind: 'list' }, 400, 'invalid-params'],
    ['the same path twice', { sessionId: MAIN, paths: [FILES.v5, FILES.v5], kind: 'list' }, 400, 'invalid-params'],
  ]
  for (const [label, params, status, code] of cases) {
    const url = buildUrl(params)
    const response = await request(url)
    assertError(response, status, code, url)
    const head = await request(url, { method: 'HEAD' })
    assert.equal(head.status, status, `HEAD must mirror the GET refusal (${status}) for ${label}; got ${head.status}`)
    assert.equal(head.bytes.length, 0, `HEAD must not return a body for ${label}`)
  }

  // HEAD on a directory mirrors the JSON headers and content-length with no body.
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.v5], kind: 'list' })
  const get = await request(url)
  const head = await request(url, { method: 'HEAD' })
  assert.equal(head.status, 200, `HEAD kind=list must be 200; got ${head.status}`)
  assert.equal(head.bytes.length, 0, 'HEAD kind=list must not return a body')
  for (const name of ['content-type', 'content-length', 'cache-control', 'x-content-type-options']) {
    assert.equal(head.header(name), get.header(name), `HEAD kind=list must repeat GET's ${name}`)
  }
  assert.equal(head.header('content-length'), String(Buffer.byteLength(get.text(), 'utf8')), 'HEAD kind=list content-length equals the GET JSON size')
  console.log('[evidence] kind=list errors: 403/404/409/400 on GET and HEAD; HEAD repeats the JSON headers with no body')
})

// --- [35] kind=list ignores exclude and Range -----------------------------------

test('[35] kind=list ignores exclude and Range (the listing reflects the real directory)', async () => {
  const plainUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v5], kind: 'list' })
  const plain = await request(plainUrl)
  assert.equal(plain.status, 200, 'baseline list must be 200')

  const excludedUrl = buildUrl({
    sessionId: MAIN,
    paths: [FILES.v5],
    kind: 'list',
    excludes: ['a.txt', 'dir-a', 'B.txt', 'node_modules'],
  })
  const excluded = await request(excludedUrl)
  assert.equal(excluded.status, 200, `kind=list with exclude must be 200; got ${excluded.status}\nrepro: ${repro(excludedUrl)}`)
  assert.deepEqual(JSON.parse(excluded.text()), JSON.parse(plain.text()), 'exclude must not change the listing')

  // tree + exclude=node_modules still lists node_modules (the listing ignores exclusion).
  const treeUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], kind: 'list', excludes: ['node_modules', '.git', '__pycache__'] })
  const tree = await request(treeUrl)
  assert.equal(tree.status, 200, 'kind=list on tree with excludes must be 200')
  const treeListing = JSON.parse(tree.text())
  assert.ok(treeListing.entries.some((entry) => entry.name === 'node_modules'), 'the listing must still contain node_modules')
  assert.equal(treeListing.entries.length, expectedListing(TREE).length, 'the listing must keep every child')

  // Range is ignored as well: full JSON body, no 206/416.
  const ranged = await request(plainUrl, { headers: { Range: 'bytes=0-3' } })
  assert.equal(ranged.status, 200, `kind=list + Range must be 200; got ${ranged.status}`)
  assert.equal(ranged.header('content-range'), undefined, 'kind=list + Range must not carry content-range')
  assert.deepEqual(JSON.parse(ranged.text()), JSON.parse(plain.text()), 'kind=list + Range must return the full JSON')
  const unsatisfiable = await request(plainUrl, { headers: { Range: 'bytes=99999-' } })
  assert.equal(unsatisfiable.status, 200, 'kind=list + unsatisfiable Range is still 200 (Range ignored)')
  console.log('[evidence] kind=list ignores exclude and Range: identical full JSON for both, node_modules still listed')
})

// --- [36] maxEntries config: valid cap via live patch edit ------------------------

test('[36] maxEntries caps kind=list and the ZIP pre-scan through a live patch edit', async () => {
  const pidBefore = instancePid()
  await waitForDefaultCap('precondition')

  // maxEntries=5: list is truncated to the first 5 code-point names; ZIP refuses.
  writeWorkspaceConfig(['maxEntries: 5'])
  const truncated = await waitForListing((listing) => listing.truncated === true && listing.entries.length === 5, { label: 'maxEntries=5 list' })
  assert.equal(instancePid(), pidBefore, 'the config must apply through HMR without restarting the instance')
  assert.deepEqual(truncated.listing.entries.map((entry) => entry.name), ['B.txt', 'Z.txt', 'a.txt', 'alpha.txt', 'broken-link'], 'truncated listing keeps the first 5 code-point names')
  assert.equal(truncated.listing.truncated, true, 'truncated flag must be true')
  assert.equal(truncated.listing.path, V5, 'truncated listing keeps the canonical path')

  const treeTruncated = await request(buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], kind: 'list' }))
  assert.equal(treeTruncated.status, 200, 'tree list with maxEntries=5 must be 200')
  const treeListing = JSON.parse(treeTruncated.text())
  assert.equal(treeListing.entries.length, 5, 'tree list must be truncated to 5 entries')
  assert.equal(treeListing.truncated, true, 'tree list must report truncated')
  const smallDir = await request(buildUrl({ sessionId: MAIN, paths: ['v5/dir-a'], kind: 'list' }))
  assert.equal(smallDir.status, 200, 'small directory list must be 200')
  assert.deepEqual({ entries: JSON.parse(smallDir.text()).entries.length, truncated: JSON.parse(smallDir.text()).truncated }, { entries: 1, truncated: false }, 'a directory with 1 child is not truncated by maxEntries=5')

  // ZIP pre-scan uses the same cap: v5 has 10 archive entries (> 5) -> 413 with limit=5.
  const zipUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v5] })
  const zip = await request(zipUrl)
  const zipBody = assertError(zip, 413, 'too-large', zipUrl)
  assert.equal(zipBody.limit, 5, `ZIP over maxEntries=5 must report limit 5; got ${JSON.stringify(zipBody)}`)
  const headZip = await request(zipUrl, { method: 'HEAD' })
  assert.equal(headZip.status, 413, 'HEAD ZIP over maxEntries must be 413')
  assertNoDownloadHeaders(headZip, 'HEAD 413 under maxEntries')
  const treeZipUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget] })
  const treeZipBody = assertError(await request(treeZipUrl), 413, 'too-large', treeZipUrl)
  assert.equal(treeZipBody.limit, 5, 'tree ZIP over maxEntries=5 must report limit 5')
  // A multi-selection is summed against the same cap.
  const multiUrl = buildUrl({ sessionId: MAIN, paths: [FILES.hello, FILES.v5] })
  const multiBody = assertError(await request(multiUrl), 413, 'too-large', multiUrl)
  assert.equal(multiBody.limit, 5, 'multi-selection over maxEntries=5 must report limit 5')

  // Excluded entries do not count toward the cap: excluding 6 of the 10 archive
  // entries leaves 3 (B.txt, Z.txt, a.txt) -> 200 with excluded=6.
  const excludedUrl = buildUrl({
    sessionId: MAIN,
    paths: [FILES.v5],
    excludes: ['dir-a', 'dir-b', 'alpha.txt', 'known.txt', 'empty.txt', '中文.txt'],
  })
  const excluded = await request(excludedUrl)
  assert.equal(excluded.status, 200, `ZIP under maxEntries=5 with 6 excluded entries must be 200; got ${excluded.status} body=${excluded.text().slice(0, 200)}\nrepro: ${repro(excludedUrl)}`)
  assert.equal(excluded.header('x-workspace-download-entries'), '3', 'excluded entries must not count toward maxEntries')
  assert.equal(excluded.header('x-workspace-download-excluded'), '6', 'excluded count')
  assert.equal(excluded.header('x-workspace-download-skipped-symlinks'), '3', 'symlink count')

  // A single-file download is not affected by maxEntries.
  const file = await request(buildUrl({ sessionId: MAIN, paths: [FILES.hello] }))
  assert.equal(file.status, 200, 'single-file download must stay 200 under maxEntries=5')
  assert.equal(sha256(file.bytes), fileSha256(HELLO), 'single-file bytes unchanged under maxEntries=5')

  // Lower bound: maxEntries=1 is accepted; list returns 1 entry, ZIP refuses with limit 1.
  writeWorkspaceConfig(['maxEntries: 1'])
  const one = await waitForListing((listing) => listing.truncated === true && listing.entries.length === 1, { label: 'maxEntries=1 list' })
  assert.deepEqual(one.listing.entries.map((entry) => entry.name), ['B.txt'], 'maxEntries=1 keeps only the first name')
  const oneZipBody = assertError(await request(zipUrl), 413, 'too-large', zipUrl)
  assert.equal(oneZipBody.limit, 1, 'ZIP over maxEntries=1 must report limit 1')

  // Boundary: the list cap counts direct children (12) while the ZIP cap counts archive
  // entries (10) — maxEntries=11 truncates the listing but still allows the archive.
  writeWorkspaceConfig(['maxEntries: 11'])
  const eleven = await waitForListing((listing) => listing.truncated === true && listing.entries.length === 11, { label: 'maxEntries=11 list' })
  assert.equal(eleven.listing.entries.length, 11, 'maxEntries=11 truncates the 12-child listing to 11')
  const elevenZip = await request(zipUrl)
  assert.equal(elevenZip.status, 200, `v5 ZIP has 10 archive entries, below maxEntries=11; got ${elevenZip.status} body=${elevenZip.text().slice(0, 200)}`)
  assert.equal(elevenZip.header('x-workspace-download-entries'), '10', 'v5 archive has 10 entries')

  restorePatch()
  await waitForDefaultCap('restore after maxEntries tests')
  assertCleanBootLog('maxEntries live edits')
  console.log(`[evidence] maxEntries=5 via live HMR (pid unchanged): list truncated to 5, tree ZIP 413 limit=5, v5 ZIP 413 limit=5, multi 413 limit=5, 6 excluded -> 3 entries 200; maxEntries=1 -> limit=1; maxEntries=11 -> list truncated/10-entry ZIP 200; restored []`)
})

// --- [37] maxEntries + filesTree takeover coexist --------------------------------

test('[37] maxEntries and filesTree: takeover coexist in one config row', async () => {
  const pidBefore = instancePid()
  await waitForDefaultCap('precondition')
  writeWorkspaceConfig(['filesTree: takeover', 'maxEntries: 5'])
  // Both settings must take effect from the same reload: the page boot marker flips to
  // takeover and the listing is capped at 5.
  const marker = await waitForFilesTreeMarker('takeover', { timeoutMs: 15000 })
  assert.equal(marker.raw, markerRaw('takeover'), `combined config must inject filesTree=takeover; got ${marker.raw}`)
  const capped = await waitForListing((listing) => listing.truncated === true && listing.entries.length === 5, { label: 'combined config list' })
  assert.equal(capped.listing.entries.length, 5, 'maxEntries=5 must still cap the listing next to filesTree=takeover')
  assert.equal(instancePid(), pidBefore, 'combined config applies through HMR without a restart')
  assertCleanBootLog('combined filesTree+maxEntries')

  restorePatch()
  const safe = await waitForFilesTreeMarker('safe', { timeoutMs: 15000 })
  assert.equal(safe.raw, markerRaw('safe'), 'restoring [] must bring the boot marker back to safe')
  await waitForDefaultCap('restore after combined config')
  console.log('[evidence] filesTree=takeover + maxEntries=5 coexist: boot marker carries filesTree=takeover and list capped at 5 from one config row; [] restores both')
})

// --- [38] invalid maxEntries values fall back to the default cap --------------------

test('[38] invalid maxEntries values fall back to the default entry cap', async () => {
  const pidBefore = instancePid()
  const zipUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v5] })
  const treeZipUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget] })
  const invalidValues = [
    ['0', '0'],
    ['70000', '70000'],
    ["'abc'", 'abc'],
    ['null', 'null'],
    ['-1', '-1'],
    ['3.5', '3.5'],
  ]
  for (const [yaml, label] of invalidValues) {
    // First switch to a valid cap, so "back to default" below is a real transition and
    // not a stale state from the previous invalid value.
    writeWorkspaceConfig(['maxEntries: 5'])
    await waitForListing((listing) => listing.truncated === true && listing.entries.length === 5, { label: `maxEntries=5 before invalid ${label}` })

    writeWorkspaceConfig([`maxEntries: ${yaml}`])
    const fallback = await waitForDefaultCap(`invalid maxEntries=${label} fallback`)
    assert.equal(fallback.listing.truncated, false, `invalid maxEntries=${label} must fall back to the default cap (not 5): truncated must be false`)
    assert.equal(fallback.listing.entries.length, 12, `invalid maxEntries=${label}: all 12 v5 children must be listed`)
    assert.equal(instancePid(), pidBefore, `invalid maxEntries=${label} must reload through HMR without a restart`)
    const zip = await request(zipUrl)
    assert.equal(zip.status, 200, `invalid maxEntries=${label}: ZIP under the default cap must be 200; got ${zip.status} body=${zip.text().slice(0, 200)}`)
    assert.equal(zip.header('x-workspace-download-entries'), '10', 'v5 ZIP has 10 entries under the default cap')
    const treeZip = await request(treeZipUrl)
    assert.equal(treeZip.status, 200, `invalid maxEntries=${label}: tree ZIP under the default cap must be 200; got ${treeZip.status}`)
    assertCleanBootLog(`invalid maxEntries=${label}`)
  }
  restorePatch()
  await waitForDefaultCap('restore after invalid values')
  console.log(`[evidence] invalid maxEntries (${invalidValues.map(([, label]) => label).join(', ')}): each falls back to the default cap (12-entry list not truncated, 10-entry v5 ZIP 200); no restart; [] restored`)
})
