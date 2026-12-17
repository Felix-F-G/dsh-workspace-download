/**
 * Streaming ZIP writer with zero external dependencies.
 *
 * The writer is an async generator: every chunk of the archive is produced only
 * when the consumer pulls the next value, and each file is deflated as it is
 * read, so neither a whole file nor the whole archive is ever held in memory.
 * `createZipStream` adapts the generator to a WHATWG `ReadableStream`, which is
 * the shape the Connection Fetch route returns.
 *
 * Format choices (SPEC.md §3):
 * - DEFLATE entries carry general-purpose bit 3 (data descriptor) because the
 *   compressed size and CRC are only known after the bytes have been deflated;
 *   the central directory records the real values. `compression: 'store'` keeps the
 *   same streaming shape but writes file entries uncompressed (method 0, SPEC.md
 *   §2.15): the chunks pass through while CRC32 and size are still computed.
 * - Names are UTF-8 and set general-purpose bit 11, so `unzip`, 7z and Windows
 *   Explorer restore non-ASCII names.
 * - Directory entries end with `/`, are STORED with size 0, and are always
 *   emitted (an empty directory therefore still appears in the archive).
 * - Symbolic links are never followed: the caller lists them as `symlink`
 *   entries and the writer skips and counts them.
 *
 * ZIP64 is not implemented: every size and offset must stay inside 32 bits. The
 * route clamps the configured byte caps (`maxTotalBytes` / `maxFileBytes`) to
 * `0xffffffff` on the ZIP path (v0.8.0) and caps entries at the classic 65535
 * limit, so a request is refused with 413 before any response byte exists rather
 * than failing mid-stream; the writer still checks each value and fails loudly
 * instead of emitting a truncated archive.
 */

import { once } from 'node:events'
import { createDeflateRaw } from 'node:zlib'

/** Local file header signature (`PK\x03\x04`). */
export const ZIP_LOCAL_FILE_SIGNATURE = 0x04034b50
/** Central directory header signature (`PK\x01\x02`). */
export const ZIP_CENTRAL_FILE_SIGNATURE = 0x02014b50
/** End of central directory signature (`PK\x05\x06`). */
export const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50
/** Data descriptor signature (`PK\x07\x08`). */
export const ZIP_DATA_DESCRIPTOR_SIGNATURE = 0x08074b50

/** General-purpose bit 3: CRC and sizes follow the data in a descriptor. */
export const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008
/** General-purpose bit 11: entry names are UTF-8. */
export const ZIP_FLAG_UTF8 = 0x0800

/** Compression method: stored. */
export const ZIP_METHOD_STORE = 0
/** Compression method: deflate. */
export const ZIP_METHOD_DEFLATE = 8

/** ZIP "version needed to extract" for the features used here. */
export const ZIP_VERSION_NEEDED = 20
/** "Version made by" high byte 3 (UNIX) + low byte 20, so Unix tools restore modes. */
export const ZIP_VERSION_MADE_BY = 0x0314

/** Largest value a classic (non-ZIP64) field can hold. */
const MAX_UINT32 = 0xffffffff

/** Default DEFLATE level: balanced, matching the rest of the Harness. */
export const DEFAULT_COMPRESSION_LEVEL = 6

/**
 * Hard ceiling on entry count: the end-of-central-directory record stores the
 * count in a 16-bit field, so a larger archive could never be described.
 * Callers must stay well below this (the route caps at 20000); the writer
 * refuses up front rather than emitting a truncated archive.
 */
export const MAX_ZIP_ENTRIES = 0xffff

/** Fixed DOS epoch guard: timestamps before 1980 cannot be encoded. */
const MIN_DOS_YEAR = 1980

/** CRC32 lookup table, built once (polynomial 0xEDB88320, reflected). */
const CRC32_TABLE = buildCrc32Table()

/**
 * Build the reflected CRC32 lookup table.
 * @returns 256 table entries.
 */
function buildCrc32Table() {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
}

/**
 * Continue a running CRC32 over one chunk.
 * @param crc - the CRC of the preceding chunks, or 0 to start.
 * @param bytes - the next chunk.
 * @returns the CRC of every byte supplied so far.
 */
export function crc32Update(crc, bytes) {
  let value = (crc ^ 0xffffffff) >>> 0
  for (let index = 0; index < bytes.length; index += 1) {
    value = (CRC32_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8)) >>> 0
  }
  return (value ^ 0xffffffff) >>> 0
}

/**
 * Compute the CRC32 of one byte sequence.
 * @param bytes - bytes to checksum.
 * @returns the CRC32 as an unsigned 32-bit number.
 */
export function crc32(bytes) {
  return crc32Update(0, bytes)
}

/**
 * Create the counters a stream reports while it produces the archive.
 * @returns a zeroed, mutable statistics record.
 */
export function createZipStats() {
  return {
    /** Entries written (files plus directories). */
    entries: 0,
    /** Regular-file entries written. */
    files: 0,
    /** Directory entries written. */
    directories: 0,
    /** Symbolic-link entries skipped. */
    skippedSymlinks: 0,
    /** Non-file, non-directory entries skipped. */
    skippedOther: 0,
    /** Uncompressed bytes of every file entry written. */
    uncompressedBytes: 0,
    /** Compressed bytes of every file entry written. */
    compressedBytes: 0,
    /** Total archive bytes emitted, headers included. */
    archiveBytes: 0,
  }
}

/**
 * Order two entry names for a stable, repeatable archive.
 *
 * Plain UTF-16 code-unit comparison is used on purpose: `localeCompare` would
 * make the archive order depend on the host locale.
 * @param left - first entry name.
 * @param right - second entry name.
 * @returns a negative, zero, or positive number, as a sort comparator requires.
 */
export function compareEntryNames(left, right) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/** Characters an archive name cannot carry literally (official safeArchiveName rule). */
const UNSAFE_ARCHIVE_NAME_CHARACTERS = /[\\/\u0000-\u001f\u007f]/gu

/** Hard limit on one entry name: the local and central headers store it in 16 bits. */
export const MAX_ARCHIVE_NAME_BYTES = 0xffff

/**
 * Sanitize one archive path segment.
 *
 * A ZIP name is a `/`-separated path, so a backslash is a character inside one
 * segment, not a separator: replacing it (rather than rewriting it to `/`) keeps
 * one file as exactly one entry. Control characters are replaced for the same
 * reason — an archive name that no extractor can restore faithfully is worse than
 * a name with `_` in it. This is the official `safeArchiveName` rule from
 * `@deepseek-ai/dsh-session-log-export`.
 * @param segment - one path segment as the backend reported it.
 * @returns the sanitized segment.
 * @throws {TypeError} when nothing representable remains.
 */
export function sanitizeArchiveSegment(segment) {
  const safe = String(segment).replace(UNSAFE_ARCHIVE_NAME_CHARACTERS, '_')
  if (safe === '' || safe === '.' || safe === '..') {
    throw new TypeError(`archive entry name segment ${JSON.stringify(String(segment))} cannot be represented`)
  }
  return safe
}

/**
 * Normalize one entry name to the POSIX, archive-relative spelling ZIP expects.
 *
 * Every segment is sanitized by {@link sanitizeArchiveSegment}, so a Windows-style
 * backslash becomes `_` instead of silently turning one file into a directory.
 * The complete name is checked against the 16-bit name-length field here, before
 * the writer can emit its header.
 * @param name - entry name as the caller produced it.
 * @param directory - whether the entry is a directory.
 * @returns the normalized name, with a trailing `/` for directories.
 * @throws {TypeError} when a segment cannot be represented.
 * @throws {RangeError} when the encoded name exceeds the ZIP name-length field.
 */
export function normalizeEntryName(name, directory) {
  const segments = String(name)
    .split('/')
    .filter((segment) => segment !== '')
  if (segments.length === 0) throw new TypeError('zip entry name must not be empty')
  const normalized = `${segments.map(sanitizeArchiveSegment).join('/')}${directory ? '/' : ''}`
  const bytes = Buffer.byteLength(normalized, 'utf8')
  if (bytes > MAX_ARCHIVE_NAME_BYTES) {
    throw new RangeError(`zip entry name is ${bytes} UTF-8 bytes, above the ${MAX_ARCHIVE_NAME_BYTES}-byte ZIP limit`)
  }
  return normalized
}

/**
 * Encode one timestamp in the DOS date/time pair ZIP headers use.
 * @param date - the moment to encode; years outside 1980..2107 are clamped.
 * @returns the packed DOS time and date halves.
 */
export function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), MIN_DOS_YEAR), 2107)
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((year - MIN_DOS_YEAR) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

/**
 * Assert one 32-bit field still fits a classic ZIP header.
 * @param value - the value about to be written.
 * @param label - field name for the failure message.
 */
function assertUint32(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new RangeError(`zip ${label} exceeds the classic 32-bit ZIP limit (${value})`)
  }
}

/**
 * Write one local file header.
 * @param options - header fields; `crc`, `compressedSize` and `uncompressedSize`
 *   stay 0 when a data descriptor follows.
 * @returns the 30-byte header plus the encoded name.
 */
function localHeader({ flags, method, time, date, crc, compressedSize, uncompressedSize, nameBytes }) {
  const header = Buffer.alloc(30)
  header.writeUInt32LE(ZIP_LOCAL_FILE_SIGNATURE, 0)
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 4)
  header.writeUInt16LE(flags, 6)
  header.writeUInt16LE(method, 8)
  header.writeUInt16LE(time, 10)
  header.writeUInt16LE(date, 12)
  header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(compressedSize, 18)
  header.writeUInt32LE(uncompressedSize, 22)
  header.writeUInt16LE(nameBytes.length, 26)
  header.writeUInt16LE(0, 28)
  return Buffer.concat([header, nameBytes])
}

/**
 * Write one central directory record.
 * @param options - the entry's final metadata and its local header offset.
 * @returns the encoded central directory record.
 */
function centralRecord({ flags, method, time, date, crc, compressedSize, uncompressedSize, nameBytes, externalAttributes, localOffset }) {
  const header = Buffer.alloc(46)
  header.writeUInt32LE(ZIP_CENTRAL_FILE_SIGNATURE, 0)
  header.writeUInt16LE(ZIP_VERSION_MADE_BY, 4)
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 6)
  header.writeUInt16LE(flags, 8)
  header.writeUInt16LE(method, 10)
  header.writeUInt16LE(time, 12)
  header.writeUInt16LE(date, 14)
  header.writeUInt32LE(crc, 16)
  header.writeUInt32LE(compressedSize, 20)
  header.writeUInt32LE(uncompressedSize, 24)
  header.writeUInt16LE(nameBytes.length, 28)
  header.writeUInt16LE(0, 30)
  header.writeUInt16LE(0, 32)
  header.writeUInt16LE(0, 34)
  header.writeUInt16LE(0, 36)
  header.writeUInt32LE(externalAttributes, 38)
  header.writeUInt32LE(localOffset, 42)
  return Buffer.concat([header, nameBytes])
}

/**
 * Write the end-of-central-directory record.
 * @param options - entry count, central directory size, and its offset.
 * @returns the encoded record.
 */
function endOfCentralDirectory({ entryCount, centralSize, centralOffset }) {
  const record = Buffer.alloc(22)
  record.writeUInt32LE(ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0)
  record.writeUInt16LE(0, 4)
  record.writeUInt16LE(0, 6)
  record.writeUInt16LE(entryCount, 8)
  record.writeUInt16LE(entryCount, 10)
  record.writeUInt32LE(centralSize, 12)
  record.writeUInt32LE(centralOffset, 16)
  record.writeUInt16LE(0, 20)
  return record
}

/**
 * Write one data descriptor for an entry whose sizes were unknown up front.
 * @param crc - final CRC32 of the uncompressed bytes.
 * @param compressedSize - bytes of deflated data.
 * @param uncompressedSize - bytes of source data.
 * @returns the 16-byte descriptor.
 */
function dataDescriptor(crc, compressedSize, uncompressedSize) {
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(ZIP_DATA_DESCRIPTOR_SIGNATURE, 0)
  descriptor.writeUInt32LE(crc, 4)
  descriptor.writeUInt32LE(compressedSize, 8)
  descriptor.writeUInt32LE(uncompressedSize, 12)
  return descriptor
}

/**
 * Destroy a compressor when the caller's signal aborts, and detach the listener.
 * @param deflate - the entry's deflate stream.
 * @param signal - caller cancellation.
 * @returns a function removing the abort listener.
 */
function armAbort(deflate, signal) {
  if (signal === undefined) return () => {}
  const abort = () => {
    const reason = signal.reason
    deflate.destroy(reason instanceof Error ? reason : new Error('zip stream aborted'))
  }
  if (signal.aborted) {
    abort()
    return () => {}
  }
  signal.addEventListener('abort', abort, { once: true })
  return () => signal.removeEventListener('abort', abort)
}

/**
 * Stream one file entry's source: deflated, or passed through for `store`.
 *
 * The source is pulled in the same loop that yields output, so a slow consumer
 * stops the read at the source instead of buffering the file: `write()` returns
 * false once the compressor's internal buffers fill, and this generator waits
 * for `drain` before reading more. In `store` mode (SPEC.md §2.15) the chunks are
 * yielded as they arrive while the CRC32 and size are still computed, so the entry
 * keeps the data descriptor and the central directory carries exact values.
 * @param source - the entry's byte chunks.
 * @param options - level, caller signal, archive-offset accountant, and `store`.
 * @returns the output chunks; the return value is the entry's byte counts.
 */
async function* fileEntryChunks(source, { level, signal, account, store }) {
  if (store === true) {
    let crc = 0
    let size = 0
    for await (const chunk of source) {
      signal?.throwIfAborted()
      if (chunk.byteLength === 0) continue
      crc = crc32Update(crc, chunk)
      size += chunk.byteLength
      account(chunk.byteLength)
      yield chunk
    }
    return { crc, compressedSize: size, uncompressedSize: size }
  }
  const deflate = createDeflateRaw({ level })
  const disarm = armAbort(deflate, signal)
  let crc = 0
  let uncompressedSize = 0
  const producer = (async () => {
    try {
      for await (const chunk of source) {
        signal?.throwIfAborted()
        if (chunk.byteLength === 0) continue
        crc = crc32Update(crc, chunk)
        uncompressedSize += chunk.byteLength
        if (!deflate.write(chunk)) await once(deflate, 'drain')
      }
      deflate.end()
    } catch (error) {
      deflate.destroy(error instanceof Error ? error : new Error(String(error)))
    }
  })()
  let compressedSize = 0
  try {
    for await (const chunk of deflate) {
      compressedSize += chunk.byteLength
      account(chunk.byteLength)
      yield chunk
    }
    await producer
  } finally {
    disarm()
    if (!deflate.destroyed) deflate.destroy()
  }
  return { crc, compressedSize, uncompressedSize }
}

/**
 * Validate every archive name in a measurable entry list.
 * @param entries - the prospective entries.
 * @throws {TypeError|RangeError} when a name cannot be represented.
 */
function validateEntryNames(entries) {
  for (const entry of entries) {
    if (entry?.type === 'file') normalizeEntryName(entry.name, false)
    else if (entry?.type === 'directory') normalizeEntryName(entry.name, true)
  }
}

/**
 * Count the entries that would become archive entries.
 *
 * Skipped entries (`symlink`, `other`) never reach the archive, so they must not
 * consume the caller's entry budget.
 * @param entries - the prospective entries.
 * @returns how many of them the archive would contain.
 */
function countableEntries(entries) {
  let count = 0
  for (const entry of entries) {
    if (entry?.type === 'file' || entry?.type === 'directory') count += 1
  }
  return count
}

/**
 * Refuse an entry count the classic end-of-central-directory record cannot describe.
 * @param count - the prospective entry count, or undefined when not yet knowable.
 * @param maxEntries - the caller's ceiling (never above {@link MAX_ZIP_ENTRIES}).
 */
function assertEntryBudget(count, maxEntries) {
  if (count === undefined) return
  if (count > MAX_ZIP_ENTRIES) {
    throw new RangeError(`zip entry count ${count} exceeds the classic 65535-entry ZIP limit`)
  }
  if (count > maxEntries) {
    throw new RangeError(`zip entry count ${count} exceeds the ${maxEntries}-entry limit`)
  }
}

/**
 * Produce the archive bytes incrementally.
 *
 * The caller supplies entries in the order they must appear in the archive
 * (see {@link compareEntryNames}); the generator never reorders them.
 * @param entries - array or async iterable of entries: `{ type: 'file', name, open }`,
 *   `{ type: 'directory', name }`, or a `symlink`/`other` entry that is skipped.
 * @param options - `signal`, `level`, `compression` (`'deflate'` default or `'store'`
 *   for method 0, SPEC.md §2.15), `date`, and an optional mutable `stats` record.
 * @returns the archive chunks; the generator's return value is the statistics record.
 */
export async function* zipChunks(entries, options = {}) {
  const signal = options.signal
  const level = options.level ?? DEFAULT_COMPRESSION_LEVEL
  const store = options.compression === 'store'
  const fileMethod = store ? ZIP_METHOD_STORE : ZIP_METHOD_DEFLATE
  const maxEntries = options.maxEntries ?? MAX_ZIP_ENTRIES
  const stats = options.stats ?? createZipStats()
  if (Array.isArray(entries)) {
    assertEntryBudget(countableEntries(entries), maxEntries)
    // A measurable source is fully validated before the first archive byte, so a
    // name the format cannot carry can never surface as a 200 + truncated ZIP.
    validateEntryNames(entries)
  }
  const { time, date } = dosDateTime(options.date ?? new Date())
  /** @type {Buffer[]} central directory records, one per written entry. */
  const central = []
  /** Bytes emitted so far; the single source of truth for every ZIP offset. */
  let offset = 0
  /** Entries written so far (files plus directories). */
  let entryCount = 0
  /**
   * Yield one archive chunk and account for its bytes.
   * @param chunk - the next archive bytes.
   */
  async function* emit(chunk) {
    offset += chunk.length
    yield chunk
  }
  for await (const entry of entries) {
    signal?.throwIfAborted()
    // Countable entries are bounded before their first byte: a lazy iterable
    // cannot be measured up front, so the writer refuses the entry that would
    // overflow instead of finishing an undescribable archive.
    if (entry?.type === 'file' || entry?.type === 'directory') {
      assertEntryBudget(entryCount + 1, maxEntries)
    }
    if (entry?.type === 'symlink') {
      stats.skippedSymlinks += 1
      continue
    }
    if (entry?.type === 'directory') {
      const name = normalizeEntryName(entry.name, true)
      const nameBytes = Buffer.from(name, 'utf8')
      const localOffset = offset
      const local = localHeader({
        flags: ZIP_FLAG_UTF8,
        method: ZIP_METHOD_STORE,
        time,
        date,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        nameBytes,
      })
      yield* emit(local)
      central.push(
        centralRecord({
          flags: ZIP_FLAG_UTF8,
          method: ZIP_METHOD_STORE,
          time,
          date,
          crc: 0,
          compressedSize: 0,
          uncompressedSize: 0,
          nameBytes,
          externalAttributes: ((0o40755 << 16) | 0x10) >>> 0,
          localOffset,
        }),
      )
      entryCount += 1
      stats.entries += 1
      stats.directories += 1
      continue
    }
    if (entry?.type !== 'file') {
      stats.skippedOther += 1
      continue
    }
    if (typeof entry.open !== 'function') {
      throw new TypeError(`zip file entry "${entry.name}" must provide open()`)
    }
    const name = normalizeEntryName(entry.name, false)
    const nameBytes = Buffer.from(name, 'utf8')
    const localOffset = offset
    const local = localHeader({
      flags: ZIP_FLAG_UTF8 | ZIP_FLAG_DATA_DESCRIPTOR,
      method: fileMethod,
      time,
      date,
      crc: 0,
      compressedSize: 0,
      uncompressedSize: 0,
      nameBytes,
    })
    yield* emit(local)
    const sizes = yield* fileEntryChunks(entry.open(), {
      level,
      signal,
      store,
      account: (bytes) => {
        offset += bytes
      },
    })
    assertUint32(sizes.compressedSize, 'compressed size')
    assertUint32(sizes.uncompressedSize, 'uncompressed size')
    yield* emit(dataDescriptor(sizes.crc, sizes.compressedSize, sizes.uncompressedSize))
    central.push(
      centralRecord({
        flags: ZIP_FLAG_UTF8 | ZIP_FLAG_DATA_DESCRIPTOR,
        method: fileMethod,
        time,
        date,
        crc: sizes.crc,
        compressedSize: sizes.compressedSize,
        uncompressedSize: sizes.uncompressedSize,
        nameBytes,
        externalAttributes: (0o100644 << 16) >>> 0,
        localOffset,
      }),
    )
    entryCount += 1
    stats.entries += 1
    stats.files += 1
    stats.uncompressedBytes += sizes.uncompressedSize
    stats.compressedBytes += sizes.compressedSize
  }
  signal?.throwIfAborted()
  const centralOffset = offset
  let centralSize = 0
  for (const record of central) {
    centralSize += record.length
    yield* emit(record)
  }
  assertUint32(centralSize, 'central directory size')
  assertUint32(centralOffset, 'central directory offset')
  yield* emit(endOfCentralDirectory({ entryCount, centralSize, centralOffset }))
  stats.archiveBytes = offset
  return stats
}

/**
 * Adapt {@link zipChunks} to a pull-driven `ReadableStream`.
 *
 * The stream is byte-producing only on demand: one `pull` advances the
 * generator by one chunk, so a slow HTTP consumer throttles the file reads
 * instead of growing an in-memory queue.
 * @param entries - entries in archive order.
 * @param options - `signal`, `level`, `compression`, `date`.
 * @returns the archive stream and the live statistics record it updates.
 */
export function createZipStream(entries, options = {}) {
  // An array is measurable now, so an oversized archive is refused before the
  // caller can commit a status line or a single body byte.
  if (Array.isArray(entries)) {
    assertEntryBudget(countableEntries(entries), options.maxEntries ?? MAX_ZIP_ENTRIES)
    validateEntryNames(entries)
  }
  const stats = createZipStats()
  const iterator = zipChunks(entries, { ...options, stats })
  const stream = new ReadableStream(
    {
      async pull(controller) {
        const { value, done } = await iterator.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      async cancel(reason) {
        await iterator.return(reason)
      },
    },
    { highWaterMark: 1 },
  )
  return { stream, stats }
}
