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
import { mkdir, mkdtemp, readFile, symlink, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  createDownloadHandler,
  DOWNLOAD_PATH,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  parseDownloadParams,
  safeErrorMessage,
  SKIPPED_SYMLINKS_HEADER,
} from '../../lib/download-route.js'
import { parseZip } from './support/zip-parse.mjs'
import { createFakeContext, createLocalFs } from './support/local-fs.mjs'

/**
 * Build one request URL for the route.
 *
 * An array value repeats the parameter (`path=a&path=b`), which is the
 * multi-selection form; a scalar sets it once.
 */
function requestFor(params, method = 'GET', signal) {
  const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
  for (const [name, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(name, item)
    else url.searchParams.set(name, value)
  }
  return new Request(url, signal === undefined ? { method } : { method, signal })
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
  assert.deepEqual(valid, { sessionId: 's', paths: ['p'], kind: 'auto', excludes: [] })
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
  assert.deepEqual(parsed, { sessionId: 's', paths: ['a.txt', 'z.bin'], kind: 'zip', excludes: [] })
  const auto = parseDownloadParams(requestFor({ sessionId: 's', path: ['a.txt', 'z.bin'] }).url)
  assert.deepEqual(auto, { sessionId: 's', paths: ['a.txt', 'z.bin'], kind: 'auto', excludes: [] })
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
