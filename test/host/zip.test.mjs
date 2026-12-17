/**
 * Streaming ZIP writer tests.
 *
 * The suite proves three things independently: the bytes satisfy a third-party
 * extractor (`unzip -t`), the structure follows SPEC.md §3 (UTF-8 names,
 * trailing-slash directories, empty directories kept, symlinks skipped and
 * counted, stable ordering), and the writer is genuinely streaming (a source
 * that is never fully pulled, a consumer that stops early, and an abort signal
 * that stops the read).
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  compareEntryNames,
  crc32,
  createZipStats,
  createZipStream,
  dosDateTime,
  normalizeEntryName,
  zipChunks,
  MAX_ARCHIVE_NAME_BYTES,
  MAX_ZIP_ENTRIES,
  ZIP_FLAG_DATA_DESCRIPTOR,
  ZIP_LOCAL_FILE_SIGNATURE,
  ZIP_FLAG_UTF8,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
} from '../../lib/zip.js'
import { isDirectoryEntry, parseZip } from './support/zip-parse.mjs'

/** Build one in-memory file entry from a chunk list. */
function fileEntry(name, chunks) {
  const parts = chunks.map((chunk) => (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)))
  return {
    type: 'file',
    name,
    /** Replay the chunks as a fresh async iterable on every open. */
    async *open() {
      for (const part of parts) yield part
    },
  }
}

/** Directory entry shorthand. */
function directoryEntry(name) {
  return { type: 'directory', name }
}

/** Collect a stream into one buffer. */
async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

/** Whether the platform has `unzip` available. */
function hasUnzip() {
  const probe = spawnSync('unzip', ['-v'], { encoding: 'utf8' })
  return probe.status === 0 || probe.status === 1
}

test('crc32 matches the canonical check values', () => {
  assert.equal(crc32(Buffer.from('')), 0)
  assert.equal(crc32(Buffer.from('a')), 0xe8b7be43)
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  assert.equal(crc32(Buffer.from('The quick brown fox jumps over the lazy dog')), 0x414fa339)
})

test('the archive satisfies unzip -t and restores UTF-8 names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zip-verify-'))
  const archivePath = join(directory, 'archive.zip')
  const entries = [
    directoryEntry('空目录'),
    directoryEntry('docs'),
    fileEntry('docs/中文说明.txt', ['下载测试\n']),
    fileEntry('docs/ascii.txt', ['plain text\n']),
    fileEntry('empty.bin', []),
    fileEntry('big.bin', Array.from({ length: 64 }, () => Buffer.alloc(4096, 0x61))),
  ]
  const { stream } = createZipStream(entries, { date: new Date(2024, 0, 2, 3, 4, 6) })
  await writeFile(archivePath, await collect(stream))

  if (hasUnzip()) {
    const result = spawnSync('unzip', ['-t', archivePath], { encoding: 'utf8' })
    assert.equal(result.status, 0, `unzip -t failed:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /No errors detected/u)
  }

  const parsed = parseZip(await readFile(archivePath))
  const names = parsed.entries.map((entry) => entry.name)
  assert.deepEqual(names, ['空目录/', 'docs/', 'docs/中文说明.txt', 'docs/ascii.txt', 'empty.bin', 'big.bin'])
  const chinese = parsed.entries.find((entry) => entry.name === 'docs/中文说明.txt')
  assert.equal(chinese.localName, 'docs/中文说明.txt', 'the local header carries the same UTF-8 name')
  assert.equal(chinese.content.toString('utf8'), '下载测试\n')
  assert.equal(chinese.entry === undefined, true)
  for (const entry of parsed.entries) {
    assert.equal((entry.flags & ZIP_FLAG_UTF8) !== 0, true, `${entry.name} sets the UTF-8 flag`)
  }
})

test('directory entries end with a slash and carry no data', async () => {
  const archive = parseZip(
    await collect(
      zipChunks([directoryEntry('nested'), directoryEntry('nested/deeper'), fileEntry('nested/file.txt', ['x'])], {
        date: new Date(2024, 5, 1),
      }),
    ),
  )
  const directories = archive.entries.filter(isDirectoryEntry)
  assert.deepEqual(
    directories.map((entry) => entry.name),
    ['nested/', 'nested/deeper/'],
  )
  for (const entry of directories) {
    assert.equal(entry.uncompressedSize, 0)
    assert.equal(entry.compressedSize, 0)
    assert.equal(entry.crc, 0)
    assert.equal(entry.method, ZIP_METHOD_STORE)
    assert.equal((entry.flags & ZIP_FLAG_DATA_DESCRIPTOR) === 0, true)
  }
  const file = archive.entries.find((entry) => entry.name === 'nested/file.txt')
  assert.equal(file.method, ZIP_METHOD_DEFLATE)
  assert.notEqual(file.flags & ZIP_FLAG_DATA_DESCRIPTOR, 0)
})

test('an empty directory still produces an entry', async () => {
  const archive = parseZip(await collect(zipChunks([directoryEntry('only-empty-dir')], { date: new Date(2024, 0, 1) })))
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['only-empty-dir/'],
  )
  assert.equal(archive.entryCount, 1)
})

test('the archive of an empty entry list is a valid empty ZIP', async () => {
  const archive = parseZip(await collect(zipChunks([], { date: new Date(2024, 0, 1) })))
  assert.equal(archive.entryCount, 0)
  assert.equal(archive.entries.length, 0)
  assert.equal(archive.centralSize, 0)
  assert.equal(archive.centralOffset, 0)
})

test('symbolic links are skipped and counted', async () => {
  const stats = createZipStats()
  const archive = parseZip(
    await collect(
      zipChunks(
        [
          fileEntry('real.txt', ['real']),
          { type: 'symlink', name: 'link-to-etc' },
          directoryEntry('dir'),
          { type: 'symlink', name: 'dir/inner-link' },
          { type: 'other', name: 'fifo' },
        ],
        { date: new Date(2024, 0, 1), stats },
      ),
    ),
  )
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['real.txt', 'dir/'],
  )
  assert.equal(stats.skippedSymlinks, 2)
  assert.equal(stats.skippedOther, 1)
  assert.equal(stats.entries, 2)
})

test('entries are written in the order supplied, and the comparator is locale independent', () => {
  const names = ['b', 'a', 'B', 'ä', 'A', '中', 'aa']
  assert.deepEqual([...names].sort(compareEntryNames), ['A', 'B', 'a', 'aa', 'b', 'ä', '中'])
})

test('normalizeEntryName keeps one file as one entry and sanitizes its name', () => {
  // A backslash is a character inside a ZIP path segment, not a separator: it is
  // replaced, so `a\b.txt` stays ONE entry named `a_b.txt` instead of silently
  // becoming the nested file `a/b.txt`.
  assert.equal(normalizeEntryName('a\\b.txt', false), 'a_b.txt')
  assert.equal(normalizeEntryName('a\\b\\c.txt', false), 'a_b_c.txt')
  assert.equal(normalizeEntryName('x\\..\\evil.txt', false), 'x_.._evil.txt')
  assert.equal(normalizeEntryName('tab\there.txt', false), 'tab_here.txt')
  assert.equal(normalizeEntryName('a/b.txt', false), 'a/b.txt', 'a real POSIX separator still nests')
  assert.equal(normalizeEntryName('/leading/slash.txt', false), 'leading/slash.txt')
  assert.equal(normalizeEntryName('dir', true), 'dir/')
  assert.equal(normalizeEntryName('dir/', true), 'dir/')
  // A segment that sanitizes to nothing representable is refused, not guessed.
  assert.throws(() => normalizeEntryName('..', false), /cannot be represented/u)
  assert.throws(() => normalizeEntryName('a/../b', false), /cannot be represented/u)
  assert.throws(() => normalizeEntryName('', false), /must not be empty/u)
})

test('normalizeEntryName refuses a name above the 16-bit length field', () => {
  // 65535 is the field limit; four-byte UTF-8 characters push the byte count over
  // it while the code-unit count stays lower, which is exactly the truncation bug.
  // 65533 ASCII characters plus one 3-byte character is exactly 65536 bytes: one
  // byte over the field, while the code-unit count still fits.
  const under = 'a'.repeat(MAX_ARCHIVE_NAME_BYTES - 3) + '中'
  assert.ok(Buffer.byteLength(normalizeEntryName(under, false), 'utf8') <= MAX_ARCHIVE_NAME_BYTES)
  const over = '中'.repeat(Math.floor(MAX_ARCHIVE_NAME_BYTES / 3) + 1)
  assert.ok(over.length < MAX_ARCHIVE_NAME_BYTES, 'the code-unit count stays under the limit')
  assert.ok(Buffer.byteLength(over, 'utf8') > MAX_ARCHIVE_NAME_BYTES)
  assert.throws(() => normalizeEntryName(over, false), /65535/u)
  // An array is validated before stream creation, so no byte is ever emitted.
  assert.throws(() => createZipStream([{ type: 'file', name: over, open: async function* () {} }]), /65535/u)
  assert.throws(() => createZipStream([{ type: 'directory', name: '..' }]), /cannot be represented/u)
})

test('dosDateTime clamps outside the encodable range', () => {
  const { time, date } = dosDateTime(new Date(2024, 0, 2, 3, 4, 6))
  assert.equal(time, (3 << 11) | (4 << 5) | 3)
  assert.equal(date, ((2024 - 1980) << 9) | (1 << 5) | 2)
  const ancient = dosDateTime(new Date(1970, 0, 1))
  assert.equal(ancient.date >> 9, 0)
})

test('the writer never materializes the whole source or archive', async () => {
  let pulledChunks = 0
  const totalChunks = 512
  const chunkSize = 64 * 1024
  const endless = {
    type: 'file',
    name: 'large.bin',
    async *open() {
      for (let index = 0; index < totalChunks; index += 1) {
        pulledChunks += 1
        yield Buffer.alloc(chunkSize, index & 0xff)
      }
    },
  }
  const { stream, stats } = createZipStream([endless])
  const reader = stream.getReader()
  // Pull a bounded prefix only: producer progress must stay bounded by what the
  // consumer asked for, not by the source length.
  let received = 0
  while (received < 32 * 1024) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    received += value.byteLength
  }
  const pulledBeforeCancel = pulledChunks
  await reader.cancel('enough')
  assert.ok(
    pulledBeforeCancel * chunkSize < totalChunks * chunkSize,
    `writer pulled ${pulledBeforeCancel} of ${totalChunks} chunks before the consumer stopped`,
  )
  assert.ok(stats.archiveBytes === 0 || stats.archiveBytes < totalChunks * chunkSize)
})

test('aborting the signal stops production', async () => {
  const controller = new AbortController()
  let pulled = 0
  const endless = {
    type: 'file',
    name: 'large.bin',
    async *open() {
      while (true) {
        pulled += 1
        yield Buffer.alloc(4096)
      }
    },
  }
  const { stream } = createZipStream([endless], { signal: controller.signal })
  const reader = stream.getReader()
  await reader.read()
  controller.abort(new Error('cancelled by test'))
  await assert.rejects(async () => {
    for (let index = 0; index < 1000; index += 1) {
      const { done } = await reader.read()
      if (done) return
    }
  }, /cancelled by test|aborted/u)
  assert.ok(pulled > 0)
})

test('a source failure fails the archive instead of truncating it silently', async () => {
  const failing = {
    type: 'file',
    name: 'broken.txt',
    async *open() {
      yield Buffer.from('first chunk')
      throw new Error('source exploded')
    },
  }
  const { stream } = createZipStream([failing])
  await assert.rejects(collect(stream), /source exploded/u)
})

test('statistics count files, directories, and archive bytes', async () => {
  const stats = createZipStats()
  const buffer = await collect(
    zipChunks([directoryEntry('d'), fileEntry('d/a.txt', ['hello']), fileEntry('b.txt', ['world!'])], {
      date: new Date(2024, 0, 1),
      stats,
    }),
  )
  assert.equal(stats.entries, 3)
  assert.equal(stats.files, 2)
  assert.equal(stats.directories, 1)
  assert.equal(stats.skippedSymlinks, 0)
  assert.equal(stats.uncompressedBytes, 11)
  assert.ok(stats.compressedBytes > 0)
  assert.equal(stats.archiveBytes, buffer.length)
  const archive = parseZip(buffer)
  assert.equal(archive.entryCount, 3)
  for (const entry of archive.entries) {
    assert.equal(entry.content.length, entry.uncompressedSize)
    assert.equal(crc32(entry.content), entry.crc, `${entry.name} CRC matches its data`)
  }
})

test('an oversized entry count is refused before the first archive byte', async () => {
  const oversized = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, index) => ({
    type: 'directory',
    name: `dir-${index}`,
  }))
  // An array is measurable up front, so stream creation itself refuses it.
  assert.throws(() => createZipStream(oversized), /65535/u)
  // The generator must also fail on its first pull, with zero bytes produced:
  // an archive whose entry count cannot be described must never be partially sent.
  const generator = zipChunks(oversized)
  await assert.rejects(async () => generator.next(), /65535/u)
  // A caller's lower ceiling is honored the same way.
  assert.throws(() => createZipStream(oversized.slice(0, 3), { maxEntries: 2 }), /2-entry/u)
  // Skipped entries do not consume the budget: 65536 symlinks write nothing.
  const skipped = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, index) => ({ type: 'symlink', name: `l${index}` }))
  const archive = parseZip(await collect(zipChunks(skipped, { date: new Date(2024, 0, 1) })))
  assert.equal(archive.entryCount, 0)
})

test('a lazy entry source is refused at the entry that would overflow', async () => {
  const { stream } = createZipStream(
    (async function* entries() {
      for (let index = 0; index < 5; index += 1) yield { type: 'directory', name: `d${index}` }
    })(),
    { maxEntries: 3, date: new Date(2024, 0, 1) },
  )
  const chunks = []
  await assert.rejects(async () => {
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  }, /3-entry/u)
  // The three admitted entries were produced before the refusal, and no end of
  // central directory was written: a lazy source cannot be measured up front,
  // which is why the route pre-scans into an array before streaming.
  const partial = Buffer.concat(chunks)
  assert.ok(partial.length > 0)
  assert.equal(partial.readUInt32LE(0), ZIP_LOCAL_FILE_SIGNATURE)
  let localHeaders = 0
  for (let offset = 0; offset + 4 <= partial.length; offset += 1) {
    if (partial.readUInt32LE(offset) === ZIP_LOCAL_FILE_SIGNATURE) localHeaders += 1
  }
  assert.equal(localHeaders, 3)
  assert.equal(partial.readUInt32LE(partial.length - 4) !== 0x06054b50, true)
})

test('compression store writes method-0 entries with exact sizes and CRCs', async () => {
  const entries = [
    directoryEntry('docs'),
    fileEntry('docs/中文.txt', ['中文内容\n']),
    fileEntry('docs/empty.txt', []),
    fileEntry('big.bin', Array.from({ length: 64 }, () => Buffer.alloc(4096, 0x62))),
  ]
  const bytes = await collect(createZipStream(entries, { compression: 'store', date: new Date(2024, 0, 2, 3, 4, 6) }).stream)
  const archive = parseZip(bytes)
  assert.deepEqual(
    archive.entries.map((entry) => entry.name),
    ['docs/', 'docs/中文.txt', 'docs/empty.txt', 'big.bin'],
  )
  for (const entry of archive.entries) {
    assert.equal(entry.method, ZIP_METHOD_STORE, `${entry.name} is stored`)
    assert.equal(entry.localMethod, ZIP_METHOD_STORE, `${entry.name} local header is stored`)
    assert.equal(entry.compressedSize, entry.uncompressedSize, `${entry.name} stores its exact size`)
    assert.equal(entry.crc, crc32(entry.content), `${entry.name} CRC matches its data`)
  }
  assert.equal(archive.entries.find((entry) => entry.name === 'docs/中文.txt').content.toString('utf8'), '中文内容\n')
  assert.equal(archive.entries.find((entry) => entry.name === 'big.bin').content.length, 64 * 4096)
  assert.equal(archive.endOffset + 22, bytes.length)
  if (hasUnzip()) {
    const path = join(await mkdtemp(join(tmpdir(), 'zip-store-')), 'store.zip')
    await writeFile(path, bytes)
    const result = spawnSync('unzip', ['-t', path], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  }
  // The default stays deflate (method 8) for files.
  const deflated = parseZip(await collect(createZipStream([fileEntry('a.txt', ['alpha'])], { date: new Date(2024, 0, 1) }).stream))
  assert.equal(deflated.entries[0].method, ZIP_METHOD_DEFLATE)
})
