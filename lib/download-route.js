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
 */

import { join as joinPath } from 'node:path'

import {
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

/** Largest single file a download will serve (SPEC.md §2.5). */
export const MAX_FILE_BYTES = 512 * 1024 * 1024
/** Largest number of ZIP entries (files plus directories) a directory may produce. */
export const MAX_ENTRIES = 20000
/** Largest total uncompressed size a directory archive may carry. */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
/** Streaming read window (SPEC.md §2.5). */
export const READ_CHUNK_BYTES = 1024 * 1024

/** Response header reporting how many symbolic links the archive skipped. */
export const SKIPPED_SYMLINKS_HEADER = 'x-workspace-download-skipped-symlinks'

/** Accepted `kind` query values. */
export const DOWNLOAD_KINDS = ['auto', 'file', 'zip']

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
   */
  constructor(status, code, message, extra = {}) {
    super(message)
    this.name = 'DownloadError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

/**
 * Build the plugin's route handler.
 * @param ctx - host context carrying `fs` and, when mounted, `sessions`,
 *   `sessionPersistence`, and `sandboxPolicy`.
 * @returns an async Fetch handler for `GET|HEAD /api/workspace.download`.
 */
export function createDownloadHandler(ctx) {
  return async function download(request) {
    const headOnly = request.method === 'HEAD'
    const response = await buildDownloadResponse(ctx, request, { headOnly })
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
  let params
  try {
    params = parseDownloadParams(request.url)
  } catch (error) {
    return errorResponse(error)
  }
  try {
    return await routeDownload(ctx, params, request, options.headOnly === true)
  } catch (error) {
    return errorResponse(error, request.signal)
  }
}

/**
 * Parse and validate the query parameters (SPEC.md §2.1).
 * @param requestUrl - the request URL.
 * @returns the validated parameters.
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
  const targetPath = url.searchParams.get('path')
  if (targetPath === null || targetPath.length === 0) {
    throw new DownloadError(400, 'invalid-params', 'path is required')
  }
  if (targetPath.length > MAX_PATH_LENGTH || CONTROL_CHARACTERS.test(targetPath)) {
    throw new DownloadError(400, 'invalid-params', 'path must not contain control characters or be excessively long')
  }
  const rawKind = url.searchParams.get('kind')
  const kind = rawKind === null || rawKind === '' ? 'auto' : rawKind
  if (!DOWNLOAD_KINDS.includes(kind)) {
    throw new DownloadError(400, 'invalid-params', `kind must be one of ${DOWNLOAD_KINDS.join(', ')}`)
  }
  return { sessionId, path: targetPath, kind }
}

/**
 * Run the SPEC.md §2.3 target matrix for one validated request.
 * @param ctx - host context.
 * @param params - validated query parameters.
 * @param request - the Fetch request (for its abort signal).
 * @returns the file or archive response.
 */
async function routeDownload(ctx, params, request, headOnly) {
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
  const inspected = await inspectTarget(fs, params.path, scope.root, signal)
  if (inspected.error !== undefined) {
    throw readFailed(inspected.error)
  }
  const entry = inspected.entry
  if (entry === undefined) {
    throw new DownloadError(404, 'not-found', `no entry at "${params.path}"`)
  }
  const action = decideAction(entry.type, params.kind, params.path)
  if (action === 'file') return fileDownload(fs, params, scope.root, signal, headOnly)
  return zipDownload(fs, params, scope.root, signal, headOnly)
}

/**
 * Apply the SPEC.md §2.3 action table.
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
 * Build one regular-file download.
 * @param fs - the resolved filesystem service.
 * @param params - validated parameters.
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @returns the streamed file response.
 */
async function fileDownload(fs, params, root, signal, headOnly) {
  const target = await resolveTarget(fs, params.path, root, signal)
  const info = await fs.stat(target, signal)
  if (info === undefined) throw new DownloadError(404, 'not-found', `no entry at "${params.path}"`)
  if (info.type !== 'file') {
    throw new DownloadError(409, 'not-regular-file', `"${params.path}" is a ${info.type}`, { kind: info.type })
  }
  // Fail closed: without a size the route cannot prove the file fits the cap,
  // and reading to EOF to find out would already be the download (SPEC.md §2.5).
  if (info.size === undefined || info.size > MAX_FILE_BYTES) {
    throw new DownloadError(413, 'too-large', `"${params.path}" exceeds the ${MAX_FILE_BYTES} byte download limit`, {
      limit: MAX_FILE_BYTES,
    })
  }
  const headers = downloadHeaders({
    contentType: 'application/octet-stream',
    contentLength: info.size,
    contentDispositionValue: contentDisposition(targetBasename(params.path), 'file'),
  })
  return new Response(headOnly ? null : streamChunks(readFileChunks(fs, target, info.size, signal)), {
    status: 200,
    headers,
  })
}

/**
 * Build one directory archive download: fence, pre-scan, caps, then stream.
 * @param fs - the resolved filesystem service.
 * @param params - validated parameters.
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @returns the streamed ZIP response.
 */
async function zipDownload(fs, params, root, signal, headOnly) {
  const target = await resolveTarget(fs, params.path, root, signal)
  if (!(await isTargetContained(fs, root, target, signal))) {
    throw new DownloadError(403, 'outside-workspace', `"${params.path}" is outside the workspace`)
  }
  const scan = await scanDirectory(fs, root, target, signal)
  const headers = downloadHeaders({
    contentType: 'application/zip',
    contentDispositionValue: contentDisposition(targetBasename(params.path), 'zip'),
  })
  headers[SKIPPED_SYMLINKS_HEADER] = String(scan.skippedSymlinks)
  if (headOnly) return new Response(null, { status: 200, headers })
  const { stream } = createZipStream(scan.entries, {
    signal,
    maxEntries: Math.min(MAX_ENTRIES, MAX_ZIP_ENTRIES),
  })
  return new Response(stream, { status: 200, headers })
}

/**
 * A refusal raised while walking a directory: it must be answered before any
 * response body byte is produced.
 */
export class ScanLimitError extends DownloadError {
  /**
   * @param limit - the cap that was exceeded.
   * @param what - `entries` or `bytes`.
   */
  constructor(limit, what) {
    super(
      413,
      'too-large',
      what === 'entries'
        ? `the directory exceeds the ${limit} entry download limit`
        : `the directory exceeds the ${limit} byte download limit`,
      { limit },
    )
    this.name = 'ScanLimitError'
  }
}

/**
 * Walk a directory tree and collect the archive plan before any byte is sent.
 *
 * Ordering follows SPEC.md §3: at every level the directories come first in
 * code-point name order, then the files in name order (depth-first). Symbolic
 * links are never followed — `lstat` is the probe — and are counted for the
 * response header. Both caps abort the walk as soon as they are exceeded, so an
 * enormous tree costs bounded work and no response body.
 * @param fs - the filesystem service.
 * @param root - the workspace root (base for relative paths).
 * @param target - the fenced directory target.
 * @param signal - request cancellation.
 * @returns the ordered archive entries and the scan statistics.
 * @throws {ScanLimitError} when the entry or byte cap is exceeded.
 */
export async function scanDirectory(fs, root, target, signal) {
  const entries = []
  const stats = { files: 0, directories: 0, totalBytes: 0, skippedSymlinks: 0, skippedOther: 0 }
  const archiveNames = new Set()
  const absoluteRoot = fs.processPath(target)

  /**
   * Visit one directory, appending its subtree in archive order.
   * @param dirTarget - the resolved directory.
   * @param dirAbsolute - its path in the backend's world.
   * @param prefix - archive-relative prefix ('' at the download root).
   */
  async function visit(dirTarget, dirAbsolute, prefix) {
    signal?.throwIfAborted()
    const children = await fs.listDir(dirTarget, signal)
    const directories = []
    const files = []
    for (const child of children) {
      signal?.throwIfAborted()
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
      const relativeName = prefix === '' ? segment : `${prefix}/${segment}`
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
      assertScanBudget(stats)
      entries.push({ type: 'directory', name: directory.archiveName })
      await visit(directory.target, directory.absolute, directory.relativeName)
    }
    for (const file of files) {
      stats.files += 1
      stats.totalBytes += file.size ?? 0
      assertScanBudget(stats)
      entries.push({
        type: 'file',
        name: file.archiveName,
        size: file.size,
        open: () => readFileChunks(fs, file.target, undefined, signal),
      })
    }
  }

  await visit(target, absoluteRoot, '')
  return { entries, ...stats }
}

/**
 * Refuse a scan that already exceeds a cap, before any response byte exists.
 * @param stats - the running scan statistics.
 * @throws {ScanLimitError} when entries or bytes exceed their cap.
 */
function assertScanBudget(stats) {
  if (stats.files + stats.directories > MAX_ENTRIES) throw new ScanLimitError(MAX_ENTRIES, 'entries')
  if (stats.totalBytes > MAX_TOTAL_BYTES) throw new ScanLimitError(MAX_TOTAL_BYTES, 'bytes')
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
 * @returns the file's bytes, one window at a time.
 */
async function* readFileChunks(fs, target, limit, signal) {
  let offset = 0
  while (limit === undefined || offset < limit) {
    signal?.throwIfAborted()
    const length = limit === undefined ? READ_CHUNK_BYTES : Math.min(READ_CHUNK_BYTES, limit - offset)
    const chunk = await fs.readByteRange(target, { offset, length }, signal)
    if (chunk.length === 0) return
    offset += chunk.length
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
