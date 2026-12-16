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
 * The `ctx.get` path is the real Cordis one. The own-property fallback exists
 * only for plain test doubles that do not implement `get`; a Cordis context
 * always exposes it, so the fallback never runs in production.
 * @param ctx - host context.
 * @param serviceName - the service to resolve.
 * @returns the active service, or undefined when this deployment does not mount it.
 */
export function serviceOf(ctx, serviceName) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(serviceName) ?? undefined
    if (Object.prototype.hasOwnProperty.call(ctx, serviceName)) return ctx[serviceName] ?? undefined
    return undefined
  } catch {
    return undefined
  }
}
