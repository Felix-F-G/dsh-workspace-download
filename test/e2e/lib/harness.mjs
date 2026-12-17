/**
 * Shared helpers for the isolated-instance e2e suite.
 *
 * Everything here talks to `127.0.0.1:46050` only (the QA instance started by
 * `scripts/qa-boot.sh`), reusing the cookie jar and context that
 * `scripts/qa-e2e.sh` exports. The suite never spawns or stops the server, so
 * the same files also run against a manually started instance.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleepMs } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

/** Repository root (resolved from this file, not from `cwd`). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
/** Isolated QA data root; every fixture lives below it.
 *
 * Outside the repository on purpose: fixtures include tens of thousands of files
 * and multi-gigabyte sparse files, and a real "download the workspace" request
 * would otherwise hit the route's own caps. `scripts/qa-e2e.sh` exports QA_DIR.
 */
export const QA = process.env.QA_DIR ?? path.join(process.env.TMPDIR ?? '/tmp', 'dsh-wd-qa')

/** Base URL of the QA instance (`QA_BASE_URL` is set by `scripts/qa-e2e.sh`). */
export const BASE_URL = (process.env.QA_BASE_URL ?? 'http://127.0.0.1:46050').replace(/\/+$/u, '')
/** Cookie jar holding the launch-token exchange. */
export const COOKIE_JAR = process.env.QA_COOKIE_JAR ?? path.join(QA, 'cookies.txt')
/** Per-run scratch directory for downloaded artifacts. */
export const ARTIFACTS = process.env.QA_ARTIFACTS ?? path.join(QA, 'e2e-artifacts')

/** Route under test. */
export const ROUTE = '/api/workspace.download'

/** Limits from SPEC §2.5, restated here so a drifted route is caught. */
export const LIMITS = {
  maxFileBytes: 512 * 1024 * 1024,
  maxEntries: 20000,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
}

/** Fixture manifest written by `scripts/qa-fixtures.mjs`. */
export function fixtures() {
  return JSON.parse(readFileSync(path.join(QA, 'fixtures.json'), 'utf8'))
}

/**
 * One HTTP request through the cookie jar.
 * @param url - absolute URL or path below {@link BASE_URL}.
 * @param options - `method`, extra `headers`, `body`, and whether to send cookies.
 * @returns status, lower-cased headers (`get(name)`), and the raw body buffer.
 */
export async function request(url, options = {}) {
  const { method = 'GET', headers = {}, body, cookies = true, timeoutSeconds = 60 } = options
  const isHead = method === 'HEAD'
  const args = ['-sS', '--max-time', String(timeoutSeconds)]
  if (isHead) args.push('-I')
  else args.push('-X', method, '-D', '-', '-o', '-')
  if (cookies) args.push('-b', COOKIE_JAR, '-c', COOKIE_JAR)
  for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`)
  if (body !== undefined) args.push('--data-binary', body)
  args.push(url.startsWith('http') ? url : `${BASE_URL}${url}`)

  let raw
  try {
    raw = execFileSync('curl', args, { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' })
  } catch (error) {
    const stderr = String(error.stderr ?? '')
    throw new Error(`curl failed for ${method} ${url}: ${stderr.trim()}`)
  }
  const separator = raw.indexOf('\r\n\r\n')
  if (separator < 0) throw new Error(`no header/body separator from ${method} ${url}`)
  const headerText = raw.subarray(0, separator).toString('latin1')
  const bodyBuffer = isHead ? Buffer.alloc(0) : raw.subarray(separator + 4)
  const statusLine = headerText.split('\r\n')[0] ?? ''
  const status = Number(statusLine.split(' ')[1])
  const head = new Map()
  for (const line of headerText.split('\r\n').slice(1)) {
    const at = line.indexOf(':')
    if (at < 0) continue
    const name = line.slice(0, at).trim().toLowerCase()
    const value = line.slice(at + 1).trim()
    head.set(name, head.has(name) ? `${head.get(name)}, ${value}` : value)
  }
  return {
    status,
    headers: head,
    header: (name) => head.get(name.toLowerCase()),
    text: () => bodyBuffer.toString('utf8'),
    bytes: bodyBuffer,
  }
}

/**
 * Build a download URL with the given query parameters.
 * @param params - query parameters, already-encoded values are the caller's job.
 * @returns path plus query string, relative to {@link BASE_URL}.
 */
export function downloadUrl(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    search.set(key, value)
  }
  return `${ROUTE}?${search.toString()}`
}

/**
 * Decode a `content-disposition` value into its ASCII fallback and RFC 5987 name.
 * @param value - raw header value.
 * @returns `{ fallback, extended }`, each `undefined` when absent.
 */
export function parseDisposition(value) {
  if (!value) return { fallback: undefined, extended: undefined }
  const fallback = /filename="([^"]*)"/u.exec(value)?.[1]
  const extendedRaw = /filename\*=UTF-8''([^;]+)/iu.exec(value)?.[1]
  let extended
  if (extendedRaw !== undefined) {
    try {
      extended = decodeURIComponent(extendedRaw)
    } catch {
      extended = `__undecodable__:${extendedRaw}`
    }
  }
  return { fallback, extended }
}

/**
 * Parse the page boot graph (`window["__DSH_BOOT__"]` / `globalThis["__DSH_BOOT__"]`).
 * @param html - page HTML.
 * @returns parsed boot object.
 */
export function parseBootGraph(html) {
  const marker = /(?:window|globalThis)\["__DSH_BOOT__"\]\s*=\s*/u.exec(html)
  if (!marker) throw new Error('page HTML has no __DSH_BOOT__ assignment')
  const start = marker.index + marker[0].length
  let depth = 0
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return JSON.parse(html.slice(start, index + 1))
    }
  }
  throw new Error('unterminated __DSH_BOOT__ payload')
}

/** Fetch the authenticated page and return its boot graph.
 * @returns parsed boot payload.
 */
export async function bootGraph() {
  const response = await request('/')
  if (response.status !== 200) throw new Error(`GET / returned ${response.status}`)
  return parseBootGraph(response.text())
}

/**
 * Run one `scripts/qa-boot.sh` action.
 * @param action - `start`, `stop`, or `status`.
 * @returns stdout text.
 */
export function qaBoot(action) {
  const script = path.join(ROOT, 'scripts', 'qa-boot.sh')
  return execFileSync(script, [action], { encoding: 'utf8', timeout: 120000 })
}

/**
 * Exchange the current launch token for the HttpOnly auth cookie.
 * `scripts/qa-boot.sh start` writes the token-bearing URL to `.qa/dsh.url`; the
 * page answers 303 with `set-cookie`, which curl persists into the cookie jar.
 * @returns the token that was exchanged.
 */
export async function exchangeLaunchToken({ attempts = 5, delayMs = 500 } = {}) {
  const url = readFileSync(path.join(QA, 'dsh.url'), 'utf8').trim()
  const token = new URL(url).searchParams.get('token') ?? ''
  let last = { status: 0, stderr: '' }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = run('curl', ['-sS', '--max-time', '10', '-c', COOKIE_JAR, '-o', '/dev/null', '-w', '%{http_code}', url])
    const status = Number(result.stdout.toString('utf8'))
    const stderr = result.stderr.toString('utf8')
    last = { status: status || 0, stderr }
    if (status === 303) return token
    // Connection-level failures (7 refused, 35 TLS handshake, 56 reset mid-reply)
    // mean the listener or the token handler is not accepting yet: retry briefly.
    // Any HTTP answer (even a wrong one) is a real result and is not retried.
    if (status !== 0 || !/: \(\d+\)/.test(stderr) || attempt === attempts) break
    if (delayMs > 0) await sleepMs(delayMs)
  }
  throw new Error(`launch-token exchange returned ${last.status} (expected 303) after retries; url=${url}\n${last.stderr}`)
}

/** Interval between HTML re-reads when waiting for a boot marker. */
const MARKER_POLL_MS = 150

/**
 * Parse the `filesTree` boot marker the host injects into the page `<head>`.
 *
 * The host half pushes `{ kind: 'global', name: '__DSH_WORKSPACE_DOWNLOAD__', value:
 * { filesTree } }` through `webserver/index-inject`; the page renders it as
 * `<script>globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}</script>`.
 * @param html - page HTML.
 * @returns `{ filesTree, raw }` for the last assignment on the page, or `undefined`
 *   when the page carries no marker at all.
 */
/** The client settings the host boot marker carries by default (v0.9.0). */
export const DEFAULT_MARKER_SETTINGS = { precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' }

/**
 * The exact JSON the host injects for a filesTree mode plus optional settings.
 * @param filesTree - `safe` or `takeover`.
 * @param overrides - settings that differ from the defaults.
 * @returns the exact marker JSON string.
 */
export function markerRaw(filesTree, overrides = {}) {
  return JSON.stringify({ filesTree, ...DEFAULT_MARKER_SETTINGS, ...overrides })
}

export function parseFilesTreeMarker(html) {
  const pattern = /globalThis\["__DSH_WORKSPACE_DOWNLOAD__"\]\s*=\s*(\{[^<]*?\})/gu
  let match
  let raw
  while ((match = pattern.exec(html)) !== null) raw = match[1]
  if (raw === undefined) return { present: false, filesTree: undefined, raw: undefined }
  let filesTree
  try {
    filesTree = JSON.parse(raw)?.filesTree
  } catch {
    filesTree = undefined
  }
  return { present: true, filesTree, raw }
}

/**
 * Wait until the page HTML carries a `filesTree` boot marker equal to `expected`.
 *
 * A profile-patch edit reaches the running instance through HMR: the page keeps the
 * previous marker for a short window after the file changes, so a single immediate
 * read can race the reload. Poll until the requested value shows up or `timeoutMs`
 * expires, and keep the last observed marker for the failure message.
 * @param expected - `safe` or `takeover`.
 * @param options - `timeoutMs` (default 10000), `pollMs` (default 150).
 * @returns the matched marker plus how long it took, in milliseconds.
 */
export async function waitForFilesTreeMarker(expected, { timeoutMs = 10000, pollMs = MARKER_POLL_MS } = {}) {
  const started = Date.now()
  let last = { present: false, filesTree: undefined, raw: undefined }
  for (;;) {
    const response = await request('/')
    if (response.status === 200) {
      last = parseFilesTreeMarker(response.text())
      if (last.present && last.filesTree === expected) {
        return { ...last, waitedMs: Date.now() - started }
      }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(
        `boot marker never carried filesTree=${expected} within ${timeoutMs}ms; ` +
          `last seen: ${last.present ? last.raw : '(no __DSH_WORKSPACE_DOWNLOAD__ marker in the page HTML)'}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/**
 * Fetch a plugin's client bundle through the combo URL from the boot graph.
 * @param boot - parsed boot payload.
 * @param id - plugin id.
 * @returns entry plus bundle text.
 */
export async function pluginBundle(boot, id = 'dsh-workspace-download') {
  const entry = (boot.entries ?? []).find((candidate) => candidate.id === id)
  if (!entry) throw new Error(`boot graph has no entry for ${id}`)
  const response = await request(`/${entry.url.replace(/^\/+/u, '')}`)
  return { entry, status: response.status, text: response.text(), contentType: response.header('content-type') }
}

/** SHA-256 hex digest of a buffer. */
export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** SHA-256 hex digest of a file on disk. */
export function fileSha256(absolute) {
  return sha256(readFileSync(absolute))
}

/**
 * Run a command, returning captured output instead of throwing.
 * @param command - executable.
 * @param args - arguments.
 * @param options - `input` buffer and `cwd`.
 * @returns exit status plus decoded stdout/stderr.
 */
export function run(command, args, options = {}) {
  try {
    const stdout = execFileSync(command, args, {
      input: options.input,
      cwd: options.cwd,
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
    })
    return { status: 0, stdout, stderr: Buffer.alloc(0) }
  } catch (error) {
    return {
      status: error.status ?? -1,
      stdout: error.stdout ?? Buffer.alloc(0),
      stderr: error.stderr ?? Buffer.alloc(0),
    }
  }
}

/**
 * Parse `unzip -Z1` output into entry names.
 * @param zipPath - archive on disk.
 * @returns entry names in archive order.
 */
export function listZipEntries(zipPath) {
  const result = run('unzip', ['-Z1', zipPath])
  if (result.status !== 0) throw new Error(`unzip -Z1 failed: ${result.stderr.toString('utf8')}`)
  return result.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
}

/**
 * Extract an archive into `target` and return the entry names it created.
 * Succeeds only when every entry extracts cleanly, which catches mojibake names
 * that `unzip -t` alone would not.
 * @param zipPath - archive on disk.
 * @param target - empty directory to extract into.
 * @returns sorted relative paths present after extraction.
 */
export function extractZip(zipPath, target) {
  const result = run('unzip', ['-q', '-o', zipPath, '-d', target])
  if (result.status !== 0) throw new Error(`unzip failed: ${result.stderr.toString('utf8')}`)
  const listed = run('find', ['.', '-mindepth', '1'], { cwd: target })
  if (listed.status !== 0) throw new Error(`find failed: ${listed.stderr.toString('utf8')}`)
  return listed.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^\.\//u, ''))
    .sort()
}
