import { basename as platformBasename } from 'node:path'

import { serviceOf } from './services.js'

/**
 * Path, scope, and header-name helpers for the download route.
 *
 * Everything here is pure or narrowly service-shaped:
 * - {@link resolveWorkspaceScope} implements SPEC.md §2.2 verbatim (live session
 *   header, then stored header, then the deployment fallback root).
 * - {@link inspectTarget} classifies the requested path through `fs.lstat`
 *   with a fallback for backends that resolve a listed child to its symlink
 *   target.
 * - {@link isTargetContained} applies the SPEC.md §2.3 directory fence.
 * - {@link downloadFilename} and {@link contentDisposition} sanitize the display
 *   name and build the RFC 5987 header (SPEC.md §2.4).
 */

/** Maximum length of the ASCII `filename=` fallback in content-disposition. */
export const MAX_ASCII_FILENAME_LENGTH = 100

/** Maximum length of the RFC 5987 `filename*` value. */
export const MAX_ENCODED_FILENAME_LENGTH = 400

/** Fallback display name when the target basename sanitizes to nothing. */
export const DEFAULT_FILENAME = 'download'

/** File extension appended to directory archives. */
export const ZIP_EXTENSION = '.zip'

/** Characters allowed literally inside an RFC 5987 `attr-char` value. */
const RFC5987_ATTR_CHAR = /^[A-Za-z0-9!#$&+\-.^_`|~]$/u

/**
 * Resolve the workspace root a download is scoped to (SPEC.md §2.2).
 *
 * Precedence is exactly the contract's: the live session header, then the
 * stored header of a cold session, then the deployment's fallback workspace
 * root. The fallback only stands in for a session that exists but carries no
 * `cwd` — a session no mounted store knows about is reported as absent so the
 * route can answer `404 session-not-found` (SPEC.md §2.2, last line). When the
 * deployment mounts no session store at all there is nothing to validate
 * against, so the fallback root is used instead of making the route useless;
 * that degraded mode is what `sessionsVerified` reports.
 * @param ctx - host context carrying `sessions`, `sessionPersistence`, and `sandboxPolicy`.
 * @param sessionId - the session id from the request.
 * @param signal - request cancellation for the persistence round-trip.
 * @returns `{ found: true, root, sessionsVerified }`, or `{ found: false }` when
 *   no session could be confirmed and no fallback root exists.
 */
export async function resolveWorkspaceScope(ctx, sessionId, signal) {
  const fallback = nonEmptyString(serviceOf(ctx, 'sandboxPolicy')?.workspaceRoot)
  const sessions = serviceOf(ctx, 'sessions')
  const persistence = serviceOf(ctx, 'sessionPersistence')
  const stores = []
  if (typeof sessions?.get === 'function') stores.push('live')
  if (typeof persistence?.stat === 'function') stores.push('stored')
  const liveHeader = readSessionHeader(sessions?.get?.(sessionId))
  if (liveHeader !== undefined) {
    const root = nonEmptyString(liveHeader.cwd) ?? fallback
    return root === undefined ? { found: false } : { found: true, root, sessionsVerified: true }
  }
  const storedHeader = await readStoredHeader(persistence, sessionId, signal)
  if (storedHeader !== undefined) {
    const root = nonEmptyString(storedHeader.cwd) ?? fallback
    return root === undefined ? { found: false } : { found: true, root, sessionsVerified: true }
  }
  if (stores.length === 0) return fallback === undefined ? { found: false } : { found: true, root: fallback, sessionsVerified: false }
  return { found: false }
}

/**
 * Read the stored header of a cold session without letting a backend failure
 * escape as an exception.
 * @param persistence - the session-persistence service, when mounted.
 * @param sessionId - the session id to look up.
 * @param signal - request cancellation.
 * @returns the persistence snapshot's header, or undefined when absent or unavailable.
 */
async function readStoredHeader(persistence, sessionId, signal) {
  if (persistence === undefined || persistence === null || typeof persistence.stat !== 'function') return undefined
  try {
    const snapshot = await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
    return readSessionHeader(snapshot)
  } catch {
    return undefined
  }
}

/**
 * Read a session's header from a live session, a persistence snapshot, or a bare header.
 * @param holder - a session, a snapshot, or a header object.
 * @returns the header object, or undefined when unavailable.
 */
function readSessionHeader(holder) {
  if (holder === undefined || holder === null) return undefined
  const header = holder.header ?? holder
  return header === undefined || header === null || typeof header !== 'object' ? undefined : header
}

/**
 * Whether a value is a non-empty string.
 * @param value - candidate.
 * @returns the string when non-empty, else undefined.
 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Classify the requested path with `lstat` semantics (SPEC.md §2.3).
 *
 * `fs.lstat` is the authoritative probe: it never follows the final path
 * component, so a symlink is reported as `symlink` even when it points at a
 * directory. Ancestor links need no special handling here — the backend's
 * `resolve` follows them to a stable target, which is what the directory fence
 * compares, and single-file downloads follow the same permission as preview.
 * @param fs - the resolved filesystem service (never a context property read).
 * @param targetPath - absolute or workspace-relative path from the request.
 * @param root - the resolved workspace root.
 * @param signal - request cancellation.
 * @returns `{ entry }` with `entry` absent when nothing exists at the path,
 *   or `{ error }` when the backend failed or the service is unavailable.
 */
export async function inspectTarget(fs, targetPath, root, signal) {
  if (fs === undefined || fs === null || typeof fs.lstat !== 'function') {
    return { error: new Error('the filesystem service is unavailable') }
  }
  try {
    const entry = await fs.lstat(targetPath, { cwd: root }, signal)
    return { entry: entry ?? undefined }
  } catch (error) {
    return { error }
  }
}

/**
 * Resolve a request path to the backend's stable target.
 * @param fs - the filesystem service.
 * @param targetPath - absolute or workspace-relative path.
 * @param root - the workspace root used for relative paths.
 * @param signal - request cancellation.
 * @returns the resolved target.
 */
export function resolveTarget(fs, targetPath, root, signal) {
  return fs.resolve(targetPath, { cwd: root, signal })
}

/**
 * Apply the SPEC.md §2.3 directory fence.
 * @param fs - the resolved filesystem service.
 * @param root - the workspace root from §2.2.
 * @param target - the resolved directory target.
 * @param signal - request cancellation.
 * @returns true when the workspace root contains the target.
 */
export async function isTargetContained(fs, root, target, signal) {
  const rootTarget = await fs.resolve(root, { cwd: root, signal })
  return fs.contains(rootTarget, target) === true
}

/**
 * Take the final path segment of a path in either separator spelling.
 * @param targetPath - absolute or relative request path.
 * @returns the trailing segment after dropping trailing separators.
 */
export function targetBasename(targetPath) {
  const trimmed = String(targetPath).replace(/[/\\]+$/u, '')
  if (trimmed === '') return ''
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return trimmed.slice(cut + 1)
}

/**
 * Take the final segment of a canonical backend path using the host platform's own
 * separator rules.
 *
 * Unlike {@link targetBasename}, which accepts either spelling for a request path, a
 * canonical path is a real host path: on POSIX a backslash is an ordinary filename
 * character, so `a\b.txt` is one segment (`a\b.txt`), not a path into `b.txt`.
 * @param canonicalPath - absolute path from the backend's `processPath`.
 * @returns the final segment.
 */
export function canonicalBasename(canonicalPath) {
  return platformBasename(String(canonicalPath ?? ''))
}

/**
 * Sanitize a raw basename into a safe attachment display name (SPEC.md §2.4).
 *
 * Separators and control characters are removed, dot-only names (`..`) and empty
 * results fall back to `download`, and the length is bounded.
 * @param raw - candidate name, usually {@link targetBasename}.
 * @returns a non-empty display name without separators or control characters.
 */
export function sanitizeFilename(raw) {
  const stripped = String(raw ?? '')
    // eslint-disable-next-line no-control-regex -- the control range is exactly what must go
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, '')
    .replace(/[/\\]/gu, '')
    .trim()
  const safe = stripped.replace(/^\.+$/u, '')
  if (safe === '') return DEFAULT_FILENAME
  return truncate(safe, MAX_ASCII_FILENAME_LENGTH)
}

/**
 * Truncate a name without splitting a surrogate pair.
 * @param value - the name to bound.
 * @param limit - maximum code units.
 * @returns the name, shortened when it exceeded the limit.
 */
function truncate(value, limit) {
  if (value.length <= limit) return value
  let cut = limit
  const last = value.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return value.slice(0, cut)
}

/**
 * Build the display filename for one download (SPEC.md §2.4).
 * @param rawBasename - the target's final path segment.
 * @param kind - `file` or `zip`.
 * @returns the sanitized name, with `.zip` appended for directory archives.
 */
export function downloadFilename(rawBasename, kind) {
  const base = sanitizeFilename(rawBasename)
  if (kind !== 'zip') return base
  const withoutExtension = base.toLowerCase().endsWith(ZIP_EXTENSION) ? base.slice(0, -ZIP_EXTENSION.length) : base
  return `${sanitizeFilename(withoutExtension)}${ZIP_EXTENSION}`
}

/**
 * Percent-encode one UTF-8 string for an RFC 5987 `filename*` value.
 *
 * `encodeURIComponent` already escapes everything outside RFC 5987
 * `attr-char`, except `'`, `(`, `)`, `*`, and `!`; the first three are escaped
 * here because they delimit the parameter itself, and `*`/`!` are escaped so
 * every attribute value reads the same way in every browser.
 * @param value - the raw filename.
 * @returns the encoded value, suitable for `filename*=UTF-8''<value>`.
 */
export function rfc5987Encode(value) {
  return encodeURIComponent(value).replace(/['()*!]/gu, (character) => {
    const code = character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
    return `%${code}`
  })
}

/**
 * Build a header-safe ASCII fallback for the `filename=` parameter.
 *
 * Non-ASCII characters become `_` so the quoted string is always a single-token
 * ASCII value; a client that understands `filename*` uses that instead.
 * @param value - the raw filename.
 * @returns the ASCII fallback.
 */
export function asciiFallbackFilename(value) {
  let out = ''
  for (const character of Array.from(value)) {
    out += RFC5987_ATTR_CHAR.test(character) || character === ' ' ? character : '_'
  }
  return truncate(out, MAX_ASCII_FILENAME_LENGTH)
}

/**
 * Build the `content-disposition` value for one download.
 * @param rawBasename - the target's final path segment.
 * @param kind - `file` or `zip`.
 * @returns an attachment header value with both the ASCII fallback and the
 *   RFC 5987 UTF-8 form.
 */
export function contentDisposition(rawBasename, kind) {
  const filename = downloadFilename(rawBasename, kind)
  const ascii = asciiFallbackFilename(filename)
  const encoded = truncate(rfc5987Encode(filename), MAX_ENCODED_FILENAME_LENGTH)
  // A trailing `%` from truncation would be an invalid escape; trim it.
  const safeEncoded = encoded.replace(/%[0-9A-F]?$/u, '')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${safeEncoded}`
}

/**
 * Build the common response headers every download carries (SPEC.md §2.4).
 * @param options - content type, and either a known length or the filename pair.
 * @returns the header record.
 */
export function downloadHeaders({ contentType, contentLength, contentDispositionValue }) {
  const headers = {
    'content-type': contentType,
    'content-disposition': contentDispositionValue,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  }
  if (contentLength !== undefined) headers['content-length'] = String(contentLength)
  return headers
}
