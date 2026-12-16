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
 * Cordis access rules: `inject` lists only what `apply` itself genuinely cannot
 * work without. Every other service is read through `ctx.get(name)`, which needs no
 * inject declaration and returns `undefined` when the service is not ACTIVE. Reading
 * `ctx.fs` as a property without declaring `fs` in `inject` throws
 * `cannot get property "fs" without inject`, which aborts the whole fiber —
 * including the route registration — so the property form is never used outside the
 * declared list.
 */

import { createDownloadHandler, DOWNLOAD_PATH } from './download-route.js'
import { serviceOf } from './services.js'

/** Cordis plugin name. */
export const name = 'workspace-download'

/** Host services this plugin requires; the route is meaningless without Connection. */
export const inject = ['connection']

/** Services the route consults per request; all optional, resolved through `ctx.get`. */
export const OPTIONAL_SERVICES = ['fs', 'sessions', 'sessionPersistence', 'sandboxPolicy']

export { DOWNLOAD_PATH, serviceOf }

/**
 * Register the download route.
 *
 * The handler receives the context and resolves services per request, so a service
 * replaced or restarted after registration (Cordis allows both) is picked up
 * instead of pinning a stale instance.
 * @param ctx - host context carrying the Connection service.
 */
export function apply(ctx) {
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
          fetch: createDownloadHandler(ctx),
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
}
