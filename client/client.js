/**
 * Browser half of the workspace download plugin, in the DSH client-bundle
 * format: executing this file only registers a factory; module side effects run
 * when the module is materialized.
 *
 * SPIKE VERSION: occupies the workspace file tree's header action seat with one
 * button, proving that a package from outside the product can register into
 * `sidebar.right.tab.files.actions`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-workspace-download',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const react = require('react')
    const jsx = require('react/jsx-runtime')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    /** Cordis plugin name on the browser side. */
    const name = 'workspace-download'
    /** Browser services this plugin requires. */
    const inject = ['slots']

    /**
     * Header action for the workspace file tree.
     * @param props - Owner props (`absolutePath`) plus the framework session identity.
     * @returns the download control.
     */
    function DownloadHeaderAction(props) {
      return jsx.jsx(primitives.Button, {
        size: 'sm',
        'aria-label': '下载当前文件夹',
        title: '下载当前文件夹',
        onClick: () => {
          // SPIKE: no download yet; the route is exercised by curl.
          globalThis.__DSH_WORKSPACE_DOWNLOAD_SPIKE__ = props.absolutePath
        },
        children: '下载',
      })
    }

    /**
     * Register the header action into the file tree's extension seat.
     * @param ctx - Browser context carrying the slot registry.
     */
    function apply(ctx) {
      ctx.slots.inject('sidebar.right.tab.files.actions', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.tab.files.actions',
            id: 'workspace-download',
            order: 100,
            label: '下载',
          },
          DownloadHeaderAction,
        ),
      )
    }

    exports.name = name
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
