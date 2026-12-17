/**
 * e2e suite for v0.4.0 host features (SPEC.md §2.8/§2.9/§2.10):
 *
 * - multi-selection: repeated `path` → one ZIP, layout, dedupe, collisions, fence,
 *   symlink member, HEAD parity, `kind=file` refusal;
 * - `exclude`: subtree exclusion, multi-select, invalid values, count header,
 *   excluded symlinks counted as excluded, explicit top-level path kept, cap exemption;
 * - pre-scan statistics headers: entries / total-bytes / skipped-symlinks / excluded
 *   on HEAD and GET, shrink under exclude, absent on single-file and 413 responses;
 * - HEAD zero-read: a directory holding an unreadable file answers HEAD with correct
 *   statistics but cannot produce a valid archive body.
 *
 * Expected archive contents and statistics are derived from the fixture tree with a
 * small independent model (walkArchive / multiModel), so a fixture change cannot
 * silently turn an assertion into a tautology; a few anchor numbers are also pinned
 * literally to catch a model that drifts with the implementation.
 */
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test as nodeTest } from 'node:test'

import {
  ARTIFACTS,
  BASE_URL,
  COOKIE_JAR,
  LIMITS,
  ROOT,
  ROUTE,
  downloadUrl,
  extractZip,
  fileSha256,
  fixtures,
  listZipEntries,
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
const testWithOptions = (name, options, fn) =>
  nodeTest(name, skipReason ? { skip: skipReason } : options, fn)

const fx = INSTANCE ? fixtures() : { root: ROOT, workspace: {}, main: {}, limits: {}, files: {}, excludeFixture: { defaultExcludes: [] } }
const MAIN = fx.main.sessionId
const LIMITS_SESSION = fx.limits.sessionId
const WORKSPACE = fx.workspace.main
const LIMITS_WORKSPACE = fx.workspace.limits
const FILES = fx.files ?? {}
const TREE = path.join(WORKSPACE, 'tree')
const V4 = path.join(WORKSPACE, 'v4')
const LIMITS_ROOT = LIMITS_WORKSPACE
const DEFAULTS = fx.excludeFixture?.defaultExcludes ?? ['node_modules', '.git', '__pycache__']

if (INSTANCE) mkdirSync(ARTIFACTS, { recursive: true })

// --- independent archive model ------------------------------------------------

/** Codepoint order, the same ordering SPEC §3 asks the archive to use. */
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

/**
 * Walk a directory exactly like the archive scan should: at each level directories
 * first then files, both name-sorted; excluded names skip their whole subtree; symlinks
 * are skipped (or counted as excluded when their own name matches an exclude value).
 * @param dirAbs - directory on disk.
 * @param options - `exclude` segment names and the archive `prefix` to mount under.
 * @returns entry names in archive order plus the statistics the route should report.
 */
function walkArchive(dirAbs, { exclude = [], prefix = '' } = {}) {
  const excludedNames = new Set(exclude)
  const entries = []
  const stats = { entryCount: 0, totalBytes: 0, skippedSymlinks: 0, excluded: 0 }
  const visit = (dir, pre) => {
    const directories = []
    const files = []
    for (const name of readdirSync(dir)) {
      if (excludedNames.has(name)) {
        stats.excluded += 1
        continue
      }
      const absolute = path.join(dir, name)
      const info = lstatSync(absolute)
      if (info.isSymbolicLink()) {
        stats.skippedSymlinks += 1
      } else if (info.isDirectory()) {
        directories.push(name)
      } else if (info.isFile()) {
        files.push(name)
      }
    }
    directories.sort(compare)
    files.sort(compare)
    for (const name of directories) {
      entries.push(`${pre}${name}/`)
      stats.entryCount += 1
      visit(path.join(dir, name), `${pre}${name}/`)
    }
    for (const name of files) {
      entries.push(`${pre}${name}`)
      stats.entryCount += 1
      stats.totalBytes += lstatSync(path.join(dir, name)).size
    }
  }
  visit(dirAbs, prefix)
  return { entries, ...stats }
}

/**
 * Model a multi-selection: top-level directories sorted by name, then top-level files
 * sorted by name; directory subtrees keep their archive-relative prefix.
 * @param items - `{ abs, top, type: 'dir'|'file' }` per selected target.
 * @param options - `exclude` names applied while scanning selected directories.
 */
function multiModel(items, { exclude = [] } = {}) {
  const directories = items.filter((item) => item.type === 'dir').sort((a, b) => compare(a.top, b.top))
  const files = items.filter((item) => item.type === 'file').sort((a, b) => compare(a.top, b.top))
  const entries = []
  const stats = { entryCount: 0, totalBytes: 0, skippedSymlinks: 0, excluded: 0 }
  for (const directory of directories) {
    entries.push(`${directory.top}/`)
    stats.entryCount += 1
    const subtree = walkArchive(directory.abs, { exclude, prefix: `${directory.top}/` })
    entries.push(...subtree.entries)
    stats.entryCount += subtree.entryCount
    stats.totalBytes += subtree.totalBytes
    stats.skippedSymlinks += subtree.skippedSymlinks
    stats.excluded += subtree.excluded
  }
  for (const file of files) {
    entries.push(file.top)
    stats.entryCount += 1
    stats.totalBytes += lstatSync(file.abs).size
  }
  return { entries, ...stats }
}

/** Build a download URL with repeated `path` and `exclude` parameters. */
function buildUrl({ sessionId, paths, kind, excludes = [] }) {
  const search = new URLSearchParams()
  search.set('sessionId', sessionId)
  for (const targetPath of paths) search.append('path', targetPath)
  if (kind !== undefined) search.set('kind', kind)
  for (const name of excludes) search.append('exclude', name)
  return `${ROUTE}?${search.toString()}`
}

/** A curl command that reproduces one request by hand. */
function repro(url, { cookies = true, method = 'GET' } = {}) {
  return `curl -i ${method === 'HEAD' ? '-I ' : ''}${cookies ? `-b ${COOKIE_JAR} ` : ''}'${BASE_URL}${url}'`
}

/** Parse the four archive statistics headers (numbers, or undefined when absent). */
function statsOf(response) {
  const read = (name) => {
    const value = response.header(name)
    return value === undefined ? undefined : Number(value)
  }
  return {
    entries: read('x-workspace-download-entries'),
    totalBytes: read('x-workspace-download-total-bytes'),
    skippedSymlinks: read('x-workspace-download-skipped-symlinks'),
    excluded: read('x-workspace-download-excluded'),
  }
}

/** The four headers a ZIP response must carry, as the model's statistics. */
function expectedStats(model) {
  return {
    entries: model.entryCount,
    totalBytes: model.totalBytes,
    skippedSymlinks: model.skippedSymlinks,
    excluded: model.excluded,
  }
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
function assertError(response, status, code, url) {
  assert.equal(response.status, status, `expected HTTP ${status} (${code}); got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(url)}`)
  return errorBody(response)
}

/** Save a downloaded archive under `.qa/e2e-artifacts`. */
function saveArtifact(name, bytes) {
  const target = path.join(ARTIFACTS, name)
  writeFileSync(target, bytes)
  return target
}

/** Assert a ZIP response's entries, order and statistics against a model. */
function assertZip(response, model, label) {
  assert.equal(response.header('content-type'), 'application/zip', `${label}: content-type must be application/zip`)
  assert.equal(response.header('x-content-type-options'), 'nosniff', `${label}: nosniff required`)
  assert.equal(response.header('cache-control'), 'no-store', `${label}: no-store required`)
  assert.deepEqual(statsOf(response), expectedStats(model), `${label}: statistics headers must match the fixture model`)
  const zipPath = saveArtifact(`${label}.zip`, response.bytes)
  const unzipTest = run('unzip', ['-t', zipPath])
  assert.equal(unzipTest.status, 0, `${label}: unzip -t failed:\n${unzipTest.stdout.toString('utf8')}`)
  const actualEntries = listZipEntries(zipPath)
  assert.deepEqual(actualEntries, model.entries, `${label}: archive entries must match the model in order\nrepro: unzip -Z1 ${zipPath}`)
  return zipPath
}

/** Assert the ZIP response has no statistics headers at all (single-file / 413). */
function assertNoStatsHeaders(response, label) {
  for (const name of [
    'x-workspace-download-entries',
    'x-workspace-download-total-bytes',
    'x-workspace-download-skipped-symlinks',
    'x-workspace-download-excluded',
  ]) {
    assert.equal(response.header(name), undefined, `${label}: ${name} must be absent; got ${response.header(name)}`)
  }
}

// --- [15] multi-selection: mixed file + directory + empty directory ------------

test('[15] a mixed multi-selection builds one ZIP with directories first, then files', async () => {
  const url = buildUrl({
    sessionId: MAIN,
    paths: [FILES.v4Alpha, FILES.v4Nested, FILES.v4Empty, FILES.v4Beta],
  })
  const response = await request(url)
  assert.equal(response.status, 200, `expected 200; got ${response.status} body=${response.text().slice(0, 300)}\nrepro: ${repro(url)}`)
  const disposition = parseDisposition(response.header('content-disposition'))
  assert.equal(disposition.extended, 'selection.zip', `multi-selection must be named selection.zip; got ${response.header('content-disposition')}`)
  assert.equal(response.header('content-length'), undefined, 'a streamed selection ZIP must not advertise content-length')

  const model = multiModel([
    { abs: path.join(V4, 'alpha.txt'), top: 'alpha.txt', type: 'file' },
    { abs: path.join(V4, 'nested'), top: 'nested', type: 'dir' },
    { abs: path.join(V4, 'empty'), top: 'empty', type: 'dir' },
    { abs: path.join(V4, 'beta.txt'), top: 'beta.txt', type: 'file' },
  ])
  // Depth-first within a directory subtree: `nested/a.txt` sorts before the `nested/deep/`
  // subdirectory (`a` < `d`), so the directories-first rule applies per parent directory.
  assert.deepEqual(model.entries, ['empty/', 'nested/', 'nested/deep/', 'nested/deep/c.txt', 'nested/a.txt', 'alpha.txt', 'beta.txt'], 'model anchor: dirs first per level, then files, name-sorted')
  assert.deepEqual(expectedStats(model), { entries: 7, totalBytes: 15, skippedSymlinks: 0, excluded: 0 }, 'model anchor: statistics')
  const zipPath = assertZip(response, model, 'v04-multi-mixed')

  // Contents travel under the right top-level name and the empty directory is preserved.
  const extractDir = path.join(ARTIFACTS, 'v04-multi-mixed-extract')
  rmSync(extractDir, { recursive: true, force: true })
  mkdirSync(extractDir, { recursive: true })
  extractZip(zipPath, extractDir)
  assert.equal(readFileSync(path.join(extractDir, 'alpha.txt'), 'utf8'), 'alpha\n')
  assert.equal(readFileSync(path.join(extractDir, 'nested', 'deep', 'c.txt'), 'utf8'), 'c\n')
  assert.ok(lstatSync(path.join(extractDir, 'empty')).isDirectory(), 'the selected empty directory must extract')
  console.log(`[evidence] multi-selection: ${model.entries.length} entries, ${model.totalBytes} bytes, unzip -t ok, selection.zip`)
})

// --- [16] kind=auto equals kind=zip; kind=file is refused for multi ------------

test('[16] kind=auto and kind=zip produce the same selection archive; kind=file + multi is 400', async () => {
  const paths = [FILES.v4Alpha, FILES.v4Nested]
  const autoUrl = buildUrl({ sessionId: MAIN, paths, kind: 'auto' })
  const zipUrl = buildUrl({ sessionId: MAIN, paths, kind: 'zip' })
  const auto = await request(autoUrl)
  const zipped = await request(zipUrl)
  assert.equal(auto.status, 200, `kind=auto multi must be 200; got ${auto.status}\nrepro: ${repro(autoUrl)}`)
  assert.equal(zipped.status, 200, `kind=zip multi must be 200; got ${zipped.status}\nrepro: ${repro(zipUrl)}`)
  assert.equal(auto.header('content-disposition'), zipped.header('content-disposition'), 'kind=auto and kind=zip must name the archive identically')
  assert.deepEqual(statsOf(auto), statsOf(zipped), 'kind=auto and kind=zip must report the same statistics')
  assert.deepEqual(listZipEntries(saveArtifact('v04-auto.zip', auto.bytes)), listZipEntries(saveArtifact('v04-zip.zip', zipped.bytes)), 'kind=auto and kind=zip must build the same archive')

  const fileUrl = buildUrl({ sessionId: MAIN, paths, kind: 'file' })
  assertError(await request(fileUrl), 400, 'invalid-params', fileUrl)
  // An empty path anywhere in the batch is invalid, and so is the missing path parameter.
  assertError(await request(buildUrl({ sessionId: MAIN, paths: [FILES.v4Alpha, ''] })), 400, 'invalid-params', buildUrl({ sessionId: MAIN, paths: [FILES.v4Alpha, ''] }))
  assertError(await request(`${ROUTE}?sessionId=${MAIN}&kind=zip`), 400, 'invalid-params', `${ROUTE}?sessionId=${MAIN}&kind=zip`)
  // HEAD applies the same parameter rules.
  assert.equal((await request(fileUrl, { method: 'HEAD' })).status, 400, 'HEAD kind=file + multi must be 400')
})

// --- [17] dedupe ------------------------------------------------------------

test('[17] repeated and differently spelled paths are deduplicated by canonical target', async () => {
  const absoluteAlpha = path.join(V4, 'alpha.txt')
  const sameFileUrl = buildUrl({
    sessionId: MAIN,
    paths: [FILES.v4Alpha, FILES.v4Alpha, absoluteAlpha],
  })
  const sameFile = await request(sameFileUrl)
  assert.equal(sameFile.status, 200, `dedupe request must be 200; got ${sameFile.status}\nrepro: ${repro(sameFileUrl)}`)
  assert.deepEqual(listZipEntries(saveArtifact('v04-dedupe-file.zip', sameFile.bytes)), ['alpha.txt'], 'the same file selected three ways must appear once')
  assert.deepEqual(statsOf(sameFile), { entries: 1, totalBytes: 6, skippedSymlinks: 0, excluded: 0 }, 'dedupe statistics')

  const sameDirUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v4Nested, `${FILES.v4Nested}/`] })
  const sameDir = await request(sameDirUrl)
  assert.equal(sameDir.status, 200, `dedupe directory request must be 200; got ${sameDir.status}\nrepro: ${repro(sameDirUrl)}`)
  assert.deepEqual(listZipEntries(saveArtifact('v04-dedupe-dir.zip', sameDir.bytes)), ['nested/', 'nested/deep/', 'nested/deep/c.txt', 'nested/a.txt'], 'a directory and its trailing-slash spelling must appear once')
  assert.deepEqual(statsOf(sameDir), { entries: 4, totalBytes: 4, skippedSymlinks: 0, excluded: 0 }, 'dedupe directory statistics')

  // Overlapping selections are NOT folded: the directory and its explicitly selected
  // child both stay (SPEC §2.8).
  const overlapUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v4Nested, `${FILES.v4Nested}/a.txt`] })
  const overlap = await request(overlapUrl)
  assert.equal(overlap.status, 200, `overlap request must be 200; got ${overlap.status}\nrepro: ${repro(overlapUrl)}`)
  assert.deepEqual(listZipEntries(saveArtifact('v04-overlap.zip', overlap.bytes)), ['nested/', 'nested/deep/', 'nested/deep/c.txt', 'nested/a.txt', 'a.txt'], 'overlap must keep both the directory and the explicitly selected child')
  assert.deepEqual(statsOf(overlap), { entries: 5, totalBytes: 6, skippedSymlinks: 0, excluded: 0 }, 'overlap statistics')
})

// --- [18] multi failures fail the whole request --------------------------------

test('[18] any bad member fails the whole selection before headers are produced', async () => {
  const cases = [
    ['directory outside the workspace', [FILES.v4Alpha, '../outside'], 403, 'outside-workspace'],
    ['missing member', [FILES.v4Alpha, 'v4/nope.txt'], 404, 'not-found'],
    ['symlink member', [FILES.v4Alpha, FILES.symlink], 409, 'not-regular-file'],
    ['two files with the same top-level name', [FILES.v4DupA, FILES.v4DupB], 400, 'invalid-params'],
    ['a file and a directory with the same top-level name', [FILES.v4Nested, FILES.v4OtherNested], 400, 'invalid-params'],
  ]
  for (const [label, paths, status, code] of cases) {
    const url = buildUrl({ sessionId: MAIN, paths })
    const response = await request(url)
    const body = assertError(response, status, code, url)
    assert.doesNotMatch(response.text(), /PK\u0003\u0004/u, `${label}: a failed selection must not return partial ZIP bytes`)
    if (code === 'not-regular-file') {
      assert.equal(body.kind, 'symlink', `${label}: the 409 body must name the symlink kind`)
    }
    // HEAD takes the same decision and produces no body at all.
    const head = await request(url, { method: 'HEAD' })
    assert.equal(head.status, status, `HEAD must mirror the GET refusal (${status}) for ${label}; got ${head.status}`)
    assert.equal(head.bytes.length, 0, `HEAD must not return a body for ${label}`)
  }
})

// --- [19] selected files keep preview permission; directories stay fenced -------

test('[19] a selected file outside the workspace is allowed, a selected directory is not', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: [FILES.v4Alpha, FILES.outsideFile] })
  const response = await request(url)
  assert.equal(response.status, 200, `a selected file outside the workspace follows preview permission (SPEC §2.8); got ${response.status} body=${response.text().slice(0, 200)}\nrepro: ${repro(url)}`)
  assert.deepEqual(listZipEntries(saveArtifact('v04-outside-file.zip', response.bytes)), ['alpha.txt', 'secret.txt'], 'the outside file is mounted at the archive root under its basename')
  assert.deepEqual(statsOf(response), { entries: 2, totalBytes: 13, skippedSymlinks: 0, excluded: 0 }, 'statistics for the outside-file selection')

  const outsideDirUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v4Alpha, FILES.outsideDir] })
  assertError(await request(outsideDirUrl), 403, 'outside-workspace', outsideDirUrl)
  assert.equal((await request(outsideDirUrl, { method: 'HEAD' })).status, 403, 'HEAD multi with an outside directory must be 403')
})

// --- [20] exclude on one directory ---------------------------------------------

test('[20] exclude drops matching names and their subtrees, counting excluded entries', async () => {
  // Baseline: no exclude → every entry included (behaviour unchanged from v0.3).
  const plainUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget] })
  const plain = await request(plainUrl)
  assert.equal(plain.status, 200, `tree ZIP must be 200; got ${plain.status}\nrepro: ${repro(plainUrl)}`)
  const plainModel = walkArchive(TREE)
  assert.deepEqual(expectedStats(plainModel), { entries: 21, totalBytes: 104, skippedSymlinks: 3, excluded: 0 }, 'model anchor: tree without exclude')
  assertZip(plain, plainModel, 'v04-tree-plain')
  for (const name of ['node_modules/pkg/index.js', '.git/HEAD', '__pycache__/mod.pyc', 'subnode_modules/keep.txt']) {
    assert.ok(plainModel.entries.includes(name), `without exclude the archive must contain ${name}`)
  }

  // exclude=node_modules: the directory and its whole subtree go away; `subnode_modules` is
  // not a match (exact segment name), and the symlink named node_modules counts as
  // excluded instead of skipped.
  const excludeUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], excludes: ['node_modules'] })
  const excluded = await request(excludeUrl)
  assert.equal(excluded.status, 200, `exclude=node_modules must be 200; got ${excluded.status}\nrepro: ${repro(excludeUrl)}`)
  const excludedModel = walkArchive(TREE, { exclude: ['node_modules'] })
  assert.deepEqual(expectedStats(excludedModel), { entries: 15, totalBytes: 66, skippedSymlinks: 2, excluded: 3 }, 'model anchor: tree with exclude=node_modules')
  assertZip(excluded, excludedModel, 'v04-tree-exclude-node_modules')
  assert.ok(excludedModel.entries.includes('subnode_modules/keep.txt'), 'a directory whose name merely contains node_modules must stay')
  assert.ok(!excludedModel.entries.some((entry) => entry === 'node_modules/' || entry.startsWith('node_modules/')), 'node_modules subtree must be gone')
  assert.ok(!excludedModel.entries.some((entry) => entry === 'nested/node_modules/' || entry.startsWith('nested/node_modules/')), 'nested node_modules subtree must be gone')
  assert.equal(statsOf(excluded).skippedSymlinks, 2, 'the excluded symlink counts as excluded, not as a skipped symlink')
  assert.equal(statsOf(excluded).excluded, 3, 'excluded counts the two node_modules dirs and the node_modules symlink')

  // The three client-default excludes together.
  const defaultsUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], excludes: DEFAULTS })
  const defaults = await request(defaultsUrl)
  assert.equal(defaults.status, 200, `default excludes must be 200; got ${defaults.status}\nrepro: ${repro(defaultsUrl)}`)
  const defaultsModel = walkArchive(TREE, { exclude: DEFAULTS })
  assert.deepEqual(expectedStats(defaultsModel), { entries: 9, totalBytes: 34, skippedSymlinks: 2, excluded: 6 }, 'model anchor: tree with default excludes')
  assertZip(defaults, defaultsModel, 'v04-tree-default-excludes')
  console.log(`[evidence] exclude: tree plain 21 entries/104B -> exclude=node_modules 15/66B (excluded=3) -> defaults 9/34B (excluded=6, skipped=2)`)
})

// --- [21] exclude on the whole workspace --------------------------------------

test('[21] default excludes shrink the whole-workspace archive the same way', async () => {
  const url = buildUrl({ sessionId: MAIN, paths: ['.'], excludes: DEFAULTS })
  const response = await request(url)
  assert.equal(response.status, 200, `whole workspace with defaults must be 200; got ${response.status}\nrepro: ${repro(url)}`)
  const model = walkArchive(WORKSPACE, { exclude: DEFAULTS })
  assert.deepEqual(expectedStats(model), { entries: 38, totalBytes: 127, skippedSymlinks: 5, excluded: 7 }, 'model anchor: workspace with default excludes')
  assertZip(response, model, 'v04-workspace-default-excludes')
  assert.ok(!model.entries.some((entry) => entry === 'node_modules/' || entry === 'tree/node_modules/' || entry === 'tree/.git/' || entry === 'tree/__pycache__/'), 'default-excluded names must be gone at every depth')

  // Without exclude the same request keeps everything: "未传 exclude 行为不变".
  const plainUrl = buildUrl({ sessionId: MAIN, paths: ['.'] })
  const plain = await request(plainUrl)
  assert.equal(plain.status, 200, `whole workspace without exclude must be 200; got ${plain.status}\nrepro: ${repro(plainUrl)}`)
  const plainModel = walkArchive(WORKSPACE)
  assert.deepEqual(statsOf(plain), expectedStats(plainModel), 'without exclude every entry is included and excluded=0')
  assert.equal(statsOf(plain).excluded, 0, 'excluded must be 0 when exclude is not passed')
  assert.ok(plainModel.entries.includes('tree/node_modules/pkg/index.js'), 'without exclude, node_modules content is part of the archive')
  console.log(`[evidence] exclude on workspace root: default excludes -> entries=${model.entryCount}, bytes=${model.totalBytes}, excluded=${model.excluded}; plain -> entries=${plainModel.entryCount}, excluded=0`)
})

// --- [22] exclude on a multi-selection ------------------------------------------

test('[22] exclude applies to every selected directory in a multi-selection', async () => {
  const url = buildUrl({
    sessionId: MAIN,
    paths: [FILES.hello, FILES.v4Nested],
    excludes: ['node_modules', '.git', '__pycache__'],
  })
  const response = await request(url)
  assert.equal(response.status, 200, `multi + exclude must be 200; got ${response.status}\nrepro: ${repro(url)}`)
  const model = multiModel(
    [
      { abs: path.join(WORKSPACE, FILES.hello), top: 'hello.txt', type: 'file' },
      { abs: path.join(V4, 'nested'), top: 'nested', type: 'dir' },
    ],
    { exclude: DEFAULTS },
  )
  assert.deepEqual(model.entries, ['nested/', 'nested/deep/', 'nested/deep/c.txt', 'nested/a.txt', 'hello.txt'], 'model anchor: multi with excludes')
  assert.deepEqual(expectedStats(model), { entries: 5, totalBytes: 16, skippedSymlinks: 0, excluded: 0 }, 'model anchor: multi with excludes statistics')
  assertZip(response, model, 'v04-multi-exclude')

  // Excluding a directory inside a selected tree: tree + v4/alpha.txt.
  const mixedUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget, FILES.v4Alpha], excludes: ['node_modules'] })
  const mixed = await request(mixedUrl)
  assert.equal(mixed.status, 200, `multi tree + exclude must be 200; got ${mixed.status}\nrepro: ${repro(mixedUrl)}`)
  const mixedModel = multiModel(
    [
      { abs: TREE, top: 'tree', type: 'dir' },
      { abs: path.join(V4, 'alpha.txt'), top: 'alpha.txt', type: 'file' },
    ],
    { exclude: ['node_modules'] },
  )
  assert.deepEqual(expectedStats(mixedModel), { entries: 17, totalBytes: 72, skippedSymlinks: 2, excluded: 3 }, 'model anchor: tree (exclude node_modules) + alpha.txt')
  assertZip(mixed, mixedModel, 'v04-multi-tree-exclude')
})

// --- [23] exclude never applies to an explicitly selected top-level target -------

test('[23] an explicitly selected top-level target survives its own exclude name', async () => {
  // Selected node_modules directory: kept whole even though exclude=node_modules.
  const url = buildUrl({
    sessionId: MAIN,
    paths: [FILES.treeNodeModules, FILES.hello],
    excludes: ['node_modules'],
  })
  const response = await request(url)
  assert.equal(response.status, 200, `explicitly selected node_modules must stay; got ${response.status} body=${response.text().slice(0, 200)}\nrepro: ${repro(url)}`)
  const model = multiModel(
    [
      { abs: path.join(TREE, 'node_modules'), top: 'node_modules', type: 'dir' },
      { abs: path.join(TREE, 'hello.txt'), top: 'hello.txt', type: 'file' },
    ],
    { exclude: ['node_modules'] },
  )
  assert.deepEqual(model.entries, ['node_modules/', 'node_modules/pkg/', 'node_modules/pkg/index.js', 'node_modules/pkg/readme.md', 'hello.txt'], 'model anchor: explicit node_modules top-level')
  assert.deepEqual(expectedStats(model), { entries: 5, totalBytes: 44, skippedSymlinks: 0, excluded: 0 }, 'model anchor: explicit node_modules statistics')
  assertZip(response, model, 'v04-explicit-top-level')

  // Selected file hello.txt + selected tree with exclude=hello.txt: the top-level
  // hello.txt stays, the scanned tree/hello.txt child is excluded.
  const shadowUrl = buildUrl({ sessionId: MAIN, paths: [FILES.hello, FILES.zipTarget], excludes: ['hello.txt'] })
  const shadow = await request(shadowUrl)
  assert.equal(shadow.status, 200, `selected hello.txt + tree with exclude=hello.txt must be 200; got ${shadow.status}\nrepro: ${repro(shadowUrl)}`)
  const shadowModel = multiModel(
    [
      { abs: path.join(TREE, 'hello.txt'), top: 'hello.txt', type: 'file' },
      { abs: TREE, top: 'tree', type: 'dir' },
    ],
    { exclude: ['hello.txt'] },
  )
  assert.deepEqual(expectedStats(shadowModel), { entries: 22, totalBytes: 104, skippedSymlinks: 3, excluded: 1 }, 'model anchor: top-level hello.txt kept, tree/hello.txt excluded')
  assertZip(shadow, shadowModel, 'v04-explicit-top-file')
  assert.ok(shadowModel.entries.includes('hello.txt'), 'the explicitly selected top-level hello.txt must be present')
  assert.ok(!shadowModel.entries.includes('tree/hello.txt'), 'the scanned tree/hello.txt child must be excluded')
})

// --- [24] invalid exclude values -------------------------------------------------

test('[24] invalid exclude values are 400; a valid exclude on a single file is ignored', async () => {
  const badValues = ['.', '..', 'a/b', 'a\\b', '', 'a\u0000b']
  for (const value of badValues) {
    const url = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], excludes: [value] })
    assertError(await request(url), 400, 'invalid-params', url)
  }
  // The same validation runs before the target is even classified: a single-file
  // request with an invalid exclude is refused too.
  const fileUrl = buildUrl({ sessionId: MAIN, paths: [FILES.hello], excludes: ['.'] })
  assertError(await request(fileUrl), 400, 'invalid-params', fileUrl)
  assert.equal((await request(fileUrl, { method: 'HEAD' })).status, 400, 'HEAD invalid exclude must be 400')

  // A valid exclude on a single-file download changes nothing and adds no headers.
  const singleUrl = buildUrl({ sessionId: MAIN, paths: [FILES.hello], excludes: ['node_modules'] })
  const single = await request(singleUrl)
  assert.equal(single.status, 200, `single file + valid exclude must be 200; got ${single.status}\nrepro: ${repro(singleUrl)}`)
  assert.equal(single.header('content-type'), 'application/octet-stream')
  assertNoStatsHeaders(single, 'single file with exclude')
  assert.equal(sha256(single.bytes), fileSha256(path.join(TREE, 'hello.txt')), 'single file bytes must be unchanged')
})

// --- [25] pre-scan statistics headers -------------------------------------------

test('[25] HEAD and GET carry the same pre-scan statistics; single files and 413 carry none', async () => {
  // Single directory: HEAD computes the statistics, GET repeats them.
  const treeUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget] })
  const headTree = await request(treeUrl, { method: 'HEAD' })
  const getTree = await request(treeUrl)
  assert.equal(headTree.status, 200, `HEAD tree must be 200; got ${headTree.status}\nrepro: ${repro(treeUrl, { method: 'HEAD' })}`)
  assert.equal(headTree.bytes.length, 0, 'HEAD must not return a body')
  assert.equal(headTree.header('content-type'), 'application/zip')
  assert.equal(headTree.header('content-length'), undefined, 'a streamed ZIP must not advertise content-length')
  assert.deepEqual(statsOf(headTree), { entries: 21, totalBytes: 104, skippedSymlinks: 3, excluded: 0 }, 'HEAD tree statistics')
  assert.deepEqual(statsOf(getTree), statsOf(headTree), 'GET must repeat the HEAD statistics')
  assert.equal(getTree.header('x-workspace-download-skipped-symlinks'), headTree.header('x-workspace-download-skipped-symlinks'))

  // Exclude shrinks the pre-scan numbers.
  const defaultsUrl = buildUrl({ sessionId: MAIN, paths: [FILES.zipTarget], excludes: DEFAULTS })
  const headDefaults = await request(defaultsUrl, { method: 'HEAD' })
  assert.equal(headDefaults.status, 200, `HEAD tree with defaults must be 200; got ${headDefaults.status}\nrepro: ${repro(defaultsUrl, { method: 'HEAD' })}`)
  assert.deepEqual(statsOf(headDefaults), { entries: 9, totalBytes: 34, skippedSymlinks: 2, excluded: 6 }, 'HEAD statistics after default excludes must shrink')

  // Multi-selection: the top-level entries are counted, the archive is selection.zip.
  const multiUrl = buildUrl({ sessionId: MAIN, paths: [FILES.v4Alpha, FILES.v4Nested] })
  const headMulti = await request(multiUrl, { method: 'HEAD' })
  const getMulti = await request(multiUrl)
  assert.equal(headMulti.status, 200, `HEAD multi must be 200; got ${headMulti.status}\nrepro: ${repro(multiUrl, { method: 'HEAD' })}`)
  assert.equal(headMulti.bytes.length, 0, 'HEAD multi must not return a body')
  assert.equal(headMulti.header('content-length'), undefined, 'HEAD multi must not advertise content-length')
  assert.equal(parseDisposition(headMulti.header('content-disposition')).extended, 'selection.zip')
  assert.deepEqual(statsOf(headMulti), { entries: 5, totalBytes: 10, skippedSymlinks: 0, excluded: 0 }, 'HEAD multi statistics (includes top-level entries)')
  assert.deepEqual(statsOf(getMulti), statsOf(headMulti), 'GET multi must repeat the HEAD statistics')

  // Single file: no statistics headers at all (HEAD and GET).
  const fileUrl = buildUrl({ sessionId: MAIN, paths: [FILES.hello] })
  const headFile = await request(fileUrl, { method: 'HEAD' })
  const getFile = await request(fileUrl)
  assert.equal(headFile.status, 200, 'HEAD single file must be 200')
  assert.equal(getFile.status, 200, 'GET single file must be 200')
  assertNoStatsHeaders(headFile, 'HEAD single file')
  assertNoStatsHeaders(getFile, 'GET single file')

  // 413: the pre-scan fails before any statistics exist; HEAD and GET carry none.
  const oversizeUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['oversize'] })
  const headOversize = await request(oversizeUrl, { method: 'HEAD' })
  const getOversize = await request(oversizeUrl)
  assert.equal(headOversize.status, 413, `HEAD over-cap directory must be 413; got ${headOversize.status}\nrepro: ${repro(oversizeUrl, { method: 'HEAD' })}`)
  assertNoStatsHeaders(headOversize, 'HEAD 413')
  assert.equal(getOversize.status, 413, 'GET over-cap directory must be 413')
  assertNoStatsHeaders(getOversize, 'GET 413')
  assert.ok('limit' in errorBody(getOversize), '413 body must carry limit')

  // Single-file 413: no statistics headers either.
  const hugeUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['huge-sparse.bin'] })
  const headHuge = await request(hugeUrl, { method: 'HEAD' })
  assert.equal(headHuge.status, 413, `HEAD huge file must be 413; got ${headHuge.status}`)
  assertNoStatsHeaders(headHuge, 'HEAD file 413')
})

// --- [26] HEAD really reads nothing ------------------------------------------------

test('[26] HEAD answers from metadata only: an unreadable file still yields statistics', async () => {
  // `unreadable/` holds a readable file and a file with mode 000. HEAD must succeed
  // from metadata alone; the GET cannot produce the archive because reading the 000 file
  // fails. That difference is the zero-read proof at the HTTP boundary.
  const url = buildUrl({ sessionId: LIMITS_SESSION, paths: [FILES.unreadable] })
  const head = await request(url, { method: 'HEAD' })
  assert.equal(head.status, 200, `HEAD must not read file content; got ${head.status}\nrepro: ${repro(url, { method: 'HEAD' })}`)
  assert.equal(head.bytes.length, 0, 'HEAD must not return a body')
  assert.deepEqual(statsOf(head), { entries: 2, totalBytes: 24, skippedSymlinks: 0, excluded: 0 }, 'HEAD must report the metadata statistics of the unreadable directory')

  const zipPath = path.join(ARTIFACTS, 'v04-unreadable-get.bin')
  rmSync(zipPath, { force: true })
  const raw = run('curl', ['-sS', '--max-time', '30', '-b', COOKIE_JAR, '-o', zipPath, '-w', '%{http_code}', `${BASE_URL}${url}`])
  const httpCode = Number(raw.stdout.toString('utf8'))
  assert.equal(httpCode, 200, `GET starts streaming before the read failure, so the status is 200; got ${httpCode}`)
  assert.notEqual(raw.status, 0, 'GET of a directory holding an unreadable file must not complete as a valid transfer')
  const unzipTest = run('unzip', ['-t', zipPath])
  assert.notEqual(unzipTest.status, 0, 'the truncated GET body must not be a valid archive')
  console.log(`[evidence] HEAD zero-read: unreadable/ HEAD 200 entries=2 bytes=24; GET curl exit=${raw.status} (read refused), archive invalid as expected`)
})

// --- [27] excluded entries are exempt from the caps ---------------------------------

test('[27] excluded entries do not count toward the entry or byte caps', async () => {
  // Byte cap: the same directory that 413s without exclude answers 200 once every
  // oversized child is excluded (the excluded files are not scanned or counted).
  const plainUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['oversize'] })
  assertError(await request(plainUrl), 413, 'too-large', plainUrl)
  const excludedUrl = buildUrl({
    sessionId: LIMITS_SESSION,
    paths: ['oversize'],
    excludes: ['a-1g.bin', 'b-1g.bin', 'c-1g.bin'],
  })
  const excluded = await request(excludedUrl)
  assert.equal(excluded.status, 200, `excluding every oversized child must yield 200; got ${excluded.status} body=${excluded.text().slice(0, 200)}\nrepro: ${repro(excludedUrl)}`)
  assert.deepEqual(statsOf(excluded), { entries: 0, totalBytes: 0, skippedSymlinks: 0, excluded: 3 }, 'all children excluded: empty archive, excluded=3')
  assert.equal(excluded.bytes.length, 22, 'an archive with no entries is the 22-byte end-of-central-directory record')

  // Entry cap: the limits root holds the 20001-entry `many/` tree plus the oversized
  // files. [5b] already pins that `many` alone is 413 with limit=MAX_ENTRIES; here the
  // same subtree is excluded by name at the root, so it must not be scanned or counted:
  // the request answers 200 with an empty archive, and `excluded` counts the four names.
  // (No second full 20001-entry scan here: on this NFS-backed /tmp one scan already costs
  // minutes under load; the pair [5b] 413 + this 200 is the exemption proof.)
  const exemptUrl = buildUrl({
    sessionId: LIMITS_SESSION,
    paths: ['.'],
    excludes: ['oversize', 'huge-sparse.bin', 'unreadable', 'many'],
  })
  const exempt = await request(exemptUrl, { timeoutSeconds: 120 })
  assert.equal(exempt.status, 200, `excluding every oversized subtree must yield 200; got ${exempt.status} body=${exempt.text().slice(0, 200)}\nrepro: ${repro(exemptUrl)}`)
  assert.deepEqual(statsOf(exempt), { entries: 0, totalBytes: 0, skippedSymlinks: 0, excluded: 4 }, 'excluded subtrees do not count toward the caps')
  assert.equal(exempt.bytes.length, 22, 'the exempted root yields the 22-byte empty archive')

  // Multi-selection caps: a selected top-level file over MAX_FILE_BYTES is 413 with the
  // file limit; an explicit selection is not exempted by its own exclude name.
  const fileCapUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['oversize', 'huge-sparse.bin'] })
  const fileCap = await request(fileCapUrl)
  const fileCapBody = assertError(fileCap, 413, 'too-large', fileCapUrl)
  assert.equal(fileCapBody.limit, LIMITS.maxFileBytes, 'a selected top-level file over MAX_FILE_BYTES reports the file limit')
  const fileCapExcludedUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['oversize', 'huge-sparse.bin'], excludes: ['huge-sparse.bin'] })
  const fileCapExcludedBody = assertError(await request(fileCapExcludedUrl), 413, 'too-large', fileCapExcludedUrl)
  assert.equal(fileCapExcludedBody.limit, LIMITS.maxFileBytes, 'exclude does not exempt an explicitly selected top-level file')
  const totalCapUrl = buildUrl({ sessionId: LIMITS_SESSION, paths: ['oversize', 'unreadable'] })
  const totalCapBody = assertError(await request(totalCapUrl), 413, 'too-large', totalCapUrl)
  assert.equal(totalCapBody.limit, LIMITS.maxTotalBytes, 'the summed directory bytes report the total-bytes limit')
  assertNoStatsHeaders(await request(totalCapUrl), 'multi 413')
  console.log(`[evidence] exclude cap exemption: oversize 413 -> excluded-all 200 (empty, excluded=3); limits root with the 20001-entry many subtree excluded -> 200 (empty, excluded=4; [5b] pins many alone = 413 limit=${LIMITS.maxEntries})`)
})
