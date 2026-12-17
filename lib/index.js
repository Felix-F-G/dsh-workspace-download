/**
 * Host half of the workspace download plugin.
 *
 * Registers one authenticated exact Fetch route on the shared API channel. The
 * Connection service owns browser authentication and Host/Origin trust; only owner
 * Peers reach this handler, so the plugin never re-implements admission and never
 * widens it (SPEC.md §2, AGENTS.md hard constraint 2).
 *
 * Startup is all-or-nothing (SPEC.md §4.4): a deployment that does not mount the
 * Connection fetch registry is only warned about, never thrown from, so this plugin
 * cannot break host boot. The filesystem is deliberately not checked here: the
 * handler resolves it per request, so a deployment that activates `fs` after this
 * plugin still gets a working route (and a missing `fs` answers 500 read-failed).
 *
 * The browser half cannot read the host loader's config: the client boot graph carries
 * no config, and `apply(ctx, config)` there receives `undefined`. This plugin therefore
 * delivers the boot-time settings (`filesTree`, `precheckEntries`, `precheckBytes`,
 * `compression`) through `webserver/index-inject`: one
 * `kind: 'global'` row assigns `globalThis.__DSH_WORKSPACE_DOWNLOAD__`, which the page
 * renders as a `<head>` script before the deferred shell module and the client bundles run
 * (the same mechanism `ui-theme` uses for its palette). The row is injected in both modes;
 * any value other than `safe`/`takeover` falls back to `safe` with a warning.
 *
 * Cordis access rules: `inject` lists only what `apply` itself genuinely cannot
 * work without. Every other service is read through `ctx.get(name)`, which needs no
 * inject declaration and returns `undefined` when the service is not ACTIVE. Reading
 * `ctx.fs` as a property without declaring `fs` in `inject` throws
 * `cannot get property "fs" without inject`, which aborts the whole fiber —
 * including the route registration — so the property form is never used outside the
 * declared list.
 */

import {
  createDownloadHandler,
  DOWNLOAD_PATH,
  MAX_CONFIGURED_BYTES,
  MAX_CONFIGURED_ENTRIES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MIN_MAX_ENTRIES,
  normalizeByteLimit,
  normalizeMaxEntries,
} from './download-route.js'
import { serviceOf } from './services.js'

/** Cordis plugin name. */
export const name = 'workspace-download'

/** Host services this plugin requires; the route is meaningless without Connection. */
export const inject = ['connection']

/** Services the route consults per request; all optional, resolved through `ctx.get`. */
export const OPTIONAL_SERVICES = ['fs', 'sessions', 'sessionPersistence', 'sandboxPolicy']

/** Boot-time global the page receives, read by the browser half to pick the files tree mode. */
export const BOOT_MARKER_GLOBAL = '__DSH_WORKSPACE_DOWNLOAD__'

/** The only accepted `filesTree` values; anything else falls back to `safe`. */
export const FILES_TREE_MODES = ['safe', 'takeover']

/** Default large-archive confirmation thresholds (v0.9.0, SPEC.md §4.7). */
export const DEFAULT_PRECHECK_ENTRIES = 5000
/** Default large-archive confirmation threshold in bytes (v0.9.0). */
export const DEFAULT_PRECHECK_BYTES = 1024 * 1024 * 1024

/** The only accepted `compression` defaults (v0.9.0, SPEC.md §2.15). */
export const COMPRESSION_MODES = ['deflate', 'store']

export { DOWNLOAD_PATH, serviceOf }

/**
 * Read the one boot-time switch from the plugin's profile config.
 * @param config - the loader config handed to `apply`; absent when the row has none.
 * @returns `'safe'` or `'takeover'`.
 */
export function filesTreeMode(config) {
  if (config === undefined || config === null) return 'safe'
  const value = config.filesTree
  if (value === undefined) return 'safe'
  return value === 'takeover' ? 'takeover' : 'safe'
}

/**
 * Resolve the effective entry cap from the row's config (SPEC.md §2.13).
 *
 * `config.maxEntries` must be an integer in 1..65535; an absent value silently
 * keeps the default, an invalid one warns and also keeps the default (the plugin
 * never fails startup over configuration).
 * @param ctx - host context, for the warning.
 * @param config - the loader config handed to `apply`; absent when the row has none.
 * @returns the effective entry cap.
 */
export function configuredMaxEntries(ctx, config) {
  const raw = config !== undefined && config !== null ? config.maxEntries : undefined
  if (raw === undefined) return MAX_ENTRIES
  const value = normalizeMaxEntries(raw)
  if (value === undefined) {
    warn(
      ctx,
      `the maxEntries config value must be an integer between ${MIN_MAX_ENTRIES} and ${MAX_CONFIGURED_ENTRIES}; using ${MAX_ENTRIES}`,
    )
    return MAX_ENTRIES
  }
  return value
}

/**
 * Resolve one configured byte cap from the row's config (SPEC.md §2.14).
 *
 * `config.maxFileBytes` / `config.maxTotalBytes` must be integers in 1..2^53-1; an
 * absent value silently keeps the default, an invalid one warns and also keeps the
 * default (the plugin never fails startup over configuration).
 * @param ctx - host context, for the warning.
 * @param config - the loader config handed to `apply`; absent when the row has none.
 * @param field - `maxFileBytes` or `maxTotalBytes`.
 * @param fallback - the default cap.
 * @returns the effective byte cap.
 */
export function configuredByteLimit(ctx, config, field, fallback) {
  const raw = config !== undefined && config !== null ? config[field] : undefined
  if (raw === undefined) return fallback
  const value = normalizeByteLimit(raw)
  if (value === undefined) {
    warn(
      ctx,
      `the ${field} config value must be an integer between 1 and ${MAX_CONFIGURED_BYTES}; using ${fallback}`,
    )
    return fallback
  }
  return value
}

/**
 * Resolve every configured cap from the row's config (SPEC.md §2.13/§2.14).
 * @param ctx - host context, for warnings.
 * @param config - the loader config handed to `apply`; absent when the row has none.
 * @returns the effective `{ maxEntries, maxFileBytes, maxTotalBytes }`.
 */
export function configuredLimits(ctx, config) {
  return {
    maxEntries: configuredMaxEntries(ctx, config),
    maxFileBytes: configuredByteLimit(ctx, config, 'maxFileBytes', MAX_FILE_BYTES),
    maxTotalBytes: configuredByteLimit(ctx, config, 'maxTotalBytes', MAX_TOTAL_BYTES),
  }
}

/**
 * Whether a positive safe integer (a precheck threshold candidate).
 * @param value - the raw value.
 * @returns true for an integer in 1..2^53-1.
 */
function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/**
 * Resolve the large-archive confirmation thresholds from the row's config
 * (v0.9.0, SPEC.md §4.7).
 *
 * `config.precheckEntries` / `config.precheckBytes` must be positive safe integers;
 * absent keeps the defaults (5000 entries / 1 GiB), an invalid value warns and keeps
 * the default (configuration never fails startup).
 * @param ctx - host context, for warnings.
 * @param config - the loader config handed to `apply`; absent when the row has none.
 * @returns the effective `{ precheckEntries, precheckBytes }`.
 */
export function configuredPrecheck(ctx, config) {
  const entriesRaw = config !== undefined && config !== null ? config.precheckEntries : undefined
  const bytesRaw = config !== undefined && config !== null ? config.precheckBytes : undefined
  let precheckEntries = DEFAULT_PRECHECK_ENTRIES
  let precheckBytes = DEFAULT_PRECHECK_BYTES
  if (entriesRaw !== undefined) {
    if (isPositiveInteger(entriesRaw)) precheckEntries = entriesRaw
    else warn(ctx, `the precheckEntries config value must be a positive integer; using ${DEFAULT_PRECHECK_ENTRIES}`)
  }
  if (bytesRaw !== undefined) {
    if (isPositiveInteger(bytesRaw)) precheckBytes = bytesRaw
    else warn(ctx, `the precheckBytes config value must be a positive integer; using ${DEFAULT_PRECHECK_BYTES}`)
  }
  return { precheckEntries, precheckBytes }
}

/**
 * Resolve the default ZIP compression from the row's config (v0.9.0, SPEC.md §2.15).
 *
 * `config.compression` is `'deflate'` (default) or `'store'`; anything else warns and
 * keeps `'deflate'`. The download page's own toggle still overrides this default.
 * @param ctx - host context, for warnings.
 * @param config - the loader config handed to `apply`; absent when the row has none.
 * @returns `'deflate'` or `'store'`.
 */
export function configuredCompression(ctx, config) {
  const raw = config !== undefined && config !== null ? config.compression : undefined
  if (raw === undefined) return 'deflate'
  if (raw === 'deflate' || raw === 'store') return raw
  warn(ctx, `the compression config value is not one of ${COMPRESSION_MODES.join('|')}; using deflate`)
  return 'deflate'
}

/**
 * Whether a `filesTree` value is one this plugin accepts; `undefined` means "not set".
 * @param value - the raw config value.
 * @returns true for an accepted value or absence.
 */
export function isAcceptedFilesTreeValue(value) {
  return value === undefined || FILES_TREE_MODES.includes(value)
}

/**
 * Register the download route.
 *
 * The handler receives the context and resolves services per request, so a service
 * replaced or restarted after registration (Cordis allows both) is picked up
 * instead of pinning a stale instance.
 * @param ctx - host context carrying the Connection service.
 * @param config - the row's loader config (`filesTree`, `maxEntries`, `maxFileBytes`,
 *   `maxTotalBytes`, `precheckEntries`, `precheckBytes`, `compression`); optional.
 */
export function apply(ctx, config) {
  let limits = { maxEntries: MAX_ENTRIES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES }
  try {
    limits = configuredLimits(ctx, config)
  } catch {
    limits = { maxEntries: MAX_ENTRIES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES }
  }
  // The boot marker is independent of the route registry: it is its own guard so a
  // missing Connection still tells the browser which tree mode this row asked for, plus
  // the client-side settings (v0.9.0: precheck thresholds and the default compression).
  try {
    const raw = config !== undefined && config !== null ? config.filesTree : undefined
    if (!isAcceptedFilesTreeValue(raw)) {
      warn(ctx, `the filesTree config value is not one of ${FILES_TREE_MODES.join('|')}; using safe`)
    }
    const mode = filesTreeMode(config)
    let precheck = { precheckEntries: DEFAULT_PRECHECK_ENTRIES, precheckBytes: DEFAULT_PRECHECK_BYTES }
    let compression = 'deflate'
    try {
      precheck = configuredPrecheck(ctx, config)
      compression = configuredCompression(ctx, config)
    } catch {
      // Configuration problems never fail startup: keep the defaults.
    }
    // `ctx.on` is a built-in Cordis event subscription (no inject declaration needed);
    // its disposer rides `ctx.effect` so a plugin reload drops the old listener.
    ctx.effect(
      () =>
        ctx.on('webserver/index-inject', (table) => {
          table.push({
            kind: 'global',
            name: BOOT_MARKER_GLOBAL,
            value: {
              filesTree: mode,
              precheckEntries: precheck.precheckEntries,
              precheckBytes: precheck.precheckBytes,
              compression,
            },
          })
        }),
      'workspace-download: boot marker',
    )
  } catch (error) {
    warn(ctx, `the boot marker could not be registered: ${errorText(error)}`)
  }
  // Everything below runs inside one guard: a property read can throw too (Cordis'
  // dynamic context proxy refuses undeclared services), `register` throws when another
  // plugin already owns the path, and an uncaught throw fails this plugin's fiber while
  // host startup is all-or-nothing (AGENTS.md hard constraint 1).
  try {
    const connection = serviceOf(ctx, 'connection')
    const fetchRegistry = connection?.fetch
    if (fetchRegistry === undefined || fetchRegistry === null || typeof fetchRegistry.register !== 'function') {
      warn(ctx, 'the connection fetch registry is unavailable; the download route is not registered')
      return
    }
    ctx.effect(
      () =>
        fetchRegistry.register({
          path: DOWNLOAD_PATH,
          methods: ['GET', 'HEAD'],
          requestBody: 'buffered',
          fetch: createDownloadHandler(ctx, limits),
        }),
      'workspace-download: download route',
    )
  } catch (error) {
    warn(ctx, `the download route could not be registered: ${errorText(error)}`)
  }
}

/**
 * One error's message, without a stack, for a degradation log line.
 * @param error - the thrown value.
 * @returns a single-line description.
 */
function errorText(error) {
  if (error === undefined || error === null) return 'unknown error'
  const message = typeof error === 'object' && error !== null && typeof error.message === 'string'
    ? error.message
    : String(error)
  return message.replace(/[\u0000-\u001f\u007f]+/gu, ' ').slice(0, 300)
}

/**
 * Report a degraded startup without failing it.
 *
 * `ctx.logger` is the one built-in property Cordis exposes without an inject
 * declaration (`Reflect.has` on the root context), so it is read directly rather
 * than through `ctx.get`: the logger is not a service-store entry.
 * @param ctx - host context, for its logger when mounted.
 * @param message - the human-readable reason.
 */
function warn(ctx, message) {
  try {
    const logger = ctx?.logger
    if (logger !== undefined && logger !== null && typeof logger.warn === 'function') logger.warn(message)
  } catch {
    // A logger that throws must not break startup either.
  }
  // v0.8.0: the web composition does not export plugin `logger.warn` output to the
  // host log (the boot exporter only reports activation failures), so a config
  // fallback would otherwise be silent. Mirror it to the console as well.
  try {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[workspace-download] ${message}`)
    }
  } catch {
    // A console that throws must not break startup either.
  }
}
