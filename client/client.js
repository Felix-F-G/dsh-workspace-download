/**
 * Browser half of the workspace download plugin, in the DSH client-bundle format:
 * executing this file only registers a factory; module side effects run when the
 * module is materialized.
 *
 * Three entries, one controller:
 * - `sidebar.right.tab.files.actions` — downloads the whole workspace as a ZIP
 *   (`kind=zip`). The seat hands the workspace root, never the folder the tree
 *   happens to show, so the control says "whole workspace" rather than
 *   "current folder";
 * - `sidebar.right.tab.document.actions` — downloads the previewed file
 *   (`kind=file`);
 * - the `workspaceDownload` page type — browses the session workspace, with a
 *   breadcrumb, a directory listing and one download control per row.
 *
 * Every download goes through the same controller: build a document-relative URL,
 * HEAD it, and hand only a 2xx response to the browser's download manager
 * through an anchor. A failure is reported where the gesture was made and leaves
 * the control retryable.
 *
 * Only shell-prebuilt modules are required (`react`, `react/jsx-runtime`,
 * `@deepseek-ai/dsh-client-ui-primitives`). The exported `inject` list stays at
 * `slots`, the only service every entry needs: the two action buttons must keep
 * working when the workspace files service is missing (SPEC 4.4). `locale` is
 * probed through `ctx.get`; the download page is registered from a child scope
 * that declares `sidebarRightTabs`, `remote` and `remote.workspaceFiles`, because
 * Cordis gates the namespace property access on that declaration.
 *
 * The module also exports `__test`, which is NOT part of the plugin contract. The
 * shell reads only `name`, `inject` and `apply` (plus `Config` when a plugin
 * declares one), so nothing in the product observes that export: it exists solely for
 * the fake-loader contract tests under `test/client/`, which drive the pure helpers
 * and views directly instead of re-evaluating the bundle.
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
    /**
     * Hard-gated services only. Everything else is optional and probed with
     * `ctx.get`, so a missing `remote` or `sidebarRightTabs` never parks the
     * whole plugin: the action buttons degrade independently.
     */
    const inject = ['slots']

    /** Copy namespace registered with the locale service. */
    const NS = 'workspace-download'
    /** This implementation's identity in the tab system, and the body/title key. */
    const TAB_ID = 'dsh-workspace-download'
    /** The page type discriminator this plugin owns. */
    const TAB_KIND = 'workspaceDownload'
    /**
     * Browser-relative download route. Kept slash-less so the route resolves
     * against the document base URI and survives sub-path mounting.
     */
    const DOWNLOAD_ROUTE = '/api/workspace.download'.slice(1)
    /** Failure code used when the workspace files service is not available. */
    const UNAVAILABLE = 'workspace-download/unavailable'

    /** Simplified Chinese dictionary and key-set source of truth. */
    const zh = {
      'tab.title': '下载',
      'guide.title': '下载文件',
      'guide.description': '从会话工作区下载文件或文件夹',
      'action.download': '下载',
      'action.downloading': '正在下载…',
      'action.downloadWorkspace': '下载整个工作区（ZIP）',
      'action.downloadFile': '下载当前文件',
      'action.refresh': '重新读取',
      'action.retry': '重试',
      'pane.breadcrumb': '当前位置',
      'pane.root': '工作区',
      'pane.loading': '正在读取…',
      'pane.empty': '空目录',
      'pane.truncated': '条目太多，只显示了一部分。',
      'pane.noWorkspace': '这个会话没有工作区目录。',
      'row.openDir': '打开文件夹 {name}',
      'row.downloadDir': '下载文件夹 {name}（ZIP）',
      'row.downloadFile': '下载文件 {name}',
      'row.unsupported': '这不是普通文件或目录，无法下载。',
      'error.invalidParams': '请求参数不合法。',
      'error.sessionNotFound': '会话不存在或已结束。',
      'error.notFound': '目标不存在，可能已被移动或删除。',
      'error.outsideWorkspace': '目标在工作区之外，无法下载。',
      'error.notRegularFile': '目标不是普通文件，无法下载。',
      'error.notDirectory': '目标不是目录，无法打包下载。',
      'error.notDownloadable': '目标类型不支持下载。',
      'error.tooLarge': '目标太大，超过下载上限。',
      'error.readFailed': '读取失败，请重试。',
      'error.unauthorized': '登录状态已失效，请刷新页面后重试。',
      'error.remoteUnavailable': '下载页暂时不可用：会话工作区服务未就绪。',
      'error.unavailable': '下载失败：{message}',
      'error.network': '网络请求失败。',
      'error.unknown': '未知错误。',
    }

    /** English dictionary, checked against the Chinese key set. */
    const en = {
      'tab.title': 'Downloads',
      'guide.title': 'Download files',
      'guide.description': 'Download files and folders from the session workspace',
      'action.download': 'Download',
      'action.downloading': 'Downloading…',
      'action.downloadWorkspace': 'Download the whole workspace (ZIP)',
      'action.downloadFile': 'Download the current file',
      'action.refresh': 'Reload',
      'action.retry': 'Retry',
      'pane.breadcrumb': 'Location',
      'pane.root': 'Workspace',
      'pane.loading': 'Loading…',
      'pane.empty': 'Empty folder',
      'pane.truncated': 'Too many entries; only some are shown.',
      'pane.noWorkspace': 'This session has no workspace folder.',
      'row.openDir': 'Open folder {name}',
      'row.downloadDir': 'Download folder {name} (ZIP)',
      'row.downloadFile': 'Download file {name}',
      'row.unsupported': 'Not a regular file or folder; it cannot be downloaded.',
      'error.invalidParams': 'The request parameters are invalid.',
      'error.sessionNotFound': 'The session does not exist or has ended.',
      'error.notFound': 'The target does not exist; it may have been moved or deleted.',
      'error.outsideWorkspace': 'The target is outside the workspace and cannot be downloaded.',
      'error.notRegularFile': 'The target is not a regular file and cannot be downloaded.',
      'error.notDirectory': 'The target is not a folder and cannot be archived.',
      'error.notDownloadable': 'This kind of target cannot be downloaded.',
      'error.tooLarge': 'The target is too large to download.',
      'error.readFailed': 'The read failed; please retry.',
      'error.unauthorized': 'Your sign-in has expired; refresh the page and retry.',
      'error.remoteUnavailable': 'Downloads are unavailable: the session workspace service is not ready.',
      'error.unavailable': 'Download failed: {message}',
      'error.network': 'The network request failed.',
      'error.unknown': 'Unknown error.',
    }

    /** Failure codes from the Host route (SPEC 2.6) mapped to copy keys. */
    const FAILURE_KEYS = {
      'invalid-params': 'error.invalidParams',
      'session-not-found': 'error.sessionNotFound',
      'not-found': 'error.notFound',
      'outside-workspace': 'error.outsideWorkspace',
      'not-regular-file': 'error.notRegularFile',
      'not-directory': 'error.notDirectory',
      'too-large': 'error.tooLarge',
      'read-failed': 'error.readFailed',
      'workspace-file/not-found': 'error.notFound',
      'workspace-file/outside-workspace': 'error.outsideWorkspace',
      'workspace-file/not-directory': 'error.notDirectory',
      [UNAVAILABLE]: 'error.remoteUnavailable',
    }

    /** HTTP status fallbacks, used when a HEAD reply carries no error body. */
    const STATUS_KEYS = {
      400: 'error.invalidParams',
      401: 'error.unauthorized',
      403: 'error.outsideWorkspace',
      404: 'error.notFound',
      409: 'error.notDownloadable',
      413: 'error.tooLarge',
      500: 'error.readFailed',
    }

    /**
     * Report a degraded startup path without failing the plugin.
     * @param message - what was skipped and why.
     */
    function warn(message) {
      const logger = typeof console !== 'undefined' ? console : undefined
      if (logger !== undefined && typeof logger.warn === 'function') {
        logger.warn(`[dsh-workspace-download] ${message}`)
      }
    }

    /**
     * Read one error's message without assuming it is an Error.
     * @param error - thrown or rejected value.
     * @returns the message, or an empty string.
     */
    function messageOf(error) {
      if (error === undefined || error === null) return ''
      if (typeof error === 'string') return error
      if (typeof error.message === 'string') return error.message
      return String(error)
    }

    /**
     * Fill `{name}` placeholders in one dictionary template.
     * @param template - dictionary text.
     * @param params - placeholder values.
     * @returns the filled text.
     */
    function format(template, params) {
      if (typeof template !== 'string') return ''
      if (params === undefined || params === null) return template
      return template.replace(/\{(\w+)\}/g, (match, key) => {
        const value = params[key]
        return value === undefined || value === null ? match : String(value)
      })
    }

    /**
     * Build a translate function around a lookup, falling back to the built-in
     * Chinese dictionary so copy stays readable without the locale service.
     * @param lookup - namespace-bound or context-bound lookup.
     * @returns the copy function.
     */
    function fallbackCopy(lookup) {
      return (key, params) => {
        let value
        try {
          value = lookup(key, params)
        } catch (error) {
          value = undefined
        }
        if (typeof value === 'string' && value !== key) return value
        return format(zh[key] !== undefined ? zh[key] : key, params)
      }
    }

    /**
     * Bind copy for registration-time strings, following a locale service that may
     * appear after this plugin applied.
     * @param ctx - browser context to read `locale` from.
     * @returns the copy function.
     */
    function contextCopy(ctx) {
      let locale
      let bound
      return fallbackCopy((key, params) => {
        const current = serviceOf(ctx, 'locale')
        if (current !== locale) {
          locale = current
          bound = undefined
          if (current !== undefined && typeof current.bind === 'function') {
            try {
              bound = current.bind(NS)
            } catch (error) {
              bound = undefined
            }
          }
        }
        return typeof bound === 'function' ? bound(key, params) : undefined
      })
    }

    /**
     * Wrap the slot-provided translate function with the same dictionary fallback.
     * @param t - namespace-bound translate handed to a slot component.
     * @returns the copy function.
     */
    function slotCopy(t) {
      return fallbackCopy((key, params) => (typeof t === 'function' ? t(key, params) : undefined))
    }

    /**
     * Read an optional service without declaring it in `inject`.
     * @param ctx - browser context.
     * @param service - service name.
     * @returns the service, or undefined while it is absent.
     */
    function serviceOf(ctx, service) {
      if (ctx === undefined || ctx === null) return undefined
      if (typeof ctx.get === 'function') {
        try {
          const value = ctx.get(service)
          if (value !== undefined && value !== null) return value
        } catch (error) {
          // A missing service is the normal degraded path.
        }
      }
      try {
        const value = ctx[service]
        return value === undefined || value === null ? undefined : value
      } catch (error) {
        return undefined
      }
    }

    /**
     * Hold a disposer on the owning context, tolerating a minimal test context.
     * @param ctx - context whose fiber owns the registration.
     * @param create - factory returning a disposer.
     * @param label - effect label for diagnostics.
     * @returns whatever the factory produced.
     */
    function hold(ctx, create, label) {
      if (ctx !== undefined && ctx !== null && typeof ctx.effect === 'function') {
        return ctx.effect(create, label)
      }
      try {
        return create()
      } catch (error) {
        warn(`${label}: ${messageOf(error)}`)
        return undefined
      }
    }

    /**
     * Run a callback once some services exist, without gating the plugin on them.
     * The callback receives a child context that may read the services it declared.
     * @param ctx - browser context.
     * @param services - service names to wait for.
     * @param callback - registration body.
     */
    function whenAvailable(ctx, services, callback) {
      const names = Array.isArray(services) ? services : [services]
      const label = names.join(', ')
      const run = (scope) => {
        try {
          callback(scope)
        } catch (error) {
          warn(`${label}: ${messageOf(error)}`)
        }
      }
      if (ctx !== undefined && ctx !== null && typeof ctx.inject === 'function') {
        try {
          ctx.inject(names, run)
          return
        } catch (error) {
          warn(`${label}: ${messageOf(error)}`)
        }
      }
      if (names.every((service) => serviceOf(ctx, service) !== undefined)) run(ctx)
    }

    /**
     * Last path segment, accepting either separator.
     * @param path - absolute path.
     * @returns the basename, or an empty string.
     */
    function basename(path) {
      if (typeof path !== 'string') return ''
      const trimmed = path.replace(/[/\\]+$/, '')
      if (trimmed === '') return ''
      const parts = trimmed.split(/[/\\]+/)
      return parts[parts.length - 1]
    }

    /**
     * Join one child onto a directory path with `/`, whatever the parent used.
     * @param parent - absolute directory path.
     * @param child - entry basename.
     * @returns the child's absolute path.
     */
    function joinPath(parent, child) {
      return `${String(parent).replace(/[/\\]+$/, '')}/${child}`
    }

    /**
     * Whether one path is the root itself or a descendant of it. Compared by path
     * segments, not by string prefix: `/a/b` does not contain `/a/bc`.
     * @param root - absolute workspace root, separators normalized by the caller.
     * @param path - absolute candidate path.
     * @returns true for the root itself and its descendants.
     */
    function isWithin(root, path) {
      if (typeof root !== 'string' || typeof path !== 'string') return false
      if (path === root) return true
      const trimmed = root.replace(/[/\\]+$/, '')
      if (trimmed === '') return path.startsWith('/') || path.startsWith('\\')
      return path.startsWith(`${trimmed}/`) || path.startsWith(`${trimmed}\\`)
    }

    /**
     * Breadcrumb trail from the workspace root to the current directory.
     * @param root - absolute workspace root.
     * @param current - absolute current directory.
     * @returns root-first crumbs, each with a label and an absolute path.
     */
    function breadcrumb(root, current) {
      if (typeof root !== 'string' || root === '') return []
      const base = root.replace(/[/\\]+$/, '') || root
      const crumbs = [{ label: basename(root), path: root }]
      if (typeof current !== 'string' || current === '') return crumbs
      if (current === root || current === base) return crumbs
      if (!isWithin(base, current)) return crumbs
      const relative = current.slice(base.length).replace(/^[/\\]+/, '')
      if (relative === '') return crumbs
      let accumulated = base
      for (const part of relative.split(/[/\\]+/)) {
        if (part === '') continue
        accumulated = joinPath(accumulated, part)
        crumbs.push({ label: part, path: accumulated })
      }
      return crumbs
    }

    /**
     * Order a listing for display: directories first, then by name.
     * @param entries - the listing as the endpoint returned it.
     * @returns a new, ordered array.
     */
    function orderEntries(entries) {
      const source = Array.isArray(entries) ? entries : []
      return [...source].sort((left, right) => {
        const leftRank = left.type === 'directory' ? 0 : 1
        const rightRank = right.type === 'directory' ? 0 : 1
        if (leftRank !== rightRank) return leftRank - rightRank
        if (left.name < right.name) return -1
        if (left.name > right.name) return 1
        return 0
      })
    }

    /**
     * Build the document-relative download URL (SPEC 4.2 step 1).
     * @param params - session, target path and kind.
     * @returns the relative URL, never leading with a slash.
     */
    function downloadUrl(params) {
      const query = new URLSearchParams()
      if (typeof params.sessionId === 'string' && params.sessionId !== '') {
        query.set('sessionId', params.sessionId)
      }
      if (typeof params.path === 'string' && params.path !== '') {
        query.set('path', params.path)
      }
      if (typeof params.kind === 'string' && params.kind !== '') {
        query.set('kind', params.kind)
      }
      return `${DOWNLOAD_ROUTE}?${query.toString()}`
    }

    /**
     * Resolve a document-relative URL against the document base URI, so a
     * sub-path mount keeps working.
     * @param relative - slash-less relative URL.
     * @returns the absolute URL, or the input when no document exists.
     */
    function absoluteUrl(relative) {
      const base = typeof document !== 'undefined' && document !== null && typeof document.baseURI === 'string'
        ? document.baseURI
        : undefined
      if (base === undefined) return relative
      try {
        return new URL(relative, base).href
      } catch (error) {
        return relative
      }
    }

    /**
     * Read a filename out of a `content-disposition` header.
     * @param value - header value, possibly undefined.
     * @returns the decoded filename, or undefined.
     */
    function filenameFromDisposition(value) {
      if (typeof value !== 'string' || value === '') return undefined
      const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)
      if (encoded !== null && encoded[1] !== undefined) {
        try {
          return decodeURIComponent(encoded[1].trim())
        } catch (error) {
          // Fall through to the ASCII form.
        }
      }
      const quoted = /filename\s*=\s*"([^"]*)"/i.exec(value)
      if (quoted !== null && quoted[1] !== undefined) return quoted[1]
      const plain = /filename\s*=\s*([^;]+)/i.exec(value)
      if (plain !== null && plain[1] !== undefined) return plain[1].trim()
      return undefined
    }

    /**
     * Name the browser should save the target under.
     * @param response - HEAD reply carrying the computed headers.
     * @param path - target path.
     * @param kind - `file` or `zip`.
     * @returns the download filename.
     */
    function filenameFor(response, path, kind) {
      const header = response !== undefined && response !== null && response.headers !== undefined
        && typeof response.headers.get === 'function'
        ? response.headers.get('content-disposition')
        : undefined
      const fromHeader = filenameFromDisposition(header)
      if (fromHeader !== undefined && fromHeader !== '') return fromHeader
      const base = basename(path)
      if (kind === 'zip') return base === '' ? 'download.zip' : `${base}.zip`
      return base === '' ? 'download' : base
    }

    /**
     * Whether a rejected fetch settled because the caller aborted it.
     * @param error - rejected value.
     * @returns true for an abort.
     */
    function isAbort(error) {
      if (error === undefined || error === null) return false
      return error.name === 'AbortError' || error.code === 'ABORT_ERR'
    }

    /**
     * Read the Host's error body. HEAD carries no body per SPEC 2.7, so this is
     * defensive: a proxy or a future route may still send one.
     * @param response - non-2xx reply.
     * @returns the HTTP status and whatever error information was readable.
     */
    async function readFailure(response) {
      const status = response !== undefined && response !== null && typeof response.status === 'number'
        ? response.status
        : 0
      let body
      try {
        body = response !== undefined && response !== null && typeof response.json === 'function'
          ? await response.json()
          : undefined
      } catch (error) {
        body = undefined
      }
      const code = body !== undefined && body !== null && typeof body.error === 'string' && body.error !== ''
        ? body.error
        : undefined
      const message = body !== undefined && body !== null && typeof body.message === 'string'
        ? body.message
        : ''
      return { status, code, message }
    }

    /**
     * Turn one failure into copy the reader can act on.
     * @param t - copy function.
     * @param failure - failure settled by the controller or the listing.
     * @returns the sentence to show.
     */
    function failureText(t, failure) {
      if (failure === undefined || failure === null) {
        return t('error.unavailable', { message: t('error.network') })
      }
      const code = typeof failure.code === 'string' ? failure.code : undefined
      const byCode = code !== undefined && FAILURE_KEYS[code] !== undefined
        ? FAILURE_KEYS[code]
        : undefined
      if (byCode !== undefined) return t(byCode)
      const byStatus = typeof failure.status === 'number' && STATUS_KEYS[failure.status] !== undefined
        ? STATUS_KEYS[failure.status]
        : undefined
      if (byStatus !== undefined) return t(byStatus)
      const message = typeof failure.message === 'string' ? failure.message.trim() : ''
      if (message !== '') return t('error.unavailable', { message })
      return t('error.unavailable', { message: t('error.network') })
    }

    /**
     * HEAD the download route and settle whether the browser may fetch it.
     * @param options - session, target, kind, cancellation and an optional fetch.
     * @returns a 2xx settlement with URL and filename, or a failure.
     */
    async function requestDownload(options) {
      const source = options === undefined || options === null ? {} : options
      const relative = downloadUrl({
        sessionId: source.sessionId,
        path: source.path,
        kind: source.kind,
      })
      const href = absoluteUrl(relative)
      const doFetch = typeof source.fetchImpl === 'function'
        ? source.fetchImpl
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch
          : undefined
      if (doFetch === undefined) return { ok: false, status: 0, code: undefined, message: '' }
      let response
      try {
        response = await doFetch(href, {
          method: 'HEAD',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: source.signal,
        })
      } catch (error) {
        if (isAbort(error)) return { ok: false, status: 0, code: undefined, message: '', aborted: true }
        return { ok: false, status: 0, code: undefined, message: messageOf(error) }
      }
      const status = response !== undefined && response !== null && typeof response.status === 'number'
        ? response.status
        : 0
      const ok = response !== undefined && response !== null && typeof response.ok === 'boolean'
        ? response.ok
        : status >= 200 && status < 300
      if (ok === true) {
        return { ok: true, url: href, filename: filenameFor(response, source.path, source.kind) }
      }
      const failure = await readFailure(response)
      return { ok: false, status: failure.status, code: failure.code, message: failure.message }
    }

    /**
     * Hand a settled URL to the browser's download manager (SPEC 4.2 step 3).
     * @param href - absolute download URL.
     * @param filename - name the browser should save under.
     * @returns whether an anchor was created and clicked.
     */
    function triggerBrowserDownload(href, filename) {
      const doc = typeof document !== 'undefined' ? document : undefined
      if (doc === undefined || doc === null || typeof doc.createElement !== 'function') return false
      const parent = doc.body !== undefined && doc.body !== null ? doc.body : doc.documentElement
      if (parent === undefined || parent === null || typeof parent.appendChild !== 'function') return false
      const anchor = doc.createElement('a')
      anchor.href = href
      if (typeof filename === 'string' && filename !== '') anchor.download = filename
      anchor.rel = 'noopener'
      anchor.hidden = true
      parent.appendChild(anchor)
      try {
        if (typeof anchor.click === 'function') anchor.click()
      } finally {
        if (typeof anchor.remove === 'function') anchor.remove()
        else if (typeof parent.removeChild === 'function') parent.removeChild(anchor)
      }
      return true
    }

    /**
     * One download's gesture state: idle, in flight, or failed with copy.
     * @param options - session, target, kind and copy.
     * @returns the state, the retryable gesture and its dismissal.
     */
    function useDownloadAction(options) {
      const [state, setState] = react.useState({ status: 'idle' })
      const controllerRef = react.useRef(undefined)
      react.useEffect(() => () => {
        const controller = controllerRef.current
        if (controller !== undefined) controller.abort()
      }, [])
      const run = react.useCallback(async () => {
        const path = options.path
        const sessionId = options.sessionId
        if (typeof path !== 'string' || path === '') return
        if (typeof sessionId !== 'string' || sessionId === '') return
        const previous = controllerRef.current
        if (previous !== undefined) previous.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        controllerRef.current = controller
        setState({ status: 'downloading' })
        const result = await requestDownload({
          sessionId,
          path,
          kind: options.kind,
          signal: controller !== undefined ? controller.signal : undefined,
        })
        if (controller !== undefined && controller.signal.aborted === true) return
        if (result.ok === true) {
          triggerBrowserDownload(result.url, result.filename)
          setState({ status: 'idle' })
          return
        }
        setState({ status: 'error', message: failureText(options.t, result) })
      }, [options.sessionId, options.path, options.kind, options.t])
      const dismiss = react.useCallback(() => {
        setState({ status: 'idle' })
      }, [])
      return { state, run, dismiss }
    }

    /**
     * Read the tab hook when the slot framework supplies one.
     * @param useTabInfo - tab reader injected by the keyed slot.
     * @returns the tab information, or undefined.
     */
    function readTabInfo(useTabInfo) {
      if (typeof useTabInfo !== 'function') return undefined
      return useTabInfo()
    }

    /**
     * Render one toolbar download gesture and its failure toast.
     * @param props - settled state, copy, labels and the gesture.
     * @returns the control and, on failure, the readable error.
     */
    function ToolbarDownloadView(props) {
      const busy = props.state.status === 'downloading'
      const label = props.label
      const ariaLabel = props.ariaLabel
      const t = props.t
      return jsx.jsxs(jsx.Fragment, { children: [
        jsx.jsx(primitives.Button, {
          size: 'sm',
          'data-workspace-download': 'action',
          'data-status': props.state.status,
          'aria-label': ariaLabel,
          'aria-busy': busy ? 'true' : 'false',
          title: busy ? t('action.downloading') : ariaLabel,
          disabled: busy,
          icon: busy
            ? jsx.jsx(primitives.IconLoadingOutlineRegular, {})
            : jsx.jsx(primitives.IconDownloadOutlineRegular, {}),
          onClick: () => props.run(),
          children: busy ? t('action.downloading') : label,
        }),
        props.state.status === 'error'
          ? jsx.jsx(primitives.Toast, {
            text: props.state.message,
            icon: jsx.jsx(primitives.IconWarningOutlineRegular, {}),
            holdMs: 6000,
            onDone: () => props.dismiss(),
          })
          : null,
      ] })
    }

    /**
     * Toolbar download control: the file tree header and the preview toolbar.
     * @param props - owner `absolutePath`, standard `sessionId`, `t`, and the
     *   kind/labels the registering entry adds.
     * @returns the control, or null without a target.
     */
    function ToolbarDownloadButton(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      const absolutePath = typeof props.absolutePath === 'string' ? props.absolutePath : ''
      const kind = props.kind === 'file' ? 'file' : 'zip'
      const labelKey = props.labelKey !== undefined ? props.labelKey : 'action.download'
      const ariaKey = props.ariaKey !== undefined ? props.ariaKey : 'action.download'
      const action = useDownloadAction({
        sessionId: props.sessionId,
        path: absolutePath,
        kind,
        t,
      })
      if (absolutePath === '') return null
      return jsx.jsx(ToolbarDownloadView, {
        state: action.state,
        t,
        label: t(labelKey),
        ariaLabel: t(ariaKey),
        run: action.run,
        dismiss: action.dismiss,
      })
    }

    /**
     * File tree header entry: download the directory the tree shows as a ZIP.
     * @param props - owner `absolutePath` plus standard slot props.
     * @returns the download control.
     */
    function FilesDownloadAction(props) {
      return jsx.jsx(ToolbarDownloadButton, {
        ...props,
        kind: 'zip',
        labelKey: 'action.downloadWorkspace',
        ariaKey: 'action.downloadWorkspace',
      })
    }

    /**
     * Preview toolbar entry: download the previewed file.
     * @param props - owner `absolutePath` plus standard slot props.
     * @returns the download control.
     */
    function DocumentDownloadAction(props) {
      return jsx.jsx(ToolbarDownloadButton, {
        ...props,
        kind: 'file',
        labelKey: 'action.download',
        ariaKey: 'action.downloadFile',
      })
    }

    /**
     * Render one row's download gesture and its inline failure line.
     * @param props - settled state, label and the gesture.
     * @returns the icon control and, on failure, the readable error.
     */
    function RowDownloadView(props) {
      const busy = props.state.status === 'downloading'
      return jsx.jsxs('span', {
        'data-workspace-download': 'row-action',
        'data-status': props.state.status,
        children: [
          jsx.jsx(primitives.Tooltip, {
            label: props.label,
            side: 'bottom',
            delayMs: 500,
            children: jsx.jsx('button', {
              type: 'button',
              'data-workspace-download': 'row-download',
              'aria-label': props.label,
              'aria-busy': busy ? 'true' : 'false',
              title: props.label,
              disabled: busy,
              onClick: () => props.run(),
              children: busy
                ? jsx.jsx(primitives.IconLoadingOutlineRegular, {})
                : jsx.jsx(primitives.IconDownloadOutlineRegular, {}),
            }),
          }),
          props.state.status === 'error'
            ? jsx.jsx('span', {
              role: 'alert',
              'data-workspace-download': 'row-error',
              children: props.state.message,
            })
            : null,
        ],
      })
    }

    /**
     * One row's download gesture. The row owns its copy: the label arrives
     * already translated, and failures are reported as inline text.
     * @param props - session, absolute path, kind, copy and label.
     * @returns the row control.
     */
    function RowDownloadButton(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      const action = useDownloadAction({
        sessionId: props.sessionId,
        path: props.path,
        kind: props.kind,
        t,
      })
      return jsx.jsx(RowDownloadView, {
        state: action.state,
        label: props.label,
        run: action.run,
      })
    }

    /**
     * Render one listing row: an openable directory, a file, or an unsupported
     * target, each with its own download control.
     * @param props - parent directory, entry, copy, session and navigation.
     * @returns the row element.
     */
    function DownloadRow(props) {
      const entry = props.entry
      const t = props.t
      const path = joinPath(props.parent, entry.name)
      const isDirectory = entry.type === 'directory'
      const isFile = entry.type === 'file'
      const icon = isDirectory
        ? jsx.jsx(primitives.IconFolderCloseRegular, {})
        : jsx.jsx(primitives.FileTypeIcon, {
          kind: isFile ? primitives.classifyFileType(entry.name) : 'file',
          size: 16,
        })
      const sizeText = typeof entry.size === 'number'
        ? jsx.jsx('span', { 'data-workspace-download': 'size', children: primitives.fileSizeText(entry.size) })
        : null
      const nameContent = jsx.jsxs('span', {
        'data-workspace-download': 'name',
        children: [icon, jsx.jsx('span', { children: entry.name }), sizeText],
      })
      const name = isDirectory
        ? jsx.jsx('button', {
          type: 'button',
          'data-workspace-download': 'open',
          'aria-label': t('row.openDir', { name: entry.name }),
          title: t('row.openDir', { name: entry.name }),
          onClick: () => {
            if (typeof props.onNavigate === 'function') props.onNavigate(path)
          },
          children: nameContent,
        })
        : nameContent
      const action = isFile
        ? jsx.jsx(RowDownloadButton, {
          sessionId: props.sessionId,
          path,
          kind: 'file',
          t,
          label: t('row.downloadFile', { name: entry.name }),
        })
        : isDirectory
          ? jsx.jsx(RowDownloadButton, {
            sessionId: props.sessionId,
            path,
            kind: 'zip',
            t,
            label: t('row.downloadDir', { name: entry.name }),
          })
          : jsx.jsx('span', {
            'data-workspace-download': 'row-unsupported',
            'aria-disabled': 'true',
            title: t('row.unsupported'),
            children: jsx.jsx(primitives.IconDownloadOutlineRegular, {}),
          })
      return jsx.jsxs('li', {
        'data-workspace-download': 'row',
        'data-kind': entry.type,
        'data-path': path,
        children: [name, action],
      })
    }

    /**
     * Render the download page: breadcrumb, listing state and one control per row.
     * @param props - workspace root, current path, listing state, copy and gestures.
     * @returns the page element tree.
     */
    function DownloadPaneView(props) {
      const t = props.t
      const root = props.root
      if (typeof root !== 'string' || root === '') {
        return jsx.jsx('div', {
          'data-workspace-download': 'pane',
          'data-state': 'no-workspace',
          children: jsx.jsx('p', { role: 'status', children: t('pane.noWorkspace') }),
        })
      }
      const listing = props.listing !== undefined && props.listing !== null
        ? props.listing
        : { status: 'loading' }
      const current = typeof props.path === 'string' && props.path !== '' ? props.path : root
      const crumbs = breadcrumb(root, current)
      const rootLabel = basename(root) !== '' ? basename(root) : t('pane.root')
      const onNavigate = typeof props.onNavigate === 'function' ? props.onNavigate : () => {}
      const onReload = typeof props.onReload === 'function' ? props.onReload : () => {}
      const trail = jsx.jsx('nav', {
        'aria-label': t('pane.breadcrumb'),
        'data-workspace-download': 'breadcrumb',
        children: crumbs.map((crumb, index) => {
          const label = index === 0 ? rootLabel : crumb.label
          if (index === crumbs.length - 1) {
            return jsx.jsx('span', {
              key: crumb.path,
              'aria-current': 'page',
              'data-workspace-download': 'crumb-current',
              children: label,
            })
          }
          return jsx.jsx('button', {
            key: crumb.path,
            type: 'button',
            'data-workspace-download': 'crumb',
            title: label,
            'aria-label': label,
            onClick: () => onNavigate(crumb.path),
            children: label,
          })
        }),
      })
      const reload = jsx.jsx(primitives.Tooltip, {
        label: t('action.refresh'),
        side: 'bottom',
        delayMs: 500,
        children: jsx.jsx('button', {
          type: 'button',
          'data-workspace-download': 'reload',
          'aria-label': t('action.refresh'),
          title: t('action.refresh'),
          onClick: () => onReload(),
          children: jsx.jsx(primitives.IconRefreshOutlineRegular, {}),
        }),
      })
      const body = []
      if (listing.status === 'loading') {
        body.push(jsx.jsx('p', {
          key: 'loading',
          role: 'status',
          'data-workspace-download': 'loading',
          children: t('pane.loading'),
        }))
      } else if (listing.status === 'failed') {
        body.push(jsx.jsxs('div', {
          key: 'failed',
          role: 'alert',
          'data-workspace-download': 'failed',
          children: [
            jsx.jsx('span', { children: failureText(t, listing.failure) }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => onReload(),
              children: t('action.retry'),
            }),
          ],
        }))
      } else if (listing.status === 'ready') {
        const entries = orderEntries(listing.entries)
        const rows = entries.length === 0
          ? [jsx.jsx('li', {
            key: 'empty',
            'data-workspace-download': 'empty',
            children: t('pane.empty'),
          })]
          : entries.map((entry) => jsx.jsx(DownloadRow, {
            key: entry.name,
            parent: current,
            entry,
            t,
            sessionId: props.sessionId,
            onNavigate,
          }))
        if (listing.truncated === true) {
          rows.push(jsx.jsx('li', {
            key: 'truncated',
            'data-workspace-download': 'truncated',
            children: t('pane.truncated'),
          }))
        }
        body.push(jsx.jsx('ul', {
          key: 'entries',
          'data-workspace-download': 'entries',
          children: rows,
        }))
      }
      return jsx.jsxs('div', {
        'data-workspace-download': 'pane',
        'data-state': listing.status,
        'data-path': current,
        children: [
          jsx.jsxs('div', {
            'data-workspace-download': 'header',
            children: [trail, reload],
          }),
          ...body,
        ],
      })
    }

    /**
     * Bind the listing face to the workspace files Remote namespace.
     *
     * The scope that registers the page declares `remote` and
     * `remote.workspaceFiles`, so the namespace is readable as a property here.
     * Cordis gates that property access on the inject declaration: reading it from
     * a context that did not declare it throws, so the page is only ever
     * registered from the scope that did. A namespace that disappears anyway
     * settles as an unavailable failure instead of throwing into the view.
     * @param ctx - the page's scope, which declared the Remote services.
     * @returns the listing the page performs.
     */
    function createListWorkspace(ctx) {
      return (sessionId, path, signal) => {
        let workspaceFiles
        try {
          const remote = ctx.remote
          workspaceFiles = remote !== undefined && remote !== null ? remote.workspaceFiles : undefined
        } catch (error) {
          workspaceFiles = serviceOf(ctx, 'remote.workspaceFiles')
        }
        if (workspaceFiles === undefined || workspaceFiles === null
          || typeof workspaceFiles.list !== 'function') {
          return Promise.resolve({ ok: false, error: { code: UNAVAILABLE, message: '' } })
        }
        try {
          return Promise.resolve(workspaceFiles.list(sessionId, path, signal))
        } catch (error) {
          return Promise.resolve({
            ok: false,
            error: { code: 'workspace-download/read-failed', message: messageOf(error) },
          })
        }
      }
    }

    /**
     * The download page: the workspace root, the directory it shows, and that
     * directory's listing, fetched through the optional Remote face.
     * @param props - tab hook, standard session props and the listing face.
     * @returns the page element tree.
     */
    function DownloadPane(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      const sessionId = props.sessionId
      const tabInfo = readTabInfo(props.useTabInfo)
      const lifetime = tabInfo !== undefined && tabInfo.tab !== undefined ? tabInfo.tab.signal : undefined
      const useSessions = props.useSessions
      const root = typeof useSessions === 'function'
        ? useSessions((sessions) => {
          const row = sessions !== undefined && sessions !== null && sessions.byId !== undefined
            ? sessions.byId[sessionId]
            : undefined
          return row !== undefined && row !== null ? row.cwd : undefined
        })
        : undefined
      const [path, setPath] = react.useState(undefined)
      const [listing, setListing] = react.useState({ status: 'loading' })
      const [revision, setRevision] = react.useState(0)
      const current = typeof path === 'string' && path !== '' ? path : root
      // The seat's inject face is read through a ref: one listing is one request
      // per path, not one per face identity, so a re-created face cannot restart it.
      const listRef = react.useRef(props.listWorkspace)
      react.useEffect(() => {
        listRef.current = props.listWorkspace
      }, [props.listWorkspace])

      react.useEffect(() => {
        if (typeof root !== 'string' || root === '') return undefined
        if (typeof current !== 'string' || current === '') return undefined
        const listWorkspace = listRef.current
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        const requestSignal = controller !== undefined ? controller.signal : undefined
        const abortRequest = () => {
          if (controller !== undefined) controller.abort()
        }
        const listens = lifetime !== undefined && typeof lifetime.addEventListener === 'function'
        if (listens) {
          if (lifetime.aborted === true) abortRequest()
          else lifetime.addEventListener('abort', abortRequest)
        }
        let active = true
        setListing({ status: 'loading' })
        if (typeof listWorkspace !== 'function') {
          setListing({ status: 'failed', failure: { code: UNAVAILABLE, message: '' } })
          return () => {
            active = false
            if (listens) lifetime.removeEventListener('abort', abortRequest)
          }
        }
        Promise.resolve()
          .then(() => listWorkspace(sessionId, current, requestSignal))
          .then((result) => {
            if (!active) return
            if (result !== undefined && result !== null && result.ok === true
              && result.value !== undefined && result.value !== null) {
              setListing({
                status: 'ready',
                entries: Array.isArray(result.value.entries) ? result.value.entries : [],
                truncated: result.value.truncated === true,
              })
              return
            }
            const failure = result !== undefined && result !== null && result.error !== undefined
              ? result.error
              : { code: UNAVAILABLE, message: '' }
            setListing({ status: 'failed', failure })
          })
          .catch((error) => {
            if (!active) return
            setListing({
              status: 'failed',
              failure: { code: 'workspace-download/read-failed', message: messageOf(error) },
            })
          })
        return () => {
          active = false
          if (listens) lifetime.removeEventListener('abort', abortRequest)
          abortRequest()
        }
      }, [sessionId, current, revision, lifetime])

      const navigate = react.useCallback((next) => {
        if (typeof next !== 'string' || next === '') return
        setPath(next === root ? undefined : next)
      }, [root])
      const reload = react.useCallback(() => {
        setRevision((value) => value + 1)
      }, [])

      return jsx.jsx(DownloadPaneView, {
        root,
        path: current,
        listing,
        t,
        sessionId,
        onNavigate: navigate,
        onReload: reload,
      })
    }

    /**
     * The download page's chip: the download glyph followed by the title the
     * registry captured when the tab opened.
     * @param props - tab hook.
     * @returns the chip contents.
     */
    function DownloadTabTitle(props) {
      const tabInfo = readTabInfo(props.useTabInfo)
      const title = tabInfo !== undefined && tabInfo.tab !== undefined ? tabInfo.tab.title : ''
      return jsx.jsxs(jsx.Fragment, { children: [
        jsx.jsx(primitives.IconDownloadOutlineRegular, { size: 16 }),
        title,
      ] })
    }

    /**
     * The page type's static definition.
     * @param t - copy function.
     * @returns the registry definition to register.
     */
    function tabDefinition(t) {
      return {
        id: TAB_ID,
        kind: TAB_KIND,
        priority: 'extension',
        title: () => t('tab.title'),
        guide: [{
          id: 'download',
          order: 40,
          title: () => t('guide.title'),
          description: () => t('guide.description'),
          icon: primitives.IconDownloadOutlineRegular,
        }],
      }
    }

    /**
     * Register one slot entry, waiting for the seat's declaration when the slot
     * runtime offers that wait, and registering directly otherwise.
     * @param ctx - browser context owning the registration.
     * @param slots - slot registry.
     * @param options - registration options, including the seat name.
     * @param component - the entry component.
     * @param label - effect label for diagnostics.
     */
    function registerSeat(ctx, slots, options, component, label) {
      hold(ctx, () => {
        if (typeof slots.inject !== 'function') return slots.register(options, component)
        return slots.inject(options.name, () => slots.register(options, component))
      }, label)
    }

    /**
     * Register the two action seats, each waiting for the seat's declaration.
     * @param ctx - browser context owning the registrations.
     * @param slots - slot registry.
     * @param t - registration-time copy.
     */
    function registerActions(ctx, slots, t) {
      registerSeat(ctx, slots, {
        name: 'sidebar.right.tab.files.actions',
        id: TAB_ID,
        order: 100,
        label: () => t('action.downloadWorkspace'),
        locale: NS,
      }, FilesDownloadAction, 'workspace-download: files action')
      registerSeat(ctx, slots, {
        name: 'sidebar.right.tab.document.actions',
        id: TAB_ID,
        order: 100,
        label: () => t('action.downloadFile'),
        locale: NS,
      }, DocumentDownloadAction, 'workspace-download: document action')
    }

    /**
     * Register the page type, its body and its chip title.
     * @param ctx - child scope declaring `sidebarRightTabs` and the Remote services.
     * @param tabs - tab registry.
     * @param t - registration-time copy.
     */
    function registerPage(ctx, tabs, t) {
      const slots = serviceOf(ctx, 'slots')
      if (slots === undefined || typeof slots.register !== 'function') {
        warn('slot registry unavailable; download page body not registered')
        return
      }
      hold(ctx, () => tabs.register(tabDefinition(t)), 'workspace-download: tab type')
      const listWorkspace = createListWorkspace(ctx)
      registerSeat(ctx, slots, {
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
        inject: () => ({ listWorkspace }),
      }, DownloadPane, 'workspace-download: pane body')
      registerSeat(ctx, slots, {
        name: 'sidebar.right.pane.tab.title',
        key: TAB_ID,
        locale: NS,
      }, DownloadTabTitle, 'workspace-download: pane title')
    }

    /**
     * Client plugin body. Never throws: a missing optional service only removes
     * the entry that needs it (SPEC 4.4).
     *
     * The two toolbar entries depend on nothing but the slot registry. The download
     * page reads the `workspaceFiles` Remote namespace, and Cordis gates that
     * property access on an inject declaration, so the page is registered from a
     * child scope that declares `remote` and `remote.workspaceFiles`; until that
     * namespace exists only that scope is parked.
     * @param ctx - browser context carrying the slot registry.
     */
    function apply(ctx) {
      try {
        if (ctx === undefined || ctx === null) {
          warn('no browser context; nothing registered')
          return
        }
        const slots = serviceOf(ctx, 'slots')
        if (slots === undefined || typeof slots.register !== 'function') {
          warn('slot registry unavailable; nothing registered')
          return
        }
        const t = contextCopy(ctx)
        whenAvailable(ctx, 'locale', (scope) => {
          const locale = serviceOf(scope, 'locale')
          if (locale === undefined || typeof locale.register !== 'function') return
          hold(scope, () => locale.register(NS, { zh, en }), 'workspace-download: dictionaries')
        })
        registerActions(ctx, slots, t)
        whenAvailable(ctx, ['sidebarRightTabs', 'remote', 'remote.workspaceFiles'], (scope) => {
          const tabs = serviceOf(scope, 'sidebarRightTabs')
          if (tabs === undefined || typeof tabs.register !== 'function') {
            warn('tab registry unavailable; download page not registered')
            return
          }
          registerPage(scope, tabs, contextCopy(scope))
        })
      } catch (error) {
        warn(`apply failed: ${messageOf(error)}`)
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    /**
     * Non-contract test seam: pure helpers and views the fake-loader tests under
     * `test/client/` drive directly. The shell reads only `name`, `inject` and
     * `apply`, so this export is not part of the plugin's public surface, and no
     * runtime path depends on it.
     */
    exports.__test = {
      NS,
      TAB_ID,
      TAB_KIND,
      DOWNLOAD_ROUTE,
      UNAVAILABLE,
      zh,
      en,
      tabDefinition,
      downloadUrl,
      absoluteUrl,
      requestDownload,
      triggerBrowserDownload,
      filenameFromDisposition,
      failureText,
      basename,
      joinPath,
      breadcrumb,
      orderEntries,
      ToolbarDownloadView,
      RowDownloadView,
      DownloadPaneView,
    }
    return module.exports
  },
})
