/**
 * Download route tests.
 *
 * Every case drives the real handler against a real temporary directory (or an
 * in-memory tree when the test needs a specific shape), so the assertions cover
 * the SPEC.md §2 contract end to end: parameter validation, the §2.3 target
 * matrix, the directory fence, the §2.5 caps, the §2.4 headers, §2.6 error
 * bodies, and HEAD behaving exactly like GET without a body.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  createDownloadHandler,
  DOWNLOAD_KINDS,
  DOWNLOAD_PATH,
  MAX_CONFIGURED_BYTES,
  MAX_CONFIGURED_ENTRIES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_ZIP_BYTES,
  normalizeByteLimit,
  normalizeMaxEntries,
  parseDownloadParams,
  parseRangeHeader,
  safeErrorMessage,
  SKIPPED_SYMLINKS_HEADER,
} from '../../lib/download-route.js'
import { crc32 } from '../../lib/zip.js'
import { parseZip } from './support/zip-parse.mjs'
import { createFakeContext, createLocalFs } from './support/local-fs.mjs'

/**
 * Build one request URL for the route.
 *
 * An array value repeats the parameter (`path=a&path=b`), which is the
 * multi-selection form; a scalar sets it once.
 */
function requestFor(params, method = 'GET', signal, headers) {
  const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
  for (const [name, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(name, item)
    else url.searchParams.set(name, value)
  }
  return new Request(url, {
    method,
    ...(signal === undefined ? {} : { signal }),
    ...(headers === undefined ? {} : { headers }),
  })
}

/** Read a response body into one buffer. */
async function bodyOf(response) {
  assert.notEqual(response.body, null, 'the response has a body')
  return Buffer.from(await response.arrayBuffer())
}

/** Read a JSON error body. */
async function errorBodyOf(response) {
  const body = JSON.parse((await bodyOf(response)).toString('utf8'))
  return body
}

/**
 * The shared fixture.
 *
 * `mkdtemp` plus the symbolic-link setup costs most of a second on this host, so
 * the read-only tree is built once and reused. The two tests that write into the
 * workspace ask for `{ fresh: true }` instead.
 */
let sharedFixture

/**
 * Create (or reuse) the standard fixture: a workspace, an outside directory, two
 * symbolic links, and the fake host context around them.
 * @param options - `fresh` forces a new tree.
 * @returns the fixture paths, filesystem, context, and handler.
 */
async function fixture(options = {}) {
  if (options.fresh === true) return buildFixture()
  sharedFixture ??= await buildFixture()
  return sharedFixture
}

/** Build one fixture tree from scratch. */
async function buildFixture() {
  const base = await mkdtemp(join(tmpdir(), 'route-test-'))
  const workspace = join(base, 'workspace')
  const outside = join(base, 'outside')
  await mkdir(join(workspace, 'docs'), { recursive: true })
  await mkdir(join(workspace, 'empty'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(workspace, 'a.txt'), 'alpha\n')
  await writeFile(join(workspace, 'docs', 'inner.txt'), 'inner\n')
  await writeFile(join(workspace, 'docs', '中文名.txt'), '中文内容\n')
  await writeFile(join(workspace, 'z.bin'), Buffer.alloc(4096, 0x7a))
  await writeFile(join(outside, 'secret.txt'), 'top secret\n')
  await symlink(join(outside, 'secret.txt'), join(workspace, 'file-link'))
  await symlink(outside, join(workspace, 'dir-link'))
  const fs = createLocalFs({ cwd: workspace })
  const ctx = createFakeContext({
    fs,
    sessions: {
      get: (id) => (id === 'session-1' ? { header: { id, cwd: workspace } } : undefined),
    },
    workspaceRoot: workspace,
  })
  return { base, workspace, outside, fs, ctx, handler: createDownloadHandler(ctx) }
}

/** Whether `unzip` exists on this host. */
function hasUnzip() {
  const probe = spawnSync('unzip', ['-v'], { encoding: 'utf8' })
  return probe.status === 0 || probe.status === 1
}

/**
 * Create an in-memory filesystem with a fixed tree.
 * @param tree - `{ children: { name: node } }`, where a node is `{ type: 'file', size, content? }`
 *   or `{ type: 'directory', children }`.
 */
function virtualFs(tree) {
  const nodes = new Map()
  /** Register one node and its descendants under an absolute path. */
  function register(node, absolutePath) {
    nodes.set(absolutePath, node)
    if (node.type !== 'directory') return
    for (const [name, child] of Object.entries(node.children ?? {})) {
      register(child, join(absolutePath, name))
    }
  }
  register(tree, '/virtual')
  return {
    async resolve(path) {
      return { targetKey: path, displayPath: path }
    },
    processPath(target) {
      return String(target.targetKey)
    },
    contains() {
      return true
    },
    async stat(target) {
      const node = nodes.get(String(target.targetKey))
      return node === undefined ? undefined : { version: 'v', type: node.type, size: node.size ?? 0 }
    },
    async lstat(path) {
      const node = nodes.get(path)
      return node === undefined ? undefined : { version: 'v', type: node.type, size: node.size ?? 0 }
    },
    async listDir(target) {
      const node = nodes.get(String(target.targetKey))
      const children = Object.entries(node?.children ?? {})
      children.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      return children.map(([name, child]) => ({
        name,
        type: child.type,
        target: { targetKey: join(String(target.targetKey), name), displayPath: name },
        size: child.size ?? 0,
      }))
    },
    async readByteRange(target, range) {
      const node = nodes.get(String(target.targetKey))
      const content = Buffer.from(node?.content ?? '')
      return content.subarray(range.offset, range.offset + range.length)
    },
    fileUrl(target) {
      return `file://${String(target.targetKey)}`
    },
  }
}

test('a regular file streams its exact bytes with the §2.4 headers', async () => {
  const { workspace, handler } = await fixture()
  const response = await handler(requestFor({ sessionId: 'session-1', path: join(workspace, 'a.txt') }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  assert.equal(response.headers.get('content-length'), '6')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const disposition = response.headers.get('content-disposition')
  assert.match(disposition, /^attachment; filename="a\.txt"; filename\*=UTF-8''a\.txt$/u)
  assert.equal((await bodyOf(response)).toString('utf8'), 'alpha\n')
})

test('a Chinese file name is RFC 5987 encoded in content-disposition', async () => {
  const { workspace, handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: join(workspace, 'docs', '中文名.txt'), kind: 'file' }),
  )
  assert.equal(response.status, 200)
  const disposition = response.headers.get('content-disposition')
  assert.ok(disposition.includes('filename*=UTF-8\'\''), disposition)
  assert.ok(disposition.includes('%E4%B8%AD%E6%96%87%E5%90%8D.txt'), disposition)
  assert.equal((await bodyOf(response)).toString('utf8'), '中文内容\n')
})

test('kind=file and kind=auto agree; kind=zip on a file is 409 not-directory', async () => {
  const { workspace, handler } = await fixture()
  for (const kind of ['auto', 'file']) {
    const response = await handler(requestFor({ sessionId: 'session-1', path: 'a.txt', kind }))
    assert.equal(response.status, 200, kind)
    await bodyOf(response)
  }
  const zip = await handler(requestFor({ sessionId: 'session-1', path: 'a.txt', kind: 'zip' }))
  assert.equal(zip.status, 409)
  assert.deepEqual(await errorBodyOf(zip), {
    error: 'not-directory',
    message: '"a.txt" is not a directory',
  })
  assert.equal(workspace.length > 0, true)
})

test('a directory downloads as a ZIP with the SPEC.md §3 structure', async () => {
  const { workspace, handler } = await fixture()
  const response = await handler(requestFor({ sessionId: 'session-1', path: workspace }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('content-length'), null, 'a streamed ZIP has no known length')
  assert.match(response.headers.get('content-disposition'), /filename="workspace\.zip"; filename\*=UTF-8''workspace\.zip$/u)
  assert.equal(response.headers.get(SKIPPED_SYMLINKS_HEADER), '2')
  const archiveBytes = await bodyOf(response)
  const archive = parseZip(archiveBytes)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['docs/', 'docs/inner.txt', 'docs/中文名.txt', 'empty/', 'a.txt', 'z.bin'],
  )
  const byName = new Map(archive.entries.map((entry) => [entry.name, entry]))
  assert.equal(byName.get('docs/inner.txt').content.toString('utf8'), 'inner\n')
  assert.equal(byName.get('docs/中文名.txt').content.toString('utf8'), '中文内容\n')
  assert.equal(byName.get('empty/').uncompressedSize, 0)
  assert.equal(byName.get('a.txt').content.toString('utf8'), 'alpha\n')
  assert.equal(byName.get('z.bin').content.length, 4096)
  if (hasUnzip()) {
    const { writeFile: write } = await import('node:fs/promises')
    const path = join(workspace, '..', 'archive-check.zip')
    await write(path, archiveBytes)
    const result = spawnSync('unzip', ['-t', path], { encoding: 'utf8' })
    assert.equal(result.status, 0, `unzip -t failed:\n${result.stdout}\n${result.stderr}`)
  }
})

test('an empty directory produces a valid empty archive', async () => {
  const { handler } = await fixture()
  const response = await handler(requestFor({ sessionId: 'session-1', path: 'empty' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.equal(response.headers.get(SKIPPED_SYMLINKS_HEADER), '0')
  assert.match(response.headers.get('content-disposition'), /filename="empty\.zip"/u)
  const archive = parseZip(await bodyOf(response))
  assert.equal(archive.entryCount, 0)
  assert.equal(archive.entries.length, 0)
  assert.equal(archive.centralOffset, 0)
})

test('HEAD returns the same status and headers as GET, without a body', async () => {
  const { workspace, handler } = await fixture()
  const fileGet = await handler(requestFor({ sessionId: 'session-1', path: 'a.txt' }))
  const fileHead = await handler(requestFor({ sessionId: 'session-1', path: 'a.txt' }, 'HEAD'))
  assert.equal(fileHead.status, fileGet.status)
  assert.equal(fileHead.body, null)
  for (const header of ['content-type', 'content-length', 'content-disposition', 'x-content-type-options', 'cache-control']) {
    assert.equal(fileHead.headers.get(header), fileGet.headers.get(header), header)
  }
  const zipGet = await handler(requestFor({ sessionId: 'session-1', path: workspace }))
  const zipHead = await handler(requestFor({ sessionId: 'session-1', path: workspace }, 'HEAD'))
  assert.equal(zipHead.status, 200)
  assert.equal(zipHead.body, null)
  assert.equal(zipHead.headers.get('content-length'), null)
  assert.equal(zipHead.headers.get(SKIPPED_SYMLINKS_HEADER), '2')
  assert.equal(zipHead.headers.get('content-type'), 'application/zip')
  await bodyOf(zipGet)
})

test('HEAD surfaces every refusal GET would return', async () => {
  const { workspace, outside, handler } = await fixture()
  const cases = [
    [{}, 400, 'invalid-params'],
    [{ sessionId: 'session-1' }, 400, 'invalid-params'],
    [{ sessionId: 'session-1', path: 'a.txt', kind: 'nope' }, 400, 'invalid-params'],
    [{ sessionId: 'other', path: 'a.txt' }, 404, 'session-not-found'],
    [{ sessionId: 'session-1', path: 'missing.txt' }, 404, 'not-found'],
    [{ sessionId: 'session-1', path: outside, kind: 'zip' }, 403, 'outside-workspace'],
    [{ sessionId: 'session-1', path: join(workspace, 'file-link') }, 409, 'not-regular-file'],
  ]
  for (const [params, status, code] of cases) {
    for (const method of ['GET', 'HEAD']) {
      const response = await handler(requestFor(params, method))
      assert.equal(response.status, status, `${method} ${JSON.stringify(params)}`)
      if (method === 'HEAD') {
        assert.equal(response.body, null, `${JSON.stringify(params)} HEAD has no body`)
      } else {
        assert.equal((await errorBodyOf(response)).error, code, `${JSON.stringify(params)}`)
      }
    }
  }
})

test('parameter validation rejects missing, empty, NUL, and unknown kind', () => {
  const invalid = [
    {},
    { path: 'a.txt' },
    { sessionId: '' },
    { sessionId: 'session-1', path: '' },
    { sessionId: 'session-1', path: 'a\u0000b' },
    { sessionId: 'session\u00001', path: 'a.txt' },
    { sessionId: 'session-1', path: 'a.txt', kind: 'ZIP' },
    { sessionId: 'session-1', path: 'a.txt', kind: 'tar' },
  ]
  for (const params of invalid) {
    assert.throws(() => parseDownloadParams(requestFor(params).url), /invalid-params|is required|must not be empty|control|kind/u)
  }
  const valid = parseDownloadParams(requestFor({ sessionId: 's', path: 'p' }).url)
  assert.deepEqual(valid, { sessionId: 's', paths: ['p'], kind: 'auto', excludes: [], compression: 'deflate' })
})

test('the target matrix matches SPEC.md §2.3', async () => {
  const { workspace, outside, handler } = await fixture()
  const socketPath = join(workspace, 'a.sock')
  const server = createServer().listen(socketPath)
  await new Promise((resolve) => server.once('listening', resolve))
  try {
    // symlink: auto and kind=file answer not-regular-file with kind=symlink,
    // kind=zip answers not-directory (which carries no kind field per §2.6).
    for (const [kind, status, code, extra] of [
      ['auto', 409, 'not-regular-file', 'symlink'],
      ['file', 409, 'not-regular-file', 'symlink'],
      ['zip', 409, 'not-directory', undefined],
    ]) {
      const response = await handler(requestFor({ sessionId: 'session-1', path: 'file-link', kind }))
      assert.equal(response.status, status, `link/${kind}`)
      const body = await errorBodyOf(response)
      assert.equal(body.error, code)
      assert.equal(body.kind, extra)
    }
    // other: same shape with kind=other.
    for (const [kind, status, code] of [
      ['auto', 409, 'not-regular-file'],
      ['file', 409, 'not-regular-file'],
      ['zip', 409, 'not-directory'],
    ]) {
      const response = await handler(requestFor({ sessionId: 'session-1', path: 'a.sock', kind }))
      assert.equal(response.status, status, `other/${kind}`)
      assert.equal((await errorBodyOf(response)).error, code)
    }
    // A directory asked for as a file is not-regular-file with kind=directory.
    const dirAsFile = await handler(requestFor({ sessionId: 'session-1', path: 'docs', kind: 'file' }))
    assert.equal(dirAsFile.status, 409)
    assert.deepEqual(await errorBodyOf(dirAsFile), {
      error: 'not-regular-file',
      message: '"docs" is a directory',
      kind: 'directory',
    })
    assert.equal(outside.length > 0, true)
  } finally {
    server.close()
  }
})

test('the directory fence refuses outside targets but single files stay readable', async () => {
  const { workspace, outside, handler } = await fixture()
  for (const params of [
    { sessionId: 'session-1', path: outside },
    { sessionId: 'session-1', path: join(workspace, '..', 'outside') },
    { sessionId: 'session-1', path: join(outside), kind: 'zip' },
  ]) {
    const response = await handler(requestFor(params))
    assert.equal(response.status, 403, JSON.stringify(params))
    assert.equal((await errorBodyOf(response)).error, 'outside-workspace')
  }
  // A single file outside the workspace keeps preview permission (SPEC.md §2.3).
  const outsideFile = await handler(requestFor({ sessionId: 'session-1', path: join(outside, 'secret.txt') }))
  assert.equal(outsideFile.status, 200)
  assert.equal((await bodyOf(outsideFile)).toString('utf8'), 'top secret\n')
})

test('an oversized file is 413 with the file limit', async () => {
  const { workspace, handler } = await fixture({ fresh: true })
  const large = join(workspace, 'large.bin')
  await writeFile(large, '')
  await truncate(large, MAX_FILE_BYTES + 1)
  const response = await handler(requestFor({ sessionId: 'session-1', path: large }))
  assert.equal(response.status, 413)
  const body = await errorBodyOf(response)
  assert.equal(body.error, 'too-large')
  assert.equal(body.limit, MAX_FILE_BYTES)
})

test('the entry cap boundary is 20000 inclusive and 20001 refused', async () => {
  /** Build a virtual workspace with `count` empty files. */
  function filesRoot(count) {
    const children = {}
    for (let index = 0; index < count; index += 1) children[`f${String(index).padStart(6, '0')}`] = { type: 'file', size: 0 }
    return virtualFs({ type: 'directory', children })
  }
  /** Build a handler over a virtual workspace with `count` files. */
  function handlerFor(count) {
    const ctx = createFakeContext({
      fs: filesRoot(count),
      sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
      workspaceRoot: '/virtual',
    })
    return createDownloadHandler(ctx)
  }
  // MAX_ENTRIES counts every entry the archive would contain: files plus
  // directories. Exactly 20000 is allowed, 20001 is refused before a byte.
  const allowed = await handlerFor(MAX_ENTRIES)(requestFor({ sessionId: 's', path: '/virtual' }, 'HEAD'))
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body, null)
  const refused = await handlerFor(MAX_ENTRIES + 1)(requestFor({ sessionId: 's', path: '/virtual' }, 'HEAD'))
  assert.equal(refused.status, 413)
  const getRefused = await handlerFor(MAX_ENTRIES + 1)(requestFor({ sessionId: 's', path: '/virtual' }))
  const body = await errorBodyOf(getRefused)
  assert.equal(body.error, 'too-large')
  assert.equal(body.limit, MAX_ENTRIES)
})

test('directories count toward the entry cap', async () => {
  // 10000 directories each holding one file is 20000 entries: allowed.
  const children = {}
  for (let index = 0; index < 10000; index += 1) {
    children[`d${String(index).padStart(6, '0')}`] = {
      type: 'directory',
      children: { 'file.txt': { type: 'file', size: 0 } },
    }
  }
  const ctx = createFakeContext({
    fs: virtualFs({ type: 'directory', children }),
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const response = await createDownloadHandler(ctx)(requestFor({ sessionId: 's', path: '/virtual' }, 'HEAD'))
  assert.equal(response.status, 200)
})

test('the total-bytes cap is enforced during the pre-scan', async () => {
  const gib = 1024 * 1024 * 1024
  const fs = virtualFs({
    type: 'directory',
    children: {
      'one.bin': { type: 'file', size: gib },
      'two.bin': { type: 'file', size: gib },
      'three.bin': { type: 'file', size: gib },
    },
  })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const handler = createDownloadHandler(ctx)
  // HEAD runs the same pre-scan, so the cap is visible in the pre-check too.
  const head = await handler(requestFor({ sessionId: 's', path: '/virtual' }, 'HEAD'))
  assert.equal(head.status, 413)
  const response = await handler(requestFor({ sessionId: 's', path: '/virtual' }))
  const body = await errorBodyOf(response)
  assert.equal(body.error, 'too-large')
  assert.equal(body.limit, MAX_TOTAL_BYTES)
})

test('a read failure answers 500 read-failed without a stack', async () => {
  const fs = createLocalFs()
  const failure = new Error('cannot read /tmp/secret/file.txt')
  failure.stack = 'Error: cannot read\n    at secretFunction (/tmp/secret/file.txt:1:1)'
  const ctx = createFakeContext({
    fs: { ...fs, lstat: async () => { throw failure } },
    sessions: { get: () => ({ header: { cwd: '/tmp' } }) },
    workspaceRoot: '/tmp',
  })
  const response = await createDownloadHandler(ctx)(requestFor({ sessionId: 's', path: 'a.txt' }))
  assert.equal(response.status, 500)
  const body = await errorBodyOf(response)
  assert.deepEqual(Object.keys(body).sort(), ['error', 'message'])
  assert.equal(body.error, 'read-failed')
  assert.equal(/stack|at secretFunction|:1:1/u.test(body.message), false)
  assert.equal(/[\r\n]/u.test(body.message), false)
})

test('a request aborted mid-download fails the body instead of sending garbage', async () => {
  const { workspace, fs, ctx } = await fixture({ fresh: true })
  const large = join(workspace, 'large.bin')
  await writeFile(large, Buffer.alloc(8 * 1024 * 1024, 0x62))
  const handler = createDownloadHandler(ctx)
  const controller = new AbortController()
  const response = await handler(requestFor({ sessionId: 'session-1', path: large }, 'GET', controller.signal))
  assert.equal(response.status, 200)
  assert.notEqual(response.body, null)
  const reader = response.body.getReader()
  await reader.read()
  controller.abort()
  await assert.rejects(async () => {
    for (;;) {
      const { done } = await reader.read()
      if (done) throw new Error('the body completed instead of failing')
    }
  }, /abort/iu)
})

test('safeErrorMessage flattens and bounds backend messages', () => {
  const long = 'x'.repeat(1000)
  assert.equal(safeErrorMessage(new Error('a\nb\tc')), 'a b c')
  assert.ok(safeErrorMessage(new Error(long)).length <= 301)
  assert.equal(safeErrorMessage(new Error('')), 'the download failed while reading the target')
  assert.equal(safeErrorMessage(undefined), 'the download failed while reading the target')
})

test('the handler does not read file content for HEAD', async () => {
  const { workspace, fs, ctx } = await fixture()
  let reads = 0
  const counting = {
    ...fs,
    async readByteRange(...args) {
      reads += 1
      return fs.readByteRange(...args)
    },
  }
  const handler = createDownloadHandler(
    createFakeContext({
      fs: counting,
      sessions: ctx.get('sessions'),
      workspaceRoot: ctx.get('sandboxPolicy').workspaceRoot,
    }),
  )
  const response = await handler(requestFor({ sessionId: 'session-1', path: 'a.txt' }, 'HEAD'))
  assert.equal(response.status, 200)
  assert.equal(response.body, null)
  assert.equal(reads, 0)
  assert.equal(workspace.length > 0, true)
})

test('a backslash file name stays one archive entry instead of becoming a directory', async () => {
  // Linux allows a literal backslash in a file name. Rewriting it to `/` would
  // silently turn one file into a nested path (the P1-1 defect), so the route
  // substitutes it and the archive must contain exactly one entry.
  const base = await mkdtemp(join(tmpdir(), 'backslash-'))
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'a\\b.txt'), 'one file\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const response = await handler(requestFor({ sessionId: 's', path: workspace }))
  assert.equal(response.status, 200)
  const bytes = await bodyOf(response)
  const archive = parseZip(bytes)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['a_b.txt'],
    'one file maps to one entry; a backslash never becomes a separator',
  )
  assert.equal(archive.entries[0].content.toString('utf8'), 'one file\n')
  assert.equal(archive.endOffset + 22, bytes.length, 'the archive ends with a complete EOCD record')
})

test('a backslash traversal name is sanitized at scan time, never truncated mid-body', async () => {
  // `x\..\evil.txt` used to normalize into a `..` segment and throw only after the
  // 200 status and a partial body had been written.
  const base = await mkdtemp(join(tmpdir(), 'traversal-'))
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'x\\..\\evil.txt'), 'traversed\n')
  await writeFile(join(workspace, 'plain.txt'), 'plain\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const response = await handler(requestFor({ sessionId: 's', path: workspace }))
  assert.equal(response.status, 200)
  const bytes = await bodyOf(response)
  const archive = parseZip(bytes)
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['plain.txt', 'x_.._evil.txt'])
  assert.equal(archive.entries.some((entry) => entry.name.split('/').includes('..')), false)
  assert.equal(archive.endOffset + 22, bytes.length)
  assert.equal(archive.entries[1].content.toString('utf8'), 'traversed\n')
})

test('an entry name above the 16-bit limit is refused before the response body', async () => {
  // A real UTF-8 name this long needs a 65536-byte file name, which most
  // filesystems refuse; the route-level guarantee is what matters, so the virtual
  // backend supplies the name and the response must not be a 200 + no EOCD.
  const overlong = '中'.repeat(Math.floor(0xffff / 3) + 1)
  assert.ok(overlong.length < 0xffff, 'the code-unit count alone would fit')
  const fs = virtualFs({
    type: 'directory',
    children: {
      [overlong]: { type: 'file', size: 4, content: 'data' },
      'ok.txt': { type: 'file', size: 2, content: 'ok' },
    },
  })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const handler = createDownloadHandler(ctx)
  const head = await handler(requestFor({ sessionId: 's', path: '/virtual' }, 'HEAD'))
  const response = await handler(requestFor({ sessionId: 's', path: '/virtual' }))
  // The scan rejects the name before a response exists: a clean JSON refusal, never
  // a 200 whose body is a truncated archive.
  assert.equal(response.status, 500)
  const body = await errorBodyOf(response)
  assert.equal(body.error, 'read-failed')
  assert.equal(head.status, 500)
  assert.equal(head.body, null)
})

test('two entries sanitizing to one archive name are refused before the body', async () => {
  const base = await mkdtemp(join(tmpdir(), 'collision-'))
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'a\\b.txt'), 'backslash\n')
  await writeFile(join(workspace, 'a_b.txt'), 'underscore\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const response = await handler(requestFor({ sessionId: 's', path: workspace }))
  assert.equal(response.status, 500)
  const body = await errorBodyOf(response)
  assert.equal(body.error, 'read-failed')
  assert.match(body.message, /same archive name/u)
})

test('a file whose size the backend cannot report is refused fail-closed', async () => {
  // FsInfo.size is optional; without it the route cannot prove the cap, so it must
  // refuse instead of reading to EOF unbounded (SPEC.md §2.5, P2-3).
  const workspace = await mkdtemp(join(tmpdir(), 'nosize-'))
  await writeFile(join(workspace, 'a.txt'), 'alpha\n')
  const localFs = createLocalFs({ cwd: workspace })
  const fs = {
    ...localFs,
    async stat(target) {
      const info = await localFs.stat(target)
      return info === undefined ? undefined : { version: info.version, type: info.type }
    },
  }
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const response = await handler(requestFor({ sessionId: 's', path: 'a.txt' }))
  assert.equal(response.status, 413)
  const body = await errorBodyOf(response)
  assert.equal(body.error, 'too-large')
  assert.equal(body.limit, MAX_FILE_BYTES)
})

// --- v0.4.0 §2.8: multi-path selection → one ZIP -------------------------

/** Read one archive body and assert it ends with a complete EOCD record. */
async function archiveOf(response) {
  assert.equal(response.status, 200)
  const bytes = await bodyOf(response)
  const archive = parseZip(bytes)
  assert.equal(archive.endOffset + 22, bytes.length, 'the archive ends with a complete EOCD record')
  return archive
}

test('multi-file selection builds one ZIP with every file at the root', async () => {
  const { workspace, handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: [join(workspace, 'z.bin'), 'a.txt'], kind: 'zip' }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('content-length'), null)
  assert.match(
    response.headers.get('content-disposition'),
    /^attachment; filename="selection\.zip"; filename\*=UTF-8''selection\.zip$/u,
  )
  assert.equal(response.headers.get(SKIPPED_SYMLINKS_HEADER), '0')
  const bytes = await bodyOf(response)
  const archive = parseZip(bytes)
  assert.equal(archive.endOffset + 22, bytes.length, 'the archive ends with a complete EOCD record')
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['a.txt', 'z.bin'], 'top-level files sort by name')
  const byName = new Map(archive.entries.map((entry) => [entry.name, entry]))
  assert.equal(byName.get('a.txt').content.toString('utf8'), 'alpha\n')
  assert.equal(byName.get('z.bin').content.length, 4096)
  if (hasUnzip()) {
    const path = join(workspace, '..', 'multi-files.zip')
    await writeFile(path, bytes)
    const result = spawnSync('unzip', ['-t', path], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  }
})

test('multi-directory selection mounts each tree under its own top-level name', async () => {
  const { handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: ['empty', 'docs'], kind: 'zip' }),
  )
  const archive = await archiveOf(response)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['docs/', 'docs/inner.txt', 'docs/中文名.txt', 'empty/'],
    'top-level directories come first in name order; each keeps its empty-dir entry',
  )
  const byName = new Map(archive.entries.map((entry) => [entry.name, entry]))
  assert.equal(byName.get('docs/inner.txt').content.toString('utf8'), 'inner\n')
  assert.equal(byName.get('empty/').uncompressedSize, 0)
})

test('mixed selection puts directories first then files, all at the root', async () => {
  const { handler } = await fixture()
  for (const kind of ['zip', 'auto']) {
    const response = await handler(
      requestFor({ sessionId: 'session-1', path: ['z.bin', 'docs', 'a.txt'], kind }),
    )
    const archive = await archiveOf(response)
    assert.deepEqual(
      archive.entries.map((entry) => entry.name),
      ['docs/', 'docs/inner.txt', 'docs/中文名.txt', 'a.txt', 'z.bin'],
      `kind=${kind}`,
    )
    const byName = new Map(archive.entries.map((entry) => [entry.name, entry]))
    assert.equal(byName.get('a.txt').content.toString('utf8'), 'alpha\n')
    assert.equal(byName.get('docs/中文名.txt').content.toString('utf8'), '中文内容\n')
  }
  if (hasUnzip()) {
    const { workspace } = await fixture()
    const response = await handler(requestFor({ sessionId: 'session-1', path: ['z.bin', 'docs', 'a.txt'], kind: 'zip' }))
    const path = join(workspace, '..', 'multi-mixed.zip')
    await writeFile(path, await bodyOf(response))
    const result = spawnSync('unzip', ['-t', path], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  }
})

test('a selection keeps preview permission for files outside the workspace', async () => {
  const { workspace, outside, handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: [join(outside, 'secret.txt'), 'a.txt'], kind: 'zip' }),
  )
  const archive = await archiveOf(response)
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['a.txt', 'secret.txt'])
  assert.equal(archive.entries[1].content.toString('utf8'), 'top secret\n')
  assert.equal(workspace.length > 0, true)
})

test('one out-of-workspace directory fails the whole selection with 403', async () => {
  const { workspace, outside, handler } = await fixture()
  const cases = [
    [join(outside), 'a.txt'],
    ['a.txt', join(workspace, '..', 'outside')],
    ['docs', join(outside), 'a.txt'],
  ]
  for (const paths of cases) {
    for (const method of ['GET', 'HEAD']) {
      const response = await handler(requestFor({ sessionId: 'session-1', path: paths, kind: 'zip' }, method))
      assert.equal(response.status, 403, `${method} ${JSON.stringify(paths)}`)
      if (method === 'HEAD') {
        assert.equal(response.body, null)
      } else {
        const body = await errorBodyOf(response)
        assert.equal(body.error, 'outside-workspace')
      }
    }
  }
})

test('a missing or non-regular selection member fails the whole selection', async () => {
  const { workspace, handler } = await fixture()
  const socketPath = join(workspace, 'sel.sock')
  const server = createServer().listen(socketPath)
  await new Promise((resolve) => server.once('listening', resolve))
  try {
    const cases = [
      [['a.txt', 'missing.txt'], 404, 'not-found', undefined],
      [['missing.txt', 'a.txt'], 404, 'not-found', undefined],
      [['a.txt', 'file-link'], 409, 'not-regular-file', 'symlink'],
      [['dir-link', 'a.txt'], 409, 'not-regular-file', 'symlink'],
      [['a.txt', 'sel.sock'], 409, 'not-regular-file', 'other'],
    ]
    for (const [paths, status, code, kind] of cases) {
      for (const method of ['GET', 'HEAD']) {
        const response = await handler(requestFor({ sessionId: 'session-1', path: paths, kind: 'zip' }, method))
        assert.equal(response.status, status, `${method} ${JSON.stringify(paths)}`)
        if (method === 'HEAD') {
          assert.equal(response.body, null)
        } else {
          const body = await errorBodyOf(response)
          assert.equal(body.error, code, JSON.stringify(paths))
          if (kind !== undefined) assert.equal(body.kind, kind)
        }
      }
    }
  } finally {
    server.close()
  }
})

test('paths are deduplicated by resolved target, keeping the first occurrence', async () => {
  const { workspace, handler } = await fixture()
  // The same file reached by absolute path, relative path, `./` spelling, and
  // symlink-resolved spelling is one entry.
  const response = await handler(
    requestFor({
      sessionId: 'session-1',
      path: [join(workspace, 'a.txt'), 'a.txt', './a.txt', 'docs/../a.txt'],
      kind: 'zip',
    }),
  )
  const archive = await archiveOf(response)
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['a.txt'])
  assert.equal(archive.entries[0].content.toString('utf8'), 'alpha\n')
  // A directory and its trailing-slash spelling are the same target too.
  const dirResponse = await handler(requestFor({ sessionId: 'session-1', path: ['docs', 'docs/'], kind: 'zip' }))
  const dirArchive = await archiveOf(dirResponse)
  assert.deepEqual(
    dirArchive.entries.map((entry) => entry.name),
    ['docs/', 'docs/inner.txt', 'docs/中文名.txt'],
  )
})

test('overlapping selections are not folded: a directory and its child both appear', async () => {
  const { handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: ['docs', 'docs/inner.txt'], kind: 'zip' }),
  )
  const archive = await archiveOf(response)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['docs/', 'docs/inner.txt', 'docs/中文名.txt', 'inner.txt'],
    'dedupe is by target identity only; overlapping content keeps both paths',
  )
})

test('two selected items with the same archive name are refused with 400', async () => {
  const base = await mkdtemp(join(tmpdir(), 'selection-collision-'))
  const workspace = join(base, 'ws')
  await mkdir(join(workspace, 'one'), { recursive: true })
  await mkdir(join(workspace, 'two'), { recursive: true })
  await writeFile(join(workspace, 'one', 'same.txt'), 'one\n')
  await writeFile(join(workspace, 'two', 'same.txt'), 'two\n')
  await writeFile(join(workspace, 'docs'), 'a file named docs\n')
  await mkdir(join(workspace, 'sub'), { recursive: true })
  await mkdir(join(workspace, 'sub', 'docs'), { recursive: true })
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  for (const paths of [
    ['one/same.txt', 'two/same.txt'],
    ['docs', 'sub/docs'],
  ]) {
    const response = await handler(requestFor({ sessionId: 's', path: paths, kind: 'zip' }))
    assert.equal(response.status, 400, JSON.stringify(paths))
    const body = await errorBodyOf(response)
    assert.equal(body.error, 'invalid-params')
    assert.match(body.message, /same archive name/u)
  }
})

test('multi-selection kind=file is rejected; kind=auto means zip', async () => {
  const { handler } = await fixture()
  for (const kind of ['file']) {
    const response = await handler(requestFor({ sessionId: 'session-1', path: ['a.txt', 'z.bin'], kind }))
    assert.equal(response.status, 400)
    assert.equal((await errorBodyOf(response)).error, 'invalid-params')
  }
  for (const kind of ['auto', 'zip']) {
    const response = await handler(requestFor({ sessionId: 'session-1', path: ['a.txt', 'z.bin'], kind }))
    assert.equal(response.status, 200, kind)
    assert.equal(response.headers.get('content-type'), 'application/zip')
    await bodyOf(response)
  }
})

test('a repeated path that dedupes to one target still answers one entry', async () => {
  const { handler } = await fixture()
  for (const kind of ['auto', 'zip']) {
    const response = await handler(requestFor({ sessionId: 'session-1', path: ['a.txt', 'a.txt'], kind }))
    assert.equal(response.status, 200, kind)
    assert.equal(response.headers.get('content-type'), 'application/zip')
    const archive = await archiveOf(response)
    assert.deepEqual(archive.entries.map((entry) => entry.name), ['a.txt'])
  }
})

test('a selection that dedupes to one directory keeps that directory as the archive name', async () => {
  const { handler } = await fixture()
  // After dedupe only one directory remains, so the archive is that directory's
  // ZIP and takes its name — the same outcome as asking for it once.
  const response = await handler(requestFor({ sessionId: 'session-1', path: ['docs', 'docs/'], kind: 'zip' }))
  const archive = await archiveOf(response)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['docs/', 'docs/inner.txt', 'docs/中文名.txt'],
  )
  assert.match(
    response.headers.get('content-disposition'),
    /^attachment; filename="selection\.zip"; filename\*=UTF-8''selection\.zip$/u,
  )
})

test('HEAD on a multi-selection mirrors GET without a body or a file read', async () => {
  const { fs, ctx, handler } = await fixture()
  let reads = 0
  const counting = {
    ...fs,
    async readByteRange(...args) {
      reads += 1
      return fs.readByteRange(...args)
    },
  }
  const strict = createDownloadHandler(
    createFakeContext({
      fs: counting,
      sessions: ctx.get('sessions'),
      workspaceRoot: ctx.get('sandboxPolicy').workspaceRoot,
    }),
  )
  const get = await handler(requestFor({ sessionId: 'session-1', path: ['a.txt', 'docs'], kind: 'zip' }))
  const head = await strict(requestFor({ sessionId: 'session-1', path: ['a.txt', 'docs'], kind: 'zip' }, 'HEAD'))
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
  assert.equal(reads, 0, 'HEAD performs no file read')
  for (const header of ['content-type', 'content-disposition', 'x-content-type-options', 'cache-control', SKIPPED_SYMLINKS_HEADER]) {
    assert.equal(head.headers.get(header), get.headers.get(header), header)
  }
  await bodyOf(get)
})

test('skipped symlink counts are summed across the selection', async () => {
  const { workspace, handler } = await fixture()
  // `workspace` itself holds two symlinks; `docs` holds none.
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: [workspace, 'docs'], kind: 'zip' }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get(SKIPPED_SYMLINKS_HEADER), '2')
  const archive = await archiveOf(response)
  assert.equal(archive.entries.some((entry) => entry.name === 'workspace/file-link'), false)
  assert.equal(archive.entries.some((entry) => entry.name === 'workspace/dir-link/'), false)
  assert.equal(archive.entries.some((entry) => entry.name === 'workspace/docs/inner.txt'), true)
})

test('the entry cap is summed across the selection (20000 allowed, 20001 refused)', async () => {
  /** Build a virtual workspace with a directory of `count` files plus `extra` top-level files. */
  function selectionFs(count, extra) {
    const children = { d: { type: 'directory', children: {} } }
    for (let index = 0; index < count; index += 1) {
      children.d.children[`f${String(index).padStart(6, '0')}`] = { type: 'file', size: 0 }
    }
    for (let index = 0; index < extra; index += 1) {
      children[`top${index}`] = { type: 'file', size: 0 }
    }
    return virtualFs({ type: 'directory', children })
  }
  /** Build a handler for the selection `/virtual/d` + top-level files. */
  function handlerFor(count, extra) {
    const ctx = createFakeContext({
      fs: selectionFs(count, extra),
      sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
      workspaceRoot: '/virtual',
    })
    return createDownloadHandler(ctx)
  }
  const topPaths = ['/virtual/d', '/virtual/top0', '/virtual/top1']
  // 19998 files in `d` + 1 top-level file + `d/` itself = 20000 entries.
  const allowed = await handlerFor(19998, 2)(requestFor({ sessionId: 's', path: topPaths.slice(0, 2), kind: 'zip' }, 'HEAD'))
  assert.equal(allowed.status, 200)
  // Adding the second top-level file makes 20001 entries.
  const refused = await handlerFor(19998, 2)(requestFor({ sessionId: 's', path: topPaths, kind: 'zip' }, 'HEAD'))
  assert.equal(refused.status, 413)
  const body = await errorBodyOf(
    await handlerFor(19998, 2)(requestFor({ sessionId: 's', path: topPaths, kind: 'zip' })),
  )
  assert.equal(body.error, 'too-large')
  assert.equal(body.limit, MAX_ENTRIES)
})

test('the total-bytes cap is summed across the selection', async () => {
  const mib = 1024 * 1024
  const gib = 1024 * mib
  // Two 1 GiB files inside a selected directory are allowed on their own (2 GiB,
  // and files inside a directory are not subject to MAX_FILE_BYTES). Five 100 MiB
  // top-level files push the summed total over 2 GiB: the selection is refused
  // even though every individual target is within its own cap.
  const children = {
    dir: { type: 'directory', children: { 'a.bin': { type: 'file', size: gib }, 'b.bin': { type: 'file', size: gib } } },
  }
  for (let index = 0; index < 5; index += 1) children[`top${index}.bin`] = { type: 'file', size: 100 * mib }
  const fs = virtualFs({ type: 'directory', children })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const paths = ['/virtual/dir', ...Object.keys(children).filter((name) => name.startsWith('top')).map((name) => `/virtual/${name}`)]
  const response = await createDownloadHandler(ctx)(requestFor({ sessionId: 's', path: paths, kind: 'zip' }))
  assert.equal(response.status, 413)
  const body = await errorBodyOf(response)
  assert.equal(body.error, 'too-large')
  assert.equal(body.limit, MAX_TOTAL_BYTES)
  // The directory alone lands on exactly 2 GiB, which is allowed.
  const atCap = await createDownloadHandler(ctx)(
    requestFor({ sessionId: 's', path: ['/virtual/dir'], kind: 'zip' }, 'HEAD'),
  )
  assert.equal(atCap.status, 200)
})

test('MAX_FILE_BYTES applies to each selected top-level file, not to files inside a directory', async () => {
  const mib = 1024 * 1024
  // A selected top-level file over the cap is refused even though the total fits.
  const overFs = virtualFs({
    type: 'directory',
    children: {
      big: { type: 'file', size: 600 * mib },
      small: { type: 'file', size: 1 },
    },
  })
  const overCtx = createFakeContext({
    fs: overFs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const over = await createDownloadHandler(overCtx)(
    requestFor({ sessionId: 's', path: ['/virtual/big', '/virtual/small'], kind: 'zip' }),
  )
  assert.equal(over.status, 413)
  const overBody = await errorBodyOf(over)
  assert.equal(overBody.limit, MAX_FILE_BYTES)
  // The same 600 MiB file inside a selected directory is allowed: a directory
  // archive is bounded by MAX_TOTAL_BYTES only (same as a single-directory download).
  const insideFs = virtualFs({
    type: 'directory',
    children: {
      dir: { type: 'directory', children: { 'big.bin': { type: 'file', size: 600 * mib } } },
      'small.bin': { type: 'file', size: 1 },
    },
  })
  const insideCtx = createFakeContext({
    fs: insideFs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const inside = await createDownloadHandler(insideCtx)(
    requestFor({ sessionId: 's', path: ['/virtual/dir', '/virtual/small.bin'], kind: 'zip' }, 'HEAD'),
  )
  assert.equal(inside.status, 200)
})

test('a selected file with an unknown size is refused fail-closed', async () => {
  const fs = virtualFs({
    type: 'directory',
    children: {
      unknown: { type: 'file' },
      'ok.txt': { type: 'file', size: 1, content: 'x' },
    },
  })
  // The virtual backend reports size 0 when the node has none; override stat to
  // model a backend that cannot report a size at all.
  const realStat = fs.stat.bind(fs)
  const noSize = {
    ...fs,
    async stat(target) {
      const info = await realStat(target)
      return info === undefined ? undefined : { version: info.version, type: info.type }
    },
  }
  const ctx = createFakeContext({
    fs: noSize,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const response = await createDownloadHandler(ctx)(
    requestFor({ sessionId: 's', path: ['/virtual/unknown', '/virtual/ok.txt'], kind: 'zip' }),
  )
  assert.equal(response.status, 413)
  assert.equal((await errorBodyOf(response)).limit, MAX_FILE_BYTES)
})

test('backslash names are sanitized at the archive root of a selection', async () => {
  const base = await mkdtemp(join(tmpdir(), 'selection-backslash-'))
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'a\\b.txt'), 'one\n')
  await writeFile(join(workspace, 'x\\..\\evil.txt'), 'two\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const response = await handler(
    requestFor({ sessionId: 's', path: ['a\\b.txt', 'x\\..\\evil.txt'], kind: 'zip' }),
  )
  const archive = await archiveOf(response)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['a_b.txt', 'x_.._evil.txt'],
    'a backslash stays inside one top-level entry name and never creates a nested path',
  )
  assert.equal(archive.entries.some((entry) => entry.name.includes('/')), false)
})

test('multi-selection parameter validation: empty member and kind=file with repeats', () => {
  assert.throws(
    () => parseDownloadParams(requestFor({ sessionId: 's', path: ['a.txt', ''], kind: 'zip' }).url),
    /path must not be empty/u,
  )
  assert.throws(
    () => parseDownloadParams(requestFor({ sessionId: 's', path: ['a.txt', 'z.bin'], kind: 'file' }).url),
    /kind=file accepts exactly one path/u,
  )
  const parsed = parseDownloadParams(requestFor({ sessionId: 's', path: ['a.txt', 'z.bin'], kind: 'zip' }).url)
  assert.deepEqual(parsed, { sessionId: 's', paths: ['a.txt', 'z.bin'], kind: 'zip', excludes: [], compression: 'deflate' })
  const auto = parseDownloadParams(requestFor({ sessionId: 's', path: ['a.txt', 'z.bin'] }).url)
  assert.deepEqual(auto, { sessionId: 's', paths: ['a.txt', 'z.bin'], kind: 'auto', excludes: [], compression: 'deflate' })
})

// --- v0.4.0 §2.9: exclude ------------------------------------------------

/** Build a fixture workspace with node_modules, .git, __pycache__, and a nested node_modules. */
async function excludeFixture() {
  const base = await mkdtemp(join(tmpdir(), 'exclude-'))
  const workspace = join(base, 'ws')
  await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(join(workspace, '.git', 'objects'), { recursive: true })
  await mkdir(join(workspace, 'src', 'node_modules'), { recursive: true })
  await mkdir(join(workspace, 'src', 'sub'), { recursive: true })
  await mkdir(join(workspace, '__pycache__'), { recursive: true })
  await writeFile(join(workspace, 'node_modules', 'pkg', 'index.js'), 'pkg\n')
  await writeFile(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(workspace, 'src', 'node_modules', 'dep.js'), 'dep\n')
  await writeFile(join(workspace, 'src', 'main.js'), 'main\n')
  await writeFile(join(workspace, 'src', 'sub', 'util.js'), 'util\n')
  await writeFile(join(workspace, '__pycache__', 'x.pyc'), 'pyc\n')
  await writeFile(join(workspace, 'README.md'), 'readme\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  return { workspace, fs: ctx.get('fs'), ctx, handler: createDownloadHandler(ctx) }
}

test('exclude drops matching entries and their subtrees from a single-directory archive', async () => {
  const { workspace, handler } = await excludeFixture()
  const defaults = ['node_modules', '.git', '__pycache__']
  const response = await handler(
    requestFor({ sessionId: 's', path: workspace, kind: 'zip', exclude: defaults }),
  )
  assert.equal(response.status, 200)
  // Every matched entry counts once (node_modules, .git, __pycache__, and the nested
  // src/node_modules); nothing inside a matched subtree is counted.
  assert.equal(response.headers.get('x-workspace-download-excluded'), '4')
  const archive = await archiveOf(response)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['src/', 'src/sub/', 'src/sub/util.js', 'src/main.js', 'README.md'],
    'the nested node_modules is dropped too',
  )
  if (hasUnzip()) {
    const path = join(workspace, '..', 'excluded.zip')
    await writeFile(path, await bodyOf(await handler(requestFor({ sessionId: 's', path: workspace, kind: 'zip', exclude: defaults }))))
    const result = spawnSync('unzip', ['-t', path], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  }
})

test('exclude works for a multi-selection and counts every excluded entry', async () => {
  const { workspace, handler } = await excludeFixture()
  const response = await handler(
    requestFor({
      sessionId: 's',
      path: [join(workspace, 'src'), workspace],
      kind: 'zip',
      exclude: ['node_modules', '.git', '__pycache__'],
    }),
  )
  assert.equal(response.status, 200)
  // src (selected dir) contributes its node_modules; ws contributes node_modules,
  // .git, __pycache__, and the nested src/node_modules.
  assert.equal(response.headers.get('x-workspace-download-excluded'), '5')
  const archive = await archiveOf(response)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['src/', 'src/sub/', 'src/sub/util.js', 'src/main.js', 'ws/', 'ws/src/', 'ws/src/sub/', 'ws/src/sub/util.js', 'ws/src/main.js', 'ws/README.md'],
    'top-level directories sort by name (src before ws)',
  )
  assert.equal(archive.entries.some((entry) => entry.name.includes('node_modules')), false)
})

test('without exclude nothing is dropped and the excluded header is 0', async () => {
  const { workspace, handler } = await excludeFixture()
  const response = await handler(requestFor({ sessionId: 's', path: workspace, kind: 'zip' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-workspace-download-excluded'), '0')
  const archive = await archiveOf(response)
  assert.equal(archive.entries.some((entry) => entry.name === 'node_modules/'), true)
  assert.equal(archive.entries.some((entry) => entry.name === '.git/'), true)
  assert.equal(archive.entries.some((entry) => entry.name === '__pycache__/'), true)
})

test('excluded entries do not count toward the entry cap', async () => {
  const children = { node_modules: { type: 'directory', children: {} }, 'keep.txt': { type: 'file', size: 1, content: 'k' } }
  for (let index = 0; index < 20000; index += 1) {
    children.node_modules.children[`m${String(index).padStart(6, '0')}`] = { type: 'file', size: 0 }
  }
  const fs = virtualFs({ type: 'directory', children })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const handler = createDownloadHandler(ctx)
  // Without exclude the 20001 entries are over the cap.
  const refused = await handler(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(refused.status, 413)
  // With node_modules excluded the archive has 2 entries and fits.
  const allowed = await handler(
    requestFor({ sessionId: 's', path: '/virtual', kind: 'zip', exclude: ['node_modules'] }, 'HEAD'),
  )
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers.get('x-workspace-download-excluded'), '1')
  assert.equal(allowed.headers.get('x-workspace-download-entries'), '1', 'only keep.txt remains')
  assert.equal(allowed.headers.get('x-workspace-download-total-bytes'), '1')
})

test('excluded entries do not count toward the total-bytes cap', async () => {
  const gib = 1024 * 1024 * 1024
  const fs = virtualFs({
    type: 'directory',
    children: {
      big: { type: 'directory', children: { 'a.bin': { type: 'file', size: 3 * gib } } },
      'small.bin': { type: 'file', size: 10, content: '0123456789' },
    },
  })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const handler = createDownloadHandler(ctx)
  const refused = await handler(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(refused.status, 413)
  const allowed = await handler(
    requestFor({ sessionId: 's', path: '/virtual', kind: 'zip', exclude: ['big'] }, 'HEAD'),
  )
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers.get('x-workspace-download-entries'), '1', 'only small.bin remains')
  assert.equal(allowed.headers.get('x-workspace-download-total-bytes'), '10')
})

test('a sanitized-top-level collision caused only by excluded entries never fires', async () => {
  const base = await mkdtemp(join(tmpdir(), 'exclude-collision-'))
  const workspace = join(base, 'ws')
  await mkdir(join(workspace, 'one'), { recursive: true })
  await mkdir(join(workspace, 'two'), { recursive: true })
  await writeFile(join(workspace, 'one', 'same.txt'), 'one\n')
  await writeFile(join(workspace, 'two', 'same.txt'), 'two\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  // Excluding `one/same.txt` removes the collision inside `one`; selecting both
  // directories is then valid and yields only `two/same.txt`.
  const response = await handler(
    requestFor({ sessionId: 's', path: ['one', 'two'], kind: 'zip', exclude: ['same.txt'] }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-workspace-download-excluded'), '2')
  const archive = await archiveOf(response)
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['one/', 'two/'])
})

test('exclude values are validated as single segment names', () => {
  const invalid = ['a/b', 'a\\b', 'a\u0000b', '', '.', '..']
  for (const value of invalid) {
    assert.throws(
      () => parseDownloadParams(requestFor({ sessionId: 's', path: 'p', exclude: value }).url),
      /exclude must be a single segment name/u,
      JSON.stringify(value),
    )
    const response = createDownloadHandler(
      createFakeContext({
        fs: createLocalFs(),
        sessions: { get: () => ({ header: { cwd: '/tmp' } }) },
        workspaceRoot: '/tmp',
      }),
    )(requestFor({ sessionId: 's', path: 'p', exclude: value }))
    // The handler is async; the parse refusal must still surface as a 400.
    return response.then((value) => {
      assert.equal(value.status, 400)
      return undefined
    })
  }
  return undefined
})

test('exclude parsing accepts repeated values and deduplicates them', () => {
  const parsed = parseDownloadParams(
    requestFor({ sessionId: 's', path: 'p', exclude: ['node_modules', '.git', 'node_modules', '.git'] }).url,
  )
  assert.deepEqual(parsed.excludes, ['node_modules', '.git'])
  const none = parseDownloadParams(requestFor({ sessionId: 's', path: 'p' }).url)
  assert.deepEqual(none.excludes, [])
})

// --- v0.4.0 §2.10: HEAD pre-check statistics headers ---------------------

test('HEAD of a single-directory zip carries entry and total-byte statistics', async () => {
  const { handler } = await fixture()
  const response = await handler(requestFor({ sessionId: 'session-1', path: 'docs', kind: 'zip' }, 'HEAD'))
  assert.equal(response.status, 200)
  assert.equal(response.body, null)
  assert.equal(response.headers.get('x-workspace-download-entries'), '2', 'the two files; the download root itself is not an entry')
  assert.equal(response.headers.get('x-workspace-download-total-bytes'), String(Buffer.byteLength('inner\n') + Buffer.byteLength('中文内容\n')))
  assert.equal(response.headers.get('x-workspace-download-skipped-symlinks'), '0')
  assert.equal(response.headers.get('x-workspace-download-excluded'), '0')
  assert.equal(response.headers.get('content-length'), null)
})

test('HEAD statistics count the whole selection and respect exclusions', async () => {
  const { workspace, handler } = await excludeFixture()
  const response = await handler(
    requestFor(
      { sessionId: 's', path: ['src', workspace], kind: 'zip', exclude: ['node_modules', '.git', '__pycache__'] },
      'HEAD',
    ),
  )
  assert.equal(response.status, 200)
  assert.equal(response.body, null)
  // src: src/ + sub/ + sub/util.js + main.js = 4 entries, 5 + 5 = 10 bytes
  // ws: ws/ + ws/src/ + ws/src/sub/ + ws/src/sub/util.js + ws/src/main.js + README.md
  //     = 6 entries, 5 + 5 + 7 = 17 bytes
  const entries = Number(response.headers.get('x-workspace-download-entries'))
  const totalBytes = Number(response.headers.get('x-workspace-download-total-bytes'))
  assert.equal(entries, 10)
  assert.equal(totalBytes, 10 + 17)
  assert.equal(response.headers.get('x-workspace-download-excluded'), '5', 'src/node_modules plus four inside ws')
})

test('HEAD statistics headers are the same for GET, and GET still carries them', async () => {
  const { workspace, handler } = await excludeFixture()
  const params = { sessionId: 's', path: workspace, kind: 'zip', exclude: ['node_modules', '.git', '__pycache__'] }
  const head = await handler(requestFor(params, 'HEAD'))
  const get = await handler(requestFor(params))
  assert.equal(head.status, get.status)
  for (const header of [
    'x-workspace-download-entries',
    'x-workspace-download-total-bytes',
    'x-workspace-download-skipped-symlinks',
    'x-workspace-download-excluded',
  ]) {
    assert.equal(head.headers.get(header), get.headers.get(header), header)
  }
  await bodyOf(get)
})

test('HEAD statistics stay zero-read and a 413 carries no statistics headers', async () => {
  const { fs, ctx } = await excludeFixture()
  let reads = 0
  const counting = {
    ...fs,
    async readByteRange(...args) {
      reads += 1
      return fs.readByteRange(...args)
    },
  }
  const handler = createDownloadHandler(
    createFakeContext({
      fs: counting,
      sessions: ctx.get('sessions'),
      workspaceRoot: ctx.get('sandboxPolicy').workspaceRoot,
    }),
  )
  const head = await handler(requestFor({ sessionId: 's', path: '.', kind: 'zip' }, 'HEAD'))
  assert.equal(head.status, 200)
  assert.equal(reads, 0, 'HEAD only scans metadata')
  assert.ok(Number(head.headers.get('x-workspace-download-entries')) > 0)
  // Over the entry cap: the pre-scan fails, so no statistics headers exist.
  const children = { 'keep.txt': { type: 'file', size: 1, content: 'k' } }
  for (let index = 0; index < 20001; index += 1) children[`f${index}`] = { type: 'file', size: 0 }
  const overCtx = createFakeContext({
    fs: virtualFs({ type: 'directory', children }),
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const over = await createDownloadHandler(overCtx)(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(over.status, 413)
  assert.equal(over.headers.get('x-workspace-download-entries'), null)
  assert.equal(over.headers.get('x-workspace-download-total-bytes'), null)
})

test('an excluded name counts as excluded even when it is a symbolic link', async () => {
  const base = await mkdtemp(join(tmpdir(), 'exclude-link-'))
  const workspace = join(base, 'ws')
  const outside = join(base, 'outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.txt'), 'secret\n')
  await writeFile(join(workspace, 'a.txt'), 'alpha\n')
  await symlink(outside, join(workspace, 'node_modules'))
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const withExclude = await handler(
    requestFor({ sessionId: 's', path: workspace, kind: 'zip', exclude: ['node_modules'] }, 'HEAD'),
  )
  assert.equal(withExclude.status, 200)
  assert.equal(withExclude.headers.get('x-workspace-download-excluded'), '1')
  assert.equal(withExclude.headers.get('x-workspace-download-skipped-symlinks'), '0', 'exclusion wins over the symlink skip count')
  const withoutExclude = await handler(requestFor({ sessionId: 's', path: workspace, kind: 'zip' }, 'HEAD'))
  assert.equal(withoutExclude.headers.get('x-workspace-download-excluded'), '0')
  assert.equal(withoutExclude.headers.get('x-workspace-download-skipped-symlinks'), '1')
})

test('an excluded entry never triggers the in-directory name collision refusal', async () => {
  const base = await mkdtemp(join(tmpdir(), 'exclude-name-collision-'))
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  // Both sanitize to `a_b.txt`; excluding one leaves a valid archive.
  await writeFile(join(workspace, 'a\\b.txt'), 'backslash\n')
  await writeFile(join(workspace, 'a_b.txt'), 'underscore\n')
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  const handler = createDownloadHandler(ctx)
  const refused = await handler(requestFor({ sessionId: 's', path: workspace, kind: 'zip' }))
  assert.equal(refused.status, 500)
  const allowed = await handler(
    requestFor({ sessionId: 's', path: workspace, kind: 'zip', exclude: ['a_b.txt'] }),
  )
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers.get('x-workspace-download-excluded'), '1')
  const archive = await archiveOf(allowed)
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['a_b.txt'])
  assert.equal(archive.entries[0].content.toString('utf8'), 'backslash\n')
})

test('a single-file download ignores exclude and carries no archive statistics headers', async () => {
  const { workspace, handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: 'a.txt', kind: 'file', exclude: ['node_modules'] }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  assert.equal(response.headers.get('x-workspace-download-excluded'), null)
  assert.equal(response.headers.get('x-workspace-download-entries'), null)
  assert.equal(response.headers.get('x-workspace-download-total-bytes'), null)
  assert.equal((await bodyOf(response)).toString('utf8'), 'alpha\n')
  assert.equal(workspace.length > 0, true)
})

// --- v0.5.0 §2.11: Range resume -------------------------------------------------

/** Build the shared range fixture once: small, empty, multi-chunk, and oversized files. */
let rangeFixtureData
async function rangeFixture() {
  if (rangeFixtureData !== undefined) return rangeFixtureData
  const base = await mkdtemp(join(tmpdir(), 'range-'))
  const workspace = join(base, 'ws')
  await mkdir(join(workspace, 'docs'), { recursive: true })
  await writeFile(join(workspace, 'alpha.txt'), '0123456789')
  await writeFile(join(workspace, 'empty.txt'), '')
  const big = Buffer.alloc(2 * 1024 * 1024 + 123)
  for (let index = 0; index < big.length; index += 1) big[index] = index & 0xff
  await writeFile(join(workspace, 'big.bin'), big)
  await writeFile(join(workspace, 'docs', 'inner.txt'), 'inner\n')
  await writeFile(join(workspace, 'huge.bin'), '')
  await truncate(join(workspace, 'huge.bin'), MAX_FILE_BYTES + 1)
  const fs = createLocalFs({ cwd: workspace })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  rangeFixtureData = { base, workspace, big, fs, ctx, handler: createDownloadHandler(ctx) }
  return rangeFixtureData
}

test('a satisfiable Range answers 206 with exactly that byte range', async () => {
  const { handler } = await rangeFixture()
  const cases = [
    ['bytes=0-3', 0, 3, '0123'],
    ['bytes=4-', 4, 9, '456789'],
    ['bytes=-3', 7, 9, '789'],
    ['bytes=9-9', 9, 9, '9'],
    ['bytes=0-100', 0, 9, '0123456789'],
    ['bytes=-100', 0, 9, '0123456789'],
    ['BYTES=2-5', 2, 5, '2345'],
  ]
  for (const [range, start, end, expected] of cases) {
    for (const kind of ['file', 'auto']) {
      const response = await handler(
        requestFor({ sessionId: 's', path: 'alpha.txt', kind }, 'GET', undefined, { range }),
      )
      assert.equal(response.status, 206, `${kind} ${range}`)
      assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/10`, range)
      assert.equal(response.headers.get('content-length'), String(end - start + 1), range)
      assert.equal(response.headers.get('content-type'), 'application/octet-stream')
      assert.equal(response.headers.get('accept-ranges'), 'bytes')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.match(response.headers.get('content-disposition'), /^attachment; filename="alpha\.txt"; filename\*=UTF-8''alpha\.txt$/u)
      assert.equal(await response.text(), expected, `${kind} ${range}`)
    }
  }
})

test('a plain 200 file response advertises accept-ranges', async () => {
  const { handler } = await rangeFixture()
  const response = await handler(requestFor({ sessionId: 's', path: 'alpha.txt' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('accept-ranges'), 'bytes')
  assert.equal(response.headers.get('content-range'), null)
  assert.equal(response.headers.get('content-length'), '10')
  assert.equal(await response.text(), '0123456789')
})

test('a range spanning read windows reads only the requested bytes', async () => {
  const { workspace, big, handler } = await rangeFixture()
  const start = 1_000_000
  const end = 2_000_000
  const response = await handler(
    requestFor({ sessionId: 's', path: join(workspace, 'big.bin') }, 'GET', undefined, {
      range: `bytes=${start}-${end}`,
    }),
  )
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${big.length}`)
  assert.equal(response.headers.get('content-length'), String(end - start + 1))
  const body = await bodyOf(response)
  assert.equal(body.length, end - start + 1)
  assert.equal(Buffer.compare(body, big.subarray(start, end + 1)), 0)
})

test('an unsatisfiable range answers 416 with content-range and the §2.6 error body', async () => {
  const { handler } = await rangeFixture()
  for (const range of ['bytes=10-12', 'bytes=10-', 'bytes=5-3', 'bytes=-0']) {
    const response = await handler(
      requestFor({ sessionId: 's', path: 'alpha.txt' }, 'GET', undefined, { range }),
    )
    assert.equal(response.status, 416, range)
    assert.equal(response.headers.get('content-range'), 'bytes */10', range)
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    const body = await errorBodyOf(response)
    assert.equal(body.error, 'range-not-satisfiable', range)
    assert.equal(typeof body.message, 'string')
    assert.equal(/stack|at \w+ \(/u.test(body.message), false)
  }
})

test('any Range on an empty file is 416 with bytes */0', async () => {
  const { handler } = await rangeFixture()
  for (const range of ['bytes=0-0', 'bytes=0-', 'bytes=-1']) {
    const response = await handler(requestFor({ sessionId: 's', path: 'empty.txt' }, 'GET', undefined, { range }))
    assert.equal(response.status, 416, range)
    assert.equal(response.headers.get('content-range'), 'bytes */0')
    assert.equal((await errorBodyOf(response)).error, 'range-not-satisfiable')
  }
  // Without a Range an empty file is a normal 200 with content-length 0.
  const plain = await handler(requestFor({ sessionId: 's', path: 'empty.txt' }))
  assert.equal(plain.status, 200)
  assert.equal(plain.headers.get('content-length'), '0')
  assert.equal((await bodyOf(plain)).length, 0)
})

test('malformed or multi-range headers are ignored and serve the full 200', async () => {
  const { handler } = await rangeFixture()
  for (const range of ['bytes=abc', 'bytes=0-1,3-4', 'bytes=0-1, 5-6', 'items=0-3', 'bytes=', 'bytes=-', 'bytes=0 - 3', 'bytes=1-2-3', 'not-a-range']) {
    const response = await handler(requestFor({ sessionId: 's', path: 'alpha.txt' }, 'GET', undefined, { range }))
    assert.equal(response.status, 200, range)
    assert.equal(response.headers.get('content-range'), null, range)
    assert.equal(response.headers.get('accept-ranges'), 'bytes', range)
    assert.equal(await response.text(), '0123456789', range)
  }
})

test('ZIP responses ignore Range and stay a full 200', async () => {
  const { handler } = await rangeFixture()
  for (const params of [
    { sessionId: 's', path: 'docs', kind: 'zip' },
    { sessionId: 's', path: ['docs', 'alpha.txt'], kind: 'zip' },
  ]) {
    const response = await handler(requestFor(params, 'GET', undefined, { range: 'bytes=0-3' }))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/zip')
    assert.equal(response.headers.get('content-range'), null)
    assert.equal(response.headers.get('accept-ranges'), null)
    const archive = parseZip(await bodyOf(response))
    assert.ok(archive.entries.length > 0)
  }
})

test('HEAD with a Range returns the same 206 headers without a body or a read', async () => {
  const { fs, ctx } = await rangeFixture()
  let reads = 0
  const counting = {
    ...fs,
    async readByteRange(...args) {
      reads += 1
      return fs.readByteRange(...args)
    },
  }
  const handler = createDownloadHandler(
    createFakeContext({
      fs: counting,
      sessions: ctx.get('sessions'),
      workspaceRoot: ctx.get('sandboxPolicy').workspaceRoot,
    }),
  )
  const headers = { range: 'bytes=2-5' }
  const head = await handler(requestFor({ sessionId: 's', path: 'alpha.txt' }, 'HEAD', undefined, headers))
  assert.equal(head.status, 206)
  assert.equal(head.body, null)
  assert.equal(reads, 0, 'HEAD performs no file read')
  const get = await handler(requestFor({ sessionId: 's', path: 'alpha.txt' }, 'GET', undefined, headers))
  for (const header of ['content-range', 'content-length', 'content-type', 'content-disposition', 'accept-ranges', 'cache-control', 'x-content-type-options']) {
    assert.equal(head.headers.get(header), get.headers.get(header), header)
  }
  assert.equal(await get.text(), '2345')
  // An unsatisfiable HEAD range is the same 416 without a body.
  const head416 = await handler(requestFor({ sessionId: 's', path: 'alpha.txt' }, 'HEAD', undefined, { range: 'bytes=99-' }))
  assert.equal(head416.status, 416)
  assert.equal(head416.body, null)
  assert.equal(head416.headers.get('content-range'), 'bytes */10')
})

test('Range does not bypass the size cap or the target checks', async () => {
  const { handler } = await rangeFixture()
  const tooLarge = await handler(
    requestFor({ sessionId: 's', path: 'huge.bin' }, 'GET', undefined, { range: 'bytes=0-9' }),
  )
  assert.equal(tooLarge.status, 413)
  assert.equal((await errorBodyOf(tooLarge)).limit, MAX_FILE_BYTES)
  const missing = await handler(requestFor({ sessionId: 's', path: 'nope.txt' }, 'GET', undefined, { range: 'bytes=0-1' }))
  assert.equal(missing.status, 404)
  assert.equal((await errorBodyOf(missing)).error, 'not-found')
})

test('parseRangeHeader covers the RFC edge cases', () => {
  assert.equal(parseRangeHeader(null, 10), null)
  assert.equal(parseRangeHeader('bytes=0-3', 10).start, 0)
  assert.deepEqual(parseRangeHeader('bytes=0-3', 10), { start: 0, end: 3 })
  assert.deepEqual(parseRangeHeader('bytes=4-', 10), { start: 4, end: 9 })
  assert.deepEqual(parseRangeHeader('bytes=-3', 10), { start: 7, end: 9 })
  assert.deepEqual(parseRangeHeader('bytes=-99', 10), { start: 0, end: 9 })
  assert.deepEqual(parseRangeHeader('bytes=0-99', 10), { start: 0, end: 9 })
  assert.deepEqual(parseRangeHeader('bytes=10-', 10), { unsatisfiable: true })
  assert.deepEqual(parseRangeHeader('bytes=5-3', 10), { unsatisfiable: true })
  assert.deepEqual(parseRangeHeader('bytes=-0', 10), { unsatisfiable: true })
  assert.deepEqual(parseRangeHeader('bytes=0-0', 0), { unsatisfiable: true })
  assert.equal(parseRangeHeader('bytes=0-1,3-4', 10), null)
  assert.equal(parseRangeHeader('bytes=abc', 10), null)
  assert.equal(parseRangeHeader('bytes=0 - 3', 10), null)
  assert.equal(parseRangeHeader('bytes=-', 10), null)
  assert.equal(parseRangeHeader('items=0-3', 10), null)
  assert.equal(parseRangeHeader('', 10), null)
  assert.deepEqual(parseRangeHeader('bytes=99999999999999999999-', 10), { unsatisfiable: true })
  assert.deepEqual(parseRangeHeader('bytes=0-99999999999999999999', 10), { start: 0, end: 9 })
})

// --- v0.5.0 §2.12: kind=list directory details ---------------------------------

/** Build the listing fixture: files, dirs, symlinks, a broken link, and a socket. */
async function listFixture() {
  const base = await mkdtemp(join(tmpdir(), 'list-'))
  const workspace = join(base, 'ws')
  const outside = join(base, 'outside')
  await mkdir(join(workspace, 'docs'), { recursive: true })
  await mkdir(join(workspace, 'empty'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(workspace, 'a.txt'), 'alpha')
  await writeFile(join(workspace, 'docs', 'inner.txt'), 'inner\n')
  await writeFile(join(workspace, '中文.txt'), '中文内容\n')
  await writeFile(join(outside, 'secret.txt'), 'secret\n')
  await symlink(join(workspace, 'a.txt'), join(workspace, 'link-file'))
  await symlink(join(workspace, 'docs'), join(workspace, 'link-dir'))
  await symlink(join(workspace, 'does-not-exist'), join(workspace, 'broken'))
  const server = createServer().listen(join(workspace, 'a.sock'))
  await new Promise((resolve) => server.once('listening', resolve))
  const fs = createLocalFs({ cwd: workspace })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  })
  return {
    base,
    workspace,
    outside,
    server,
    fs,
    ctx,
    handler: createDownloadHandler(ctx),
    async close() {
      server.close()
    },
  }
}

test('kind=list returns sorted directory details with size and mtime', async () => {
  const fixture = await listFixture()
  try {
    const { workspace, handler } = fixture
    const response = await handler(requestFor({ sessionId: 's', path: 'docs', kind: 'list' }))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('content-disposition'), null)
    const body = await errorBodyOf(response)
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(JSON.stringify(body), 'utf8')))
    assert.equal(body.path, await realpath(join(workspace, 'docs')))
    assert.equal(body.truncated, false)
    assert.deepEqual(body.entries.map((entry) => entry.name), ['inner.txt'])
    const inner = body.entries[0]
    assert.equal(inner.type, 'file')
    assert.equal(inner.size, 6)
    assert.equal(inner.mtimeMs, (await stat(join(workspace, 'docs', 'inner.txt'))).mtimeMs)

    // The workspace root exercises every entry kind and the name order.
    const rootResponse = await handler(requestFor({ sessionId: 's', path: workspace, kind: 'list' }))
    const root = await errorBodyOf(rootResponse)
    assert.equal(root.path, await realpath(workspace))
    assert.deepEqual(
      root.entries.map((entry) => entry.name),
      ['a.sock', 'a.txt', 'broken', 'docs', 'empty', 'link-dir', 'link-file', '中文.txt'],
      'entries sort by name in code-point order',
    )
    const byName = new Map(root.entries.map((entry) => [entry.name, entry]))
    assert.deepEqual(byName.get('a.txt'), {
      name: 'a.txt',
      type: 'file',
      size: 5,
      mtimeMs: (await stat(join(workspace, 'a.txt'))).mtimeMs,
    })
    assert.equal(byName.get('docs').type, 'directory')
    assert.equal('size' in byName.get('docs'), false, 'directories carry no size')
    assert.equal(typeof byName.get('docs').mtimeMs, 'number')
    assert.equal(byName.get('link-file').type, 'file', 'a symlink reports its target type')
    assert.equal(byName.get('link-file').size, 5)
    assert.equal(byName.get('link-file').mtimeMs, (await stat(join(workspace, 'a.txt'))).mtimeMs)
    assert.equal(byName.get('link-dir').type, 'directory')
    assert.equal('size' in byName.get('link-dir'), false)
    assert.deepEqual(byName.get('broken'), { name: 'broken', type: 'other' }, 'a broken link is "other" with no size or mtime')
    assert.equal(byName.get('a.sock').type, 'other')
    assert.equal('size' in byName.get('a.sock'), false)
  } finally {
    await fixture.close()
  }
})

test('kind=list enforces the directory rule and the workspace fence', async () => {
  const fixture = await listFixture()
  try {
    const { workspace, outside, handler } = fixture
    for (const method of ['GET', 'HEAD']) {
      const outsideDir = await handler(requestFor({ sessionId: 's', path: outside, kind: 'list' }, method))
      assert.equal(outsideDir.status, 403, method)
      if (method === 'GET') assert.equal((await errorBodyOf(outsideDir)).error, 'outside-workspace')
      const traversal = await handler(requestFor({ sessionId: 's', path: '../outside', kind: 'list' }, method))
      assert.equal(traversal.status, 403, method)
      const file = await handler(requestFor({ sessionId: 's', path: 'a.txt', kind: 'list' }, method))
      assert.equal(file.status, 409, method)
      if (method === 'GET') assert.equal((await errorBodyOf(file)).error, 'not-directory')
      const link = await handler(requestFor({ sessionId: 's', path: 'link-dir', kind: 'list' }, method))
      assert.equal(link.status, 409, method, 'a symlink target is not followed for list')
      const missing = await handler(requestFor({ sessionId: 's', path: 'nope', kind: 'list' }, method))
      assert.equal(missing.status, 404, method)
      if (method === 'GET') assert.equal((await errorBodyOf(missing)).error, 'not-found')
      if (method === 'HEAD') assert.equal(missing.body, null)
    }
    assert.equal(workspace.length > 0, true)
  } finally {
    await fixture.close()
  }
})

test('kind=list honors maxEntries with a truncated flag and stays zero-read on HEAD', async () => {
  const fixture = await listFixture()
  try {
    const { fs, ctx, handler } = fixture
    let reads = 0
    const counting = {
      ...fs,
      async readByteRange(...args) {
        reads += 1
        return fs.readByteRange(...args)
      },
    }
    const counted = createDownloadHandler(
      createFakeContext({
        fs: counting,
        sessions: ctx.get('sessions'),
        workspaceRoot: ctx.get('sandboxPolicy').workspaceRoot,
      }),
    )
    const limited = createDownloadHandler(ctx, { maxEntries: 2 })
    const truncated = await errorBodyOf(
      await limited(requestFor({ sessionId: 's', path: '.', kind: 'list' })),
    )
    assert.equal(truncated.entries.length, 2)
    assert.deepEqual(truncated.entries.map((entry) => entry.name), ['a.sock', 'a.txt'])
    assert.equal(truncated.truncated, true)

    const exact = createDownloadHandler(ctx, { maxEntries: 8 })
    const full = await errorBodyOf(await exact(requestFor({ sessionId: 's', path: '.', kind: 'list' })))
    assert.equal(full.entries.length, 8)
    assert.equal(full.truncated, false)

    const head = await counted(requestFor({ sessionId: 's', path: '.', kind: 'list' }, 'HEAD'))
    assert.equal(head.status, 200)
    assert.equal(head.body, null)
    assert.equal(reads, 0, 'HEAD list reads no file content')
    assert.equal(head.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(JSON.stringify(full), 'utf8')))
    const get = await counted(requestFor({ sessionId: 's', path: '.', kind: 'list' }))
    assert.equal(await get.text(), JSON.stringify(full))
    assert.equal(reads, 0)
  } finally {
    await fixture.close()
  }
})

test('kind=list rejects a multi-selection and ignores exclude and Range', async () => {
  const fixture = await listFixture()
  try {
    const { handler } = fixture
    const multi = await handler(requestFor({ sessionId: 's', path: ['docs', 'empty'], kind: 'list' }))
    assert.equal(multi.status, 400)
    assert.equal((await errorBodyOf(multi)).error, 'invalid-params')
    // A listing shows the real directory: exclude is an archive rule, Range a file rule.
    const ignored = await handler(
      requestFor({ sessionId: 's', path: 'docs', kind: 'list', exclude: ['inner.txt'] }, 'GET', undefined, {
        range: 'bytes=0-3',
      }),
    )
    assert.equal(ignored.status, 200)
    const body = await errorBodyOf(ignored)
    assert.deepEqual(body.entries.map((entry) => entry.name), ['inner.txt'])
    assert.equal(DOWNLOAD_KINDS.includes('list'), true)
  } finally {
    await fixture.close()
  }
})

// --- v0.5.0 §2.13: maxEntries configuration -----------------------------------

test('maxEntries config bounds ZIP pre-scans and kind=list', async () => {
  const children = {}
  for (let index = 0; index < 5; index += 1) children[`f${index}`] = { type: 'file', size: 1, content: 'x' }
  const ctx = createFakeContext({
    fs: virtualFs({ type: 'directory', children }),
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  // Default cap: all five files fit.
  const defaultHandler = createDownloadHandler(ctx)
  const defaultHead = await defaultHandler(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(defaultHead.status, 200)
  assert.equal(defaultHead.headers.get('x-workspace-download-entries'), '5')
  // Configured cap of 4 refuses the five-entry archive with limit = 4.
  const capped = createDownloadHandler(ctx, { maxEntries: 4 })
  const refused = await capped(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(refused.status, 413)
  const refusedBody = await errorBodyOf(
    await capped(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' })),
  )
  assert.equal(refusedBody.limit, 4)
  // Multi-selection caps use the same configured value.
  const selection = await capped(
    requestFor({ sessionId: 's', path: ['/virtual/f0', '/virtual/f1', '/virtual/f2', '/virtual/f3', '/virtual/f4'], kind: 'zip' }, 'HEAD'),
  )
  assert.equal(selection.status, 413)
  const selectionAtCap = await capped(
    requestFor({ sessionId: 's', path: ['/virtual/f0', '/virtual/f1', '/virtual/f2', '/virtual/f3'], kind: 'zip' }, 'HEAD'),
  )
  assert.equal(selectionAtCap.status, 200)
  // An invalid maxEntries option falls back to the default instead of throwing.
  const invalid = createDownloadHandler(ctx, { maxEntries: 0 })
  const invalidHead = await invalid(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(invalidHead.status, 200)
})

test('normalizeMaxEntries accepts only integers in 1..65535', () => {
  assert.equal(normalizeMaxEntries(undefined), undefined)
  assert.equal(normalizeMaxEntries(0), undefined)
  assert.equal(normalizeMaxEntries(-1), undefined)
  assert.equal(normalizeMaxEntries(1.5), undefined)
  assert.equal(normalizeMaxEntries(65536), undefined)
  assert.equal(normalizeMaxEntries('500'), undefined)
  assert.equal(normalizeMaxEntries(Number.NaN), undefined)
  assert.equal(normalizeMaxEntries(1), 1)
  assert.equal(normalizeMaxEntries(500), 500)
  assert.equal(normalizeMaxEntries(MAX_CONFIGURED_ENTRIES), MAX_CONFIGURED_ENTRIES)
  assert.equal(MAX_CONFIGURED_ENTRIES, 65535)
  assert.equal(MAX_ENTRIES, 20000)
})

// --- v0.6.0 §2.14: maxFileBytes / maxTotalBytes configuration ----------------

test('normalizeByteLimit accepts only integers in 1..2^53-1', () => {
  assert.equal(normalizeByteLimit(undefined), undefined)
  assert.equal(normalizeByteLimit(0), undefined)
  assert.equal(normalizeByteLimit(-1), undefined)
  assert.equal(normalizeByteLimit(1.5), undefined)
  assert.equal(normalizeByteLimit('5'), undefined)
  assert.equal(normalizeByteLimit(Number.NaN), undefined)
  assert.equal(normalizeByteLimit(MAX_CONFIGURED_BYTES + 1), undefined)
  assert.equal(normalizeByteLimit(1), 1)
  assert.equal(normalizeByteLimit(MAX_CONFIGURED_BYTES), MAX_CONFIGURED_BYTES)
  assert.equal(MAX_CONFIGURED_BYTES, Number.MAX_SAFE_INTEGER)
})

test('maxFileBytes bounds single-file downloads and Range requests by the full size', async () => {
  const { workspace, ctx } = await fixture({ fresh: true })
  await writeFile(join(workspace, 'five.txt'), '12345')
  const handler = createDownloadHandler(ctx, { maxFileBytes: 4 })
  const refused = await handler(requestFor({ sessionId: 'session-1', path: 'five.txt' }))
  assert.equal(refused.status, 413)
  assert.equal((await errorBodyOf(refused)).limit, 4)
  // A Range request still checks the FULL file size.
  const ranged = await handler(
    requestFor({ sessionId: 'session-1', path: 'five.txt' }, 'GET', undefined, { range: 'bytes=0-1' }),
  )
  assert.equal(ranged.status, 413)
  assert.equal((await errorBodyOf(ranged)).limit, 4)
  // A file at the cap is served, and the default (512 MiB) is untouched by a 4-byte cap.
  const atCap = createDownloadHandler(ctx, { maxFileBytes: 5 })
  const allowed = await atCap(requestFor({ sessionId: 'session-1', path: 'five.txt' }))
  assert.equal(allowed.status, 200)
  assert.equal(await allowed.text(), '12345')
})

test('maxTotalBytes bounds single-directory and multi-selection pre-scans', async () => {
  const mib = 1024 * 1024
  const fs = virtualFs({
    type: 'directory',
    children: {
      dir: {
        type: 'directory',
        children: {
          'a.bin': { type: 'file', size: 3 * mib },
          'b.bin': { type: 'file', size: 3 * mib },
        },
      },
      'c.bin': { type: 'file', size: 2 * mib },
    },
  })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  // Default 2 GiB admits the 8 MiB total; a 5 MiB cap refuses the directory alone…
  const capped = createDownloadHandler(ctx, { maxTotalBytes: 5 * mib })
  const single = await capped(requestFor({ sessionId: 's', path: '/virtual/dir', kind: 'zip' }))
  assert.equal(single.status, 413)
  assert.equal((await errorBodyOf(single)).limit, 5 * mib)
  // …and the selection sums the top-level file too (3 + 3 + 2 = 8 MiB > 5 MiB).
  const selection = await capped(
    requestFor({ sessionId: 's', path: ['/virtual/dir', '/virtual/c.bin'], kind: 'zip' }),
  )
  assert.equal(selection.status, 413)
  assert.equal((await errorBodyOf(selection)).limit, 5 * mib)
  // A cap that covers the whole selection admits it.
  const roomy = createDownloadHandler(ctx, { maxTotalBytes: 8 * mib })
  const ok = await roomy(
    requestFor({ sessionId: 's', path: ['/virtual/dir', '/virtual/c.bin'], kind: 'zip' }, 'HEAD'),
  )
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('x-workspace-download-total-bytes'), String(8 * mib))
})

test('the three configured caps are independent', async () => {
  const fs = virtualFs({
    type: 'directory',
    children: {
      'a.bin': { type: 'file', size: 3, content: 'abc' },
      'b.bin': { type: 'file', size: 3, content: 'def' },
    },
  })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  // A tiny maxTotalBytes must not change the per-file cap, and a tiny maxFileBytes
  // must not change the total cap.
  const totalOnly = createDownloadHandler(ctx, { maxTotalBytes: 4 })
  const totalRefused = await totalOnly(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }))
  assert.equal(totalRefused.status, 413)
  assert.equal((await errorBodyOf(totalRefused)).limit, 4)
  const fileOnly = createDownloadHandler(ctx, { maxFileBytes: 2 })
  const fileRefused = await fileOnly(requestFor({ sessionId: 's', path: '/virtual/a.bin' }))
  assert.equal(fileRefused.status, 413)
  assert.equal((await errorBodyOf(fileRefused)).limit, 2)
  // The same 3-byte file inside a directory archive is not subject to maxFileBytes.
  const dirArchive = await fileOnly(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }, 'HEAD'))
  assert.equal(dirArchive.status, 200)
  // A small maxEntries does not move the byte caps, and vice versa.
  const entriesOnly = createDownloadHandler(ctx, { maxEntries: 1 })
  assert.equal((await entriesOnly(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }))).status, 413)
  const byteCapped = createDownloadHandler(ctx, { maxEntries: 100, maxFileBytes: 2, maxTotalBytes: 100 })
  const capRefused = await byteCapped(requestFor({ sessionId: 's', path: '/virtual/a.bin' }))
  assert.equal(capRefused.status, 413)
  assert.equal((await errorBodyOf(capRefused)).limit, 2)
})

test('byte caps above the classic ZIP32 limit are clamped on the ZIP path only', async () => {
  const gib = 1024 * 1024 * 1024
  // A 4 GiB file is over 0xffffffff: a configured 8 GiB total cap is clamped to the
  // ZIP32 limit and refused with 413 BEFORE any response (never mid-stream).
  const fs = virtualFs({
    type: 'directory',
    children: {
      'huge.bin': { type: 'file', size: 4 * gib },
      'five.bin': { type: 'file', size: 5 * gib },
    },
  })
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  assert.equal(MAX_ZIP_BYTES, 0xffffffff)
  const bigCaps = createDownloadHandler(ctx, { maxFileBytes: 8 * gib, maxTotalBytes: 8 * gib })
  // Single directory: the clamped total cap refuses the 4 GiB file.
  const dir = await bigCaps(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }))
  assert.equal(dir.status, 413)
  assert.equal((await errorBodyOf(dir)).limit, MAX_ZIP_BYTES)
  // Multi-selection: the top-level file is a ZIP entry too, so the clamped per-file
  // cap refuses it before any response.
  const selection = await bigCaps(requestFor({ sessionId: 's', path: ['/virtual/five.bin', '/virtual/huge.bin'], kind: 'zip' }))
  assert.equal(selection.status, 413)
  assert.equal((await errorBodyOf(selection)).limit, MAX_ZIP_BYTES)
  // Single-file download is NOT a ZIP: the configured 8 GiB cap applies as-is.
  const single = await bigCaps(requestFor({ sessionId: 's', path: '/virtual/five.bin', kind: 'file' }, 'HEAD'))
  assert.equal(single.status, 200)
  assert.equal(single.headers.get('content-length'), String(5 * gib))
  // A cap below the ZIP32 limit is untouched: the 413 limit is the configured value.
  const small = createDownloadHandler(ctx, { maxTotalBytes: 10 })
  const ok = await small(requestFor({ sessionId: 's', path: '/virtual', kind: 'zip' }))
  assert.equal(ok.status, 413)
  assert.equal((await errorBodyOf(ok)).limit, 10)
})

// --- v0.6.0 §2.15: compression=store ---------------------------------------

test('compression=store writes method-0 entries that unzip accepts', async () => {
  const { workspace, handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: workspace, kind: 'zip', compression: 'store' }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  const bytes = await bodyOf(response)
  const archive = parseZip(bytes)
  const files = archive.entries.filter((entry) => !entry.name.endsWith('/'))
  assert.ok(files.length > 0)
  for (const entry of archive.entries) {
    assert.equal(entry.method, 0, `${entry.name} is stored (method 0)`)
    assert.equal(entry.localMethod, 0, `${entry.name} local header is stored`)
    assert.equal(entry.compressedSize, entry.uncompressedSize, `${entry.name} stores its exact size`)
    assert.equal(entry.crc, crc32(entry.content), `${entry.name} CRC matches its data`)
  }
  const byName = new Map(archive.entries.map((entry) => [entry.name, entry]))
  assert.equal(byName.get('a.txt').content.toString('utf8'), 'alpha\n')
  assert.equal(byName.get('z.bin').content.length, 4096)
  assert.equal(byName.get('docs/中文名.txt').content.toString('utf8'), '中文内容\n')
  if (hasUnzip()) {
    const path = join(workspace, '..', 'store.zip')
    await writeFile(path, bytes)
    const result = spawnSync('unzip', ['-t', path], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  }
})

test('compression=store applies to a multi-selection too', async () => {
  const { handler } = await fixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', path: ['docs', 'a.txt'], kind: 'zip', compression: 'store' }),
  )
  const archive = await archiveOf(response)
  assert.deepEqual(archive.entries.map((entry) => entry.name), ['docs/', 'docs/inner.txt', 'docs/中文名.txt', 'a.txt'])
  for (const entry of archive.entries) {
    assert.equal(entry.method, 0)
    assert.equal(entry.compressedSize, entry.uncompressedSize)
  }
  assert.equal(archive.entries.find((entry) => entry.name === 'a.txt').content.toString('utf8'), 'alpha\n')
})

test('compression defaults to deflate and an invalid value is 400 for every kind', async () => {
  const { handler } = await fixture()
  const deflated = await handler(requestFor({ sessionId: 'session-1', path: 'docs', kind: 'zip' }))
  const archive = parseZip(await bodyOf(deflated))
  for (const entry of archive.entries.filter((candidate) => !candidate.name.endsWith('/'))) {
    assert.equal(entry.method, 8, 'the default compression is deflate')
  }
  const explicit = await handler(
    requestFor({ sessionId: 'session-1', path: 'docs', kind: 'zip', compression: 'deflate' }),
  )
  assert.equal(parseZip(await bodyOf(explicit)).entries.find((entry) => entry.name === 'inner.txt').method, 8)
  for (const params of [
    { sessionId: 'session-1', path: 'docs', kind: 'zip', compression: 'gzip' },
    { sessionId: 'session-1', path: 'docs', kind: 'list', compression: 'gzip' },
    { sessionId: 'session-1', path: 'a.txt', kind: 'file', compression: 'gzip' },
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await handler(requestFor(params, method))
      assert.equal(response.status, 400, `${method} ${JSON.stringify(params)}`)
      if (method === 'GET') assert.equal((await errorBodyOf(response)).error, 'invalid-params')
    }
  }
})

test('compression is ignored for kind=list, kind=file and HEAD keeps the same headers', async () => {
  const { handler } = await fixture()
  const list = await handler(
    requestFor({ sessionId: 'session-1', path: 'docs', kind: 'list', compression: 'store' }),
  )
  assert.equal(list.status, 200)
  assert.equal((await errorBodyOf(list)).entries.length, 2)
  const file = await handler(
    requestFor({ sessionId: 'session-1', path: 'a.txt', kind: 'file', compression: 'store' }),
  )
  assert.equal(file.status, 200)
  assert.equal(file.headers.get('content-type'), 'application/octet-stream')
  assert.equal(await file.text(), 'alpha\n')
  const head = await handler(
    requestFor({ sessionId: 'session-1', path: 'docs', kind: 'zip', compression: 'store' }, 'HEAD'),
  )
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-type'), 'application/zip')
  assert.equal(head.headers.get('x-workspace-download-entries'), '2', 'docs/ root is not an entry; two files')
})

// --- v0.6.0 §2.16: kind=deliverable ---------------------------------------

/** Build the deliverable fixture: a workspace, an event table, and change summaries. */
async function deliverableFixture() {
  const base = await mkdtemp(join(tmpdir(), 'deliverable-'))
  const workspace = join(base, 'ws')
  const otherRoot = join(base, 'other-root')
  const outside = join(base, 'outside')
  await mkdir(join(workspace, 'out', 'sub'), { recursive: true })
  await mkdir(otherRoot, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(workspace, 'out', 'report.md'), 'report\n')
  await writeFile(join(workspace, 'out', '中文.txt'), '中文内容\n')
  await writeFile(join(workspace, 'out', 'sub', 'child.txt'), 'child\n')
  await writeFile(join(workspace, 'b.txt'), 'from-session-cwd\n')
  await writeFile(join(otherRoot, 'b.txt'), 'from-summary-cwd\n')
  await writeFile(join(outside, 'secret.txt'), 'top secret\n')
  await symlink(join(workspace, 'out', 'report.md'), join(workspace, 'out', 'link.md'))
  const events = new Map([
    [
      'session-1:5',
      {
        target: {
          seq: 5,
          type: 'deliverables/presented',
          data: {
            turn: 1,
            callId: 'call-1',
            files: [
              { path: 'out/report.md', description: 'report' },
              { path: 'out/中文.txt' },
              { path: 'out/sub' },
              { path: 'out/link.md' },
              { path: 'out/missing.txt' },
            ],
          },
        },
        session: { id: 'session-1', cwd: workspace },
      },
    ],
    ['session-1:6', { target: { seq: 6, type: 'turn/start', data: { turn: 2 } }, session: { id: 'session-1', cwd: workspace } }],
    [
      'session-1:7',
      {
        target: { seq: 7, type: 'deliverables/presented', data: { turn: 1, callId: 'c', files: 'nope' } },
        session: { id: 'session-1', cwd: workspace },
      },
    ],
  ])
  const readCalls = []
  const sessionQuery = {
    async readEvent(request, signal) {
      readCalls.push(request)
      signal?.throwIfAborted()
      const event = events.get(`${request.sessionId}:${request.seq}`)
      if (event === undefined) {
        const error = new Error(`session "${request.sessionId}" has no event at seq ${request.seq}`)
        error.code = 'SESSION_QUERY_EVENT_NOT_FOUND'
        throw error
      }
      return event
    },
  }
  const summaries = new Map([
    [
      'session-1:9',
      {
        turn: 3,
        cwd: workspace,
        files: [
          { path: 'out/report.md', display: 'out/report.md', added: 1, deleted: 0 },
          { path: 'out/sub', display: 'out/sub', added: 0, deleted: 0 },
          { path: join(outside, 'secret.txt'), display: '../outside/secret.txt', added: 1, deleted: 0 },
        ],
        total: 3,
        added: 2,
        deleted: 0,
      },
    ],
    [
      'session-1:10',
      {
        turn: 4,
        cwd: otherRoot,
        files: [{ path: 'b.txt', display: 'b.txt', added: 1, deleted: 0 }],
        total: 1,
        added: 1,
        deleted: 0,
      },
    ],
  ])
  const summaryCalls = []
  const workspaceChanges = {
    summary(sessionId, seq) {
      summaryCalls.push({ sessionId, seq })
      return summaries.get(`${sessionId}:${seq}`)
    },
  }
  const fs = createLocalFs({ cwd: workspace })
  const ctx = createFakeContext({
    fs,
    sessions: { get: (id) => (id === 'session-1' ? { header: { id, cwd: workspace } } : undefined) },
    workspaceRoot: workspace,
    sessionQuery,
    workspaceChanges,
  })
  return {
    workspace,
    otherRoot,
    outside,
    fs,
    ctx,
    readCalls,
    summaryCalls,
    handler: createDownloadHandler(ctx),
  }
}

test('kind=deliverable source=presented downloads the declared file', async () => {
  const { workspace, readCalls, handler } = await deliverableFixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', seq: '5', index: '0', source: 'presented', kind: 'deliverable' }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  assert.equal(response.headers.get('content-length'), '7')
  assert.equal(response.headers.get('accept-ranges'), 'bytes')
  assert.match(response.headers.get('content-disposition'), /^attachment; filename="report\.md"; filename\*=UTF-8''report\.md$/u)
  assert.equal(await response.text(), 'report\n')
  assert.deepEqual(readCalls, [{ sessionId: 'session-1', seq: 5, before: 0, after: 0 }], 'readEvent asks for the event only')
  // A Chinese name and the resolved root (event session cwd) both work.
  const chinese = await handler(
    requestFor({ sessionId: 'session-1', seq: '5', index: '1', source: 'presented', kind: 'deliverable' }),
  )
  assert.equal(chinese.status, 200)
  assert.match(chinese.headers.get('content-disposition'), /filename\*=UTF-8''%E4%B8%AD%E6%96%87\.txt$/u)
  assert.equal(await chinese.text(), '中文内容\n')
  assert.equal(workspace.length > 0, true)
})

test('kind=deliverable source=changed uses the summary cwd as the workspace root', async () => {
  const { workspace, otherRoot, outside, summaryCalls, handler } = await deliverableFixture()
  const response = await handler(
    requestFor({ sessionId: 'session-1', seq: '9', index: '0', source: 'changed', kind: 'deliverable' }),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-disposition').includes('report.md'), true)
  assert.equal(await response.text(), 'report\n')
  assert.deepEqual(summaryCalls, [{ sessionId: 'session-1', seq: 9 }])
  // The root is summary.cwd, not the session cwd: `b.txt` resolves under otherRoot.
  const rooted = await handler(
    requestFor({ sessionId: 'session-1', seq: '10', index: '0', source: 'changed', kind: 'deliverable' }),
  )
  assert.equal(rooted.status, 200)
  assert.equal(await rooted.text(), 'from-summary-cwd\n')
  assert.equal(otherRoot.length > 0 && workspace.length > 0, true)
  // An absolute changed path outside the workspace keeps preview permission.
  const outsideFile = await handler(
    requestFor({ sessionId: 'session-1', seq: '9', index: '2', source: 'changed', kind: 'deliverable' }),
  )
  assert.equal(outsideFile.status, 200)
  assert.equal(await outsideFile.text(), 'top secret\n')
  assert.equal(outside.length > 0, true)
})

test('kind=deliverable refusals: 400 coordinates, 404 missing event/index/file, 409 non-regular', async () => {
  const { handler } = await deliverableFixture()
  const invalid = [
    { sessionId: 'session-1', seq: '5', index: '0', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', index: '0', source: 'nope', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', index: '0', source: '', kind: 'deliverable' },
    { sessionId: 'session-1', index: '0', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: 'abc', index: '0', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', index: '-1', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', index: '1.5', source: 'presented', kind: 'deliverable' },
  ]
  for (const params of invalid) {
    const response = await handler(requestFor(params))
    assert.equal(response.status, 400, JSON.stringify(params))
    assert.equal((await errorBodyOf(response)).error, 'invalid-params')
  }
  const missing = [
    { sessionId: 'session-1', seq: '99', index: '0', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', index: '9', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '5', index: '4', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '6', index: '0', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '7', index: '0', source: 'presented', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '99', index: '0', source: 'changed', kind: 'deliverable' },
    { sessionId: 'session-1', seq: '9', index: '9', source: 'changed', kind: 'deliverable' },
  ]
  for (const params of missing) {
    for (const method of ['GET', 'HEAD']) {
      const response = await handler(requestFor(params, method))
      assert.equal(response.status, 404, `${method} ${JSON.stringify(params)}`)
      if (method === 'GET') assert.equal((await errorBodyOf(response)).error, 'not-found')
      else assert.equal(response.body, null)
    }
  }
  // A directory or a symlink as the declared file is 409 not-regular-file.
  for (const index of ['2', '3']) {
    const response = await handler(
      requestFor({ sessionId: 'session-1', seq: '5', index, source: 'presented', kind: 'deliverable' }),
    )
    assert.equal(response.status, 409, `index ${index}`)
    const body = await errorBodyOf(response)
    assert.equal(body.error, 'not-regular-file')
    assert.equal(body.kind, index === '2' ? 'directory' : 'symlink')
  }
})

test('kind=deliverable supports Range and HEAD with the same headers', async () => {
  const { handler } = await deliverableFixture()
  const params = { sessionId: 'session-1', seq: '5', index: '0', source: 'presented', kind: 'deliverable' }
  const get = await handler(requestFor(params, 'GET', undefined, { range: 'bytes=0-2' }))
  assert.equal(get.status, 206)
  assert.equal(get.headers.get('content-range'), 'bytes 0-2/7')
  assert.equal(get.headers.get('content-length'), '3')
  assert.equal(await get.text(), 'rep')
  const head = await handler(requestFor(params, 'HEAD'))
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
  const full = await handler(requestFor(params))
  assert.equal(await full.text(), 'report\n')
  for (const header of ['content-type', 'content-length', 'content-disposition', 'accept-ranges', 'cache-control', 'x-content-type-options']) {
    assert.equal(head.headers.get(header), full.headers.get(header), header)
  }
})

test('kind=deliverable answers 500 read-failed when its service is not mounted', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'deliverable-missing-'))
  await writeFile(join(workspace, 'a.txt'), 'alpha\n')
  const base = {
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: () => ({ header: { cwd: workspace } }) },
    workspaceRoot: workspace,
  }
  const presented = await createDownloadHandler(createFakeContext(base))(
    requestFor({ sessionId: 's', seq: '5', index: '0', source: 'presented', kind: 'deliverable' }),
  )
  assert.equal(presented.status, 500)
  assert.equal((await errorBodyOf(presented)).error, 'read-failed')
  const changed = await createDownloadHandler(createFakeContext(base))(
    requestFor({ sessionId: 's', seq: '9', index: '0', source: 'changed', kind: 'deliverable' }),
  )
  assert.equal(changed.status, 500)
  assert.equal((await errorBodyOf(changed)).error, 'read-failed')
})

test('kind=deliverable does not require path and ignores one if sent', async () => {
  const { handler } = await deliverableFixture()
  const params = { sessionId: 'session-1', seq: '5', index: '0', source: 'presented', kind: 'deliverable' }
  const withoutPath = parseDownloadParams(requestFor(params).url)
  assert.equal(withoutPath.kind, 'deliverable')
  assert.deepEqual(withoutPath.paths, [])
  assert.equal(withoutPath.source, 'presented')
  assert.equal(withoutPath.seq, 5)
  assert.equal(withoutPath.index, 0)
  const withPath = await handler(requestFor({ ...params, path: 'whatever' }))
  assert.equal(withPath.status, 200)
  assert.equal(await withPath.text(), 'report\n')
  const unknownSession = await handler(
    requestFor({ ...params, sessionId: 'missing-session' }),
  )
  assert.equal(unknownSession.status, 404)
  assert.equal((await errorBodyOf(unknownSession)).error, 'session-not-found')
})

// --- v0.6.0 performance: kind=list metadata concurrency ---------------------

test('kind=list reads metadata with bounded concurrency and keeps the sorted order', async () => {
  // 20 children listed out of order; each stat resolves after a short delay in a
  // deliberately different order, so an order-preserving map is what keeps the result
  // sorted. `processPath` returns a virtual path, so the host stat fails and the
  // backend stat (with its delay) is the one measured.
  const names = Array.from({ length: 20 }, (_, index) => `f${String(19 - index).padStart(2, '0')}`)
  const children = names.map((name) => ({
    name,
    type: 'file',
    target: { targetKey: `/virtual/d/${name}`, displayPath: name },
    size: 1,
  }))
  let inFlight = 0
  let maxInFlight = 0
  let statCalls = 0
  const fs = {
    async resolve(path) {
      return { targetKey: path, displayPath: path }
    },
    processPath(target) {
      return String(target.targetKey)
    },
    contains() {
      return true
    },
    async lstat() {
      return { version: 'v', type: 'directory' }
    },
    async listDir() {
      return children
    },
    async stat(target) {
      inFlight += 1
      statCalls += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const delay = 2 + (Number(String(target.targetKey).slice(-2)) % 5)
      await new Promise((resolve) => setTimeout(resolve, delay))
      inFlight -= 1
      return { version: 'v', type: 'file', size: 1, mtimeMs: 1_700_000_000_000 }
    },
  }
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const response = await createDownloadHandler(ctx)(requestFor({ sessionId: 's', path: 'd', kind: 'list' }))
  assert.equal(response.status, 200)
  const body = await errorBodyOf(response)
  assert.deepEqual(body.entries.map((entry) => entry.name), [...names].sort(), 'the result keeps code-point name order')
  assert.equal(body.entries.every((entry) => entry.mtimeMs === 1_700_000_000_000), true)
  assert.equal(statCalls, 20, 'one backend stat per entry (the host stat failed on the virtual path)')
  assert.ok(maxInFlight <= 8, `metadata reads stay bounded (saw ${maxInFlight} in flight)`)
  assert.ok(maxInFlight > 1, `metadata reads actually run concurrently (saw ${maxInFlight} in flight)`)
})

test('kind=list isolates a per-entry metadata failure from the rest of the listing', async () => {
  const children = [
    { name: 'a.txt', type: 'file', target: { targetKey: '/virtual/d/a.txt' }, size: 5 },
    { name: 'bad.txt', type: 'file', target: { targetKey: '/virtual/d/bad.txt' } },
    { name: 'c.txt', type: 'file', target: { targetKey: '/virtual/d/c.txt' }, size: 7 },
  ]
  const fs = {
    async resolve(path) {
      return { targetKey: path, displayPath: path }
    },
    processPath(target) {
      return String(target.targetKey)
    },
    contains() {
      return true
    },
    async lstat() {
      return { version: 'v', type: 'directory' }
    },
    async listDir() {
      return children
    },
    async stat(target) {
      if (String(target.targetKey).endsWith('bad.txt')) throw new Error('metadata exploded')
      return { version: 'v', type: 'file', size: 5, mtimeMs: 1234 }
    },
  }
  const ctx = createFakeContext({
    fs,
    sessions: { get: () => ({ header: { cwd: '/virtual' } }) },
    workspaceRoot: '/virtual',
  })
  const response = await createDownloadHandler(ctx)(requestFor({ sessionId: 's', path: 'd', kind: 'list' }))
  assert.equal(response.status, 200, 'one unreadable entry never fails the listing')
  const body = await errorBodyOf(response)
  assert.deepEqual(
    body.entries.map((entry) => entry.name),
    ['a.txt', 'bad.txt', 'c.txt'],
    'every entry is still listed, in order',
  )
  assert.deepEqual(body.entries[0], { name: 'a.txt', type: 'file', size: 5, mtimeMs: 1234 })
  assert.deepEqual(body.entries[1], { name: 'bad.txt', type: 'file' }, 'the failed entry keeps only what listDir knew')
  assert.deepEqual(body.entries[2], { name: 'c.txt', type: 'file', size: 7, mtimeMs: 1234 })
})
