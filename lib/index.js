/**
 * Host half of the workspace download plugin.
 *
 * Registers one authenticated exact Fetch route on the shared API channel.
 * Connection owns browser authentication and Host/Origin trust; only owner
 * Peers reach this handler, so the plugin never re-implements admission.
 *
 * SPIKE VERSION: the route answers a fixed text so the install → HMR → route
 * chain can be proven before the real streaming implementation lands.
 */

/** Cordis plugin name. */
export const name = 'workspace-download'

/** Host services this plugin requires. */
export const inject = ['connection']

/** Route path below `/api`, owned by this plugin. */
export const DOWNLOAD_PATH = '/api/workspace.download'

/**
 * Register the download route.
 * @param ctx - Host context carrying the Connection service.
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: DOWNLOAD_PATH,
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          if (request.method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
            })
          }
          return new Response(`spike ok: ${url.search}`, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
        },
      }),
    'workspace-download: download route',
  )
}
