/**
 * Minimal ZIP reader for host tests.
 *
 * The tests assert archive structure (local headers, central directory, end of
 * central directory) without trusting the writer: the reader walks the central
 * directory exactly like an extractor does, follows each record's local-header
 * offset, and inflates entry data. It also lets the suite assert that every
 * declared offset actually points at a signature, which is the failure mode a
 * hand-written ZIP writer hits first.
 */

import { inflateRawSync } from 'node:zlib'

/** Local file header signature. */
const LOCAL_SIGNATURE = 0x04034b50
/** Central directory header signature. */
const CENTRAL_SIGNATURE = 0x02014b50
/** End of central directory signature. */
const END_SIGNATURE = 0x06054b50
/** Data descriptor signature. */
const DESCRIPTOR_SIGNATURE = 0x08074b50

/**
 * Parse a complete archive buffer.
 * @param buffer - the archive bytes.
 * @returns the end-of-central-directory fields and every entry in central order.
 */
export function parseZip(buffer) {
  const end = findEndRecord(buffer)
  const entries = []
  let offset = end.centralOffset
  for (let index = 0; index < end.entryCount; index += 1) {
    if (buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new Error(`central record ${index} at ${offset} has no central signature`)
    }
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const crc = buffer.readUInt32LE(offset + 16)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const externalAttributes = buffer.readUInt32LE(offset + 38)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error(`entry ${name} points at ${localOffset}, which is not a local header`)
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength
    const data = buffer.subarray(dataOffset, dataOffset + compressedSize)
    entries.push({
      name,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      localOffset,
      localFlags: buffer.readUInt16LE(localOffset + 6),
      localMethod: buffer.readUInt16LE(localOffset + 8),
      localName: buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8'),
      content: method === 8 ? inflateRawSync(data) : Buffer.from(data),
    })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return { ...end, entries }
}

/**
 * Locate the end-of-central-directory record.
 * @param buffer - the archive bytes.
 * @returns the archive summary fields.
 */
function findEndRecord(buffer) {
  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== END_SIGNATURE) continue
    return {
      diskNumber: buffer.readUInt16LE(offset + 4),
      centralDisk: buffer.readUInt16LE(offset + 6),
      entryCount: buffer.readUInt16LE(offset + 10),
      centralSize: buffer.readUInt32LE(offset + 12),
      centralOffset: buffer.readUInt32LE(offset + 16),
      commentLength: buffer.readUInt16LE(offset + 20),
      endOffset: offset,
    }
  }
  throw new Error('archive has no end-of-central-directory record')
}

/** Re-export the data descriptor signature so tests can assert on it. */
export { DESCRIPTOR_SIGNATURE }

/**
 * Whether a parsed entry is a directory record.
 * @param entry - a parsed entry.
 * @returns true when the stored name ends with `/`.
 */
export function isDirectoryEntry(entry) {
  return entry.name.endsWith('/')
}

/**
 * Read the entry names of a parsed archive in central order.
 * @param archive - a parsed archive.
 * @returns the entry names.
 */
export function entryNames(archive) {
  return archive.entries.map((entry) => entry.name)
}
