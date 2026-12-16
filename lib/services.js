/**
 * Cordis service access helpers.
 *
 * `inject` is reserved for services `apply` itself cannot work without. Every
 * other service must be read through `ctx.get(name)`: Cordis property reads for
 * undeclared services throw `cannot get property "x" without inject`, which
 * aborts the whole plugin fiber. `ctx.get` needs no declaration and returns
 * `undefined` for a service that is not mounted (or not ACTIVE), which is the
 * degradation path the download route is built around.
 */

/**
 * Read one host service without an inject requirement.
 *
 * `ctx.get` is the only access path: every Cordis context shape provides it
 * (both the static context and the dynamic allow-list proxy), and it returns the
 * ACTIVE implementation or `undefined`. Property reads are never used here —
 * Cordis throws `cannot get property "x" without inject` for undeclared services.
 * @param ctx - host context.
 * @param serviceName - the service to resolve.
 * @returns the active service, or undefined when the context cannot provide it.
 */
export function serviceOf(ctx, serviceName) {
  if (ctx === undefined || ctx === null || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(serviceName) ?? undefined
  } catch {
    return undefined
  }
}
