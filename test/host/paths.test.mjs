/**
 * Path, scope, and filename tests.
 *
 * The scope tests pin the SPEC.md §2.2 precedence chain (live header, stored
 * header, fallback root) and the "session not found" refusal. The fence tests use
 * a real local backend so containment is exercised through realpaths, including a
 * symlink that points outside the workspace. The filename tests pin the RFC 5987
 * header shape and the sanitization rules from SPEC.md §2.4.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  asciiFallbackFilename,
  canonicalBasename,
  contentDisposition,
  DEFAULT_FILENAME,
  downloadFilename,
  downloadHeaders,
  inspectTarget,
  isTargetContained,
  resolveTarget,
  resolveWorkspaceScope,
  rfc5987Encode,
  sanitizeFilename,
  targetBasename,
} from '../../lib/paths.js'
import { createFakeContext, createLocalFs } from './support/local-fs.mjs'

/** Create an isolated workspace tree for one test. */
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'paths-test-'))
  const nested = join(root, 'nested')
  await mkdir(nested, { recursive: true })
  await writeFile(join(root, 'file.txt'), 'hello')
  await writeFile(join(nested, 'inner.txt'), 'inner')
  const outside = await mkdtemp(join(tmpdir(), 'paths-outside-'))
  await writeFile(join(outside, 'secret.txt'), 'secret')
  return { root, nested, outside }
}

test('the live session header wins over the stored header and the fallback', async () => {
  const ctx = createFakeContext({
    fs: createLocalFs(),
    sessions: { get: (id) => (id === 'live' ? { header: { id, cwd: '/live/root' } } : undefined) },
    sessionPersistence: { stat: async () => ({ header: { cwd: '/stored/root' } }) },
    workspaceRoot: '/fallback/root',
  })
  const scope = await resolveWorkspaceScope(ctx, 'live')
  assert.deepEqual(scope, { found: true, root: '/live/root', sessionsVerified: true })
})

test('a cold session resolves through sessionPersistence', async () => {
  const seen = []
  const ctx = createFakeContext({
    fs: createLocalFs(),
    sessions: { get: () => undefined },
    sessionPersistence: {
      stat: async (id) => {
        seen.push(id)
        return { header: { id, cwd: '/stored/root' } }
      },
    },
    workspaceRoot: '/fallback/root',
  })
  assert.deepEqual(await resolveWorkspaceScope(ctx, 'cold'), { found: true, root: '/stored/root', sessionsVerified: true })
  assert.deepEqual(seen, ['cold'])
})

test('a session without cwd falls back to the deployment workspace root', async () => {
  const ctx = createFakeContext({
    fs: createLocalFs(),
    sessions: { get: () => ({ header: { id: 'no-cwd' } }) },
    workspaceRoot: '/fallback/root',
  })
  assert.deepEqual(await resolveWorkspaceScope(ctx, 'no-cwd'), {
    found: true,
    root: '/fallback/root',
    sessionsVerified: true,
  })
})

test('an unknown session is not found even when a fallback root exists', async () => {
  const ctx = createFakeContext({
    fs: createLocalFs(),
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async () => undefined },
    workspaceRoot: '/fallback/root',
  })
  assert.deepEqual(await resolveWorkspaceScope(ctx, 'missing'), { found: false })
})

test('a failing persistence lookup degrades to session-not-found, not a crash', async () => {
  const ctx = createFakeContext({
    fs: createLocalFs(),
    sessions: { get: () => undefined },
    sessionPersistence: {
      stat: async () => {
        throw new Error('backend exploded')
      },
    },
    workspaceRoot: '/fallback/root',
  })
  assert.deepEqual(await resolveWorkspaceScope(ctx, 'broken'), { found: false })
})

test('without any session store the fallback root keeps the route usable', async () => {
  const ctx = createFakeContext({ fs: createLocalFs(), workspaceRoot: '/fallback/root' })
  assert.deepEqual(await resolveWorkspaceScope(ctx, 'any'), {
    found: true,
    root: '/fallback/root',
    sessionsVerified: false,
  })
  const bare = createFakeContext({ fs: createLocalFs() })
  assert.deepEqual(await resolveWorkspaceScope(bare, 'any'), { found: false })
})

test('inspectTarget classifies files, directories, links, and absence', async () => {
  const { root, nested, outside } = await workspace()
  const ctx = createFakeContext({ fs: createLocalFs({ cwd: root }) })
  const fs = ctx.get('fs')
  assert.equal((await inspectTarget(fs, 'file.txt', root)).entry.type, 'file')
  assert.equal((await inspectTarget(fs, 'nested', root)).entry.type, 'directory')
  assert.equal((await inspectTarget(fs, join(root, 'file.txt'), root)).entry.type, 'file')
  assert.equal((await inspectTarget(fs, 'missing.txt', root)).entry, undefined)
  const link = join(root, 'link.txt')
  await symlink(join(outside, 'secret.txt'), link)
  const linkEntry = await inspectTarget(fs, link, root)
  assert.equal(linkEntry.entry.type, 'symlink')
  const dirLink = join(root, 'dir-link')
  await symlink(nested, dirLink)
  assert.equal((await inspectTarget(fs, dirLink, root)).entry.type, 'symlink')
  assert.equal(nested.endsWith('nested'), true)
})

test('inspectTarget reports a backend failure as an error instead of throwing', async () => {
  const failing = {
    lstat: async () => {
      throw new Error('permission denied')
    },
  }
  const result = await inspectTarget(failing, 'whatever', '/root')
  assert.equal(result.entry, undefined)
  assert.match(String(result.error?.message), /permission denied/u)
  const missing = await inspectTarget(undefined, 'whatever', '/root')
  assert.equal(missing.entry, undefined)
  assert.match(String(missing.error?.message), /unavailable/u)
})

test('the directory fence accepts descendants and refuses symlink escapes', async () => {
  const { root, nested, outside } = await workspace()
  const fs = createLocalFs({ cwd: root })
  const ctx = createFakeContext({ fs, workspaceRoot: root })
  const insideTarget = await resolveTarget(fs, nested, root)
  assert.equal(await isTargetContained(fs, root, insideTarget), true)
  const rootTarget = await resolveTarget(fs, root, root)
  assert.equal(await isTargetContained(fs, root, rootTarget), true)
  const outsideTarget = await resolveTarget(fs, outside, root)
  assert.equal(await isTargetContained(fs, root, outsideTarget), false)
  const escapingLink = join(root, 'escape')
  await symlink(outside, escapingLink)
  const escapingTarget = await resolveTarget(fs, escapingLink, root)
  assert.equal(await isTargetContained(fs, root, escapingTarget), false, 'a link to an outside directory is fenced')
})

test('canonicalBasename keeps a POSIX backslash inside one file name', () => {
  assert.equal(canonicalBasename('/a/b/file.txt'), 'file.txt')
  assert.equal(canonicalBasename('/a/b/dir/'), 'dir')
  const expected = process.platform === 'win32' ? 'b.txt' : 'a\\b.txt'
  assert.equal(canonicalBasename('/a/b/a\\b.txt'), expected)
})

test('targetBasename handles both separator spellings and trailing slashes', () => {
  assert.equal(targetBasename('/a/b/file.txt'), 'file.txt')
  assert.equal(targetBasename('/a/b/dir/'), 'dir')
  assert.equal(targetBasename('C:\\a\\b\\file.txt'), 'file.txt')
  assert.equal(targetBasename('file.txt'), 'file.txt')
  assert.equal(targetBasename('/'), '')
})

test('sanitizeFilename strips separators, controls, and dot-only names', () => {
  assert.equal(sanitizeFilename('report.txt'), 'report.txt')
  assert.equal(sanitizeFilename('a/b\\c.txt'), 'abc.txt')
  assert.equal(sanitizeFilename('a\u0000b\u001fc.txt'), 'abc.txt')
  assert.equal(sanitizeFilename('..'), DEFAULT_FILENAME)
  assert.equal(sanitizeFilename('   '), DEFAULT_FILENAME)
  assert.equal(sanitizeFilename(''), DEFAULT_FILENAME)
  const long = sanitizeFilename(`${'名'.repeat(200)}.txt`)
  assert.ok(long.length <= 100)
})

test('downloadFilename appends .zip exactly once for directories', () => {
  assert.equal(downloadFilename('docs', 'file'), 'docs')
  assert.equal(downloadFilename('docs', 'zip'), 'docs.zip')
  assert.equal(downloadFilename('archive.zip', 'zip'), 'archive.zip')
  assert.equal(downloadFilename('', 'zip'), 'download.zip')
})

test('rfc5987Encode escapes the parameter delimiters', () => {
  assert.equal(rfc5987Encode('报告 v1.txt'), '%E6%8A%A5%E5%91%8A%20v1.txt')
  assert.equal(rfc5987Encode("a'b(c)d*e!f"), 'a%27b%28c%29d%2Ae%21f')
  assert.equal(rfc5987Encode('plain-_.~'), 'plain-_.~')
})

test('contentDisposition carries an ASCII fallback and a UTF-8 filename*', () => {
  const header = contentDisposition('中文 报告.txt', 'file')
  assert.match(header, /^attachment; filename="[^"]+"; filename\*=UTF-8''/u)
  assert.ok(header.includes('filename="__ __.txt"'), header)
  assert.ok(header.includes(`filename*=UTF-8''${rfc5987Encode('中文 报告.txt')}`), header)
  assert.equal(/[\u0000-\u001f]/u.test(header), false)
})

test('contentDisposition output never injects a header break', () => {
  const header = contentDisposition('evil"\r\nx-injected: 1.txt', 'file')
  assert.equal(/[\r\n]/u.test(header), false)
  assert.equal(header.includes('x-injected: 1'), false)
  const directoryHeader = contentDisposition('docs', 'zip')
  assert.match(directoryHeader, /filename="docs\.zip"; filename\*=UTF-8''docs\.zip$/u)
})

test('downloadHeaders sets the SPEC.md §2.4 header set', () => {
  const headers = downloadHeaders({
    contentType: 'application/octet-stream',
    contentLength: 42,
    contentDispositionValue: contentDisposition('a.txt', 'file'),
  })
  assert.equal(headers['content-type'], 'application/octet-stream')
  assert.equal(headers['content-length'], '42')
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.equal(headers['cache-control'], 'no-store')
  assert.match(headers['content-disposition'], /^attachment; filename="/u)
  const zip = downloadHeaders({ contentType: 'application/zip', contentDispositionValue: 'attachment; filename="d.zip"' })
  assert.equal(zip['content-length'], undefined, 'an unknown length omits the header')
})

test('asciiFallbackFilename keeps the quoted string printable ASCII', () => {
  const fallback = asciiFallbackFilename('中文名 with spaces.txt')
  assert.equal(/^[\x20-\x7e]+$/u.test(fallback), true, fallback)
  assert.equal(asciiFallbackFilename('a"b.txt').includes('"'), false)
})
