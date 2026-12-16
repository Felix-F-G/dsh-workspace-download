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

/** Build one request URL for the route. */
function requestFor(params, method = 'GET', signal) {
  const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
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
    assert.throws(() => parseDownloadParams(requestFor(params).url), /invalid-params|is required|control|kind/u)
  }
  const valid = parseDownloadParams(requestFor({ sessionId: 's', path: 'p' }).url)
  assert.deepEqual(valid, { sessionId: 's', path: 'p', kind: 'auto' })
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
