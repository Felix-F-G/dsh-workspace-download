/**
 * The authenticated download route: parameter validation, target resolution,
 * the directory fence, the v1.0 caps, HEAD/GET semantics, and the streamed
 * response bodies.
 *
 * The route never authenticates: Connection owns the exact Fetch route and only
 * owner Peers reach this handler (SPEC.md §2). Every decision here is a pure
 * function of the request plus the host services, so the whole matrix can be
 * driven by `node:test` with a real temporary directory.
 *
 * HEAD is not a shortcut: the handler computes the complete GET response first
 * (validation, fence, caps, status, headers) and only then drops the body, so a
 * browser pre-check sees the same 400/403/404/413 the real download would.
 *
 * A single `path` keeps the single-target contract of SPEC.md §2.3. A repeated
 * `path` (`?path=a&path=b`) is a multi-selection (SPEC.md §2.8): one ZIP with
 * every selected item at the archive root, all validation and every cap applied to
 * the whole selection before any byte is produced.
 *
 * `exclude` (SPEC.md §2.9) drops matching names, with their subtrees, from every
 * scanned directory — never the explicitly selected top-level targets — and the
 * pre-scan statistics (`x-workspace-download-entries`, `-total-bytes`, `-excluded`)
 * ride on both GET and HEAD so HEAD stays "the same headers as GET" (SPEC.md §2.7).
 *
 * v0.5.0 adds three things: `Range` on single-file downloads (206/416, §2.11),
 * `kind=list` JSON directory details (§2.12), and the `maxEntries` entry cap from the
 * plugin config (§2.13), which bounds both the ZIP pre-scan and `kind=list`.
 *
 * v0.6.0 adds `maxFileBytes`/`maxTotalBytes` config caps (§2.14), `compression=store`
 * for ZIP responses (§2.15), and `kind=deliverable` which resolves a presented or changed
 * file from its session event and then serves it with single-file semantics (§2.16).
 */

import { stat as hostStat } from 'node:fs/promises'
import { join as joinPath } from 'node:path'

import {
  canonicalBasename,
  contentDisposition,
  downloadHeaders,
  inspectTarget,
  isTargetContained,
  resolveTarget,
  resolveWorkspaceScope,
  targetBasename,
} from './paths.js'
import { serviceOf } from './services.js'
import {
  compareEntryNames,
  createZipStream,
  MAX_ZIP_ENTRIES,
  normalizeEntryName,
  sanitizeArchiveSegment,
} from './zip.js'

/** Absolute path the route is registered under (SPEC.md §2). */
export const DOWNLOAD_PATH = '/api/workspace.download'

/**
 * Largest single-file target a download will serve (SPEC.md §2.5): a single-file
 * download, or each selected top-level file of a multi-selection.
 */
export const MAX_FILE_BYTES = 512 * 1024 * 1024
/**
 * Default entry cap (files plus directories) for one download; a multi-selection sums
 * the count over the whole selection (SPEC.md §2.8). `config.maxEntries` overrides it
 * per deployment (SPEC.md §2.13); this constant stays the default.
 */
export const MAX_ENTRIES = 20000
/** Largest total uncompressed size one archive may carry, summed over a selection. */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
/** Streaming read window (SPEC.md §2.5). */
export const READ_CHUNK_BYTES = 1024 * 1024

/** Response header reporting how many symbolic links the archive skipped. */
export const SKIPPED_SYMLINKS_HEADER = 'x-workspace-download-skipped-symlinks'
/** Response header reporting how many entries the `exclude` rules skipped (SPEC.md §2.9). */
export const EXCLUDED_HEADER = 'x-workspace-download-excluded'
/** Response header reporting the archive's entry count after exclusions (SPEC.md §2.10). */
export const ENTRIES_HEADER = 'x-workspace-download-entries'
/** Response header reporting the archive's total file bytes after exclusions (SPEC.md §2.10). */
export const TOTAL_BYTES_HEADER = 'x-workspace-download-total-bytes'

/** Characters an `exclude` value cannot contain: it must be one path segment. */
const INVALID_EXCLUDE_VALUE = /[\\/\u0000]/u

/** Accepted `kind` query values (SPEC.md §2.1; `list` §2.12, `deliverable` §2.16). */
export const DOWNLOAD_KINDS = ['auto', 'file', 'zip', 'list', 'deliverable']

/** Accepted `compression` query values (SPEC.md §2.15). */
export const DOWNLOAD_COMPRESSIONS = ['deflate', 'store']

/** Accepted `source` values for `kind=deliverable` (SPEC.md §2.16). */
export const DELIVERABLE_SOURCES = ['presented', 'changed']

/** Smallest accepted `config.maxEntries` (SPEC.md §2.13). */
export const MIN_MAX_ENTRIES = 1
/** Largest accepted `config.maxEntries`: the classic ZIP entry-count field (SPEC.md §2.13). */
export const MAX_CONFIGURED_ENTRIES = 0xffff
/** Largest accepted `config.maxFileBytes` / `config.maxTotalBytes` (SPEC.md §2.14). */
export const MAX_CONFIGURED_BYTES = Number.MAX_SAFE_INTEGER
/**
 * Largest byte cap a classic (non-ZIP64) ZIP response can honour (v0.8.0): every
 * size and offset must fit in 32 bits, so a configured cap above 4 GiB is clamped to
 * this value on the ZIP path and a 413 `limit` reports the clamped effective cap.
 */
export const MAX_ZIP_BYTES = 0xffffffff

/** Maximum accepted `sessionId` length, a cheap bound on hostile input. */
const MAX_SESSION_ID_LENGTH = 512
/** Maximum accepted `path` length, a cheap bound on hostile input. */
const MAX_PATH_LENGTH = 8192
/** Maximum characters of a backend error message echoed in a `read-failed` body. */
const MAX_ERROR_MESSAGE_LENGTH = 300

/** Control characters (including NUL) are never valid in a request path. */
// eslint-disable-next-line no-control-regex -- rejecting this range is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u

/**
 * A refusal that maps directly onto a SPEC.md §2.6 error body.
 */
export class DownloadError extends Error {
  /**
   * @param status - HTTP status code.
   * @param code - the machine-readable error code from SPEC.md §2.6.
   * @param message - a human-readable, stack-free explanation.
   * @param extra - optional spec-defined fields such as `kind` or `limit`.
   * @param headers - optional extra response headers (e.g. `content-range` on 416).
   */
  constructor(status, code, message, extra = {}, headers = {}) {
    super(message)
    this.name = 'DownloadError'
    this.status = status
    this.code = code
    this.extra = extra
    this.headers = headers
  }
}

/**
 * Validate one configured entry cap (SPEC.md §2.13).
 * @param value - the raw `config.maxEntries` value.
 * @returns the integer when it is within 1..65535, else undefined.
 */
export function normalizeMaxEntries(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  if (value < MIN_MAX_ENTRIES || value > MAX_CONFIGURED_ENTRIES) return undefined
  return value
}

/**
 * Validate one configured byte cap (SPEC.md §2.14).
 * @param value - the raw `config.maxFileBytes` / `config.maxTotalBytes` value.
 * @returns the integer when it is within 1..2^53-1, else undefined.
 */
export function normalizeByteLimit(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  if (value < 1 || value > MAX_CONFIGURED_BYTES) return undefined
  return value
}

/**
 * Resolve the effective caps from handler options (SPEC.md §2.13/§2.14).
 *
 * Invalid values fall back to the defaults, so the handler is always safe to use.
 * @param options - optional `maxEntries`, `maxFileBytes`, `maxTotalBytes`.
 * @returns the effective `{ maxEntries, maxFileBytes, maxTotalBytes }`.
 */
export function resolveLimits(options = {}) {
  return {
    maxEntries: normalizeMaxEntries(options.maxEntries) ?? MAX_ENTRIES,
    maxFileBytes: normalizeByteLimit(options.maxFileBytes) ?? MAX_FILE_BYTES,
    maxTotalBytes: normalizeByteLimit(options.maxTotalBytes) ?? MAX_TOTAL_BYTES,
  }
}

/**
 * Build the plugin's route handler.
 * @param ctx - host context carrying `fs` and, when mounted, `sessions`,
 *   `sessionPersistence`, and `sandboxPolicy`.
 * @param options - `maxEntries` (SPEC.md §2.13) and `maxFileBytes` / `maxTotalBytes`
 *   (SPEC.md §2.14); invalid values fall back to the defaults.
 * @returns an async Fetch handler for `GET|HEAD /api/workspace.download`.
 */
export function createDownloadHandler(ctx, options = {}) {
  const limits = resolveLimits(options)
  return async function download(request) {
    const headOnly = request.method === 'HEAD'
    const response = await buildDownloadResponse(ctx, request, { headOnly, ...limits })
    if (!headOnly) return response
    // Same status and headers as GET, never a body: a browser pre-check must not
    // start a file read, so no body is built at all.
    await response.body?.cancel()
    return new Response(null, { status: response.status, headers: response.headers })
  }
}

/**
 * Build the complete GET response for one request.
 * @param ctx - host context.
 * @param request - the authenticated Fetch request.
 * @returns the response, including a streamed body on success.
 */
export async function buildDownloadResponse(ctx, request, options = {}) {
  const limits = resolveLimits(options)
  let params
  try {
    params = parseDownloadParams(request.url)
  } catch (error) {
    return errorResponse(error)
  }
  try {
    return await routeDownload(ctx, params, request, { headOnly: options.headOnly === true, limits })
  } catch (error) {
    return errorResponse(error, request.signal)
  }
}

/** A coordinate (`seq`, `index`) is digits only and a safe integer (same rule as the official routes). */
const NUMERIC_COORDINATE = /^\d+$/u

/**
 * Parse one non-negative integer coordinate from a query value.
 * @param value - the raw query value.
 * @returns the safe integer, or undefined when absent or malformed.
 */
function coordinate(value) {
  if (typeof value !== 'string' || !NUMERIC_COORDINATE.test(value)) return undefined
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : undefined
}

/**
 * Parse and validate the query parameters (SPEC.md §2.1, §2.8, §2.9, §2.15, §2.16).
 *
 * `path` may repeat: one value is the single-target contract of §2.3, two or more
 * values are a multi-selection that becomes one ZIP. `kind=file` is refused once
 * `path` repeats, because a single-file download streams exactly one target; a
 * listing names one directory, so `kind=list` refuses repeated paths too.
 * `kind=deliverable` addresses an event file by `source`/`seq`/`index` and takes no
 * `path` at all. `exclude` may repeat too; each value must be one segment name (no
 * `/`, `\`, NUL, and not `.`/`..`) and the host applies no defaults (SPEC.md §2.9).
 * `compression` is validated for every kind; only ZIP responses act on it.
 * @param requestUrl - the request URL.
 * @returns the validated parameters; `paths` keeps every `path` value in request
 *   order (`[]` for `kind=deliverable`), `excludes` the deduplicated `exclude` names,
 *   and `source`/`seq`/`index` the deliverable coordinates when applicable.
 * @throws {DownloadError} `invalid-params` for any missing or malformed value.
 */
export function parseDownloadParams(requestUrl) {
  let url
  try {
    url = new URL(requestUrl)
  } catch {
    throw new DownloadError(400, 'invalid-params', 'the request URL is malformed')
  }
  const sessionId = url.searchParams.get('sessionId')
  if (sessionId === null || sessionId.length === 0) {
    throw new DownloadError(400, 'invalid-params', 'sessionId is required')
  }
  if (sessionId.length > MAX_SESSION_ID_LENGTH || CONTROL_CHARACTERS.test(sessionId)) {
    throw new DownloadError(400, 'invalid-params', 'sessionId must be a short id without control characters')
  }
  const rawKind = url.searchParams.get('kind')
  const kind = rawKind === null || rawKind === '' ? 'auto' : rawKind
  if (!DOWNLOAD_KINDS.includes(kind)) {
    throw new DownloadError(400, 'invalid-params', `kind must be one of ${DOWNLOAD_KINDS.join(', ')}`)
  }
  // `compression` is validated for every kind (SPEC.md §2.15); only ZIP responses act
  // on it, so `kind=list` ignores its effect but not an invalid value.
  const rawCompression = url.searchParams.get('compression')
  const compression = rawCompression === null || rawCompression === '' ? 'deflate' : rawCompression
  if (!DOWNLOAD_COMPRESSIONS.includes(compression)) {
    throw new DownloadError(400, 'invalid-params', `compression must be one of ${DOWNLOAD_COMPRESSIONS.join(', ')}`)
  }
  // `path` repeats for a multi-selection (SPEC.md §2.8); `kind=deliverable` addresses
  // an event file by coordinates and takes no `path` at all.
  const paths = kind === 'deliverable' ? [] : url.searchParams.getAll('path')
  if (kind !== 'deliverable') {
    if (paths.length === 0) {
      throw new DownloadError(400, 'invalid-params', 'path is required')
    }
    for (const targetPath of paths) {
      if (targetPath.length === 0) {
        throw new DownloadError(400, 'invalid-params', 'path must not be empty')
      }
      if (targetPath.length > MAX_PATH_LENGTH || CONTROL_CHARACTERS.test(targetPath)) {
        throw new DownloadError(400, 'invalid-params', 'path must not contain control characters or be excessively long')
      }
    }
  }
  // A single-file download streams exactly one target; a multi-selection is always
  // one archive, so kind=file has no meaning once `path` repeats.
  if (kind === 'file' && paths.length > 1) {
    throw new DownloadError(400, 'invalid-params', 'kind=file accepts exactly one path')
  }
  // A listing names one directory; several paths have no single listing to describe.
  if (kind === 'list' && paths.length > 1) {
    throw new DownloadError(400, 'invalid-params', 'kind=list accepts exactly one path')
  }
  // `exclude` may repeat; each value names one path segment to drop from every
  // scanned directory (SPEC.md §2.9). The host sets no defaults: the client sends
  // its own list explicitly.
  const excludes = []
  for (const value of url.searchParams.getAll('exclude')) {
    if (value.length === 0 || value === '.' || value === '..' || INVALID_EXCLUDE_VALUE.test(value)) {
      throw new DownloadError(400, 'invalid-params', 'exclude must be a single segment name (no "/", "\\" or NUL)')
    }
    if (!excludes.includes(value)) excludes.push(value)
  }
  if (kind !== 'deliverable') return { sessionId, paths, kind, excludes, compression }
  // Deliverable coordinates: `source` selects the card/list, `seq` the event, `index`
  // the file within it (SPEC.md §2.16).
  const source = url.searchParams.get('source')
  if (source === null || source === '' || !DELIVERABLE_SOURCES.includes(source)) {
    throw new DownloadError(400, 'invalid-params', `source must be one of ${DELIVERABLE_SOURCES.join(', ')}`)
  }
  const seq = coordinate(url.searchParams.get('seq'))
  const index = coordinate(url.searchParams.get('index'))
  if (seq === undefined || index === undefined) {
    throw new DownloadError(400, 'invalid-params', 'seq and index must be non-negative integers')
  }
  return { sessionId, paths, kind, excludes, compression, source, seq, index }
}

/**
 * Run the SPEC.md §2.3 target matrix for one validated request.
 * @param ctx - host context.
 * @param params - validated query parameters.
 * @param request - the Fetch request (for its abort signal).
 * @returns the file or archive response.
 */
async function routeDownload(ctx, params, request, options) {
  const { headOnly, limits } = options
  const signal = request.signal
  // Every service read goes through ctx.get: a Cordis property read for an
  // undeclared service throws and would abort the request handler.
  const fs = serviceOf(ctx, 'fs')
  if (fs === undefined || fs === null) {
    throw new DownloadError(500, 'read-failed', 'the filesystem service is unavailable')
  }
  const scope = await resolveWorkspaceScope(ctx, params.sessionId, signal)
  if (!scope.found) {
    throw new DownloadError(404, 'session-not-found', `no session "${params.sessionId}"`)
  }
  // `kind=deliverable` resolves its target from a session event (SPEC.md §2.16).
  if (params.kind === 'deliverable') {
    return deliverableDownload(ctx, fs, params, request, scope, signal, headOnly, limits)
  }
  if (params.paths.length > 1) {
    return selectionDownload(fs, params, scope.root, signal, {
      headOnly,
      compression: params.compression,
      limits,
    })
  }
  const targetPath = params.paths[0]
  const inspected = await inspectTarget(fs, targetPath, scope.root, signal)
  if (inspected.error !== undefined) {
    throw readFailed(inspected.error)
  }
  const entry = inspected.entry
  if (entry === undefined) {
    throw new DownloadError(404, 'not-found', `no entry at "${targetPath}"`)
  }
  // `kind=list` has its own target rule: the target must be a directory (SPEC.md
  // §2.12); symlinks and other entries are not followed, matching the §2.3
  // directory rule.
  if (params.kind === 'list') {
    return listDownload(fs, targetPath, entry, scope.root, signal, {
      headOnly,
      maxEntries: limits.maxEntries,
    })
  }
  const action = decideAction(entry.type, params.kind, targetPath)
  if (action === 'file') {
    return fileDownload(
      fs,
      targetPath,
      scope.root,
      signal,
      headOnly,
      request.headers.get('range'),
      limits.maxFileBytes,
    )
  }
  return zipDownload(fs, targetPath, scope.root, signal, headOnly, {
    excludes: params.excludes ?? [],
    compression: params.compression,
    limits,
  })
}

/**
 * Refuse a single-file target whose size is over the cap or unknown.
 *
 * Fail closed: without a size the route cannot prove the file fits the cap, and
 * reading to EOF to find out would already be the download (SPEC.md §2.5).
 * @param size - the byte size the backend reported, when it could report one.
 * @param targetPath - the request path, for the message.
 * @param maxFileBytes - the effective per-file cap (SPEC.md §2.14).
 * @throws {DownloadError} `413 too-large` with `limit: maxFileBytes`.
 */
function assertFileSizeWithinCap(size, targetPath, maxFileBytes = MAX_FILE_BYTES) {
  if (size === undefined || size > maxFileBytes) {
    throw new DownloadError(413, 'too-large', `"${targetPath}" exceeds the ${maxFileBytes} byte download limit`, {
      limit: maxFileBytes,
    })
  }
}

/**
 * Apply the SPEC.md §2.3 action table.
 *
 * `kind=list` never reaches this table: it has its own directory rule in
 * {@link listDownload}. The table therefore only sees `auto`, `file`, and `zip`.
 * @param entryType - the `lstat` type: `file`, `directory`, `symlink`, or `other`.
 * @param requestedKind - `auto`, `file`, or `zip`.
 * @param targetPath - the request path, for messages.
 * @returns `file` or `zip` when the download may proceed.
 * @throws {DownloadError} the exact refusal the matrix prescribes.
 */
export function decideAction(entryType, requestedKind, targetPath) {
  if (requestedKind === 'auto') {
    if (entryType === 'file') return 'file'
    if (entryType === 'directory') return 'zip'
    throw new DownloadError(409, 'not-regular-file', `"${targetPath}" is a ${entryType}`, { kind: entryType })
  }
  if (requestedKind === 'file') {
    if (entryType === 'file') return 'file'
    throw new DownloadError(409, 'not-regular-file', `"${targetPath}" is a ${entryType}`, { kind: entryType })
  }
  if (entryType === 'directory') return 'zip'
  throw new DownloadError(409, 'not-directory', `"${targetPath}" is not a directory`)
}

/**
 * Parse one `Range` request header against a file's full size (SPEC.md §2.11).
 *
 * Only a single `bytes` range is honored. A missing header, another unit, a
 * malformed spec or a multi-range list is ignored (`null`), which RFC 9110 allows
 * and the caller turns into a normal 200. A syntactically valid range that cannot
 * be satisfied is reported as `{ unsatisfiable: true }` so the caller can answer
 * 416; `end` is clamped to the last byte.
 * @param value - the raw `Range` header value, or null when absent.
 * @param total - the full file size in bytes.
 * @returns null to ignore, `{ unsatisfiable: true }`, or the inclusive byte range.
 */
export function parseRangeHeader(value, total) {
  if (typeof value !== 'string') return null
  const unit = /^bytes=(.*)$/iu.exec(value.trim())
  if (unit === null) return null
  const spec = unit[1].trim()
  // A comma means several ranges: multi-range responses are not supported and the
  // whole file is served instead (SPEC.md §2.11).
  if (spec === '' || spec.includes(',')) return null
  const parts = /^(\d*)-(\d*)$/u.exec(spec)
  if (parts === null) return null
  const [, startText, endText] = parts
  if (startText === '' && endText === '') return null
  if (startText === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(endText)
    if (total === 0 || suffix === 0) return { unsatisfiable: true }
    if (suffix >= total) return { start: 0, end: total - 1 }
    return { start: total - suffix, end: total - 1 }
  }
  const start = Number(startText)
  if (total === 0 || start >= total) return { unsatisfiable: true }
  if (endText === '') return { start, end: total - 1 }
  let end = Number(endText)
  if (end < start) return { unsatisfiable: true }
  if (end >= total) end = total - 1
  return { start, end }
}

/**
 * Build one regular-file download, honoring a `Range` request when it applies.
 *
 * `MAX_FILE_BYTES` is checked against the full size before the range is looked at
 * (SPEC.md §2.11): a huge file stays 413 even when only one byte is requested.
 * @param fs - the resolved filesystem service.
 * @param targetPath - the single validated target path.
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @param headOnly - build the same headers with no body.
 * @param rangeHeader - the raw `Range` header value, or null.
 * @param maxFileBytes - the effective per-file cap (SPEC.md §2.14).
 * @returns the streamed file response: 200, 206, or a 416 refusal.
 */
async function fileDownload(fs, targetPath, root, signal, headOnly, rangeHeader, maxFileBytes = MAX_FILE_BYTES) {
  const target = await resolveTarget(fs, targetPath, root, signal)
  const info = await fs.stat(target, signal)
  if (info === undefined) throw new DownloadError(404, 'not-found', `no entry at "${targetPath}"`)
  if (info.type !== 'file') {
    throw new DownloadError(409, 'not-regular-file', `"${targetPath}" is a ${info.type}`, { kind: info.type })
  }
  assertFileSizeWithinCap(info.size, targetPath, maxFileBytes)
  const total = info.size
  const disposition = contentDisposition(targetBasename(targetPath), 'file')
  const range = parseRangeHeader(rangeHeader, total)
  if (range !== null && range.unsatisfiable === true) {
    throw new DownloadError(
      416,
      'range-not-satisfiable',
      `the requested range for "${targetPath}" is not satisfiable (${total} bytes)`,
      {},
      { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes' },
    )
  }
  if (range === null) {
    const headers = downloadHeaders({
      contentType: 'application/octet-stream',
      contentLength: total,
      contentDispositionValue: disposition,
    })
    headers['accept-ranges'] = 'bytes'
    return new Response(headOnly ? null : streamChunks(readFileChunks(fs, target, total, signal)), {
      status: 200,
      headers,
    })
  }
  const length = range.end - range.start + 1
  const headers = downloadHeaders({
    contentType: 'application/octet-stream',
    contentLength: length,
    contentDispositionValue: disposition,
  })
  headers['content-range'] = `bytes ${range.start}-${range.end}/${total}`
  headers['accept-ranges'] = 'bytes'
  return new Response(headOnly ? null : streamChunks(readFileChunks(fs, target, length, signal, range.start)), {
    status: 206,
    headers,
  })
}

/** How many per-entry metadata reads `kind=list` runs at once. */
const LIST_METADATA_CONCURRENCY = 8

/**
 * Build one directory listing as JSON (SPEC.md §2.12).
 *
 * The target must be a directory inside the workspace; entries come from `listDir`
 * (followed target types, so a symlink reports what it points at), are sorted by
 * name in code-point order, and are capped at `maxEntries` with a `truncated` flag.
 * Metadata comes from one stat per entry (see {@link listEntryMetadata}), read with
 * bounded concurrency while the result keeps the sorted order.
 * @param fs - the resolved filesystem service.
 * @param targetPath - the single validated target path.
 * @param entry - the `lstat` result for the target.
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @param options - `headOnly` and `maxEntries` (the effective entry cap, SPEC.md §2.13).
 * @returns the JSON response.
 */
async function listDownload(fs, targetPath, entry, root, signal, options) {
  const { headOnly, maxEntries } = options
  if (entry.type !== 'directory') {
    throw new DownloadError(409, 'not-directory', `"${targetPath}" is not a directory`)
  }
  const target = await resolveTarget(fs, targetPath, root, signal)
  if (!(await isTargetContained(fs, root, target, signal))) {
    throw new DownloadError(403, 'outside-workspace', `"${targetPath}" is outside the workspace`)
  }
  const children = await fs.listDir(target, signal)
  const sorted = [...children].sort((left, right) => compareEntryNames(left.name, right.name))
  const truncated = sorted.length > maxEntries
  const listed = sorted.slice(0, maxEntries)
  // Bounded concurrency, indexed results: the order stays the sorted order whatever
  // order the stats complete in.
  const entries = await mapWithConcurrency(listed, LIST_METADATA_CONCURRENCY, async (child) => {
    signal?.throwIfAborted()
    return listEntryMetadata(fs, child, signal)
  })
  const payload = JSON.stringify({
    path: String(fs.processPath(target)),
    entries,
    truncated,
  })
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
  }
  return new Response(headOnly ? null : payload, { status: 200, headers })
}

/**
 * Read one listing entry's metadata with a single stat whenever possible.
 *
 * `listDir` already reported the followed type and (for files) the size, so only the
 * timestamp is missing. A host-backed target gets ONE `node:fs` stat, which gives
 * `mtimeMs` and a size fallback; the backend's `stat` is consulted only when that
 * host stat fails (a non-host backend, or an entry that vanished), so the common
 * path costs one stat per entry instead of two. Any failure drops only this entry's
 * optional fields — one unreadable child never fails the whole listing.
 * @param fs - the filesystem service.
 * @param child - one `listDir` child (`name`, `type`, `target`, optional `size`).
 * @param signal - request cancellation.
 * @returns the listing entry `{ name, type, size?, mtimeMs? }`.
 */
async function listEntryMetadata(fs, child, signal) {
  const type = child.type === 'file' || child.type === 'directory' ? child.type : 'other'
  const item = { name: child.name, type }
  let size = type === 'file' ? child.size : undefined
  let mtimeMs
  const host = await hostStatInfo(fs, child.target)
  if (host !== undefined) {
    if (Number.isFinite(host.mtimeMs)) mtimeMs = host.mtimeMs
    if (type === 'file' && size === undefined && Number.isFinite(host.size)) size = host.size
  } else {
    // Not a host path (or the host stat failed): ask the backend for the timestamp.
    try {
      const info = await fs.stat(child.target, signal)
      if (Number.isFinite(info?.mtimeMs)) mtimeMs = info.mtimeMs
      if (type === 'file' && size === undefined && info?.size !== undefined) size = info.size
    } catch {
      // Per-entry metadata is optional: one vanished child must not fail the listing.
    }
  }
  if (size !== undefined) item.size = size
  if (mtimeMs !== undefined) item.mtimeMs = mtimeMs
  return item
}

/**
 * Stat one host-backed target with `node:fs` (one call, no backend round-trip).
 *
 * The Harness `FsInfo` contract carries no timestamp, so a host-backed target's
 * `processPath` is stat'ed directly. A remote backend's path is not a host path and
 * the stat fails, which tells the caller to fall back to the backend's `stat`.
 * @param fs - the filesystem service.
 * @param target - the resolved entry target.
 * @returns `{ mtimeMs, size }` from the host stat, or undefined when unavailable.
 */
async function hostStatInfo(fs, target) {
  if (typeof fs.processPath !== 'function') return undefined
  let hostPath
  try {
    hostPath = fs.processPath(target)
  } catch {
    return undefined
  }
  if (typeof hostPath !== 'string' || hostPath === '') return undefined
  try {
    const info = await hostStat(hostPath)
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return undefined
  }
}

/**
 * Map items with bounded concurrency, preserving the input order.
 * @param items - the items to map.
 * @param limit - the maximum number of workers in flight.
 * @param worker - async mapper for one item.
 * @returns the mapped results in input order.
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  /** Pull the next index and process it until the input is exhausted. */
  const run = async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }
  const workers = []
  for (let count = 0; count < Math.min(limit, items.length); count += 1) workers.push(run())
  await Promise.all(workers)
  return results
}

/**
 * Whether a session event's data is a valid `deliverables/presented` payload.
 *
 * Mirrors the official `isPresentedData` in `@deepseek-ai/dsh-client-ui-deliverables`
 * so the route accepts exactly the events the card itself renders.
 * @param value - decoded event data.
 * @returns true when the data identifies a turn, call, and file list.
 */
export function isPresentedData(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { turn, callId, files } = value
  return (
    typeof turn === 'number' &&
    Number.isSafeInteger(turn) &&
    turn >= 1 &&
    typeof callId === 'string' &&
    callId.length > 0 &&
    Array.isArray(files)
  )
}

/**
 * Whether one `files` entry of a presented payload is a valid file declaration.
 * @param value - one element of the presented `files` array.
 * @returns true when it carries a usable path (and an optional description).
 */
export function isPresentedFile(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { path, description } = value
  return (
    typeof path === 'string' &&
    path.trim().length > 0 &&
    (description === undefined || typeof description === 'string')
  )
}

/**
 * Whether a `sessionQuery.readEvent` failure means the session or event is absent.
 * @param error - the thrown value.
 * @returns true for the query service's not-found codes.
 */
function isMissingEventError(error) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  return code === 'SESSION_QUERY_EVENT_NOT_FOUND' || code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

/**
 * Resolve the file a `deliverables/presented` event declared (SPEC.md §2.16).
 *
 * Reads the event through `sessionQuery.readEvent` exactly like the official
 * present-open route: the target event must be a valid `deliverables/presented`
 * payload and `files[index]` must be a valid declaration.
 * @param ctx - host context (the `sessionQuery` service is read through `ctx.get`).
 * @param params - validated deliverable parameters (`source === 'presented'`).
 * @param signal - request cancellation.
 * @returns the declared path and the workspace root (the event session's cwd, when present).
 * @throws {DownloadError} 500 when the service is unavailable, 404 for a missing
 *   event/index/file, or the backend failure.
 */
async function resolvePresentedDeliverable(ctx, params, signal) {
  const sessionQuery = serviceOf(ctx, 'sessionQuery')
  if (sessionQuery === undefined || sessionQuery === null || typeof sessionQuery.readEvent !== 'function') {
    throw new DownloadError(500, 'read-failed', 'the session query service is unavailable')
  }
  let read
  try {
    read = await sessionQuery.readEvent(
      { sessionId: params.sessionId, seq: params.seq, before: 0, after: 0 },
      signal,
    )
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (isMissingEventError(error)) {
      throw new DownloadError(404, 'not-found', `no event at seq ${params.seq} for session "${params.sessionId}"`)
    }
    throw readFailed(error)
  }
  const target = read?.target
  if (
    target === undefined ||
    target === null ||
    target.type !== 'deliverables/presented' ||
    !isPresentedData(target.data)
  ) {
    throw new DownloadError(404, 'not-found', `no presented files at seq ${params.seq}`)
  }
  const file = target.data.files[params.index]
  if (!isPresentedFile(file)) {
    throw new DownloadError(404, 'not-found', `no presented file at index ${params.index}`)
  }
  return { path: file.path, root: nonEmptyString(read?.session?.cwd) }
}

/**
 * Resolve the file a `workspace/changes` summary listed (SPEC.md §2.16).
 *
 * `workspaceChanges.summary` is synchronous and keeps summaries only for live
 * sessions; a missing summary (or index) is a 404. The summary's `cwd` is the root
 * the listed paths are relative to.
 * @param ctx - host context (the `workspaceChanges` service is read through `ctx.get`).
 * @param params - validated deliverable parameters (`source === 'changed'`).
 * @param signal - request cancellation.
 * @returns the changed file's path and the summary's cwd, when present.
 * @throws {DownloadError} 500 when the service is unavailable, 404 for a missing
 *   summary/index, or the backend failure.
 */
async function resolveChangedDeliverable(ctx, params, signal) {
  const workspaceChanges = serviceOf(ctx, 'workspaceChanges')
  if (
    workspaceChanges === undefined ||
    workspaceChanges === null ||
    typeof workspaceChanges.summary !== 'function'
  ) {
    throw new DownloadError(500, 'read-failed', 'the workspace changes service is unavailable')
  }
  let summary
  try {
    summary = workspaceChanges.summary(params.sessionId, params.seq)
  } catch (error) {
    if (signal?.aborted === true) throw error
    throw readFailed(error)
  }
  if (summary === undefined || summary === null) {
    throw new DownloadError(404, 'not-found', `no change summary at seq ${params.seq} for session "${params.sessionId}"`)
  }
  const file = Array.isArray(summary.files) ? summary.files[params.index] : undefined
  if (file === undefined || file === null || typeof file.path !== 'string' || file.path.length === 0) {
    throw new DownloadError(404, 'not-found', `no changed file at index ${params.index}`)
  }
  return { path: file.path, root: nonEmptyString(summary.cwd) }
}

/**
 * Build one deliverable download (SPEC.md §2.16).
 *
 * The event lookup yields a file path plus its workspace root; from there the target
 * is served with the single-file contract: `lstat` refuses directories, symlinks and
 * other entries with `409 not-regular-file`, then the file download applies preview
 * permission, `maxFileBytes` and `Range`.
 * @param ctx - host context.
 * @param fs - the resolved filesystem service.
 * @param params - validated deliverable parameters.
 * @param request - the Fetch request (for `Range` and cancellation).
 * @param scope - the resolved session scope (fallback root when the source has none).
 * @param signal - request cancellation.
 * @param headOnly - build the same headers with no body.
 * @param limits - the effective caps (SPEC.md §2.13/§2.14).
 * @returns the streamed file response (200/206/416) or a refusal.
 */
async function deliverableDownload(ctx, fs, params, request, scope, signal, headOnly, limits) {
  const resolved =
    params.source === 'presented'
      ? await resolvePresentedDeliverable(ctx, params, signal)
      : await resolveChangedDeliverable(ctx, params, signal)
  const root = resolved.root ?? scope.root
  const filePath = resolved.path
  const inspected = await inspectTarget(fs, filePath, root, signal)
  if (inspected.error !== undefined) throw readFailed(inspected.error)
  const entry = inspected.entry
  if (entry === undefined) {
    throw new DownloadError(404, 'not-found', `no entry at "${filePath}"`)
  }
  if (entry.type !== 'file') {
    throw new DownloadError(409, 'not-regular-file', `"${filePath}" is a ${entry.type}`, { kind: entry.type })
  }
  return fileDownload(
    fs,
    filePath,
    root,
    signal,
    headOnly,
    request.headers.get('range'),
    limits.maxFileBytes,
  )
}

/**
 * The first non-empty string among its arguments' candidate, else undefined.
 * @param value - candidate value.
 * @returns the string when non-empty, else undefined.
 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Build one directory archive download: fence, pre-scan, caps, then stream.
 * @param fs - the resolved filesystem service.
 * @param targetPath - the single validated target path.
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @param options - `excludes` (segment names the scan must skip, SPEC.md §2.9),
 *   `compression` (`deflate` or `store`, SPEC.md §2.15) and `limits` (§2.13/§2.14).
 * @returns the streamed ZIP response.
 */
async function zipDownload(fs, targetPath, root, signal, headOnly, options) {
  const { excludes = [], compression = 'deflate', limits } = options
  // v0.8.0: classic ZIP can only address 32-bit sizes/offsets. A configured cap above
  // 4 GiB is clamped here (never after a 200 is sent), and the 413 `limit` reports the
  // clamped effective cap.
  const zipLimits = {
    maxEntries: limits.maxEntries,
    maxTotalBytes: Math.min(limits.maxTotalBytes, MAX_ZIP_BYTES),
    maxFileBytes: Math.min(limits.maxFileBytes, MAX_ZIP_BYTES),
  }
  const target = await resolveTarget(fs, targetPath, root, signal)
  if (!(await isTargetContained(fs, root, target, signal))) {
    throw new DownloadError(403, 'outside-workspace', `"${targetPath}" is outside the workspace`)
  }
  const scan = await scanDirectory(fs, root, target, signal, {
    exclude: excludes,
    maxEntries: zipLimits.maxEntries,
    maxTotalBytes: zipLimits.maxTotalBytes,
  })
  const headers = downloadHeaders({
    contentType: 'application/zip',
    contentDispositionValue: contentDisposition(targetBasename(targetPath), 'zip'),
  })
  Object.assign(headers, archiveStatsHeaders(scan))
  if (headOnly) return new Response(null, { status: 200, headers })
  const { stream } = createZipStream(archiveEntries(fs, scan.plan, signal), {
    signal,
    compression,
    maxEntries: Math.min(limits.maxEntries, MAX_ZIP_ENTRIES),
  })
  return new Response(stream, { status: 200, headers })
}

/**
 * Turn a scan plan into the flat descriptors the ZIP writer consumes.
 *
 * File sources are opened lazily, so building the descriptor list reads nothing.
 * @param fs - the filesystem service.
 * @param plan - plan entries from {@link scanDirectory}.
 * @param signal - request cancellation.
 * @returns ZIP writer entries in plan order.
 */
function archiveEntries(fs, plan, signal) {
  return plan.map((entry) => ({
    type: entry.type,
    name: entry.archiveName,
    size: entry.size,
    ...(entry.type === 'file' ? { open: () => readFileChunks(fs, entry.sourceTarget, undefined, signal) } : {}),
  }))
}

/**
 * A refusal raised while walking a directory: it must be answered before any
 * response body byte is produced.
 */
export class ScanLimitError extends DownloadError {
  /**
   * @param limit - the cap that was exceeded.
   * @param what - `entries` or `bytes`.
   * @param scope - `directory` for a single-target download, `selection` for a
   *   multi-path selection (SPEC.md §2.8).
   */
  constructor(limit, what, scope = 'directory') {
    super(
      413,
      'too-large',
      what === 'entries'
        ? `the ${scope} exceeds the ${limit} entry download limit`
        : `the ${scope} exceeds the ${limit} byte download limit`,
      { limit },
    )
    this.name = 'ScanLimitError'
  }
}

/**
 * Walk a directory tree and collect its archive plan before any byte is sent.
 *
 * Ordering follows SPEC.md §3: at every level the directories come first in
 * code-point name order, then the files in name order (depth-first). Symbolic links
 * are never followed — `lstat` is the probe — and are counted for the response
 * header. Both caps abort the walk as soon as they are exceeded, so an enormous tree
 * costs bounded work and no response body.
 *
 * The plan is kept structured rather than flattened so a multi-selection can mount a
 * directory under its own top-level name while a single directory keeps the
 * existing relative paths.
 * @param fs - the filesystem service.
 * @param root - the workspace root (base for relative paths).
 * @param target - the fenced directory target.
 * @param signal - request cancellation.
 * @param options - `prefix` (archive-relative mount point, '' for a single
 *   directory), `scope` (which name a cap error reports), `exclude` (segment names
 *   to drop, SPEC.md §2.9), `maxEntries` (the effective entry cap, §2.13) and
 *   `maxTotalBytes` (the effective total-byte cap, §2.14).
 * @returns the plan entries in archive order plus the scan statistics.
 * @throws {ScanLimitError} when the entry or byte cap is exceeded.
 * @throws {DownloadError} `read-failed` for a name the ZIP format cannot carry.
 */
export async function scanDirectory(fs, root, target, signal, options = {}) {
  const prefix = options.prefix ?? ''
  const scope = options.scope ?? 'directory'
  const limits = {
    maxEntries: normalizeMaxEntries(options.maxEntries) ?? MAX_ENTRIES,
    maxTotalBytes: normalizeByteLimit(options.maxTotalBytes) ?? MAX_TOTAL_BYTES,
  }
  const excludedNames = new Set(options.exclude ?? [])
  const plan = []
  const stats = { files: 0, directories: 0, totalBytes: 0, skippedSymlinks: 0, skippedOther: 0, excluded: 0 }
  const archiveNames = new Set()
  const absoluteRoot = fs.processPath(target)

  /**
   * Visit one directory, appending its subtree in archive order.
   * @param dirTarget - the resolved directory.
   * @param dirAbsolute - its path in the backend's world.
   * @param relativePrefix - archive-relative prefix ('' at the download root).
   */
  async function visit(dirTarget, dirAbsolute, relativePrefix) {
    signal?.throwIfAborted()
    const children = await fs.listDir(dirTarget, signal)
    const directories = []
    const files = []
    for (const child of children) {
      signal?.throwIfAborted()
      // Exclusion is decided on the name alone, before any metadata read: the
      // entry and its whole subtree leave the archive, the caps and the name
      // collision check (SPEC.md §2.9). A matching name therefore counts as
      // excluded rather than as a skipped symlink.
      if (excludedNames.has(child.name)) {
        stats.excluded += 1
        continue
      }
      const childAbsolute = joinPath(dirAbsolute, child.name)
      // `lstat` is path-shaped: it reports the child itself, so a link is never
      // mistaken for the file or directory it points at.
      const info = await fs.lstat(childAbsolute, { cwd: root }, signal)
      if (info === undefined) continue
      if (info.type === 'symlink') {
        stats.skippedSymlinks += 1
        continue
      }
      if (info.type !== 'directory' && info.type !== 'file') {
        stats.skippedOther += 1
        continue
      }
      // The archive name is sanitized and validated here, before the response
      // exists: a name the ZIP format cannot carry becomes a clean error instead
      // of a 200 followed by a truncated archive.
      const segment = sanitizeArchiveSegment(child.name)
      const relativeName = relativePrefix === '' ? segment : `${relativePrefix}/${segment}`
      const archiveName = normalizeEntryName(relativeName, info.type === 'directory')
      // Sanitization can make two names collide; an archive with two identical
      // entries is not extractable, so refuse before any byte is produced.
      if (archiveNames.has(archiveName)) {
        throw new DownloadError(500, 'read-failed', `two entries map to the same archive name "${archiveName}"`)
      }
      archiveNames.add(archiveName)
      if (info.type === 'directory') {
        directories.push({ name: child.name, relativeName, archiveName, absolute: childAbsolute, target: child.target })
        continue
      }
      files.push({ name: child.name, relativeName, archiveName, target: child.target, size: info.size })
    }
    directories.sort((left, right) => compareEntryNames(left.name, right.name))
    files.sort((left, right) => compareEntryNames(left.name, right.name))
    for (const directory of directories) {
      stats.directories += 1
      assertScanBudget(stats, scope, limits)
      plan.push({ type: 'directory', archiveName: directory.archiveName, sourceTarget: directory.target })
      await visit(directory.target, directory.absolute, directory.relativeName)
    }
    for (const file of files) {
      stats.files += 1
      stats.totalBytes += file.size ?? 0
      assertScanBudget(stats, scope, limits)
      plan.push({ type: 'file', archiveName: file.archiveName, size: file.size, sourceTarget: file.target })
    }
  }

  await visit(target, absoluteRoot, prefix)
  return { plan, ...stats }
}

/**
 * Build the pre-scan statistics headers a ZIP response carries (SPEC.md §2.9/§2.10).
 *
 * They describe the archive after exclusions and symlink skips: the same totals the
 * caps were checked against. Both GET and HEAD carry them, so HEAD stays "the same
 * headers as GET without a body" (SPEC.md §2.7); a 413 never reaches this helper
 * because the pre-scan fails first.
 * @param stats - `files`, `directories`, `totalBytes`, `skippedSymlinks`, `excluded`.
 * @returns the header record to merge into the response headers.
 */
function archiveStatsHeaders(stats) {
  return {
    [SKIPPED_SYMLINKS_HEADER]: String(stats.skippedSymlinks),
    [EXCLUDED_HEADER]: String(stats.excluded ?? 0),
    [ENTRIES_HEADER]: String(stats.files + stats.directories),
    [TOTAL_BYTES_HEADER]: String(stats.totalBytes),
  }
}

/**
 * Refuse a selection whose running totals exceed a cap.
 * @param stats - the running selection statistics.
 * @param limits - the effective `{ maxEntries, maxTotalBytes }` (SPEC.md §2.13/§2.14).
 * @throws {ScanLimitError} when entries or bytes exceed their cap.
 */
function assertSelectionBudget(stats, limits) {
  if (stats.files + stats.directories > limits.maxEntries) {
    throw new ScanLimitError(limits.maxEntries, 'entries', 'selection')
  }
  if (stats.totalBytes > limits.maxTotalBytes) {
    throw new ScanLimitError(limits.maxTotalBytes, 'bytes', 'selection')
  }
}

/**
 * Build one multi-selection archive (SPEC.md §2.8).
 *
 * Everything is validated before a response exists: every selected target is
 * classified by its `lstat` type, every directory is fenced, names are sanitized
 * and checked for collisions, paths are deduplicated by resolved target, and the
 * entry and byte caps are summed over the whole selection. Any failure fails the
 * whole request — a partial archive is never returned.
 *
 * Pass 1 covers existence/type/fence (404/409/403); pass 2 covers per-file caps
 * (413), name collisions (400) and the summed directory caps (413). Only then are
 * response headers produced.
 * @param fs - the resolved filesystem service.
 * @param params - validated parameters (`paths.length > 1`).
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @param options - `headOnly`, `compression` (SPEC.md §2.15) and `limits` (§2.13/§2.14).
 * @returns the streamed ZIP response, or a HEAD response with the same headers.
 */
async function selectionDownload(fs, params, root, signal, options) {
  const { headOnly, compression = 'deflate', limits: rawLimits } = options
  // v0.8.0: classic ZIP can only address 32-bit sizes/offsets; clamp configured caps
  // above 4 GiB before any pre-scan or response (never mid-stream).
  const limits = {
    maxEntries: rawLimits.maxEntries,
    maxTotalBytes: Math.min(rawLimits.maxTotalBytes, MAX_ZIP_BYTES),
    maxFileBytes: Math.min(rawLimits.maxFileBytes, MAX_ZIP_BYTES),
  }
  const excludes = params.excludes ?? []
  // --- Pass 1: classify, resolve, deduplicate, fence -------------------------
  const seenTargets = new Set()
  /** @type {{ rawPath: string, type: 'file'|'directory', target: object }[]} */
  const selected = []
  for (const targetPath of params.paths) {
    const inspected = await inspectTarget(fs, targetPath, root, signal)
    if (inspected.error !== undefined) throw readFailed(inspected.error)
    const entry = inspected.entry
    if (entry === undefined) throw new DownloadError(404, 'not-found', `no entry at "${targetPath}"`)
    if (entry.type !== 'file' && entry.type !== 'directory') {
      // A selected symbolic link (or other special file) is refused, not skipped:
      // an archive root entry cannot be a link without either escaping the
      // workspace or misrepresenting the target (SPEC.md §2.3).
      throw new DownloadError(409, 'not-regular-file', `"${targetPath}" is a ${entry.type}`, { kind: entry.type })
    }
    const target = await resolveTarget(fs, targetPath, root, signal)
    // Deduplicate by the backend's stable target key: the same target reached by a
    // relative path, an absolute path or a differently spelled path is one entry.
    const targetKey = String(fs.processPath(target))
    if (seenTargets.has(targetKey)) continue
    seenTargets.add(targetKey)
    // A selected directory is still fenced to the workspace; a selected file keeps
    // preview permission (SPEC.md §2.3).
    if (entry.type === 'directory' && !(await isTargetContained(fs, root, target, signal))) {
      throw new DownloadError(403, 'outside-workspace', `"${targetPath}" is outside the workspace`)
    }
    selected.push({ rawPath: targetPath, type: entry.type, target })
  }

  // Top-level names are the canonical target basenames, sanitized; the archive root
  // cannot hold two items with the same name. The canonical basename is platform
  // aware, so a POSIX file named `a\b.txt` keeps its whole name and is sanitized to
  // `a_b.txt` instead of being split at the backslash.
  const topNames = new Set()
  const directories = []
  const files = []
  for (const item of selected) {
    const top = sanitizeArchiveSegment(canonicalBasename(fs.processPath(item.target)))
    if (topNames.has(top)) {
      throw new DownloadError(400, 'invalid-params', `two selected items map to the same archive name "${top}"`)
    }
    topNames.add(top)
    if (item.type === 'directory') directories.push({ ...item, top })
    else files.push({ ...item, top })
  }
  directories.sort((left, right) => compareEntryNames(left.top, right.top))
  files.sort((left, right) => compareEntryNames(left.top, right.top))

  // --- Pass 2: per-file caps, then directory scans, then the summed caps ------
  const stats = { files: 0, directories: 0, totalBytes: 0, skippedSymlinks: 0, excluded: 0 }
  const fileEntries = []
  for (const file of files) {
    const info = await fs.stat(file.target, signal)
    if (info === undefined) throw new DownloadError(404, 'not-found', `no entry at "${file.rawPath}"`)
    if (info.type !== 'file') {
      throw new DownloadError(409, 'not-regular-file', `"${file.rawPath}" is a ${info.type}`, { kind: info.type })
    }
    // MAX_FILE_BYTES applies to each selected top-level file, exactly like a
    // single-file download; files inside a selected directory stay bounded by the
    // total cap, exactly like a single-directory download (SPEC.md §2.5/§2.8).
    assertFileSizeWithinCap(info.size, file.rawPath, limits.maxFileBytes)
    stats.files += 1
    stats.totalBytes += info.size
    assertSelectionBudget(stats, limits)
    fileEntries.push({
      type: 'file',
      name: normalizeEntryName(file.top, false),
      size: info.size,
      open: () => readFileChunks(fs, file.target, undefined, signal),
    })
  }
  const entries = []
  for (const directory of directories) {
    stats.directories += 1
    assertSelectionBudget(stats, limits)
    entries.push({ type: 'directory', name: normalizeEntryName(directory.top, true) })
    const scan = await scanDirectory(fs, root, directory.target, signal, {
      prefix: directory.top,
      scope: 'selection',
      exclude: excludes,
      maxEntries: limits.maxEntries,
      maxTotalBytes: limits.maxTotalBytes,
    })
    stats.files += scan.files
    stats.directories += scan.directories
    stats.totalBytes += scan.totalBytes
    stats.skippedSymlinks += scan.skippedSymlinks
    stats.excluded += scan.excluded
    assertSelectionBudget(stats, limits)
    entries.push(...archiveEntries(fs, scan.plan, signal))
  }
  entries.push(...fileEntries)

  // Multi-selection archive name: `selection.zip`, since the first path's basename
  // would misdescribe an archive that holds more than that one item.
  const headers = downloadHeaders({
    contentType: 'application/zip',
    contentDispositionValue: contentDisposition('selection', 'zip'),
  })
  Object.assign(headers, archiveStatsHeaders(stats))
  if (headOnly) return new Response(null, { status: 200, headers })
  const { stream } = createZipStream(entries, {
    signal,
    compression,
    maxEntries: Math.min(limits.maxEntries, MAX_ZIP_ENTRIES),
  })
  return new Response(stream, { status: 200, headers })
}

/**
 * Refuse a scan that already exceeds a cap, before any response byte exists.
 * @param stats - the running scan statistics.
 * @param scope - `directory` for a single target, `selection` for a multi-path
 *   selection (SPEC.md §2.8).
 * @param limits - the effective `{ maxEntries, maxTotalBytes }` (SPEC.md §2.13/§2.14).
 * @throws {ScanLimitError} when entries or bytes exceed their cap.
 */
function assertScanBudget(stats, scope = 'directory', limits = { maxEntries: MAX_ENTRIES, maxTotalBytes: MAX_TOTAL_BYTES }) {
  if (stats.files + stats.directories > limits.maxEntries) {
    throw new ScanLimitError(limits.maxEntries, 'entries', scope)
  }
  if (stats.totalBytes > limits.maxTotalBytes) {
    throw new ScanLimitError(limits.maxTotalBytes, 'bytes', scope)
  }
}

/**
 * Read one file in bounded windows.
 *
 * `limit` is the size the response advertised; stopping there keeps the body
 * consistent with a `content-length` even when the file grows underneath the
 * read.
 * @param fs - the filesystem service.
 * @param target - the resolved file target.
 * @param limit - maximum bytes to read, or undefined to read to EOF.
 * @param signal - request cancellation.
 * @param offset - first byte to read; 0 for a whole file, the range start for a 206.
 * @returns the file's bytes, one window at a time.
 */
async function* readFileChunks(fs, target, limit, signal, offset = 0) {
  let position = offset
  let remaining = limit
  while (remaining === undefined || remaining > 0) {
    signal?.throwIfAborted()
    const length = remaining === undefined ? READ_CHUNK_BYTES : Math.min(READ_CHUNK_BYTES, remaining)
    const chunk = await fs.readByteRange(target, { offset: position, length }, signal)
    if (chunk.length === 0) return
    position += chunk.length
    if (remaining !== undefined) remaining -= chunk.length
    yield chunk
  }
}

/**
 * Adapt an async chunk source to a pull-driven `ReadableStream`.
 * @param chunks - the byte chunks.
 * @returns a stream that reads one chunk per consumer pull.
 */
function streamChunks(chunks) {
  const iterator = chunks[Symbol.asyncIterator]()
  return new ReadableStream(
    {
      async pull(controller) {
        const { value, done } = await iterator.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      async cancel(reason) {
        await iterator.return?.(reason)
      },
    },
    { highWaterMark: 1 },
  )
}

/**
 * Build one SPEC.md §2.6 error response.
 * @param error - the refusal or the unexpected failure.
 * @param signal - the request signal, used to report an aborted read honestly.
 * @returns the JSON error response.
 */
export function errorResponse(error, signal) {
  const refusal =
    error instanceof DownloadError
      ? error
      : new DownloadError(
          500,
          'read-failed',
          signal?.aborted === true ? 'the request was aborted before the download could start' : safeErrorMessage(error),
        )
  const body = JSON.stringify({ error: refusal.code, message: refusal.message, ...refusal.extra })
  return new Response(body, {
    status: refusal.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...refusal.headers,
    },
  })
}

/**
 * Turn a backend failure into the `read-failed` refusal.
 * @param error - the backend error.
 * @returns the refusal carrying a sanitized message.
 */
function readFailed(error) {
  return new DownloadError(500, 'read-failed', safeErrorMessage(error))
}

/**
 * Sanitize a backend error message for a response body.
 *
 * Only the message is used — never the stack — and it is flattened and bounded,
 * so a multi-line backend trace cannot leak through the error body.
 * @param error - the failure to describe.
 * @returns a single-line, bounded message.
 */
export function safeErrorMessage(error) {
  const raw = typeof error?.message === 'string' ? error.message : String(error ?? '')
  // eslint-disable-next-line no-control-regex -- control characters must not reach a header or body line
  const flattened = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (flattened === '') return 'the download failed while reading the target'
  return flattened.length <= MAX_ERROR_MESSAGE_LENGTH ? flattened : `${flattened.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
}
