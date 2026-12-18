/**
 * Browser half of the workspace download plugin, in the DSH client-bundle format:
 * executing this file only registers a factory; module side effects run when the
 * module is materialized.
 *
 * Three entries, one controller:
 * - the file tree header and row controls download the selected directory or file;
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
  // The module-loader id MUST be the npm package name: the Host builds the boot graph
  // from the profile's dependency name and fails the whole page when a bundle registers
  // a different id ("loaded without registering \"<package>\""). Internal identifiers
  // (tab type, slots, CSS tag, storage keys) keep the `dsh-workspace-download` prefix.
  id: 'dsh-workspace-transfer',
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
     * This implementation's identity as the file tree, and the key its body and chip
     * register under. `extension` rank takes the `files` kind over from the shipped
     * type; unregistering this plugin hands the kind back.
     */
    const FILES_ID = 'dsh-workspace-download/files'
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
      'action.downloadFile': '下载当前文件',
      'action.refresh': '重新读取',
      'action.retry': '重试',
      'tree.title': '文件',
      'tree.guideTitle': '工作区文件',
      'tree.guideDescription': '浏览工作区文件，逐行下载文件或文件夹',
      'tree.downloadSelected': '下载选中（{count}）项（ZIP）',
      'tree.downloadWorkspace': '下载整个工作区（ZIP）',
      'tree.selectFolder': '选择文件夹 {name}',
      'tree.expand': '展开 {name}',
      'tree.collapse': '收起 {name}',
      'tree.autoRefresh.enable': '开启自动刷新',
      'tree.autoRefresh.disable': '关闭自动刷新',
      'tree.empty': '空目录',
      'tree.truncated': '条目太多，只显示了一部分。',
      'tree.error': '读取失败：{message}',
      'tree.retry': '重试',
      'tree.noWorkspace': '这个会话没有工作区目录。',
      'tree.skippedLinks': '已跳过 {count} 个符号链接。',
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
      'select.item': '选择 {name}',
      'select.selectAll': '全选',
      'select.deselectAll': '取消全选',
      'select.selectAllAria': '全选当前目录',
      'select.deselectAllAria': '取消全选当前目录',
      'select.clear': '清空选择',
      'select.count': '已选 {count} 项',
      'select.downloadSelected': '下载选中（{count}）项',
      'filter.placeholder': '过滤当前目录',
      'filter.aria': '按名称过滤当前目录',
      'filter.treePlaceholder': '过滤已加载目录',
      'filter.treeAria': '按名称过滤已加载目录',
      'filter.clear': '清空过滤',
      'sort.aria': '排序方式',
      'sort.name': '名称',
      'sort.size': '大小',
      'sort.mtime': '修改时间',
      'sort.asc': '升序',
      'sort.desc': '降序',
      'compression.label': '不压缩（ZIP store，更快）',
      'options.title': '下载选项',
      'options.toggleAria': '切换下载选项',
      'compression.toggle': '切换 ZIP 压缩选项',
      'recent.title': '最近下载',
      'recent.empty': '还没有下载记录',
      'recent.retry': '重试',
      'recent.clear': '清空记录',
      'recent.failed': '失败',
      'recent.ok': '成功',
      'recent.items': '{count} 项',
      'recent.deliverable': '交付物',
      'recent.retryHint': '点击重试下载',
      'recent.retryName': '重试下载 {name}',
      'recent.failedName': '重试下载 {name}（上次失败：{message}）',
      'time.now': '刚刚',
      'time.minutes': '{n} 分钟前',
      'time.hours': '{n} 小时前',
      'time.days': '{n} 天前',
      'time.months': '{n} 个月前',
      'time.years': '{n} 年前',
      'pane.stale': '刷新失败，显示的是上次结果',
      'retry.dismiss': '关闭',
      'deliverable.download': '下载',
      'deliverable.downloadAria': '下载此文件',
      'filter.noMatch': '没有匹配项',
      'exclude.title': '排除规则',
      'exclude.toggleAria': '排除规则',
      'exclude.toggle': '排除 {name}',
      'exclude.addPlaceholder': '添加排除段名',
      'exclude.add': '添加',
      'exclude.addAria': '添加排除段名',
      'exclude.remove': '移除排除项 {name}',
      'exclude.invalid': '排除项必须是单个段名（不含 / 或 \\）',
      'exclude.count': '已排除 {count} 个条目',
      'precheck.title': '确认下载',
      'precheck.message': '即将打包 {entries} 个条目（{size}），可能较慢，继续？',
      'precheck.confirm': '继续下载',
      'precheck.cancel': '取消',
      'precheck.close': '关闭',
      'error.duplicateNames': '选中的项目里有同名条目（{name}），无法放进同一个 ZIP；请取消其中一个后重试。',
      'error.invalidParams': '请求参数不合法。',
      'error.sessionNotFound': '会话不存在或已结束。',
      'error.notFound': '目标不存在，可能已被移动或删除。',
      'error.outsideWorkspace': '目标在工作区之外，无法下载。',
      'error.notRegularFile': '目标不是普通文件。符号链接等特殊文件不能直接下载。',
      'error.notDirectory': '目标不是目录。符号链接等特殊文件不能直接打包下载。',
      'error.notDownloadable': '目标类型不支持下载。符号链接等特殊文件不能直接下载。',
      'error.renderFailed': '界面渲染失败，请重试；若仍失败，请刷新页面或切换标签页。',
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
      'action.downloadFile': 'Download the current file',
      'action.refresh': 'Reload',
      'action.retry': 'Retry',
      'tree.title': 'Files',
      'tree.guideTitle': 'Workspace files',
      'tree.guideDescription': 'Browse workspace files and download a file or folder per row',
      'tree.downloadSelected': 'Download selected ({count} items, ZIP)',
      'tree.downloadWorkspace': 'Download the whole workspace (ZIP)',
      'tree.selectFolder': 'Select folder {name}',
      'tree.expand': 'Expand {name}',
      'tree.collapse': 'Collapse {name}',
      'tree.autoRefresh.enable': 'Turn automatic refresh on',
      'tree.autoRefresh.disable': 'Turn automatic refresh off',
      'tree.empty': 'Empty folder',
      'tree.truncated': 'Too many entries; only some are shown.',
      'tree.error': 'Could not read: {message}',
      'tree.retry': 'Retry',
      'tree.noWorkspace': 'This session has no workspace folder.',
      'tree.skippedLinks': 'Skipped {count} symbolic links.',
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
      'select.item': 'Select {name}',
      'select.selectAll': 'Select all',
      'select.deselectAll': 'Deselect all',
      'select.selectAllAria': 'Select all in this folder',
      'select.deselectAllAria': 'Deselect all in this folder',
      'select.clear': 'Clear selection',
      'select.count': '{count} selected',
      'select.downloadSelected': 'Download selected ({count})',
      'filter.placeholder': 'Filter this folder',
      'filter.aria': 'Filter this folder by name',
      'filter.treePlaceholder': 'Filter loaded folders',
      'filter.treeAria': 'Filter loaded folders by name',
      'filter.clear': 'Clear filter',
      'sort.aria': 'Sort by',
      'sort.name': 'Name',
      'sort.size': 'Size',
      'sort.mtime': 'Modified',
      'sort.asc': 'Ascending',
      'sort.desc': 'Descending',
      'compression.label': 'No compression (ZIP store, faster)',
      'options.title': 'Download options',
      'options.toggleAria': 'Toggle download options',
      'compression.toggle': 'Toggle ZIP compression',
      'recent.title': 'Recent downloads',
      'recent.empty': 'No downloads yet',
      'recent.retry': 'Retry',
      'recent.clear': 'Clear history',
      'recent.failed': 'Failed',
      'recent.ok': 'Done',
      'recent.items': '{count} items',
      'recent.deliverable': 'Deliverable',
      'recent.retryHint': 'Click to download again',
      'recent.retryName': 'Download {name} again',
      'recent.failedName': 'Download {name} again (last attempt failed: {message})',
      'time.now': 'just now',
      'time.minutes': '{n} min ago',
      'time.hours': '{n} h ago',
      'time.days': '{n} d ago',
      'time.months': '{n} mo ago',
      'time.years': '{n} y ago',
      'pane.stale': 'Refresh failed — showing the last result',
      'retry.dismiss': 'Dismiss',
      'deliverable.download': 'Download',
      'deliverable.downloadAria': 'Download this file',
      'filter.noMatch': 'No matches',
      'exclude.title': 'Exclusions',
      'exclude.toggleAria': 'Exclusions',
      'exclude.toggle': 'Exclude {name}',
      'exclude.addPlaceholder': 'Add a segment name',
      'exclude.add': 'Add',
      'exclude.addAria': 'Add an exclusion segment',
      'exclude.remove': 'Remove exclusion {name}',
      'exclude.invalid': 'An exclusion must be a single segment name (no / or \\)',
      'exclude.count': 'Excluded {count} items',
      'precheck.title': 'Confirm download',
      'precheck.message': 'About to archive {entries} entries ({size}). This may take a while. Continue?',
      'precheck.confirm': 'Download',
      'precheck.cancel': 'Cancel',
      'precheck.close': 'Close',
      'error.duplicateNames': 'The selection has more than one item named "{name}"; they cannot share one ZIP. Deselect one and try again.',
      'error.invalidParams': 'The request parameters are invalid.',
      'error.sessionNotFound': 'The session does not exist or has ended.',
      'error.notFound': 'The target does not exist; it may have been moved or deleted.',
      'error.outsideWorkspace': 'The target is outside the workspace and cannot be downloaded.',
      'error.notRegularFile': 'The target is not a regular file. Symbolic links and other special files cannot be downloaded directly.',
      'error.notDirectory': 'The target is not a folder. Symbolic links and other special files cannot be archived directly.',
      'error.notDownloadable': 'This kind of target cannot be downloaded. Symbolic links and other special files cannot be downloaded directly.',
      'error.renderFailed': 'This view failed to render. Try again; if it still fails, refresh the page or switch tabs.',
      'error.tooLarge': 'The target is too large to download.',
      'error.readFailed': 'The read failed; please retry.',
      'error.unauthorized': 'Your sign-in has expired; refresh the page and retry.',
      'error.remoteUnavailable': 'Downloads are unavailable: the session workspace service is not ready.',
      'error.unavailable': 'Download failed: {message}',
      'error.network': 'The network request failed.',
      'error.unknown': 'Unknown error.',
    }

    /** Client-side failure code for two selected targets sharing one archive name. */
    const DUPLICATE_SELECTION_CODE = 'duplicate-selection-name'

    /** Failure codes from the Host route (SPEC 2.6) mapped to copy keys. */
    const FAILURE_KEYS = {
      'invalid-params': 'error.invalidParams',
      [DUPLICATE_SELECTION_CODE]: 'error.duplicateNames',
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

    /** Identifier of the one style element this plugin injects. */
    const CSS_TAG_ID = 'dsh-workspace-download/ui.css'
    /**
     * Component styles as one injected sheet.
     *
     * A client bundle has no build-time CSS modules, so the sheet is injected once
     * from the factory (the same approach the shell's own plugins take). Every class
     * carries the `dshwd-` prefix so nothing can collide with the product's hashed
     * CSS-module names, and every value is a theme token or the geometry the
     * official file tree uses: only tokens adapt to the dark theme, hard-coded colors
     * do not. Reproduced from `@deepseek-ai/dsh-client-ui-sidebar-files`.
     */
    const CSS = [
      '.dshwd-root{height:100%;min-height:0;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);flex-direction:column;flex:auto;line-height:1.5;display:flex}',
      '.dshwd-header{box-sizing:border-box;border-bottom:.5px solid var(--dsw-alias-border-l3);flex:none;align-items:center;gap:4px;height:38px;padding:0 6px 0 16px;display:flex}',
      '.dshwd-path{flex:1 1 auto;margin-right:12px;min-width:0}',
      '.dshwd-body{scrollbar-gutter:stable;flex:auto;min-height:0;margin-right:2px;padding:8px 0 8px 8px;overflow:auto}',
      '.dshwd-breadcrumb{margin:0 0 6px;padding:0 8px;gap:2px;align-items:center;display:flex;flex-wrap:wrap;list-style:none}',
      '.dshwd-crumb{color:var(--dsw-alias-label-secondary);font:inherit;background:0 0;border:0;border-radius:var(--dsw-radius-sm);cursor:pointer;padding:2px 6px;max-width:14em;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}',
      '.dshwd-crumb:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshwd-crumbCurrent{color:var(--dsw-alias-label-primary);font:inherit;padding:2px 6px;max-width:14em;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}',
      '.dshwd-crumbSeparator{color:var(--dsw-alias-label-tertiary);flex:none}',
      '.dshwd-level{margin:0;padding:0;list-style:none}',
      '.dshwd-level .dshwd-level{padding-left:18px}',
      '.dshwd-item{margin:0;padding:0}',
      '.dshwd-row{width:100%;min-width:0;color:inherit;font:inherit;text-align:left;border-radius:var(--dsw-radius-md);cursor:pointer;background:0 0;border:0;align-items:center;gap:6px;padding:5px 10px;display:flex}',
      '.dshwd-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshwd-row[aria-selected=true]{background:var(--dsw-alias-interactive-bg-active)}',
      '.dshwd-rowWrap{position:relative;align-items:center;display:flex;gap:2px}',
      '.dshwd-rowWrap>.dshwd-row{padding-right:2px}',
      '.dshwd-rowWrap>.dshwd-rowAction{opacity:0;transition:opacity .12s ease}',
      '.dshwd-rowWrap:hover>.dshwd-rowAction,.dshwd-rowWrap:focus-within>.dshwd-rowAction{opacity:1}',
      '.dshwd-rowWrapAlways>.dshwd-rowAction{opacity:1}',
      '.dshwd-rowName{width:100%;min-width:0;color:inherit;font:inherit;text-align:left;cursor:pointer;background:0 0;border:0;align-items:center;gap:6px;padding:0;display:flex;flex:1}',
      '.dshwd-rowStatic{width:100%;min-width:0;color:var(--dsw-alias-label-tertiary);font:inherit;text-align:left;border-radius:var(--dsw-radius-md);align-items:center;gap:6px;padding:5px 10px;display:flex}',
      '.dshwd-caret{color:var(--dsw-alias-label-tertiary);flex:none;transition:transform .12s ease;align-items:center;display:inline-flex}',
      '.dshwd-caret[data-expanded=true]{transform:rotate(90deg)}',
      '.dshwd-icon{color:var(--dsw-alias-label-tertiary);flex:none}',
      '.dshwd-fileIcon{flex:none}',
      '.dshwd-name{white-space:nowrap;text-overflow:ellipsis;min-width:0;overflow:hidden}',
      '.dshwd-size{color:var(--dsw-alias-label-tertiary);flex:none;font-size:12px}',
      '.dshwd-mtime{color:var(--dsw-alias-label-tertiary);flex:none;font-size:12px;margin-left:auto;white-space:nowrap}',
      '.dshwd-sort{display:inline-flex;align-items:center;gap:2px;flex:none}',
      '.dshwd-sortSelect{height:28px;box-sizing:border-box;padding:0 4px;color:var(--dsw-alias-label-secondary);background:0 0;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);font:inherit;font-size:12px;cursor:pointer}',
      '.dshwd-rowAction{flex:none;align-items:center;display:inline-flex}',
      '.dshwd-check{width:14px;height:14px;margin:0;flex:none;accent-color:var(--dsw-alias-link);cursor:pointer}',
      '.dshwd-check:disabled{cursor:default;opacity:.5}',
      '.dshwd-checkLabel{display:inline-flex;align-items:center;gap:4px;flex:none;color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,13px);cursor:pointer;white-space:nowrap}',
      '.dshwd-checkLabel:hover{color:var(--dsw-alias-label-primary)}',
      '.dshwd-checkLabel[data-disabled=true]{cursor:default;opacity:.6}',
      '.dshwd-count{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap}',
      '.dshwd-filter{display:flex;align-items:center;gap:4px;flex:none;padding:6px 8px 0 8px}',
      '.dshwd-filterInput{flex:1;min-width:0;height:28px;box-sizing:border-box;padding:0 8px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);font:inherit;font-size:var(--dsh-content-font-size-secondary,13px)}',
      '.dshwd-filterInput::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dshwd-filterInput:focus{outline:2px solid var(--dsw-alias-link);outline-offset:-1px}',
      '.dshwd-excludePanel{flex-direction:column;gap:6px;flex:none;padding:8px 10px;border-bottom:.5px solid var(--dsw-alias-border-l3);display:flex}',
      '.dshwd-excludeTitle{color:var(--dsw-alias-label-secondary);margin:0;font-size:12px}',
      '.dshwd-excludeList{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;margin:0;padding:0;list-style:none}',
      '.dshwd-excludeItem{display:inline-flex;align-items:center;gap:2px}',
      '.dshwd-excludeAdd{display:flex;align-items:center;gap:4px}',
      '.dshwd-confirmText{color:var(--dsw-alias-label-primary);margin:0;font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.5}',
      '.dshwd-note{color:var(--dsw-alias-label-tertiary);margin:0;padding:3px 10px;font-size:12px}',
      '.dshwd-error{color:var(--dsw-alias-label-error);margin:0;padding:3px 10px;font-size:12px}',
      '.dshwd-status{flex-direction:column;gap:8px;padding:12px 10px;display:flex;align-items:flex-start}',
      '.dshwd-statusLine{color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,13px);margin:0;line-height:1.6}',
      '.dshwd-tool{width:28px;height:28px;color:var(--dsw-alias-label-secondary);border-radius:var(--dsw-radius-sm);cursor:pointer;background:0 0;border:none;flex:none;justify-content:center;align-items:center;padding:6px;line-height:1;display:inline-flex}',
      '.dshwd-tool svg{width:15px;height:15px}',
      '.dshwd-tool:hover,.dshwd-tool[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshwd-tool:disabled{cursor:default;opacity:.6}',
      '.dshwd-tool:disabled:hover{background:0 0;color:var(--dsw-alias-label-secondary)}',
      '.dshwd-titleIcon{flex:none}',
      '.dshwd-spacer{flex:1}',
      '.dshwd-recentList{flex-direction:column;gap:2px;min-width:240px;max-width:360px;margin:0;padding:0;list-style:none;display:flex;overflow-y:auto;max-height:320px}',
      '.dshwd-recentRow{list-style:none}',
      '.dshwd-recentItem{width:100%;min-width:0;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;background:0 0;border:0;border-radius:var(--dsw-radius-md);align-items:center;gap:6px;padding:5px 10px;display:flex}',
      '.dshwd-recentItem:hover,.dshwd-recentItem:focus-visible{background:var(--dsw-alias-interactive-bg-hover);outline:0}',
      '.dshwd-recentItem:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:-2px}',
      '.dshwd-recentName{white-space:nowrap;text-overflow:ellipsis;overflow:hidden;min-width:0;flex:1}',
      '.dshwd-recentTime{color:var(--dsw-alias-label-tertiary);flex:none;font-size:12px;white-space:nowrap}',
      '.dshwd-recentFail{color:var(--dsw-alias-label-error);flex:none;font-size:12px;white-space:nowrap}',
      '.dshwd-recentRetry{color:var(--dsw-alias-label-tertiary);flex:none;align-items:center;display:inline-flex}',
      '.dshwd-recentRetry svg{width:13px;height:13px}',
      '.dshwd-recentItem:hover .dshwd-recentRetry,.dshwd-recentItem:focus-visible .dshwd-recentRetry{color:var(--dsw-alias-label-primary)}',
      '.dshwd-recentEmpty{color:var(--dsw-alias-label-tertiary);padding:8px 10px;font-size:12px;white-space:nowrap}',
      '.dshwd-retryError{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px}',
      '.dshwd-staleNote{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.dshwd-treeTools{display:flex;align-items:center;gap:4px;flex:none;padding:6px 8px 0 8px}',
      '.dshwd-treeTools>.dshwd-filter{padding:0;flex:1;min-width:0}',
    ].join('')

    /**
     * Inject the component sheet once per document, by the same scheme the product's
     * own plugins use: one tagged style element, matched on load so a reload never
     * stacks duplicates.
     * @param doc - document to inject into.
     * @returns true when a sheet is (or already was) present.
     */
    function injectStyles(doc) {
      if (doc === undefined || doc === null || typeof doc.createElement !== 'function') return false
      const head = doc.head !== undefined && doc.head !== null ? doc.head : doc.documentElement
      if (head === undefined || head === null || typeof head.appendChild !== 'function') return false
      const selector = 'style[data-plugin-css=' + JSON.stringify(CSS_TAG_ID) + ']'
      if (typeof doc.querySelector === 'function' && doc.querySelector(selector) !== null) return true
      const tag = doc.createElement('style')
      if (tag.dataset === undefined) tag.dataset = {}
      tag.dataset.plugin = 'dsh-workspace-download'
      tag.dataset.pluginCss = CSS_TAG_ID
      tag.textContent = CSS
      head.appendChild(tag)
      return true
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
     * Whether one listing row is safe to render.
     *
     * The Remote listing is schema-checked today, but this bundle renders the one surface
     * whose crash takes the whole React tree down with it (the shipped shell has no product
     * error boundary), so a malformed row is dropped rather than trusted.
     * @param entry - one element of a listing's `entries`.
     * @returns true for an object carrying a string name.
     */
    function isListingEntry(entry) {
      return entry !== null && typeof entry === 'object' && typeof entry.name === 'string'
    }

    /**
     * Keep only the listing rows that are safe to render.
     * @param entries - a listing's `entries`, whatever shape it arrived in.
     * @returns a filtered array.
     */
    function sanitizeEntries(entries) {
      return Array.isArray(entries) ? entries.filter(isListingEntry) : []
    }

    /**
     * Order a listing for display: directories first, then by name. Malformed rows are
     * dropped here too, so a view handed raw data still cannot throw.
     * @param entries - the listing as the endpoint returned it.
     * @returns a new, ordered array.
     */
    function orderEntries(entries) {
      const source = sanitizeEntries(entries)
      return [...source].sort((left, right) => {
        const leftRank = left.type === 'directory' ? 0 : 1
        const rightRank = right.type === 'directory' ? 0 : 1
        if (leftRank !== rightRank) return leftRank - rightRank
        if (left.name < right.name) return -1
        if (left.name > right.name) return 1
        return 0
      })
    }

    /** Sort keys the download page offers (SPEC 4.3, v0.5.0). */
    const SORT_KEYS = ['name', 'size', 'mtime']

    /**
     * Format a recent-download timestamp as a DSH relative time (v0.7.0).
     *
     * Uses the shell's `relativeTime` primitive (the same one the workspace list uses)
     * with the official `time.*` wording; falls back to the absolute format when the
     * primitive is unavailable.
     * @param at - epoch milliseconds.
     * @param now - current epoch milliseconds.
     * @param t - copy function.
     * @returns the relative label, or the absolute format as a fallback.
     */
    function recentTimeLabel(at, now, t) {
      if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return undefined
      const relative = typeof primitives.relativeTime === 'function' ? primitives.relativeTime(at, now) : undefined
      if (relative === undefined || relative === null || typeof relative.unit !== 'string') return formatMtime(at)
      if (relative.unit === 'now') return t('time.now')
      return t(`time.${relative.unit}`, { n: relative.n })
    }

    /**
     * Order a listing by one sort key and direction (v0.5.0).
     *
     * Directories always come first, ordered by name; files follow, ordered by the
     * chosen key. Missing values (size/mtime absent) sort last in ascending order and
     * last in descending order too, so an entry without metadata never jumps ahead.
     * @param entries - the listing as the endpoint returned it.
     * @param key - `'name'`, `'size'` or `'mtime'`.
     * @param direction - `'asc'` or `'desc'`.
     * @returns a new, ordered array.
     */
    function sortEntries(entries, key, direction) {
      const source = sanitizeEntries(entries)
      const sortKey = SORT_KEYS.includes(key) ? key : 'name'
      const sign = direction === 'desc' ? -1 : 1
      const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
      const valueOf = (entry) => {
        if (sortKey === 'size') return typeof entry.size === 'number' ? entry.size : undefined
        if (sortKey === 'mtime') return typeof entry.mtimeMs === 'number' ? entry.mtimeMs : undefined
        return undefined
      }
      return [...source].sort((left, right) => {
        const leftDir = left.type === 'directory'
        const rightDir = right.type === 'directory'
        if (leftDir !== rightDir) return leftDir ? -1 : 1
        if (sortKey === 'name' || leftDir) return sign * byName(left, right)
        const leftValue = valueOf(left)
        const rightValue = valueOf(right)
        if (leftValue === undefined && rightValue === undefined) return byName(left, right)
        if (leftValue === undefined) return 1
        if (rightValue === undefined) return -1
        if (leftValue !== rightValue) return sign * (leftValue - rightValue)
        return byName(left, right)
      })
    }

    /**
     * Format a modification time for a row (local time, minute precision).
     * @param mtimeMs - epoch milliseconds from the listing endpoint.
     * @returns the formatted text, or undefined when the value is absent.
     */
    function formatMtime(mtimeMs) {
      if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return undefined
      const date = new Date(mtimeMs)
      if (Number.isNaN(date.getTime())) return undefined
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /**
     * Normalize a single target or a selection into an ordered path list.
     *
     * `paths` keeps the caller's order (the selection helpers return a stable,
     * sorted list); `path` is the single-target form every existing entry uses.
     * @param params - `paths` (array) or `path` (string).
     * @returns non-empty target paths, in URL order.
     */
    function normalizeDownloadPaths(params) {
      const source = params === undefined || params === null ? {} : params
      if (Array.isArray(source.paths)) {
        return source.paths.filter((value) => typeof value === 'string' && value !== '')
      }
      if (typeof source.path === 'string' && source.path !== '') return [source.path]
      return []
    }

    /**
     * Normalize a selection into a stable, deduplicated path list.
     * @param value - selected paths, whatever shape they arrived in.
     * @returns unique non-empty paths, sorted so the batch URL is deterministic.
     */
    function checkedPaths(value) {
      if (!Array.isArray(value)) return []
      const unique = new Set()
      for (const item of value) if (typeof item === 'string' && item !== '') unique.add(item)
      return [...unique].sort()
    }

    /**
     * Find a top-level archive name that two selected targets would share.
     *
     * The Host puts every selected item at the archive root under its canonical
     * basename, so two same-named items from different folders cannot share one ZIP
     * and the whole order is refused with 400 invalid-params. This best-effort check
     * turns that doomed request into a readable message before the HEAD preflight; the
     * Host remains authoritative (it also resolves target spellings and sanitizes names).
     * @param paths - selected target paths.
     * @returns the duplicated top-level name, or undefined when all are distinct.
     */
    function duplicateSelectionName(paths) {
      const list = normalizeDownloadPaths({ paths })
      if (list.length < 2) return undefined
      // The Host canonicalises a POSIX path on '/' only: a backslash is an ordinary
      // character there, so 'a\\b.txt' is one top-level name, not a path. A Windows
      // drive/UNC path keeps both separators.
      const windowsStyle = (path) => /^[A-Za-z]:/u.test(path) || path.startsWith('\\\\')
      const absolute = (path) => path.startsWith('/') || windowsStyle(path)
      // Mixing absolute and relative spellings may name one target the Host dedupes;
      // let the Host decide rather than refuse a valid selection here.
      const kinds = new Set(list.map((path) => (absolute(path) ? 'abs' : 'rel')))
      if (kinds.size > 1) return undefined
      const targets = new Set()
      const names = new Set()
      for (const path of list) {
        const key = String(path).replace(/^\.\//, '').replace(/[/\\]+$/, '')
        if (targets.has(key)) continue
        targets.add(key)
        const name = windowsStyle(key) ? basename(key) : key.slice(key.lastIndexOf('/') + 1)
        if (name === '') continue
        if (names.has(name)) return name
        names.add(name)
      }
      return undefined
    }

    /**
     * Toggle one path in a selection.
     * @param current - current selection.
     * @param path - path to add or remove.
     * @returns the next sorted selection.
     */
    function toggleCheckedPath(current, path) {
      const selected = checkedPaths(current)
      if (typeof path !== 'string' || path === '') return selected
      const next = new Set(selected)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return [...next].sort()
    }

    /**
     * Whether every target path is selected.
     * @param selected - current selection.
     * @param paths - target paths (one directory's downloadable entries).
     * @returns true when there is at least one target and all of them are selected.
     */
    function allChecked(selected, paths) {
      const targets = checkedPaths(paths)
      if (targets.length === 0) return false
      const chosen = new Set(checkedPaths(selected))
      return targets.every((path) => chosen.has(path))
    }

    /**
     * Toggle one directory's downloadable entries in a selection: when every target is
     * already selected they are removed, otherwise all of them are added. Entries outside
     * the directory stay as they are.
     * @param current - current selection.
     * @param paths - target paths of the current directory.
     * @returns the next sorted selection.
     */
    function toggleCheckedAll(current, paths) {
      const selected = checkedPaths(current)
      const targets = checkedPaths(paths)
      if (targets.length === 0) return selected
      const remove = allChecked(selected, targets)
      const next = new Set(selected)
      for (const path of targets) {
        if (remove) next.delete(path)
        else next.add(path)
      }
      return [...next].sort()
    }

    /** Exclusion settings storage key (localStorage, best effort). */
    const EXCLUDE_STORAGE_KEY = 'dsh-workspace-download.exclude'
    /** Segment names excluded by default while scanning directories (SPEC 2.9). */
    const DEFAULT_EXCLUDE_SEGMENTS = ['node_modules', '.git', '__pycache__']
    /** Characters an `exclude` value cannot contain: it must be one segment name. */
    const INVALID_EXCLUDE_SEGMENT = /[\\/\u0000]/u

    /**
     * Whether one value is a usable `exclude` segment name (SPEC 2.9).
     * @param value - candidate segment name.
     * @returns true for one non-empty segment that is not `.`/`..` and holds no `/`, `\` or NUL.
     */
    function isExcludeSegment(value) {
      return typeof value === 'string' && value !== '' && value !== '.' && value !== '..'
        && !INVALID_EXCLUDE_SEGMENT.test(value)
    }

    /**
     * Keep only valid, unique `exclude` segment names in their given order.
     * @param value - candidate list.
     * @returns the normalized list.
     */
    function normalizeExcludeList(value) {
      if (!Array.isArray(value)) return []
      const unique = []
      for (const item of value) {
        if (!isExcludeSegment(item)) continue
        if (unique.includes(item)) continue
        unique.push(item)
      }
      return unique
    }

    /** @returns the default exclusion settings: the three defaults enabled, no custom names. */
    function defaultExcludeConfig() {
      return { excluded: [...DEFAULT_EXCLUDE_SEGMENTS], custom: [] }
    }

    /**
     * Normalize one stored or edited exclusion settings object.
     * @param raw - parsed settings, whatever shape it arrived in.
     * @returns `{ excluded, custom }` with valid, unique segment names.
     */
    function normalizeExcludeConfig(raw) {
      if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return defaultExcludeConfig()
      }
      const excluded = Array.isArray(raw.excluded)
        ? normalizeExcludeList(raw.excluded)
        : [...DEFAULT_EXCLUDE_SEGMENTS]
      const custom = normalizeExcludeList(raw.custom)
        .filter((name) => !DEFAULT_EXCLUDE_SEGMENTS.includes(name))
      return { excluded, custom }
    }

    /**
     * Read the exclusion settings from localStorage, falling back to the defaults
     * when storage is unavailable, unreadable or malformed.
     * @returns the loaded settings.
     */
    function loadExcludeConfig() {
      try {
        const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined
        if (storage === undefined || storage === null || typeof storage.getItem !== 'function') {
          return defaultExcludeConfig()
        }
        const text = storage.getItem(EXCLUDE_STORAGE_KEY)
        if (typeof text !== 'string' || text === '') return defaultExcludeConfig()
        return normalizeExcludeConfig(JSON.parse(text))
      } catch (error) {
        return defaultExcludeConfig()
      }
    }

    /**
     * Persist the exclusion settings to localStorage; failures are ignored.
     * @param config - settings to store.
     * @returns whether the write succeeded.
     */
    function saveExcludeConfig(config) {
      try {
        const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined
        if (storage === undefined || storage === null || typeof storage.setItem !== 'function') return false
        storage.setItem(EXCLUDE_STORAGE_KEY, JSON.stringify({
          excluded: normalizeExcludeList(config.excluded),
          custom: normalizeExcludeList(config.custom),
        }))
        return true
      } catch (error) {
        return false
      }
    }

    /** Module-level exclusion settings shared by the tree and the download page. */
    let excludeConfig = loadExcludeConfig()
    /** Listeners notified when the exclusion settings change. */
    const excludeListeners = new Set()

    /**
     * Read the current exclusion settings as plain data.
     * @returns every known segment (defaults then custom) with its enabled flag, and
     *   the enabled segment names in request order.
     */
    function excludeSnapshot() {
      const items = [...DEFAULT_EXCLUDE_SEGMENTS, ...excludeConfig.custom].map((name) => ({
        name,
        custom: !DEFAULT_EXCLUDE_SEGMENTS.includes(name),
        enabled: excludeConfig.excluded.includes(name),
      }))
      return {
        items,
        enabled: items.filter((item) => item.enabled).map((item) => item.name),
      }
    }

    /**
     * Observe exclusion settings changes.
     * @param listener - synchronous invalidation callback.
     * @returns unsubscribe callback.
     */
    function subscribeExclude(listener) {
      excludeListeners.add(listener)
      return () => {
        excludeListeners.delete(listener)
      }
    }

    /**
     * Replace the exclusion settings, persist them and notify subscribers.
     * @param next - settings to apply.
     */
    function updateExcludeConfig(next) {
      excludeConfig = normalizeExcludeConfig(next)
      saveExcludeConfig(excludeConfig)
      for (const listener of [...excludeListeners]) listener()
    }

    /**
     * Enable or disable one segment in the exclusion settings.
     * @param name - segment name.
     * @param enabled - the new state.
     * @returns false for an invalid segment name.
     */
    function setExcludeEnabled(name, enabled) {
      if (!isExcludeSegment(name)) return false
      const next = new Set(excludeConfig.excluded)
      if (enabled) next.add(name)
      else next.delete(name)
      updateExcludeConfig({ excluded: [...next], custom: excludeConfig.custom })
      return true
    }

    /**
     * Add (and enable) one custom exclusion segment.
     * @param name - segment name to add.
     * @returns false for an invalid segment name.
     */
    function addExcludeSegment(name) {
      const trimmed = typeof name === 'string' ? name.trim() : ''
      if (!isExcludeSegment(trimmed)) return false
      const custom = excludeConfig.custom.includes(trimmed) || DEFAULT_EXCLUDE_SEGMENTS.includes(trimmed)
        ? excludeConfig.custom
        : [...excludeConfig.custom, trimmed]
      const excluded = excludeConfig.excluded.includes(trimmed)
        ? excludeConfig.excluded
        : [...excludeConfig.excluded, trimmed]
      updateExcludeConfig({ excluded, custom })
      return true
    }

    /**
     * Remove one custom exclusion segment; a default segment can only be unchecked.
     * @param name - custom segment name.
     * @returns false when the name is not a custom segment.
     */
    function removeExcludeSegment(name) {
      if (typeof name !== 'string' || !excludeConfig.custom.includes(name)) return false
      updateExcludeConfig({
        excluded: excludeConfig.excluded.filter((item) => item !== name),
        custom: excludeConfig.custom.filter((item) => item !== name),
      })
      return true
    }

    /** Restore the default exclusion settings and clear the stored value (tests). */
    function resetExcludeConfig() {
      excludeConfig = defaultExcludeConfig()
      try {
        const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined
        if (storage !== undefined && storage !== null && typeof storage.removeItem === 'function') {
          storage.removeItem(EXCLUDE_STORAGE_KEY)
        }
      } catch (error) {
        // Storage failures degrade to defaults.
      }
      for (const listener of [...excludeListeners]) listener()
    }

    /**
     * Trim a filter query.
     * @param value - raw input.
     * @returns the trimmed query (empty means no filter).
     */
    function normalizeFilter(value) {
      return typeof value === 'string' ? value.trim() : ''
    }

    /**
     * Whether one entry name matches a filter: case-insensitive substring.
     * @param name - entry basename.
     * @param filter - filter input.
     * @returns true when the filter is empty or the name contains it.
     */
    function matchesFilter(name, filter) {
      const needle = normalizeFilter(filter).toLowerCase()
      if (needle === '') return true
      return String(name).toLowerCase().includes(needle)
    }

    /**
     * Filter one listing by entry name; the filter is pure client-side, no request.
     * @param entries - entries to filter.
     * @param filter - filter input.
     * @returns the matching entries in their given order.
     */
    function filterEntries(entries, filter) {
      const source = Array.isArray(entries) ? entries : []
      if (normalizeFilter(filter) === '') return source
      return source.filter((entry) => matchesFilter(entry !== undefined && entry !== null ? entry.name : '', filter))
    }

    /** Entries above this count turn a HEAD preflight into a confirmation (SPEC 2.10). */
    const PRECHECK_ENTRY_THRESHOLD = 5000
    /** Total bytes above this value turn a HEAD preflight into a confirmation (SPEC 2.10). */
    const PRECHECK_BYTES_THRESHOLD = 1024 * 1024 * 1024
    /** Default ZIP compression when no preference is stored (v0.9.0, SPEC 2.17). */
    const DEFAULT_COMPRESSION = 'deflate'

    /**
     * Effective client settings (v0.9.0, SPEC 4.7): the host's boot marker carries
     * the configured precheck thresholds and default compression; `apply` receives
     * them and stores them here. `config` remains the fallback for unit tests.
     */
    let clientSettings = {
      precheckEntries: PRECHECK_ENTRY_THRESHOLD,
      precheckBytes: PRECHECK_BYTES_THRESHOLD,
      compression: DEFAULT_COMPRESSION,
    }

    /**
     * Normalize one positive integer setting (v0.9.0).
     * @param value - the raw value.
     * @param fallback - the default.
     * @returns the value when it is a positive safe integer, else the fallback.
     */
    function normalizePositiveInteger(value, fallback) {
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : fallback
    }

    /**
     * Resolve the client settings from the boot marker (first) or the row config.
     * @param config - the row's config object, when the loader passes one.
     * @returns `{ precheckEntries, precheckBytes, compression }`.
     */
    function clientSettingsFrom(config) {
      let injected
      try {
        injected = typeof globalThis !== 'undefined' ? globalThis[BOOT_MARKER] : undefined
      } catch {
        injected = undefined
      }
      const source = injected !== undefined && injected !== null && typeof injected === 'object'
        ? injected
        : (config !== undefined && config !== null && typeof config === 'object' ? config : {})
      return {
        precheckEntries: normalizePositiveInteger(source.precheckEntries, PRECHECK_ENTRY_THRESHOLD),
        precheckBytes: normalizePositiveInteger(source.precheckBytes, PRECHECK_BYTES_THRESHOLD),
        compression: source.compression === 'store' ? 'store' : DEFAULT_COMPRESSION,
      }
    }

    /** @returns a copy of the effective client settings (for tests and the state probe). */
    function clientSettingsSnapshot() {
      return { ...clientSettings }
    }

    /**
     * Read one non-negative numeric response header.
     * @param response - HEAD reply.
     * @param name - header name.
     * @returns the number, or undefined when absent or unreadable.
     */
    function headerNumber(response, name) {
      const header = response !== undefined && response !== null && response.headers !== undefined
        && typeof response.headers.get === 'function'
        ? response.headers.get(name)
        : undefined
      if (typeof header !== 'string' || header.trim() === '') return undefined
      const value = Number(header.trim())
      return Number.isFinite(value) && value >= 0 ? value : undefined
    }

    /**
     * Whether a settled HEAD preflight needs the user's confirmation first.
     *
     * Above either threshold the UI asks before any GET; when the Host sent no
     * statistics headers the download proceeds directly (SPEC 2.10).
     * @param result - settled preflight result.
     * @returns true when confirmation is required.
     */
    function needsPrecheckConfirmation(result) {
      if (result === undefined || result === null) return false
      const entries = typeof result.entries === 'number' ? result.entries : undefined
      const totalBytes = typeof result.totalBytes === 'number' ? result.totalBytes : undefined
      return (entries !== undefined && entries > clientSettings.precheckEntries)
        || (totalBytes !== undefined && totalBytes > clientSettings.precheckBytes)
    }

    /**
     * Build the success notice for a download that skipped links or excluded entries.
     * @param t - copy function.
     * @param skipped - skipped symbolic links count.
     * @param excluded - excluded entries count.
     * @returns the notice text, or undefined when there is nothing to report.
     */
    function successNotice(t, skipped, excluded) {
      const parts = []
      if (typeof skipped === 'number' && skipped > 0) parts.push(t('tree.skippedLinks', { count: skipped }))
      if (typeof excluded === 'number' && excluded > 0) parts.push(t('exclude.count', { count: excluded }))
      return parts.length === 0 ? undefined : parts.join(' ')
    }

    /**
     * Build the document-relative download URL (SPEC 4.2 step 1).
     *
     * A single target stays `path=<one>`; a batch repeats `path` once per target in the
     * given order (`URLSearchParams.append`), which the Host folds into one ZIP. Every
     * target is encoded by URLSearchParams, and the order is stable for a given selection.
     * @param params - session, target `path` or `paths`, and kind.
     * @returns the relative URL, never leading with a slash.
     */
    /**
     * Normalize a deliverables download target (v0.6.0, SPEC 2.16).
     * @param value - `{seq, index, source}` or anything else.
     * @returns `{seq, index, source}` or undefined when the value is not a target.
     */
    function normalizeDeliverable(value) {
      if (value === undefined || value === null || typeof value !== 'object') return undefined
      const source = value.source === 'changed' ? 'changed' : value.source === 'presented' ? 'presented' : undefined
      const seq = Number(value.seq)
      const index = Number(value.index)
      if (source === undefined || !Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(index) || index < 0) return undefined
      return { seq, index, source }
    }

    /** localStorage key of the compression preference. */
    const COMPRESSION_STORAGE_KEY = 'dsh-workspace-download.compression'
    /** localStorage key of the recent-downloads list. */
    const RECENT_STORAGE_KEY = 'dsh-workspace-download.recent'
    /** Most recent downloads kept. */
    const RECENT_LIMIT = 10

    /**
     * Read one preference from localStorage, falling back when storage is unavailable.
     * @param key - storage key.
     * @returns the stored string, or undefined.
     */
    function readStoredString(key) {
      try {
        const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined
        if (storage === undefined || storage === null || typeof storage.getItem !== 'function') return undefined
        const value = storage.getItem(key)
        return typeof value === 'string' ? value : undefined
      } catch (error) {
        return undefined
      }
    }

    /**
     * Write one preference to localStorage, ignoring storage failures.
     * @param key - storage key.
     * @param value - string to store.
     */
    function writeStoredString(key, value) {
      try {
        const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined
        if (storage === undefined || storage === null || typeof storage.setItem !== 'function') return
        storage.setItem(key, value)
      } catch (error) {
        // Storage is optional: the preference simply does not persist.
      }
    }

    /**
     * Compression preference shared by both surfaces; `store` = no ZIP compression.
     * A stored user preference wins; with none, `apply` applies the configured default
     * (v0.9.0, SPEC 2.15).
     */
    const storedCompressionPreference = readStoredString(COMPRESSION_STORAGE_KEY)
    let compressionPreference = storedCompressionPreference === 'store' || storedCompressionPreference === 'deflate'
      ? storedCompressionPreference
      : DEFAULT_COMPRESSION
    const compressionListeners = new Set()

    /** @returns the current compression preference. */
    function compressionSnapshot() {
      return compressionPreference
    }

    /**
     * Subscribe to compression preference changes.
     * @param listener - called after a change.
     * @returns disposer.
     */
    function subscribeCompression(listener) {
      compressionListeners.add(listener)
      return () => compressionListeners.delete(listener)
    }

    /**
     * Set the compression preference and persist it.
     * @param value - `'store'` or anything else for `'deflate'`.
     */
    function setCompressionPreference(value) {
      const next = value === 'store' ? 'store' : 'deflate'
      if (next === compressionPreference) return
      compressionPreference = next
      writeStoredString(COMPRESSION_STORAGE_KEY, next)
      for (const listener of [...compressionListeners]) listener()
    }

    /** Recent downloads (newest first), persisted in localStorage. */
    let recentDownloads = loadRecentDownloads()
    const recentListeners = new Set()

    /**
     * Read the persisted recent-downloads list.
     * @returns an array of entries (never throws).
     */
    function loadRecentDownloads() {
      const raw = readStoredString(RECENT_STORAGE_KEY)
      if (raw === undefined) return []
      try {
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        const clean = []
        for (const entry of parsed) {
          if (entry === null || typeof entry !== 'object') continue
          if (typeof entry.sessionId !== 'string' || typeof entry.at !== 'number' || !Array.isArray(entry.paths)) continue
          // v0.8.0: keep only the shapes the menu renders (names are React children).
          clean.push({
            sessionId: entry.sessionId,
            paths: entry.paths.filter((value) => typeof value === 'string'),
            kind: typeof entry.kind === 'string' ? entry.kind : 'zip',
            compression: entry.compression === 'store' ? 'store' : 'deflate',
            names: Array.isArray(entry.names) ? entry.names.filter((value) => typeof value === 'string').slice(0, 5) : [],
            at: entry.at,
            ok: entry.ok !== false,
            ...(entry.deliverable !== undefined && entry.deliverable !== null && typeof entry.deliverable === 'object' ? { deliverable: entry.deliverable } : {}),
            ...(Array.isArray(entry.exclude) ? { exclude: entry.exclude.filter((value) => typeof value === 'string') } : {}),
            ...(typeof entry.message === 'string' && entry.message !== '' ? { message: entry.message } : {}),
            ...(entry.directory === true ? { directory: true } : {}),
          })
        }
        // v0.8.0 (P2): cap per session, not globally — one busy session must not drop
        // another session's records on reload.
        const bySession = new Map()
        for (const entry of clean) {
          const list = bySession.get(entry.sessionId) ?? []
          list.push(entry)
          bySession.set(entry.sessionId, list)
        }
        const kept = []
        for (const list of bySession.values()) {
          kept.push(...[...list].sort((left, right) => right.at - left.at).slice(0, RECENT_LIMIT))
        }
        return kept.sort((left, right) => right.at - left.at)
      } catch (error) {
        return []
      }
    }

    /** @returns a copy of the recent-downloads list. */
    function recentDownloadsSnapshot() {
      return recentDownloads.map((entry) => ({ ...entry }))
    }

    /**
     * The recent-downloads list of one Session (v0.7.0: records are isolated per
     * session; other sessions' records are neither shown nor cleared).
     * @param sessionId - the Session whose records to return.
     * @returns copies of that session's records, newest first (at most RECENT_LIMIT).
     */
    function recentDownloadsFor(sessionId) {
      return recentDownloads
        .filter((entry) => entry.sessionId === sessionId)
        .slice(0, RECENT_LIMIT)
        .map((entry) => ({ ...entry }))
    }

    /**
     * Subscribe to recent-downloads changes.
     * @param listener - called after a change.
     * @returns disposer.
     */
    function subscribeRecent(listener) {
      recentListeners.add(listener)
      return () => recentListeners.delete(listener)
    }

    /**
     * Record one finished download attempt (newest first, capped at RECENT_LIMIT).
     * @param entry - `{sessionId, paths, kind, compression, deliverable?, names, at, ok, message?}`.
     */
    function recordRecentDownload(entry) {
      if (entry === undefined || entry === null || typeof entry.sessionId !== 'string') return
      const record = {
        sessionId: entry.sessionId,
        paths: Array.isArray(entry.paths) ? entry.paths : [],
        kind: typeof entry.kind === 'string' ? entry.kind : 'zip',
        compression: entry.compression === 'store' ? 'store' : 'deflate',
        names: Array.isArray(entry.names) ? entry.names.slice(0, 5) : [],
        at: typeof entry.at === 'number' ? entry.at : Date.now(),
        ok: entry.ok !== false,
      }
      if (entry.deliverable !== undefined && entry.deliverable !== null) record.deliverable = entry.deliverable
      if (Array.isArray(entry.exclude) && entry.exclude.length > 0) record.exclude = entry.exclude
      if (typeof entry.message === 'string' && entry.message !== '') record.message = entry.message
      // Keep the newest RECENT_LIMIT records of this session; other sessions' records
      // stay untouched (v0.7.0 isolation).
      const same = [record, ...recentDownloads.filter((entry) => entry.sessionId === record.sessionId)].slice(0, RECENT_LIMIT)
      const others = recentDownloads.filter((entry) => entry.sessionId !== record.sessionId)
      recentDownloads = [...same, ...others].sort((left, right) => right.at - left.at)
      writeStoredString(RECENT_STORAGE_KEY, JSON.stringify(recentDownloads))
      for (const listener of [...recentListeners]) listener()
    }

    /**
     * Clear the recent-downloads list.
     * @param sessionId - when given, clear only that Session's records (v0.7.0);
     *   absent clears everything.
     */
    function clearRecentDownloads(sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') {
        recentDownloads = recentDownloads.filter((entry) => entry.sessionId !== sessionId)
      } else {
        recentDownloads = []
      }
      writeStoredString(RECENT_STORAGE_KEY, JSON.stringify(recentDownloads))
      for (const listener of [...recentListeners]) listener()
    }

    function downloadUrl(params) {
      const query = new URLSearchParams()
      if (typeof params.sessionId === 'string' && params.sessionId !== '') {
        query.set('sessionId', params.sessionId)
      }
      const deliverable = normalizeDeliverable(params.deliverable)
      if (deliverable !== undefined) {
        // SPEC 2.16: coordinates instead of a path.
        query.set('seq', String(deliverable.seq))
        query.set('index', String(deliverable.index))
        query.set('source', deliverable.source)
        query.set('kind', 'deliverable')
        return `${DOWNLOAD_ROUTE}?${query.toString()}`
      }
      for (const path of normalizeDownloadPaths(params)) query.append('path', path)
      for (const segment of normalizeExcludeList(params.exclude)) query.append('exclude', segment)
      if (params.compression === 'store') query.set('compression', 'store')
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
     * How many symbolic links the archive skipped, from the HEAD reply's header.
     * @param response - HEAD reply carrying the computed headers.
     * @returns the count, or 0 when the header is absent or unreadable.
     */
    function skippedLinksFor(response) {
      const header = response !== undefined && response !== null && response.headers !== undefined
        && typeof response.headers.get === 'function'
        ? response.headers.get('x-workspace-download-skipped-symlinks')
        : undefined
      if (typeof header !== 'string' || header === '') return 0
      const count = Number.parseInt(header, 10)
      return Number.isSafeInteger(count) && count > 0 ? count : 0
    }

    /**
     * Name the browser should save the target under.
     *
     * The Host's `content-disposition` is authoritative for both single and batch
     * downloads; the fallback names one target after its basename and a batch
     * `selection.zip` (the Host's own multi-selection archive name).
     * @param response - HEAD reply carrying the computed headers.
     * @param target - one target path or a list of paths.
     * @param kind - `file` or `zip`.
     * @returns the download filename.
     */
    function filenameFor(response, target, kind) {
      const header = response !== undefined && response !== null && response.headers !== undefined
        && typeof response.headers.get === 'function'
        ? response.headers.get('content-disposition')
        : undefined
      const fromHeader = filenameFromDisposition(header)
      if (fromHeader !== undefined && fromHeader !== '') return fromHeader
      const paths = Array.isArray(target) ? target : (typeof target === 'string' && target !== '' ? [target] : [])
      // Two or more targets are always one ZIP (SPEC 2.8), whatever `kind` said; a
      // single target follows `kind` ('auto'/'file' = the target itself, 'zip' = archive).
      if (paths.length !== 1) return 'selection.zip'
      const base = basename(paths[0])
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
      if (byCode !== undefined) {
        return failure.code === DUPLICATE_SELECTION_CODE ? t(byCode, { name: failure.message }) : t(byCode)
      }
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
     *
     * The preflight uses the very same URL the anchor will open — the same repeated
     * `path` parameters for a batch — so a 413/403 for the whole order surfaces
     * before any download starts.
     * @param options - session, target `path` or `paths`, kind, cancellation and an
     *   optional fetch.
     * @returns a 2xx settlement with URL and filename, or a failure.
     */
    async function requestDownload(options) {
      const source = options === undefined || options === null ? {} : options
      const paths = normalizeDownloadPaths(source)
      const deliverable = normalizeDeliverable(source.deliverable)
      // v0.8.0 (P2): an explicit `store` or `deflate` (e.g. a recent retry) wins over
      // the current preference; only an absent value reads the preference.
      const compression = source.compression === 'store' || source.compression === 'deflate'
        ? source.compression
        : compressionSnapshot() === 'store' ? 'store' : 'deflate'
      const relative = downloadUrl({
        sessionId: source.sessionId,
        paths,
        exclude: source.exclude,
        compression: deliverable === undefined && paths.length > 0 ? compression : undefined,
        kind: source.kind,
        deliverable,
      })
      const duplicateName = deliverable === undefined ? duplicateSelectionName(paths) : undefined
      if (duplicateName !== undefined) {
        return { ok: false, status: 0, code: DUPLICATE_SELECTION_CODE, message: duplicateName }
      }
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
        return {
          ok: true,
          url: href,
          filename: filenameFor(response, paths, source.kind),
          skipped: skippedLinksFor(response),
          excluded: headerNumber(response, 'x-workspace-download-excluded'),
          entries: headerNumber(response, 'x-workspace-download-entries'),
          totalBytes: headerNumber(response, 'x-workspace-download-total-bytes'),
        }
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
     *
     * One gesture may carry one target (`path`) or a selection (`paths`); a batch is
     * always one ZIP of the repeated `path` parameters.
     * @param options - session, target `path` or `paths`, kind and copy.
     * @returns the state, the retryable gesture and its dismissal.
     */
    /**
     * Build the recent-download record for one attempt.
     * @param options - the action options (session, paths, kind, deliverable, t).
     * @param paths - normalized target paths.
     * @param deliverable - normalized deliverable coordinates, when present.
     * @param compression - effective compression preference.
     * @param filename - settled download filename, when known.
     * @param ok - whether the attempt succeeded.
     * @param message - failure message when it failed.
     * @returns the record to store.
     */
    function recentEntryFor(options, paths, deliverable, compression, filename, ok, message) {
      const names = paths.map((path) => {
        const trimmed = String(path).replace(/[/\\]+$/u, '')
        const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
        return cut === -1 ? trimmed : trimmed.slice(cut + 1)
      })
      if (deliverable !== undefined && filename !== undefined && filename !== '') names.splice(0, names.length, filename)
      const recordKind = deliverable !== undefined ? 'deliverable' : (options.kind === 'file' ? 'file' : options.kind === 'auto' ? 'auto' : 'zip')
      const record = {
        sessionId: options.sessionId,
        paths,
        kind: recordKind,
        compression: compression === 'store' ? 'store' : 'deflate',
        deliverable,
        names,
        at: Date.now(),
        ok,
        message,
      }
      // v0.8.0: remember a single-directory target so the row draws a folder icon.
      if (deliverable === undefined && recordKind === 'zip' && paths.length === 1) record.directory = true
      const exclude = normalizeExcludeList(options.exclude)
      if (exclude.length > 0) record.exclude = exclude
      return record
    }

    function useDownloadAction(options) {
      const [state, setState] = react.useState({ status: 'idle' })
      const controllerRef = react.useRef(undefined)
      const paths = normalizeDownloadPaths(options)
      const pathsKey = paths.join('\u0000')
      const exclude = normalizeExcludeList(options.exclude)
      const excludeKey = exclude.join('\u0000')
      const deliverable = normalizeDeliverable(options.deliverable)
      const deliverableKey = deliverable === undefined ? '' : `${deliverable.source}:${deliverable.seq}:${deliverable.index}`
      const compression = options.compression === 'store' ? 'store' : undefined
      react.useEffect(() => () => {
        const controller = controllerRef.current
        if (controller !== undefined) controller.abort()
      }, [])
      const run = react.useCallback(async (override) => {
        // v0.7.0: a recent-download row retries through the page's shared action by
        // passing its stored target as an override (paths / kind / compression /
        // deliverable / exclude); the confirm flow then belongs to the page, not to a
        // row that unmounts with the menu.
        const source = override !== undefined && override !== null && typeof override === 'object'
          ? { ...options, ...override }
          : options
        const sessionId = source.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') return
        const target = normalizeDownloadPaths(source)
        const targetDeliverable = normalizeDeliverable(source.deliverable)
        if (target.length === 0 && targetDeliverable === undefined) return
        const previous = controllerRef.current
        if (previous !== undefined) previous.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        controllerRef.current = controller
        const stateLabel = typeof source.label === 'string' && source.label !== '' ? source.label : undefined
        setState(stateLabel === undefined ? { status: 'downloading' } : { status: 'downloading', label: stateLabel })
        const effectiveCompression = source.compression === 'store' || source.compression === 'deflate'
          ? source.compression
          : compressionSnapshot()
        const result = await requestDownload({
          sessionId,
          paths: target,
          exclude: normalizeExcludeList(source.exclude),
          kind: targetDeliverable !== undefined ? 'deliverable' : source.kind,
          deliverable: targetDeliverable,
          compression: targetDeliverable === undefined ? effectiveCompression : undefined,
          signal: controller !== undefined ? controller.signal : undefined,
        })
        if (controller !== undefined && controller.signal.aborted === true) return
        if (result.ok === true) {
          const notice = successNotice(source.t, result.skipped, result.excluded)
          if (needsPrecheckConfirmation(result)) {
            // Large archive: ask before the GET. The anchor click is the GET, so
            // nothing is fetched until the user confirms; cancel sends nothing.
            setState({
              status: 'confirm',
              url: result.url,
              filename: result.filename,
              entries: typeof result.entries === 'number' ? result.entries : 0,
              totalBytes: typeof result.totalBytes === 'number' ? result.totalBytes : 0,
              notice,
              label: stateLabel,
              pendingRecord: recentEntryFor(source, target, targetDeliverable, effectiveCompression, result.filename, true),
            })
            return
          }
          triggerBrowserDownload(result.url, result.filename)
          recordRecentDownload(recentEntryFor(source, target, targetDeliverable, effectiveCompression, result.filename, true))
          setState(notice !== undefined ? { status: 'idle', notice, label: stateLabel } : { status: 'idle', label: stateLabel })
          return
        }
        const message = failureText(source.t, result)
        recordRecentDownload(recentEntryFor(source, target, targetDeliverable, effectiveCompression, '', false, message))
        setState({ status: 'error', message, label: stateLabel })
      }, [options.sessionId, pathsKey, excludeKey, deliverableKey, options.kind, options.compression, options.t])
      const dismiss = react.useCallback(() => {
        setState({ status: 'idle' })
      }, [])
      const confirm = react.useCallback(() => {
        if (state === undefined || state === null || state.status !== 'confirm') return
        triggerBrowserDownload(state.url, state.filename)
        if (state.pendingRecord !== undefined) recordRecentDownload(state.pendingRecord)
        setState(state.notice !== undefined ? { status: 'idle', notice: state.notice, label: state.label } : { status: 'idle', label: state.label })
      }, [state])
      const cancel = react.useCallback(() => {
        if (state === undefined || state === null || state.status !== 'confirm') return
        setState({ status: 'idle' })
      }, [state])
      return { state, run, dismiss, confirm, cancel }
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
     * Whether the tab body is currently on screen. `SidebarRightTabInfo.tab.visible`
     * is false while another tab is active, the column is collapsed, or another
     * session is on screen; absent means visible (unit tests and older records).
     * @param tab - the tab record, when the hook supplied one.
     * @returns true while the pane is visible.
     */
    function tabVisible(tab) {
      return tab === undefined || tab === null || tab.visible !== false
    }

    /**
     * The options-toggle icon: the sliders glyph, with older shells falling back to
     * icons the plugin has always used (v0.9.0: a missing export must not render an
     * undefined component).
     * @returns the icon component.
     */
    function optionsToggleIcon() {
      return primitives.IconSlidersTwoOutlineRegular ?? primitives.IconSettingsOutlineRegular ?? primitives.IconRefreshOutlineRegular
    }

    /**
     * The filter row both surfaces place under their header. Pure client-side:
     * typing filters the loaded entries by name, Escape or the clear tool empties it.
     * @param props - copy, surface kind (`pane`/`tree`) and the current query.
     * @returns the filter row element.
     */
    function FilterRow(props) {
      const t = props.t
      const value = typeof props.value === 'string' ? props.value : ''
      const onChange = typeof props.onChange === 'function' ? props.onChange : () => {}
      const kind = props.kind === 'tree' ? 'tree' : 'pane'
      const placeholder = t(kind === 'tree' ? 'filter.treePlaceholder' : 'filter.placeholder')
      const ariaLabel = t(kind === 'tree' ? 'filter.treeAria' : 'filter.aria')
      return jsx.jsxs('div', {
        className: 'dshwd-filter',
        'data-workspace-download': 'filter',
        'data-filter-kind': kind,
        children: [
          jsx.jsx('input', {
            type: 'search',
            className: 'dshwd-filterInput',
            'data-workspace-download': 'filter-input',
            value,
            placeholder,
            'aria-label': ariaLabel,
            onChange: (event) => onChange(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Escape') onChange('')
            },
          }),
          value === ''
            ? null
            : toolButton({
              kind: 'filter-clear',
              label: t('filter.clear'),
              icon: jsx.jsx(primitives.IconCloseOutlineRegular, {}),
              onClick: () => onChange(''),
            }),
        ],
      })
    }

    /**
     * The exclusion rules panel both surfaces open from their header.
     * @param props - copy, the current exclusion snapshot, the custom-name draft
     *   and the toggle/add/remove/draft gestures.
     * @returns the panel element.
     */
    function ExcludePanel(props) {
      const t = props.t
      const exclude = props.exclude !== undefined && props.exclude !== null
        ? props.exclude
        : { items: [], enabled: [] }
      const items = Array.isArray(exclude.items) ? exclude.items : []
      const draft = typeof props.draft === 'string' ? props.draft : ''
      const onToggle = typeof props.onToggle === 'function' ? props.onToggle : () => {}
      const onRemove = typeof props.onRemove === 'function' ? props.onRemove : () => {}
      const onDraftChange = typeof props.onDraftChange === 'function' ? props.onDraftChange : () => {}
      const onAdd = typeof props.onAdd === 'function' ? props.onAdd : () => {}
      return jsx.jsxs('div', {
        className: 'dshwd-excludePanel',
        'data-workspace-download': 'exclude-panel',
        children: [
          jsx.jsx('p', { className: 'dshwd-excludeTitle', children: t('exclude.title') }),
          jsx.jsx('ul', {
            className: 'dshwd-excludeList',
            children: items.map((item) => jsx.jsxs('li', {
              key: item.name,
              className: 'dshwd-excludeItem',
              'data-exclude-item': item.name,
              'data-exclude-enabled': item.enabled === true ? 'true' : 'false',
              children: [
                jsx.jsxs('label', {
                  className: 'dshwd-checkLabel',
                  title: t('exclude.toggle', { name: item.name }),
                  children: [
                    jsx.jsx('input', {
                      type: 'checkbox',
                      className: 'dshwd-check',
                      'data-exclude-toggle': item.name,
                      'aria-label': t('exclude.toggle', { name: item.name }),
                      title: t('exclude.toggle', { name: item.name }),
                      checked: item.enabled === true,
                      onChange: () => onToggle(item.name),
                    }),
                    jsx.jsx('span', { children: item.name }),
                  ],
                }),
                item.custom === true
                  ? jsx.jsx('button', {
                    type: 'button',
                    className: 'dshwd-tool',
                    'data-exclude-remove': item.name,
                    'aria-label': t('exclude.remove', { name: item.name }),
                    title: t('exclude.remove', { name: item.name }),
                    onClick: () => onRemove(item.name),
                    children: jsx.jsx(primitives.IconCloseOutlineRegular, {}),
                  })
                  : null,
              ],
            })),
          }),
          jsx.jsxs('div', {
            className: 'dshwd-excludeAdd',
            children: [
              jsx.jsx('input', {
                type: 'text',
                className: 'dshwd-filterInput',
                'data-workspace-download': 'exclude-input',
                value: draft,
                placeholder: t('exclude.addPlaceholder'),
                'aria-label': t('exclude.addAria'),
                onChange: (event) => onDraftChange(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') onAdd()
                  else if (event.key === 'Escape') onDraftChange('')
                },
              }),
              jsx.jsx(primitives.Button, {
                size: 'sm',
                'data-workspace-download': 'exclude-add',
                disabled: draft.trim() === '',
                onClick: () => onAdd(),
                children: t('exclude.add'),
              }),
            ],
          }),
          props.error === true
            ? jsx.jsx('p', {
              className: 'dshwd-error',
              role: 'alert',
              'data-workspace-download': 'exclude-error',
              children: t('exclude.invalid'),
            })
            : null,
        ],
      })
    }

    /**
     * The download options panel (v0.9.0): the ZIP compression choice lives here, no
     * longer inside the exclude panel. Single choice `deflate` (default) / `store`.
     * @param props - copy, current compression and toggle gesture.
     * @returns the panel element.
     */
    function OptionsPanel(props) {
      const t = props.t
      const compression = props.compression === 'store' ? 'store' : 'deflate'
      const onToggleCompression = typeof props.onToggleCompression === 'function' ? props.onToggleCompression : () => {}
      return jsx.jsxs('div', {
        className: 'dshwd-excludePanel',
        'data-workspace-download': 'options-panel',
        children: [
          jsx.jsx('p', { className: 'dshwd-excludeTitle', children: t('options.title') }),
          jsx.jsxs('label', {
            className: 'dshwd-checkLabel dshwd-compression',
            title: t('compression.toggle'),
            'data-workspace-download': 'compression-toggle',
            children: [
              jsx.jsx('input', {
                type: 'checkbox',
                className: 'dshwd-check',
                'data-compression': 'store',
                'aria-label': t('compression.toggle'),
                title: t('compression.toggle'),
                checked: compression === 'store',
                onChange: () => onToggleCompression(),
              }),
              jsx.jsx('span', { children: t('compression.label') }),
            ],
          }),
        ],
      })
    }

    /**
     * Confirmation for a large archive (SPEC 2.10): shown after a HEAD preflight
     * reports more entries or bytes than the thresholds, before any GET. The Modal
     * primitive portals to the document body, traps focus and closes on Escape.
     * @param props - copy, the pending preflight state and confirm/cancel gestures.
     * @returns the modal element, or null when nothing awaits confirmation.
     */
    function ConfirmDownload(props) {
      const state = props.state
      if (state === undefined || state === null || state.status !== 'confirm') return null
      const t = props.t
      const entries = typeof state.entries === 'number' ? state.entries : 0
      const totalBytes = typeof state.totalBytes === 'number' ? state.totalBytes : 0
      const cancel = () => {
        if (typeof props.onCancel === 'function') props.onCancel()
      }
      return jsx.jsx(primitives.Modal, {
        open: true,
        title: t('precheck.title'),
        closeLabel: t('precheck.close'),
        onClose: cancel,
        footer: jsx.jsxs(jsx.Fragment, { children: [
          jsx.jsx(primitives.Button, {
            size: 'sm',
            onClick: cancel,
            children: t('precheck.cancel'),
          }),
          jsx.jsx(primitives.Button, {
            size: 'sm',
            variant: 'primary',
            onClick: () => {
              if (typeof props.onConfirm === 'function') props.onConfirm()
            },
            children: t('precheck.confirm'),
          }),
        ] }),
        children: jsx.jsx('p', {
          className: 'dshwd-confirmText',
          'data-workspace-download': 'precheck-message',
          children: t('precheck.message', {
            entries,
            size: primitives.fileSizeText(totalBytes),
          }),
        }),
      })
    }

    /**
     * Render one toolbar download gesture and its failure toast.
     * @param props - settled state, copy, labels and the gesture.
     * @returns the control and, on failure, the readable error.
     */
    function ToolbarDownloadView(props) {
      // v0.7.0: the owner's `pending` (native open in flight) shows the same busy
      // state as our own download.
      const busy = props.state.status === 'downloading' || props.pending === true
      const label = props.state.label !== undefined ? props.state.label : props.label
      const ariaLabel = props.ariaKey !== undefined ? props.t(props.ariaKey) : props.ariaLabel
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
        props.state.status === 'idle' && typeof props.state.notice === 'string'
          ? jsx.jsx(primitives.Toast, {
            text: props.state.notice,
            tone: 'success',
            holdMs: 6000,
            onDone: () => props.dismiss(),
          })
          : null,
        jsx.jsx(ConfirmDownload, {
          state: props.state,
          t,
          onConfirm: props.confirm,
          onCancel: props.cancel,
        }),
      ] })
    }

    /**
     * Toolbar download control: the preview toolbar's entry, the taken-over tree's
     * header button and the selection download buttons.
     * @param props - `sessionId`, target `path` or `paths`, `kind`, copy and either
     *   explicit `label`/`ariaLabel` or the `labelKey`/`ariaKey` a registering entry
     *   names.
     * @returns the control, or null without a target.
     */
    function ToolbarDownloadButton(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      const paths = normalizeDownloadPaths({ paths: props.paths, path: props.path })
      // 'auto' lets the Host decide by target type: one selected file downloads as
      // itself, one selected directory as a ZIP, two or more items as one ZIP
      // (SPEC 2.8). Only the preview toolbar's single-file action asks for 'file'.
      const kind = props.kind === 'file' ? 'file' : props.kind === 'auto' ? 'auto' : 'zip'
      const labelKey = props.labelKey !== undefined ? props.labelKey : 'action.download'
      const ariaKey = props.ariaKey !== undefined ? props.ariaKey : labelKey
      // v0.7.0: an explicit label (a recent retry shows the recorded name) becomes a
      // fixed label in the state so the error Toast carries it instead of the generic
      // error copy, even after the recent list changes underneath.
      const fixedLabel = typeof props.label === 'string' ? props.label : undefined
      const action = useDownloadAction({
        sessionId: props.sessionId,
        paths,
        exclude: props.exclude,
        kind,
        deliverable: props.deliverable,
        compression: props.compression,
        label: fixedLabel,
        t,
      })
      // A deliverable action carries coordinates instead of paths (SPEC 2.16): only
      // return null when there is neither a path nor a deliverable target.
      if (paths.length === 0 && normalizeDeliverable(props.deliverable) === undefined) return null
      return jsx.jsx(ToolbarDownloadView, {
        state: action.state,
        t,
        label: typeof props.label === 'string' ? props.label : t(labelKey),
        ariaLabel: typeof props.ariaLabel === 'string' ? props.ariaLabel : t(ariaKey),
        labelKey: typeof props.labelKey === 'string' ? props.labelKey : undefined,
        ariaKey: typeof props.ariaKey === 'string' ? props.ariaKey : undefined,
        run: action.run,
        dismiss: action.dismiss,
        confirm: action.confirm,
        cancel: action.cancel,
        pending: props.pending === true,
      })
    }

    /**
     * Preview toolbar entry: download the previewed file.
     * @param props - owner `absolutePath` plus standard slot props.
     * @returns the download control.
     */
    function DocumentDownloadAction(props) {
      return jsx.jsx(ToolbarDownloadButton, {
        sessionId: props.sessionId,
        path: props.absolutePath,
        kind: 'file',
        t: props.t,
        labelKey: 'action.downloadFile',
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
        className: 'dshwd-rowAction',
        'data-workspace-download': 'row-action',
        'data-status': props.state.status,
        children: [
          jsx.jsx(primitives.Tooltip, {
            label: props.label,
            side: 'bottom',
            delayMs: 500,
            children: jsx.jsx('button', {
              type: 'button',
              className: 'dshwd-tool',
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
              className: 'dshwd-error',
              'data-workspace-download': 'row-error',
              children: props.state.message,
            })
            : null,
          jsx.jsx(ConfirmDownload, {
            state: props.state,
            t: props.t,
            onConfirm: props.confirm,
            onCancel: props.cancel,
          }),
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
        exclude: props.exclude,
        kind: props.kind,
        t,
      })
      return jsx.jsx(RowDownloadView, {
        state: action.state,
        t,
        label: props.label,
        run: action.run,
        confirm: action.confirm,
        cancel: action.cancel,
      })
    }

    /**
     * One icon control with its tooltip, as both surfaces draw them.
     * @param props - label, icon, pressed state, disabled state and the gesture.
     * @returns the tool control.
     */
    function toolButton(props) {
      return jsx.jsx(primitives.Tooltip, {
        label: props.label,
        side: 'bottom',
        delayMs: 500,
        children: jsx.jsx('button', {
          type: 'button',
          className: 'dshwd-tool',
          'data-workspace-download': props.kind,
          'aria-label': props.label,
          'aria-pressed': props.pressed === undefined ? undefined : props.pressed,
          title: props.label,
          disabled: props.disabled === true,
          onClick: () => props.onClick(),
          children: props.icon,
        }),
      })
    }

    /**
     * The icon one listing entry draws with.
     * @param entry - listing entry.
     * @param isDirectory - whether the entry is a directory.
     * @returns the icon element.
     */
    function entryIcon(entry, isDirectory) {
      if (isDirectory) return jsx.jsx(primitives.IconFolderCloseRegular, { className: 'dshwd-icon' })
      return jsx.jsx(primitives.FileTypeIcon, {
        kind: entry.type === 'file' ? primitives.classifyFileType(entry.name) : 'file',
        size: 16,
        className: 'dshwd-fileIcon',
      })
    }

    /**
     * One entry's row content: icon, name and, for files, the byte size.
     * @param props - entry and the directory flag.
     * @returns the content elements.
     */
    function entryNameContent(props) {
      const sizeText = typeof props.entry.size === 'number'
        ? jsx.jsx('span', { className: 'dshwd-size', 'data-workspace-download': 'size', children: primitives.fileSizeText(props.entry.size) })
        : null
      const mtimeText = formatMtime(props.entry.mtimeMs)
      const mtime = mtimeText === undefined
        ? null
        : jsx.jsx('span', { className: 'dshwd-mtime', 'data-workspace-download': 'mtime', children: mtimeText })
      return jsx.jsxs(jsx.Fragment, { children: [
        entryIcon(props.entry, props.isDirectory),
        jsx.jsx('span', { className: 'dshwd-name', children: props.entry.name }),
        sizeText,
        mtime,
      ] })
    }

    /**
     * One row of the download page: a directory the reader can enter, a file, or a
     * target that cannot be downloaded.
     * @param props - parent, entry, copy, session and navigation.
     * @returns the row element.
     */
    function DownloadPaneRow(props) {
      const entry = props.entry
      const t = props.t
      const path = joinPath(props.parent, entry.name)
      const isDirectory = entry.type === 'directory'
      const isFile = entry.type === 'file'
      const nameContent = entryNameContent({ entry, isDirectory })
      const downloadLabel = isFile
        ? t('row.downloadFile', { name: entry.name })
        : t('row.downloadDir', { name: entry.name })
      const main = isDirectory
        ? jsx.jsx('button', {
          type: 'button',
          className: 'dshwd-row',
          'data-workspace-download': 'open',
          'aria-label': t('row.openDir', { name: entry.name }),
          title: t('row.openDir', { name: entry.name }),
          onClick: () => {
            if (typeof props.onNavigate === 'function') props.onNavigate(path)
          },
          children: nameContent,
        })
        : jsx.jsx('span', {
          className: 'dshwd-row',
          'data-workspace-download': 'row',
          children: nameContent,
        })
      const action = isFile || isDirectory
        ? jsx.jsx(RowDownloadButton, {
          sessionId: props.sessionId,
          path,
          kind: isFile ? 'file' : 'zip',
          exclude: isDirectory ? props.exclude : undefined,
          t,
          label: downloadLabel,
        })
        : jsx.jsx('span', {
          className: 'dshwd-tool',
          'data-workspace-download': 'row-unsupported',
          'aria-disabled': 'true',
          title: t('row.unsupported'),
          children: jsx.jsx(primitives.IconDownloadOutlineRegular, {}),
        })
      const checked = Array.isArray(props.checked) && props.checked.includes(path)
      const checkbox = isFile || isDirectory
        ? jsx.jsx('input', {
          type: 'checkbox',
          className: 'dshwd-check',
          'data-workspace-download': 'row-check',
          'data-check-path': path,
          'aria-label': t('select.item', { name: entry.name }),
          title: t('select.item', { name: entry.name }),
          checked,
          onChange: () => {
            if (typeof props.onToggleChecked === 'function') props.onToggleChecked(path)
          },
        })
        : null
      return jsx.jsxs('li', {
        className: 'dshwd-item',
        'data-workspace-download': 'row',
        'data-kind': entry.type,
        'data-path': path,
        'data-checked': checked ? 'true' : 'false',
        children: [
          jsx.jsx('div', { className: 'dshwd-rowWrap dshwd-rowWrapAlways', children: [checkbox, main, action] }),
        ],
      })
    }

    /**
     * The sort control of the download page (v0.5.0): a select for the key and a
     * direction toggle.
     * @param props - copy, current key and direction, change gesture.
     * @returns the control element.
     */
    function SortControl(props) {
      const t = props.t
      const key = SORT_KEYS.includes(props.sortKey) ? props.sortKey : 'name'
      const direction = props.sortDir === 'desc' ? 'desc' : 'asc'
      const onChange = typeof props.onSortChange === 'function' ? props.onSortChange : () => {}
      return jsx.jsxs('span', {
        className: 'dshwd-sort',
        'data-workspace-download': 'sort',
        children: [
          jsx.jsx('select', {
            className: 'dshwd-sortSelect',
            'data-workspace-download': 'sort-select',
            'aria-label': t('sort.aria'),
            title: t('sort.aria'),
            value: key,
            onChange: (event) => onChange({ key: event.target.value, dir: direction }),
            children: SORT_KEYS.map((option) => jsx.jsx('option', {
              key: option,
              value: option,
              children: t(`sort.${option}`),
            })),
          }),
          toolButton({
            kind: 'sort-direction',
            label: t(direction === 'desc' ? 'sort.desc' : 'sort.asc'),
            icon: jsx.jsx('span', { 'aria-hidden': 'true', children: direction === 'desc' ? '↓' : '↑' }),
            onClick: () => onChange({ key, dir: direction === 'desc' ? 'asc' : 'desc' }),
          }),
        ],
      })
    }

    /**
     * The icon one recent-download record draws with (v0.7.0): the same file-type /
     * folder vocabulary the listing uses.
     * @param record - a recent-download record.
     * @returns the icon element.
     */
    function recentIcon(record) {
      const names = Array.isArray(record.names) ? record.names : []
      const first = names.length > 0 ? names[0] : undefined
      if (record.kind === 'deliverable') return jsx.jsx(primitives.IconDeliverDocRegular, { className: 'dshwd-icon' })
      if (record.directory === true || (first !== undefined && first.endsWith('/'))) return jsx.jsx(primitives.IconFolderCloseRegular, { className: 'dshwd-icon' })
      return jsx.jsx(primitives.FileTypeIcon, {
        kind: typeof first === 'string' ? primitives.classifyFileType(first) : 'file',
        size: 16,
        className: 'dshwd-fileIcon',
      })
    }

    /**
     * The label one recent-download record shows: the file/folder name, or "N items"
     * for a multi-selection (v0.7.0).
     * @param record - a recent-download record.
     * @param t - copy function.
     * @returns the display label.
     */
    function recentLabel(record, t) {
      const names = Array.isArray(record.names) ? record.names : []
      if (names.length === 0) {
        // v0.8.0: a failed deliverable has no filename; name the kind instead of "0 items".
        if (record.kind === 'deliverable') return t('recent.deliverable')
        return t('recent.items', { count: Array.isArray(record.paths) ? record.paths.length : 0 })
      }
      if (names.length === 1) return names[0]
      return t('recent.items', { count: names.length })
    }

    /**
     * One recent-download record (v0.7.0): icon, name, relative time and a failure
     * marker. The whole row is the retry gesture (click = download again), matching
     * the official menu behaviour; success rows show no status text.
     * @param props - record, copy, current time and retry gesture.
     * @returns the row element.
     */
    function RecentDownloadRow(props) {
      const t = props.t
      const record = props.record
      const name = recentLabel(record, t)
      const timeText = recentTimeLabel(record.at, props.now, t)
      const failed = record.ok === false
      const absolute = formatMtime(record.at)
      const onRetry = typeof props.onRetry === 'function' ? props.onRetry : () => {}
      return jsx.jsx('li', {
        className: 'dshwd-recentRow',
        'data-workspace-download': 'recent-row',
        'data-ok': failed ? 'false' : 'true',
        children: jsx.jsx('button', {
          type: 'button',
          role: 'menuitem',
          className: 'dshwd-recentItem',
          'data-workspace-download': 'recent-retry',
          'aria-label': failed
            ? t('recent.failedName', { name, message: record.message !== undefined ? record.message : t('recent.failed') })
            : t('recent.retryName', { name }),
          title: absolute === undefined ? t('recent.retryHint') : `${absolute} · ${t('recent.retryHint')}`,
          onClick: () => onRetry(record),
          children: [
            recentIcon(record),
            jsx.jsx('span', { className: 'dshwd-recentName', children: name }),
            failed
              ? jsx.jsx('span', {
                className: 'dshwd-recentFail',
                title: record.message,
                'data-workspace-download': 'recent-fail-badge',
                children: t('recent.failed'),
              })
              : null,
            jsx.jsx('span', { className: 'dshwd-recentTime', children: timeText }),
            jsx.jsx('span', { className: 'dshwd-recentRetry', 'aria-hidden': 'true', children: jsx.jsx(primitives.IconRefreshOutlineRegular, {}) }),
          ],
        }),
      })
    }

    /**
     * The recent-downloads menu of the download page (v0.7.0): the header clock opens
     * the official `Menu` primitive in a portal; rows are click-to-retry and the footer
     * carries the single "clear" action (clear all; no per-row delete).
     * @param props - copy, session, records, current time, retry, clear and open gestures.
     * @returns the menu element.
     */
    function RecentDownloads(props) {
      const t = props.t
      const records = Array.isArray(props.records) ? props.records : []
      const now = typeof props.now === 'number' ? props.now : Date.now()
      const onClear = typeof props.onClear === 'function' ? props.onClear : () => {}
      const onClose = typeof props.onClose === 'function' ? props.onClose : () => {}
      const onMenuOpen = typeof props.onMenuOpen === 'function' ? props.onMenuOpen : () => {}
      const onRetry = typeof props.onRetry === 'function' ? props.onRetry : () => {}
      const open = props.open === true
      // The official Menu primitive owns the footer item and its click (onSelect);
      // the anchor is the header clock tool button, and the rows arrive as Menu's
      // `children` (the menu closes after a row click, like the official menu).
      return jsx.jsx(primitives.Menu, {
        open,
        portal: true,
        autoFocus: true,
        dense: true,
        align: 'end',
        onClose: () => onClose(),
        items: [],
        footer: records.length === 0
          ? []
          : [{
            id: 'clear',
            danger: true,
            icon: jsx.jsx(primitives.IconCloseOutlineRegular, {}),
            label: t('recent.clear'),
          }],
        onSelect: (id) => {
          if (id === 'clear') {
            onClear()
            onClose()
          }
        },
        anchor: toolButton({
          kind: 'recent-toggle',
          label: t('recent.title'),
          pressed: open ? 'true' : 'false',
          icon: jsx.jsx(primitives.IconClockOutlineRegular, {}),
          onClick: () => {
            if (open) onClose()
            else onMenuOpen()
          },
        }),
        children: records.length === 0
          ? jsx.jsx('div', {
            className: 'dshwd-recentEmpty',
            'data-workspace-download': 'recent-empty',
            children: t('recent.empty'),
          })
          : jsx.jsx('ul', {
            className: 'dshwd-recentList',
            'data-workspace-download': 'recent-list',
            children: records.map((record, index) => jsx.jsx(RecentDownloadRow, {
              key: `${record.at}-${index}`,
              record,
              t,
              now,
              onRetry: (failed) => {
                onRetry(failed)
              },
            }, `${record.at}-${index}`)),
          }),
      })
    }

    /**
     * Parse the coordinates out of a deliverables action URL (v0.6.0).
     *
     * The deliverables slot hands `actionUrl` = `api/present.open?sessionId=…&seq=…&index=…`
     * (or `api/changes.open?…`); the file path itself is resolved on the Host by
     * `kind=deliverable` (SPEC 2.16).
     * @param actionUrl - the owner-provided action URL.
     * @returns `{sessionId, seq, index}` or undefined when the URL is unusable.
     */
    function parseDeliverableActionUrl(actionUrl) {
      if (typeof actionUrl !== 'string') return undefined
      const question = actionUrl.indexOf('?')
      if (question === -1) return undefined
      const query = new URLSearchParams(actionUrl.slice(question + 1))
      const sessionId = query.get('sessionId')
      const rawSeq = query.get('seq')
      const rawIndex = query.get('index')
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      // v0.8.0: missing/empty coordinates are not "0" — the owner always supplies them.
      if (rawSeq === null || rawIndex === null || !/^\d+$/u.test(rawSeq) || !/^\d+$/u.test(rawIndex)) return undefined
      const seq = Number(rawSeq)
      const index = Number(rawIndex)
      if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(index)) return undefined
      return { sessionId, seq, index }
    }

    /**
     * The deliverables download action (v0.6.0): downloads the file a presented-file
     * card or a changed-file review row points at.
     * @param props - owner props (`actionUrl`), standard props (`sessionId`, `t`) and `source`.
     * @returns the button element, or null when the action URL is unusable.
     */
    function DeliverableAction(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      const coords = parseDeliverableActionUrl(props.actionUrl)
      if (coords === undefined) return null
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : coords.sessionId
      const source = props.source === 'changed' ? 'changed' : 'presented'
      return jsx.jsx(ToolbarDownloadButton, {
        sessionId,
        deliverable: { seq: coords.seq, index: coords.index, source },
        kind: 'deliverable',
        pending: props.pending === true,
        label: t('deliverable.download'),
        ariaLabel: t('deliverable.downloadAria'),
        t,
      })
    }

    /**
     * Render the download page: path header, breadcrumb chips, the listing and its
     * state blocks.
     * @param props - workspace root, current path, listing state, copy and gestures.
     * @returns the page element tree.
     */
    function DownloadPaneView(props) {
      const t = props.t
      const root = props.root
      if (typeof root !== 'string' || root === '') {
        return jsx.jsx('div', {
          className: 'dshwd-root',
          'data-workspace-download': 'pane',
          'data-state': 'no-workspace',
          children: jsx.jsx('div', {
            className: 'dshwd-status',
            role: 'status',
            children: jsx.jsx('p', { className: 'dshwd-statusLine', children: t('pane.noWorkspace') }),
          }),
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
      const onToggleChecked = typeof props.onToggleChecked === 'function' ? props.onToggleChecked : () => {}
      const onToggleAll = typeof props.onToggleAll === 'function' ? props.onToggleAll : () => {}
      const onClearChecked = typeof props.onClearChecked === 'function' ? props.onClearChecked : () => {}
      const onFilterChange = typeof props.onFilterChange === 'function' ? props.onFilterChange : () => {}
      const onToggleExcludeOpen = typeof props.onToggleExcludeOpen === 'function' ? props.onToggleExcludeOpen : () => {}
      const onToggleCompression = typeof props.onToggleCompression === 'function' ? props.onToggleCompression : () => {}
      const compression = props.compression === 'store' ? 'store' : 'deflate'
      const optionsOpen = props.optionsOpen === true
      const onToggleOptionsOpen = typeof props.onToggleOptionsOpen === 'function' ? props.onToggleOptionsOpen : () => {}
      const recent = Array.isArray(props.recent) ? props.recent : []
      const recentOpen = props.recentOpen === true
      const onClearRecent = typeof props.onClearRecent === 'function' ? props.onClearRecent : () => {}
      const onCloseRecent = typeof props.onCloseRecent === 'function' ? props.onCloseRecent : () => {}
      const onOpenRecent = typeof props.onOpenRecent === 'function' ? props.onOpenRecent : () => {}
      const onRetryRecent = typeof props.onRetryRecent === 'function' ? props.onRetryRecent : () => {}
      const retryError = typeof props.retryError === 'string' && props.retryError !== '' ? props.retryError : undefined
      const onDismissRetryError = typeof props.onDismissRetryError === 'function' ? props.onDismissRetryError : () => {}
      const retryState = props.retryState !== undefined && props.retryState !== null ? props.retryState : { status: 'idle' }
      const onRetryConfirm = typeof props.onRetryConfirm === 'function' ? props.onRetryConfirm : () => {}
      const onRetryCancel = typeof props.onRetryCancel === 'function' ? props.onRetryCancel : () => {}
      const filter = typeof props.filter === 'string' ? props.filter : ''
      const excludeValue = props.exclude !== undefined && props.exclude !== null
        ? props.exclude
        : { items: [], enabled: [] }
      const excludeSegments = Array.isArray(excludeValue.enabled) ? excludeValue.enabled : []
      const excludeOpen = props.excludeOpen === true
      const checked = checkedPaths(props.checked)
      const checkedCount = checked.length
      const sortKey = SORT_KEYS.includes(props.sortKey) ? props.sortKey : 'name'
      const sortDir = props.sortDir === 'desc' ? 'desc' : 'asc'
      const onSortChange = typeof props.onSortChange === 'function' ? props.onSortChange : () => {}
      const ordered = listing.status === 'ready' ? sortEntries(listing.entries, sortKey, sortDir) : []
      const visible = filterEntries(ordered, filter)
      const downloadable = visible
        .filter((entry) => entry.type === 'file' || entry.type === 'directory')
        .map((entry) => joinPath(current, entry.name))
      const allSelected = allChecked(checked, downloadable)
      const selectAllLabel = t(allSelected ? 'select.deselectAll' : 'select.selectAll')
      const selectAllAria = t(allSelected ? 'select.deselectAllAria' : 'select.selectAllAria')
      const selectAll = downloadable.length === 0
        ? null
        : jsx.jsxs('label', {
          className: 'dshwd-checkLabel',
          'data-workspace-download': 'select-all',
          title: selectAllAria,
          children: [
            jsx.jsx('input', {
              type: 'checkbox',
              className: 'dshwd-check',
              'aria-label': selectAllAria,
              title: selectAllAria,
              checked: allSelected,
              onChange: () => onToggleAll(downloadable),
            }),
            jsx.jsx('span', { children: selectAllLabel }),
          ],
        })
      const selectionCount = checkedCount === 0
        ? null
        : jsx.jsx('span', {
          className: 'dshwd-count',
          'data-workspace-download': 'selected-count',
          children: t('select.count', { count: checkedCount }),
        })
      const clearSelection = checkedCount === 0
        ? null
        : toolButton({
          kind: 'clear-selection',
          label: t('select.clear'),
          icon: jsx.jsx(primitives.IconCloseOutlineRegular, {}),
          onClick: () => onClearChecked(),
        })
      const downloadSelected = checkedCount === 0
        ? null
        : jsx.jsx(ToolbarDownloadButton, {
          sessionId: props.sessionId,
          paths: checked,
          exclude: excludeSegments,
          // One checked file must download as itself, not as a one-entry ZIP
          // (SPEC 2.8: a single path keeps the target-type decision).
          kind: 'auto',
          label: t('select.downloadSelected', { count: checkedCount }),
          ariaLabel: t('select.downloadSelected', { count: checkedCount }),
          t,
        })
      const sortRow = jsx.jsx(SortControl, {
        t,
        sortKey,
        sortDir,
        onSortChange,
      })
      const recentPanel = jsx.jsx(RecentDownloads, {
        t,
        sessionId: props.sessionId,
        records: recent,
        now: props.recentNow,
        open: recentOpen,
        onClear: onClearRecent,
        onClose: onCloseRecent,
        onMenuOpen: onOpenRecent,
        onRetry: onRetryRecent,
      })
      const header = jsx.jsxs('div', {
        className: 'dshwd-header',
        'data-workspace-download': 'header',
        children: [
          jsx.jsx(primitives.PathLabel, {
            path: current,
            className: 'dshwd-path',
            'data-workspace-download': 'path',
          }),
          selectAll,
          selectionCount,
          clearSelection,
          downloadSelected,
          toolButton({
            kind: 'exclude-toggle',
            label: t('exclude.toggleAria'),
            pressed: excludeOpen ? 'true' : 'false',
            icon: jsx.jsx(primitives.IconShieldOutlineRegular, {}),
            onClick: () => onToggleExcludeOpen(),
          }),
          toolButton({
            kind: 'options-toggle',
            label: t('options.toggleAria'),
            pressed: optionsOpen ? 'true' : 'false',
            icon: jsx.jsx(optionsToggleIcon(), {}),
            onClick: () => onToggleOptionsOpen(),
          }),
          recentPanel,
          sortRow,
          toolButton({
            kind: 'reload',
            label: t('action.refresh'),
            icon: jsx.jsx(primitives.IconRefreshOutlineRegular, {}),
            onClick: () => onReload(),
          }),
        ],
      })
      const excludePanel = excludeOpen
        ? jsx.jsx(ExcludePanel, {
          t,
          exclude: excludeValue,
          draft: props.excludeDraft,
          error: props.excludeError,
          onToggle: props.onToggleExclude,
          onRemove: props.onRemoveExclude,
          onDraftChange: props.onExcludeDraftChange,
          onAdd: props.onAddExclude,
        })
        : null
      const optionsPanel = optionsOpen
        ? jsx.jsx(OptionsPanel, {
          t,
          compression,
          onToggleCompression,
        })
        : null
      const filterRow = jsx.jsx(FilterRow, {
        t,
        kind: 'pane',
        value: filter,
        onChange: onFilterChange,
      })
      const trail = crumbs.length === 0
        ? null
        : jsx.jsx('ol', {
          className: 'dshwd-breadcrumb',
          'aria-label': t('pane.breadcrumb'),
          'data-workspace-download': 'breadcrumb',
          children: crumbs.flatMap((crumb, index) => {
            const label = index === 0 ? rootLabel : crumb.label
            const item = index === crumbs.length - 1
              ? jsx.jsx('span', {
                className: 'dshwd-crumbCurrent',
                'aria-current': 'page',
                'data-workspace-download': 'crumb-current',
                children: label,
              })
              : jsx.jsx('button', {
                type: 'button',
                className: 'dshwd-crumb',
                'data-workspace-download': 'crumb',
                title: label,
                'aria-label': label,
                onClick: () => onNavigate(crumb.path),
                children: label,
              })
            const nodes = [jsx.jsx('li', { key: crumb.path, className: 'dshwd-item', children: item })]
            if (index > 0) {
              nodes.unshift(jsx.jsx('li', {
                key: `${crumb.path}-separator`,
                className: 'dshwd-crumbSeparator',
                'aria-hidden': 'true',
                children: '/',
              }))
            }
            return nodes
          }),
        })
      const staleNote = listing.status === 'ready' && listing.stale === true
        ? jsx.jsxs('div', {
          className: 'dshwd-note dshwd-staleNote',
          role: 'status',
          'data-workspace-download': 'stale',
          children: [
            jsx.jsx('span', { children: t('pane.stale') }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => onReload(),
              children: t('action.retry'),
            }),
          ],
        })
        : null
      const body = []
      if (listing.status === 'loading') {
        body.push(jsx.jsx('div', {
          key: 'loading',
          className: 'dshwd-status',
          role: 'status',
          'data-workspace-download': 'loading',
          children: jsx.jsx('p', { className: 'dshwd-statusLine', children: t('pane.loading') }),
        }))
      } else if (listing.status === 'failed') {
        body.push(jsx.jsxs('div', {
          key: 'failed',
          className: 'dshwd-status',
          role: 'alert',
          'data-workspace-download': 'failed',
          children: [
            jsx.jsx('p', { className: 'dshwd-statusLine dshwd-error', children: failureText(t, listing.failure) }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => onReload(),
              children: t('action.retry'),
            }),
          ],
        }))
      } else if (listing.status === 'ready') {
        if (ordered.length === 0) {
          body.push(jsx.jsx('div', {
            key: 'empty',
            className: 'dshwd-status',
            role: 'status',
            'data-workspace-download': 'empty',
            children: jsx.jsx('p', { className: 'dshwd-statusLine', children: t('pane.empty') }),
          }))
        } else if (visible.length === 0) {
          body.push(jsx.jsxs('div', {
            key: 'no-match',
            className: 'dshwd-status',
            role: 'status',
            'data-workspace-download': 'no-match',
            children: [
              jsx.jsx('p', { className: 'dshwd-statusLine', children: t('filter.noMatch') }),
              jsx.jsx(primitives.Button, {
                size: 'sm',
                onClick: () => onFilterChange(''),
                children: t('filter.clear'),
              }),
            ],
          }))
        } else {
          const rows = visible.map((entry) => jsx.jsx(DownloadPaneRow, {
            key: entry.name,
            parent: current,
            entry,
            t,
            sessionId: props.sessionId,
            onNavigate,
            checked,
            onToggleChecked,
            exclude: excludeSegments,
          }))
          if (listing.truncated === true) {
            rows.push(jsx.jsx('li', {
              key: 'truncated',
              className: 'dshwd-note',
              'data-workspace-download': 'truncated',
              children: t('pane.truncated'),
            }))
          }
          body.push(jsx.jsx('ul', {
            key: 'entries',
            className: 'dshwd-level',
            'data-workspace-download': 'entries',
            children: rows,
          }))
        }
      }
      return jsx.jsxs('div', {
        className: 'dshwd-root',
        'data-workspace-download': 'pane',
        'data-state': listing.status,
        'data-path': current,
        children: [
          header,
          retryError === undefined
            ? null
            : jsx.jsxs('div', {
              className: 'dshwd-note dshwd-error dshwd-retryError',
              role: 'alert',
              'data-workspace-download': 'retry-error',
              children: [
                jsx.jsx('span', { children: retryError }),
                jsx.jsx(primitives.Button, {
                  size: 'sm',
                  onClick: () => onDismissRetryError(),
                  children: t('retry.dismiss'),
                }),
              ],
            }),
          excludePanel,
          optionsPanel,
          filterRow,
          jsx.jsxs('div', {
            className: 'dshwd-body',
            'data-workspace-download': 'body',
            children: staleNote === null ? [trail, ...body] : [trail, staleNote, ...body],
          }),
          jsx.jsx(ConfirmDownload, {
            state: retryState,
            t,
            onConfirm: onRetryConfirm,
            onCancel: onRetryCancel,
          }),
        ],
      })
    }

    /** Scheme and type every file address opens with. */
    const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

    /**
     * Encode one id or path segment for a file address, keeping `:` literal for
     * Windows drive letters.
     * @param segment - raw segment.
     * @returns the encoded segment.
     */
    function encodeSegment(segment) {
      return encodeURIComponent(segment).replace(/%3A/gi, ':')
    }

    /**
     * Encode a `/`-separated path segment by segment.
     * @param path - normalized path.
     * @returns the encoded path.
     */
    function encodePath(path) {
      return path.split('/').map(encodeSegment).join('/')
    }

    /**
     * The address of a file read through one Session.
     * @param sessionId - the Session whose Host workspace resolves the path.
     * @param path - workspace-relative path.
     * @returns the `dsh-resource://file/session/<id>/<path>` address.
     */
    function sessionFileAddress(sessionId, path) {
      const normalized = String(path).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
      return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`
    }

    /**
     * Whether a path is absolute in the Host's execution world.
     * @param path - path in either separator spelling.
     * @returns true for POSIX and Windows absolute paths.
     */
    function isAbsolutePath(path) {
      return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
    }

    /**
     * The address for a path as a caller holds it: an absolute path inside the
     * Session's workspace becomes a `session`-scoped address.
     * @param sessionId - the Session the path is read in.
     * @param cwd - that Session's workspace root, when known.
     * @param path - absolute or workspace-relative path, in either separator spelling.
     * @returns the `dsh-resource://file/…` address.
     */
    function fileAddressFor(sessionId, cwd, path) {
      const normalized = String(path).replace(/\\/g, '/')
      if (!isAbsolutePath(normalized)) return sessionFileAddress(sessionId, normalized)
      const root = typeof cwd === 'string' ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : ''
      if (root !== '' && normalized === root) return sessionFileAddress(sessionId, '')
      if (root !== '' && normalized.startsWith(`${root}/`)) {
        return sessionFileAddress(sessionId, normalized.slice(root.length + 1))
      }
      return sessionFileAddress(sessionId, normalized)
    }

    /**
     * One tab's directory tree: lazy listings, expansion, selection, watches and the
     * refresh gesture.
     *
     * The controller owns its whole view state — expansion, selection, automatic-refresh
     * preference and scroll offset — instead of borrowing a process-wide cache. The tab
     * type asks the shell to keep this body mounted (`keepMounted`), so switching tabs
     * hides the tree rather than unmounting it and the state (and the DOM scroll
     * position) survives. Closing the tab or unloading the plugin unmounts the body, and
     * `dispose()` then ends every read and watch it owned.
     */
    class DirectoryTree {
      /**
       * @param options - session, root, listing face and watch face.
       */
      constructor(options) {
        this.sessionId = options.sessionId
        this.root = options.root
        this.list = options.list
        this.watch = options.watch
        this.levels = new Map()
        this.expanded = new Set([this.root])
        this.selected = undefined
        this.autoRefresh = true
        this.visible = options.visible !== false
        this.checked = new Set()
        this.scrollTop = 0
        this.listeners = new Set()
        this.reads = new Map()
        this.watches = new Map()
        this.disposed = false
      }

      /**
       * Whether this tree may keep watch streams open right now.
       *
       * Automatic refresh is a user preference; visibility is the shell telling us
       * the pane is hidden (another tab is active, the column is collapsed, or
       * another session is on screen). A hidden tree keeps no streams and performs
       * no watcher-driven reloads: both conditions must hold to observe.
       * @returns true only while automatic refresh is on and the pane is visible.
       */
      shouldObserve() {
        return this.autoRefresh && this.visible
      }

      /** @returns the current view state as plain data. */
      snapshot() {
        const levels = {}
        for (const [path, level] of this.levels) levels[path] = level
        return {
          root: this.root,
          levels,
          expanded: [...this.expanded],
          selected: this.selected,
          autoRefresh: this.autoRefresh,
          visible: this.visible,
          checked: [...this.checked].sort(),
          scrollTop: this.scrollTop,
        }
      }

      /**
       * Observe this tree's mutations.
       * @param listener - synchronous invalidation callback.
       * @returns unsubscribe callback.
       */
      subscribe(listener) {
        this.listeners.add(listener)
        return () => {
          this.listeners.delete(listener)
        }
      }

      /** Publish one mutation to every subscriber. */
      emit() {
        if (this.disposed) return
        for (const listener of [...this.listeners]) listener()
      }

      /** Start the root level and, while it may observe, its watch. */
      start() {
        this.load(this.root)
        if (this.shouldObserve()) this.observe(this.root)
      }

      /**
       * Load one directory into its level slot; one read in force per path.
       * @param path - absolute directory path.
       */
      load(path) {
        if (this.disposed) return
        const previous = this.reads.get(path)
        if (previous !== undefined) previous.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        if (controller !== undefined) this.reads.set(path, controller)
        // A level already seen shows its cached entries at once; the read below
        // refreshes it in place instead of flashing "reading…" (v0.6.0). A ready level
        // stays on screen while it refreshes, so a failed refresh can mark it stale
        // instead of blanking it (v0.7.0).
        const existing = this.levels.get(path)
        const cached = peekListing(this.sessionId, path)
        if (cached !== undefined) {
          this.levels.set(path, { kind: 'ready', entries: sanitizeEntries(cached.entries), truncated: cached.truncated === true, stale: false })
        } else if (existing === undefined || existing.kind !== 'ready') {
          this.levels.set(path, { kind: 'loading' })
        }
        this.emit()
        const signal = controller !== undefined ? controller.signal : undefined
        const list = this.list
        Promise.resolve()
          .then(() => (typeof list === 'function' ? list(this.sessionId, path, signal) : undefined))
          .then((result) => {
            if (this.disposed) return
            if (controller !== undefined && controller.signal.aborted) return
            if (result !== undefined && result !== null && result.ok === true
              && result.value !== undefined && result.value !== null) {
              this.levels.set(path, {
                kind: 'ready',
                entries: sanitizeEntries(result.value.entries),
                truncated: result.value.truncated === true,
              })
              this.emit()
              return
            }
            const failure = result !== undefined && result !== null && result.error !== undefined
              ? result.error
              : { code: UNAVAILABLE, message: '' }
            this.failLevel(path, failure)
          })
          .catch((error) => {
            if (this.disposed) return
            if (controller !== undefined && controller.signal.aborted) return
            this.failLevel(path, { code: 'workspace-download/read-failed', message: messageOf(error) })
          })
      }

      /**
       * Observe one directory for changes, when the face offers a watch.
       * @param path - absolute directory path.
       */
      observe(path) {
        if (this.disposed || !this.shouldObserve() || typeof this.watch !== 'function') return
        const previous = this.watches.get(path)
        if (previous !== undefined) previous.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        if (controller === undefined) return
        this.watches.set(path, controller)
        const signal = controller.signal
        const watch = this.watch
        const follow = async () => {
          for await (const event of watch(this.sessionId, path, signal)) {
            if (this.disposed || signal.aborted) return
            if (event === 'ready') continue
            if (event === 'change' && this.shouldObserve()) this.load(path)
          }
        }
        follow().catch((error) => {
          if (this.disposed || signal.aborted) return
          const code = error !== undefined && error !== null && typeof error === 'object' && 'code' in error
            ? error.code
            : undefined
          if (code === 'workspace-file/watch-unsupported') return
          const level = this.levels.get(path)
          if (level === undefined || level.kind === 'loading') {
            this.levels.set(path, {
              kind: 'failed',
              failure: { code: 'workspace-download/read-failed', message: messageOf(error) },
            })
            this.emit()
          }
        })
      }

      /**
       * Stop observing one directory.
       * @param path - absolute directory path.
       */
      unobserve(path) {
        const controller = this.watches.get(path)
        if (controller === undefined) return
        controller.abort()
        this.watches.delete(path)
      }

      /**
       * Open or close one directory, selecting it either way.
       * @param path - absolute directory path.
       */
      toggle(path) {
        if (this.expanded.has(path)) {
          this.expanded.delete(path)
          this.unobserve(path)
        } else {
          this.expanded.add(path)
          this.load(path)
          if (this.shouldObserve()) this.observe(path)
        }
        this.selected = path
        this.emit()
      }

      /**
       * Toggle one row in the batch selection.
       *
       * The selection is independent of `selected` (the current directory the header path
       * shows): clicking a row still navigates/expands it, while its checkbox only changes
       * membership in the batch. It survives tab switches through the kept-mounted body and is
       * not persisted anywhere.
       * @param path - absolute path of a file or directory row.
       */
      toggleChecked(path) {
        if (typeof path !== 'string' || path === '') return
        if (this.checked.has(path)) this.checked.delete(path)
        else this.checked.add(path)
        this.emit()
      }

      /** Clear the batch selection. */
      clearChecked() {
        if (this.checked.size === 0) return
        this.checked.clear()
        this.emit()
      }

      /** Reload every open directory. */
      refresh() {
        for (const path of this.expanded) this.load(path)
      }

      /**
       * Turn automatic refresh on or off.
       *
       * Off is a real off: every open directory's watch stream is aborted, so the Host
       * stops pushing changes instead of us ignoring them, and a directory opened while
       * the switch is off does not start a stream either. Turning it back on while the
       * pane is visible re-observes every open directory and reloads them once, since
       * changes may have arrived while nobody was watching. While hidden, turning it on
       * only records the preference; becoming visible resumes the streams.
       * @param enabled - the new preference.
       */
      setAutoRefresh(enabled) {
        const next = enabled === true
        if (next === this.autoRefresh) {
          this.emit()
          return
        }
        this.autoRefresh = next
        if (next) {
          if (this.visible) {
            for (const path of this.expanded) this.observe(path)
            this.refresh()
          }
        } else {
          for (const path of [...this.watches.keys()]) this.unobserve(path)
        }
        this.emit()
      }

      /**
       * React to the shell reporting whether this pane is visible.
       *
       * Hiding aborts every watch stream: a kept-mounted body behind another tab or a
       * collapsed column must not hold streams open or reload on their changes. Becoming
       * visible again resumes observation (when automatic refresh is on) and reloads once,
       * since changes that landed while hidden were never observed.
       * @param visible - the shell's current visibility for this tab body.
       */
      setVisible(visible) {
        const next = visible !== false
        if (next === this.visible) return
        this.visible = next
        if (!next) {
          for (const path of [...this.watches.keys()]) this.unobserve(path)
        } else if (this.autoRefresh) {
          for (const path of this.expanded) this.observe(path)
          this.refresh()
        }
        this.emit()
      }

      /**
       * Record the body's scroll offset, so a render that replaces the body's content can
       * put it back where the reader was.
       * @param scrollTop - offset in px.
       */
      scrolled(scrollTop) {
        this.scrollTop = scrollTop
      }

      /**
       * Settle a failed level (v0.7.0): a level that already had entries keeps them
       * with a stale marker; a level with no entries turns into the failed state.
       * @param path - absolute directory path.
       * @param failure - the settled failure.
       */
      failLevel(path, failure) {
        const previous = this.levels.get(path)
        if (previous !== undefined && previous.kind === 'ready') {
          this.levels.set(path, { ...previous, stale: true, failure })
        } else {
          this.levels.set(path, { kind: 'failed', failure })
        }
        this.emit()
      }

      /** End every read and watch this tree owns. */
      dispose() {
        if (this.disposed) return
        this.disposed = true
        for (const controller of this.reads.values()) controller.abort()
        this.reads.clear()
        for (const controller of this.watches.values()) controller.abort()
        this.watches.clear()
        this.listeners.clear()
      }
    }

    /**
     * One row of the taken-over file tree: a directory with its expander, a file
     * that opens in the preview, or a target that cannot be opened.
     * @param props - entry, parent path, snapshot, copy, session and gestures.
     * @returns the row element.
     */
    function TreeRow(props) {
      const entry = props.entry
      const t = props.t
      const path = joinPath(props.parent, entry.name)
      const isDirectory = entry.type === 'directory'
      const isFile = entry.type === 'file'
      const expanded = props.snapshot.expanded.includes(path)
      const selected = props.snapshot.selected === path
      const nameContent = jsx.jsxs(jsx.Fragment, { children: [
        jsx.jsx('span', {
          className: 'dshwd-caret',
          'data-expanded': expanded ? 'true' : 'false',
          'aria-hidden': 'true',
          children: isDirectory ? jsx.jsx(primitives.IconChevronRightOutlineRegular, {}) : null,
        }),
        entryIcon(entry, isDirectory),
        jsx.jsx('span', { className: 'dshwd-name', children: entry.name }),
        typeof entry.size === 'number'
          ? jsx.jsx('span', { className: 'dshwd-size', children: primitives.fileSizeText(entry.size) })
          : null,
        // v0.9.0: the tree shows the modification time like the download page.
        formatMtime(entry.mtimeMs) === undefined
          ? null
          : jsx.jsx('span', { className: 'dshwd-mtime', 'data-files-mtime': 'true', children: formatMtime(entry.mtimeMs) }),
      ] })
      const downloadLabel = isFile
        ? t('row.downloadFile', { name: entry.name })
        : t('row.downloadDir', { name: entry.name })
      let row
      if (isDirectory) {
        row = jsx.jsx('button', {
          type: 'button',
          className: 'dshwd-row',
          'data-files-entry': 'directory',
          'data-files-path': path,
          'aria-expanded': expanded ? 'true' : 'false',
          'aria-selected': selected ? 'true' : undefined,
          'aria-label': t('tree.selectFolder', { name: entry.name }),
          title: expanded ? t('tree.collapse', { name: entry.name }) : t('tree.expand', { name: entry.name }),
          onClick: () => {
            if (typeof props.onToggle === 'function') props.onToggle(path)
          },
          children: nameContent,
        })
      } else if (isFile) {
        row = jsx.jsx('button', {
          type: 'button',
          className: 'dshwd-row',
          'data-files-entry': 'file',
          'data-files-path': path,
          onClick: () => {
            if (typeof props.onOpen === 'function') props.onOpen(path)
          },
          children: nameContent,
        })
      } else {
        return jsx.jsx('li', {
          className: 'dshwd-item',
          'data-files-entry': 'other',
          'data-files-path': path,
          children: jsx.jsx('span', {
            className: 'dshwd-rowStatic',
            'data-files-entry': 'other',
            'data-files-path': path,
            'aria-disabled': 'true',
            title: t('row.unsupported'),
            children: nameContent,
          }),
        })
      }
      const action = isFile || isDirectory
        ? jsx.jsx(RowDownloadButton, {
          sessionId: props.sessionId,
          path,
          kind: isFile ? 'file' : 'zip',
          exclude: isDirectory ? props.exclude : undefined,
          t,
          label: downloadLabel,
        })
        : null
      const checked = Array.isArray(props.checked) && props.checked.includes(path)
      const checkbox = jsx.jsx('input', {
        type: 'checkbox',
        className: 'dshwd-check',
        'data-files-check': path,
        'aria-label': t('select.item', { name: entry.name }),
        title: t('select.item', { name: entry.name }),
        checked,
        onChange: () => {
          if (typeof props.onToggleChecked === 'function') props.onToggleChecked(path)
        },
      })
      return jsx.jsxs('li', {
        className: 'dshwd-item',
        'data-files-entry': entry.type,
        'data-files-path': path,
        'data-files-checked': checked ? 'true' : 'false',
        children: [
          jsx.jsx('div', { className: 'dshwd-rowWrap', children: [checkbox, row, action] }),
          expanded && isDirectory
            ? jsx.jsx('ul', { className: 'dshwd-level', children: treeRows({ ...props, path, parent: path }) })
            : null,
        ],
      })
    }

    /**
     * One directory's rows: its state while listing, its entries once listed.
     * @param props - absolute path, snapshot, copy, session and gestures.
     * @returns the row elements.
     */
    function treeRows(props) {
      const level = props.snapshot.levels[props.path]
      if (level === undefined || level.kind === 'loading') {
        return [jsx.jsx('li', { key: 'loading', className: 'dshwd-note', 'data-files-row': 'loading', children: props.t('pane.loading') })]
      }
      if (level.kind === 'failed') {
        return [jsx.jsxs('li', {
          key: 'failed',
          className: 'dshwd-note dshwd-error',
          'data-files-row': 'failed',
          'data-files-code': level.failure !== undefined && level.failure !== null ? level.failure.code : undefined,
          children: [
            jsx.jsx('span', { role: 'alert', children: treeFailureLine(props.t, level.failure) }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => {
                if (typeof props.onRetry === 'function') props.onRetry(props.path)
              },
              children: props.t('tree.retry'),
            }),
          ],
        })]
      }
      const ordered = sortEntries(level.entries, props.sortKey, props.sortDir)
      const entries = filterEntries(ordered, props.filter)
      const rows = []
      if (level.stale === true) {
        rows.push(jsx.jsxs('li', {
          key: 'stale',
          className: 'dshwd-note dshwd-staleNote',
          'data-files-row': 'stale',
          children: [
            jsx.jsx('span', { children: props.t('pane.stale') }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => {
                if (typeof props.onRetry === 'function') props.onRetry(props.path)
              },
              children: props.t('tree.retry'),
            }),
          ],
        }))
      }
      if (entries.length === 0) {
        rows.push(ordered.length === 0
          ? jsx.jsx('li', { key: 'empty', className: 'dshwd-note', 'data-files-row': 'empty', children: props.t('tree.empty') })
          : jsx.jsx('li', { key: 'no-match', className: 'dshwd-note', 'data-files-row': 'no-match', children: props.t('filter.noMatch') }))
      }
      for (const entry of entries) {
        rows.push(jsx.jsx(TreeRow, { key: entry.name, ...props, entry }))
      }
      if (level.truncated === true) {
        rows.push(jsx.jsx('li', { key: 'truncated', className: 'dshwd-note', 'data-files-row': 'truncated', children: props.t('tree.truncated') }))
      }
      return rows
    }

    /**
     * Say why one directory could not be listed.
     * @param t - copy function.
     * @param failure - settled listing failure.
     * @returns the line to show under the directory.
     */
    function treeFailureLine(t, failure) {
      const code = failure !== undefined && failure !== null ? failure.code : undefined
      if (code === 'workspace-file/not-found') return t('error.notFound')
      if (code === 'workspace-file/outside-workspace') return t('error.outsideWorkspace')
      if (code === 'workspace-file/not-directory') return t('error.notDirectory')
      return t('tree.error', { message: failureText(t, failure) })
    }

    /**
     * Render the taken-over file tree: path header with its tools and the lazily
     * loaded levels below it.
     * @param props - snapshot, copy, session, gestures and the header's extension slot.
     * @returns the tree element tree.
     */
    function FilesTreeView(props) {
      const t = props.t
      const snapshot = props.snapshot
      const root = snapshot !== undefined && snapshot !== null ? snapshot.root : undefined
      if (typeof root !== 'string' || root === '') {
        return jsx.jsx('div', {
          className: 'dshwd-root',
          'data-files-state': 'no-workspace',
          children: jsx.jsx('div', {
            className: 'dshwd-status',
            role: 'status',
            children: jsx.jsx('p', { className: 'dshwd-statusLine', children: t('tree.noWorkspace') }),
          }),
        })
      }
      const selected = typeof snapshot.selected === 'string' ? snapshot.selected : undefined
      const current = selected !== undefined ? selected : root
      const checked = checkedPaths(snapshot.checked)
      const checkedCount = checked.length
      const filter = typeof props.filter === 'string' ? props.filter : ''
      const excludeValue = props.exclude !== undefined && props.exclude !== null
        ? props.exclude
        : { items: [], enabled: [] }
      const excludeSegments = Array.isArray(excludeValue.enabled) ? excludeValue.enabled : []
      const excludeOpen = props.excludeOpen === true
      // v0.8.0 (P1): the exclude panel carries the ZIP compression toggle; these
      // props were referenced here but never passed from the tree body.
      const compression = props.compression === 'store' ? 'store' : 'deflate'
      const onToggleCompression = typeof props.onToggleCompression === 'function' ? props.onToggleCompression : () => {}
      const optionsOpen = props.optionsOpen === true
      const onToggleOptionsOpen = typeof props.onToggleOptionsOpen === 'function' ? props.onToggleOptionsOpen : () => {}
      // v0.9.0: the tree sorts like the download page (name/size/mtime) and shows the
      // same recent-downloads menu in its header.
      const sortKey = SORT_KEYS.includes(props.sortKey) ? props.sortKey : 'name'
      const sortDir = props.sortDir === 'desc' ? 'desc' : 'asc'
      const onSortChange = typeof props.onSortChange === 'function' ? props.onSortChange : () => {}
      const recent = Array.isArray(props.recent) ? props.recent : []
      const recentOpen = props.recentOpen === true
      const recentNow = typeof props.recentNow === 'number' ? props.recentNow : undefined
      const onOpenRecent = typeof props.onOpenRecent === 'function' ? props.onOpenRecent : () => {}
      const onCloseRecent = typeof props.onCloseRecent === 'function' ? props.onCloseRecent : () => {}
      const onClearRecent = typeof props.onClearRecent === 'function' ? props.onClearRecent : () => {}
      const onRetryRecent = typeof props.onRetryRecent === 'function' ? props.onRetryRecent : () => {}
      const retryError = typeof props.retryError === 'string' && props.retryError !== '' ? props.retryError : undefined
      const onDismissRetryError = typeof props.onDismissRetryError === 'function' ? props.onDismissRetryError : () => {}
      const retryState = props.retryState !== undefined && props.retryState !== null ? props.retryState : { status: 'idle' }
      const onRetryConfirm = typeof props.onRetryConfirm === 'function' ? props.onRetryConfirm : () => {}
      const onRetryCancel = typeof props.onRetryCancel === 'function' ? props.onRetryCancel : () => {}
      const downloadLabel = checkedCount > 0
        ? t('tree.downloadSelected', { count: checkedCount })
        : t('tree.downloadWorkspace')
      const clear = checkedCount > 0
        ? toolButton({
          kind: 'clear-selection',
          label: t('select.clear'),
          icon: jsx.jsx(primitives.IconCloseOutlineRegular, {}),
          onClick: () => {
            if (typeof props.onClearChecked === 'function') props.onClearChecked()
          },
        })
        : null
      const header = jsx.jsxs('div', {
        className: 'dshwd-header',
        'data-files-header': true,
        children: [
          jsx.jsx(primitives.PathLabel, {
            path: current,
            className: 'dshwd-path',
            'data-files-path': true,
          }),
          toolButton({
            kind: 'auto-refresh',
            label: snapshot.autoRefresh ? t('tree.autoRefresh.disable') : t('tree.autoRefresh.enable'),
            pressed: snapshot.autoRefresh ? 'true' : 'false',
            icon: snapshot.autoRefresh
              ? jsx.jsx(primitives.IconPauseOutlineRegular, {})
              : jsx.jsx(primitives.IconPlayOutlineRegular, {}),
            onClick: () => {
              if (typeof props.onAutoRefresh === 'function') props.onAutoRefresh(!snapshot.autoRefresh)
            },
          }),
          toolButton({
            kind: 'reload',
            label: t('action.refresh'),
            icon: jsx.jsx(primitives.IconRefreshOutlineRegular, {}),
            onClick: () => {
              if (typeof props.onRefresh === 'function') props.onRefresh()
            },
          }),
          toolButton({
            kind: 'exclude-toggle',
            label: t('exclude.toggleAria'),
            pressed: excludeOpen ? 'true' : 'false',
            icon: jsx.jsx(primitives.IconShieldOutlineRegular, {}),
            onClick: () => {
              if (typeof props.onToggleExcludeOpen === 'function') props.onToggleExcludeOpen()
            },
          }),
          toolButton({
            kind: 'options-toggle',
            label: t('options.toggleAria'),
            pressed: optionsOpen ? 'true' : 'false',
            icon: jsx.jsx(optionsToggleIcon(), {}),
            onClick: () => onToggleOptionsOpen(),
          }),
          jsx.jsx(RecentDownloads, {
            t,
            sessionId: props.sessionId,
            records: recent,
            now: recentNow,
            open: recentOpen,
            onClear: onClearRecent,
            onClose: onCloseRecent,
            onMenuOpen: onOpenRecent,
            onRetry: onRetryRecent,
          }),
          clear,
          checkedCount > 0
            ? jsx.jsx(ToolbarDownloadButton, {
              sessionId: props.sessionId,
              paths: checked,
              exclude: excludeSegments,
              // One checked file downloads as itself; one directory or several items
              // become one ZIP (SPEC 2.8).
              kind: 'auto',
              label: downloadLabel,
              ariaLabel: downloadLabel,
              t,
            })
            : jsx.jsx(ToolbarDownloadButton, {
              sessionId: props.sessionId,
              path: root,
              exclude: excludeSegments,
              kind: 'zip',
              label: downloadLabel,
              ariaLabel: downloadLabel,
              t,
            }),
          typeof props.renderActions === 'function' ? props.renderActions(current) : null,
        ],
      })
      const excludePanel = excludeOpen
        ? jsx.jsx(ExcludePanel, {
          t,
          exclude: excludeValue,
          draft: props.excludeDraft,
          error: props.excludeError,
          onToggle: props.onToggleExclude,
          onRemove: props.onRemoveExclude,
          onDraftChange: props.onExcludeDraftChange,
          onAdd: props.onAddExclude,
        })
        : null
      const optionsPanel = optionsOpen
        ? jsx.jsx(OptionsPanel, {
          t,
          compression,
          onToggleCompression,
        })
        : null
      const filterRow = jsx.jsx(FilterRow, {
        t,
        kind: 'tree',
        value: filter,
        onChange: props.onFilterChange,
      })
      const sortRow = jsx.jsx(SortControl, {
        t,
        sortKey,
        sortDir,
        onSortChange,
      })
      const treeTools = jsx.jsxs('div', {
        className: 'dshwd-treeTools',
        'data-files-tools': 'true',
        children: [filterRow, sortRow],
      })
      const retryErrorNote = retryError === undefined
        ? null
        : jsx.jsxs('div', {
          className: 'dshwd-note dshwd-error dshwd-retryError',
          role: 'alert',
          'data-files-row': 'retry-error',
          children: [
            jsx.jsx('span', { children: retryError }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => onDismissRetryError(),
              children: t('retry.dismiss'),
            }),
          ],
        })
      return jsx.jsxs('div', {
        className: 'dshwd-root',
        'data-files-state': 'tree',
        'data-files-root': root,
        children: [
          header,
          retryErrorNote,
          excludePanel,
          optionsPanel,
          treeTools,
          jsx.jsx('div', {
            ref: props.bodyRef,
            className: 'dshwd-body',
            'data-files-body': true,
            onScroll: (event) => {
              if (typeof props.onScrolled === 'function') props.onScrolled(event.currentTarget.scrollTop)
            },
            children: jsx.jsx('ul', {
              className: 'dshwd-level',
              children: treeRows({
                path: root,
                parent: root,
                snapshot,
                t,
                sessionId: props.sessionId,
                onToggle: props.onToggle,
                onOpen: props.onOpen,
                onRetry: props.onRetry,
                checked,
                onToggleChecked: props.onToggleChecked,
                filter,
                sortKey,
                sortDir,
                exclude: excludeSegments,
              }),
            }),
          }),
          jsx.jsx(ConfirmDownload, {
            state: retryState,
            t,
            onConfirm: onRetryConfirm,
            onCancel: onRetryCancel,
          }),
        ],
      })
    }

    /**
     * The taken-over file tree body: owns the tree controller, restores the
     * scroll offset and forwards the tab's refresh command.
     * @param props - tab hook, session props, copy, faces and the header slot.
     * @returns the tree element tree.
     */
    function FilesTreeBody(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      const tabInfo = readTabInfo(props.useTabInfo)
      const tab = tabInfo !== undefined ? tabInfo.tab : undefined
      const tabId = tab !== undefined ? tab.id : undefined
      const lifetime = tab !== undefined ? tab.signal : undefined
      const visible = tabVisible(tab)
      const sessionId = props.sessionId
      const cwd = typeof props.useSessions === 'function'
        ? props.useSessions((sessions) => {
          const row = sessions !== undefined && sessions !== null && sessions.byId !== undefined
            ? sessions.byId[sessionId]
            : undefined
          return row !== undefined && row !== null ? row.cwd : undefined
        })
        : undefined
      const listRef = react.useRef(props.listWorkspace)
      const watchRef = react.useRef(props.watchWorkspace)
      react.useEffect(() => {
        listRef.current = props.listWorkspace
        watchRef.current = props.watchWorkspace
      }, [props.listWorkspace, props.watchWorkspace])
      const bodyRef = react.useRef(null)
      const tree = react.useMemo(() => {
        if (typeof cwd !== 'string' || cwd === '' || tabId === undefined) return undefined
        return new DirectoryTree({
          sessionId,
          root: cwd,
          list: (ownerSession, path, signal) => {
            const list = listRef.current
            return typeof list === 'function'
              ? list(ownerSession, path, signal)
              : Promise.resolve({ ok: false, error: { code: UNAVAILABLE, message: '' } })
          },
          watch: (ownerSession, path, signal) => {
            const watch = watchRef.current
            if (typeof watch !== 'function') {
              return (async function* empty() {})()
            }
            return watch(ownerSession, path, signal)
          },
        })
      }, [sessionId, cwd, tabId])
      const [, setVersion] = react.useState(0)
      const [filter, setFilter] = react.useState('')
      // v0.9.0: the tree sorts like the download page and carries the same
      // recent-downloads menu in its header.
      const [sortKey, setSortKey] = react.useState('name')
      const [sortDir, setSortDir] = react.useState('asc')
      const [excludeOpen, setExcludeOpen] = react.useState(false)
      const [optionsOpen, setOptionsOpen] = react.useState(false)
      const [excludeDraft, setExcludeDraft] = react.useState('')
      const [excludeError, setExcludeError] = react.useState(false)
      const [excludeVersion, setExcludeVersion] = react.useState(0)
      react.useEffect(() => subscribeExclude(() => setExcludeVersion((value) => value + 1)), [])
      const exclude = excludeSnapshot()
      const [compressionVersion, setCompressionVersion] = react.useState(0)
      react.useEffect(() => subscribeCompression(() => setCompressionVersion((value) => value + 1)), [])
      const compression = compressionSnapshot()
      const toggleCompression = react.useCallback(() => {
        setCompressionPreference(compressionSnapshot() === 'store' ? 'deflate' : 'store')
      }, [])
      const changeSort = react.useCallback((next) => {
        if (next === undefined || next === null) return
        if (SORT_KEYS.includes(next.key)) setSortKey(next.key)
        setSortDir(next.dir === 'desc' ? 'desc' : 'asc')
      }, [])
      const recentMenu = useRecentMenu(sessionId, t)
      const { recent, recentOpen, recentNow, openRecent, closeRecent, clearRecent, retryRecent, retryAction } = recentMenu
      react.useEffect(() => {
        if (tree !== undefined) tree.setVisible(visible)
      }, [tree, visible])
      react.useEffect(() => {
        if (tree === undefined) return undefined
        const unsubscribe = tree.subscribe(() => setVersion((value) => value + 1))
        tree.start()
        const dispose = () => {
          unsubscribe()
          tree.dispose()
        }
        const listens = lifetime !== undefined && typeof lifetime.addEventListener === 'function'
        if (listens) {
          if (lifetime.aborted === true) dispose()
          else lifetime.addEventListener('abort', dispose, { once: true })
        }
        return () => {
          if (listens) lifetime.removeEventListener('abort', dispose)
          dispose()
        }
      }, [tree, lifetime])
      react.useEffect(() => {
        const body = bodyRef.current
        if (tree === undefined || body === null || body === undefined) return
        if (body.scrollTop !== tree.scrollTop) body.scrollTop = tree.scrollTop
      })
      react.useEffect(() => {
        if (tab === undefined || tab.actions === undefined || typeof tab.actions.bindCommands !== 'function') return undefined
        return tab.actions.bindCommands({
          refresh: () => {
            if (tree !== undefined) tree.refresh()
          },
        })
      }, [tab, tree])
      const snapshot = tree !== undefined
        ? tree.snapshot()
        : { root: cwd, levels: {}, expanded: [], selected: undefined, autoRefresh: true, visible: true, checked: [], scrollTop: 0 }
      return jsx.jsx(FilesTreeView, {
        snapshot,
        t,
        sessionId,
        bodyRef,
        onToggle: (path) => {
          if (tree !== undefined) tree.toggle(path)
        },
        onOpen: (path) => {
          if (tab === undefined || tab.actions === undefined || typeof tab.actions.openResource !== 'function') return
          tab.actions.openResource(fileAddressFor(sessionId, cwd, path))
        },
        onRefresh: () => {
          if (tree !== undefined) tree.refresh()
        },
        onRetry: (path) => {
          if (tree !== undefined) tree.load(path)
        },
        onToggleChecked: (path) => {
          if (tree !== undefined) tree.toggleChecked(path)
        },
        onClearChecked: () => {
          if (tree !== undefined) tree.clearChecked()
        },
        filter,
        onFilterChange: (value) => setFilter(typeof value === 'string' ? value : ''),
        sortKey,
        sortDir,
        onSortChange: changeSort,
        recent,
        recentOpen,
        recentNow,
        onOpenRecent: openRecent,
        onCloseRecent: closeRecent,
        onClearRecent: clearRecent,
        onRetryRecent: retryRecent,
        retryError: retryAction.state.status === 'error' ? retryAction.state.message : undefined,
        onDismissRetryError: retryAction.dismiss,
        retryState: retryAction.state,
        onRetryConfirm: retryAction.confirm,
        onRetryCancel: retryAction.cancel,
        exclude,
        excludeOpen,
        onToggleExcludeOpen: () => setExcludeOpen((value) => !value),
        optionsOpen,
        onToggleOptionsOpen: () => setOptionsOpen((value) => !value),
        onToggleExclude: (name) => setExcludeEnabled(name, !excludeSnapshot().enabled.includes(name)),
        onRemoveExclude: (name) => removeExcludeSegment(name),
        excludeDraft,
        onExcludeDraftChange: (value) => {
          setExcludeDraft(typeof value === 'string' ? value : '')
          setExcludeError(false)
        },
        onAddExclude: () => {
          const name = excludeDraft.trim()
          if (name === '') return
          if (addExcludeSegment(name)) {
            setExcludeDraft('')
            setExcludeError(false)
          } else {
            setExcludeError(true)
          }
        },
        excludeError,
        compression,
        onToggleCompression: toggleCompression,
        onAutoRefresh: (enabled) => {
          if (tree !== undefined) tree.setAutoRefresh(enabled)
        },
        onScrolled: (scrollTop) => {
          if (tree !== undefined) tree.scrolled(scrollTop)
        },
        renderActions: (absolutePath) => renderFilesActions(props.renderSlot, absolutePath),
      })
    }

    /**
     * The taken-over tree's chip: the folder glyph followed by the title the
     * registry captured when the tab opened.
     * @param props - tab hook.
     * @returns the chip contents.
     */
    function FilesTitle(props) {
      const tabInfo = readTabInfo(props.useTabInfo)
      const title = tabInfo !== undefined && tabInfo.tab !== undefined ? tabInfo.tab.title : ''
      return jsx.jsxs(jsx.Fragment, { children: [
        jsx.jsx(primitives.FileTypeIcon, { kind: 'folder', size: 16, className: 'dshwd-titleIcon' }),
        title,
      ] })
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
      return async (sessionId, path, signal) => {
        // v0.5.0: our own `kind=list` route carries size and mtime (SPEC 2.12). When
        // the Host does not offer it (older plugin version, or a failing fetch), fall
        // back to the official workspace-files listing (names/types/size only).
        const detailed = await listDetailed(sessionId, path, signal)
        if (detailed !== undefined) return detailed
        if (signal !== undefined && signal.aborted === true) {
          return { ok: false, error: { code: 'workspace-download/aborted', message: '' } }
        }
        let workspaceFiles
        try {
          const remote = ctx.remote
          workspaceFiles = remote !== undefined && remote !== null ? remote.workspaceFiles : undefined
        } catch (error) {
          workspaceFiles = serviceOf(ctx, 'remote.workspaceFiles')
        }
        if (workspaceFiles === undefined || workspaceFiles === null
          || typeof workspaceFiles.list !== 'function') {
          return { ok: false, error: { code: UNAVAILABLE, message: '' } }
        }
        try {
          return await workspaceFiles.list(sessionId, path, signal)
        } catch (error) {
          return {
            ok: false,
            error: { code: 'workspace-download/read-failed', message: messageOf(error) },
          }
        }
      }
    }

    /**
     * Fetch one directory's detailed listing from our own route (v0.5.0).
     *
     * The official workspace-files listing has no modification time, so the download
     * page asks the plugin's own `kind=list` route for `{name, type, size?, mtimeMs?}`
     * (SPEC 2.12). Returns `undefined` when the route is unavailable or refuses, so
     * the caller can fall back to the official listing.
     * @param sessionId - the Session whose workspace resolves the path.
     * @param path - directory to list.
     * @param signal - cancellation.
     * @returns `{ok:true, value}` on success, or undefined to trigger the fallback.
     */
    /** Last detailed listing per session + path (v0.6.0): shown while a refresh runs. */
    const DETAIL_CACHE = new Map()
    /** How long one cached listing stays fresh (v0.7.0). */
    const LISTING_CACHE_TTL_MS = 30000
    /** How many directory listings the cache keeps at most (v0.7.0). */
    const LISTING_CACHE_MAX = 100

    /**
     * Cache key for one session's directory listing.
     * @param sessionId - the Session.
     * @param path - absolute directory path.
     * @returns the map key.
     */
    function listingCacheKey(sessionId, path) {
      return `${String(sessionId)}\u0000${String(path)}`
    }

    /**
     * The last known listing for one directory, when a previous read succeeded and
     * the entry is still fresh (v0.7.0: TTL 30 s; stale entries are dropped).
     * @param sessionId - the Session.
     * @param path - absolute directory path.
     * @param now - current epoch milliseconds (tests pin it).
     * @returns the cached `{entries, truncated}` or undefined.
     */
    function peekListing(sessionId, path, now) {
      const key = listingCacheKey(sessionId, path)
      const cached = DETAIL_CACHE.get(key)
      if (cached === undefined) return undefined
      const at = typeof now === 'number' ? now : Date.now()
      if (at - cached.at > LISTING_CACHE_TTL_MS) {
        DETAIL_CACHE.delete(key)
        return undefined
      }
      return { entries: cached.entries, truncated: cached.truncated }
    }

    /**
     * Remember one listing, keeping the cache bounded (v0.7.0): a new key beyond
     * LISTING_CACHE_MAX evicts the oldest entry (Map insertion order).
     * @param key - listing cache key.
     * @param value - `{entries, truncated}`.
     */
    function rememberListing(key, value) {
      DETAIL_CACHE.delete(key)
      DETAIL_CACHE.set(key, { ...value, at: Date.now() })
      while (DETAIL_CACHE.size > LISTING_CACHE_MAX) {
        const oldest = DETAIL_CACHE.keys().next().value
        if (oldest === undefined) break
        DETAIL_CACHE.delete(oldest)
      }
    }

    async function listDetailed(sessionId, path, signal) {
      if (typeof globalThis.fetch !== 'function' || typeof sessionId !== 'string' || sessionId === '') return undefined
      const query = new URLSearchParams()
      query.set('sessionId', sessionId)
      query.append('path', path)
      query.set('kind', 'list')
      const relative = `api/workspace.download?${query.toString()}`
      const href = absoluteUrl(relative)
      let response
      try {
        response = await globalThis.fetch(href, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          signal,
        })
      } catch (error) {
        return undefined
      }
      if (response === undefined || response === null || response.ok !== true) return undefined
      let body
      try {
        body = await response.json()
      } catch (error) {
        return undefined
      }
      if (body === undefined || body === null || !Array.isArray(body.entries)) return undefined
      const value = { entries: body.entries, truncated: body.truncated === true }
      rememberListing(listingCacheKey(sessionId, path), value)
      return { ok: true, value }
    }

    /**
     * Bind directory observation to the workspace files Remote namespace.
     *
     * The scope that registers the tree declared `remote.workspaceFiles`, so the
     * namespace is readable here. The stream reports `ready` once watching starts
     * and `change` for every invalidation; a provider that cannot watch at all
     * (`workspace-file/watch-unsupported`) simply ends the stream, which leaves the
     * tree readable but not self-refreshing.
     * @param ctx - the tree's scope, which declared the Remote services.
     * @returns the watcher the tree follows.
     */
    function createWatchWorkspace(ctx) {
      return async function* watchWorkspace(sessionId, path, signal) {
        let workspaceFiles
        try {
          const remote = ctx.remote
          workspaceFiles = remote !== undefined && remote !== null ? remote.workspaceFiles : undefined
        } catch (error) {
          workspaceFiles = serviceOf(ctx, 'remote.workspaceFiles')
        }
        if (workspaceFiles === undefined || workspaceFiles === null
          || typeof workspaceFiles.changes !== 'function') return
        let stream
        try {
          stream = workspaceFiles.changes(sessionId, path, signal)
        } catch (error) {
          return
        }
        try {
          for await (const frame of stream) {
            if (signal !== undefined && signal.aborted === true) return
            const kind = frame !== undefined && frame !== null ? frame.kind : undefined
            if (kind === 'ready' || kind === 'change') yield kind
          }
        } catch (error) {
          if (signal !== undefined && signal.aborted === true) return
          const code = error !== undefined && error !== null && typeof error === 'object' && 'code' in error
            ? error.code
            : undefined
          if (code === 'workspace-file/watch-unsupported') return
          throw error
        } finally {
          if (stream !== undefined && typeof stream.dispose === 'function') stream.dispose()
        }
      }
    }

    /**
     * The download page: the workspace root, the directory it shows, and that
     * directory's listing, fetched through the optional Remote face.
     * @param props - tab hook, standard session props and the listing face.
     * @returns the page element tree.
     */
    /**
     * The recent-downloads menu state shared by the download page and the taken-over
     * tree (v0.9.0): per-session records, open/close, the 30 s relative-time ticker,
     * clear-all, and the page-level retry action (so the confirm modal and the error
     * line outlive the menu that closes on a row click).
     * @param sessionId - the current Session.
     * @param t - copy function.
     * @returns the menu state and gestures.
     */
    function useRecentMenu(sessionId, t) {
      const [recentVersion, setRecentVersion] = react.useState(0)
      react.useEffect(() => subscribeRecent(() => setRecentVersion((value) => value + 1)), [])
      // v0.7.0: records are isolated per Session (the current one only).
      const recent = recentDownloadsFor(sessionId)
      const [recentOpen, setRecentOpen] = react.useState(false)
      const clearRecent = react.useCallback(() => {
        clearRecentDownloads(sessionId)
      }, [sessionId])
      const closeRecent = react.useCallback(() => setRecentOpen(false), [])
      const openRecent = react.useCallback(() => setRecentOpen(true), [])
      // Relative labels refresh while the menu is open (v0.8.0: a 30 s ticker; the
      // menu is short-lived, so nothing ticks while it is closed).
      const [recentNow, setRecentNow] = react.useState(() => Date.now())
      react.useEffect(() => {
        if (!recentOpen) return undefined
        setRecentNow(Date.now())
        const timer = setInterval(() => setRecentNow(Date.now()), 30000)
        return () => clearInterval(timer)
      }, [recentOpen, recentVersion])
      // The retry of a recent-download row runs through the shared action: the menu
      // closes on the row click, so the confirm modal and the error line must live at
      // the surface level, not inside the row (v0.7.0).
      const retryAction = useDownloadAction({ sessionId, t })
      const retryRecent = react.useCallback((record) => {
        if (record === undefined || record === null) return
        setRecentOpen(false)
        retryAction.run({
          paths: Array.isArray(record.paths) ? record.paths : [],
          kind: record.kind,
          deliverable: record.deliverable,
          compression: record.compression,
          exclude: record.exclude,
        })
      }, [retryAction.run])
      return { recent, recentOpen, recentNow, openRecent, closeRecent, clearRecent, retryRecent, retryAction }
    }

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
      const [listing, setListing] = react.useState({ status: 'loading', stale: false })
      const [revision, setRevision] = react.useState(0)
      // The selection is a set of absolute paths, independent of the directory the
      // page currently shows: navigating keeps it, so a batch can span folders.
      const [checked, setChecked] = react.useState([])
      // Filtering is pure client-side over the loaded listing; it never changes the
      // selection. The exclusion settings are shared with the tree and persisted in
      // localStorage by the module-level store.
      const [filter, setFilter] = react.useState('')
      const [sortKey, setSortKey] = react.useState('name')
      const [sortDir, setSortDir] = react.useState('asc')
      const [excludeOpen, setExcludeOpen] = react.useState(false)
      const [optionsOpen, setOptionsOpen] = react.useState(false)
      const [excludeDraft, setExcludeDraft] = react.useState('')
      const [excludeError, setExcludeError] = react.useState(false)
      const [excludeVersion, setExcludeVersion] = react.useState(0)
      react.useEffect(() => subscribeExclude(() => setExcludeVersion((value) => value + 1)), [])
      const exclude = excludeSnapshot()
      const [compressionVersion, setCompressionVersion] = react.useState(0)
      react.useEffect(() => subscribeCompression(() => setCompressionVersion((value) => value + 1)), [])
      const compression = compressionSnapshot()
      const toggleCompression = react.useCallback(() => {
        setCompressionPreference(compressionSnapshot() === 'store' ? 'deflate' : 'store')
      }, [])
      const recentMenu = useRecentMenu(sessionId, t)
      const { recent, recentOpen, recentNow, openRecent, closeRecent, clearRecent, retryRecent, retryAction } = recentMenu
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
        // Stale-while-revalidate: a directory already seen is shown at once from the
        // cache, and the request below refreshes it in place (v0.6.0). A fresh cached
        // read is never a "reading…" state (v0.7.0: TTL + stale marker); the same
        // directory's ready listing also stays while it refreshes.
        const cached = peekListing(sessionId, current)
        if (cached !== undefined) {
          setListing({ status: 'ready', path: current, entries: sanitizeEntries(cached.entries), truncated: cached.truncated === true, stale: false })
        } else {
          setListing((previous) => (
            previous !== undefined && previous !== null && previous.status === 'ready' && previous.path === current
              ? previous
              : { status: 'loading', path: current }
          ))
        }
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
                path: current,
                entries: sanitizeEntries(result.value.entries),
                truncated: result.value.truncated === true,
                stale: false,
              })
              return
            }
            const failure = result !== undefined && result !== null && result.error !== undefined
              ? result.error
              : { code: UNAVAILABLE, message: '' }
            // v0.7.0: a failed refresh keeps the last listing on screen with a stale
            // marker instead of blanking the page; the first load still shows the error.
            setListing((previous) => (
              previous !== undefined && previous !== null && previous.status === 'ready'
                ? { ...previous, stale: true, failure }
                : { status: 'failed', failure }
            ))
          })
          .catch((error) => {
            if (!active) return
            const failure = { code: 'workspace-download/read-failed', message: messageOf(error) }
            setListing((previous) => (
              previous !== undefined && previous !== null && previous.status === 'ready'
                ? { ...previous, stale: true, failure }
                : { status: 'failed', failure }
            ))
          })
        return () => {
          active = false
          if (listens) lifetime.removeEventListener('abort', abortRequest)
          abortRequest()
        }
      }, [sessionId, current, revision, lifetime])

      const changeSort = react.useCallback((next) => {
        if (next === undefined || next === null) return
        if (SORT_KEYS.includes(next.key)) setSortKey(next.key)
        setSortDir(next.dir === 'desc' ? 'desc' : 'asc')
      }, [])
      const navigate = react.useCallback((next) => {
        if (typeof next !== 'string' || next === '') return
        setPath(next === root ? undefined : next)
      }, [root])
      const reload = react.useCallback(() => {
        setRevision((value) => value + 1)
      }, [])
      const toggleChecked = react.useCallback((target) => {
        setChecked((value) => toggleCheckedPath(value, target))
      }, [])
      const toggleAll = react.useCallback((paths) => {
        setChecked((value) => toggleCheckedAll(value, paths))
      }, [])
      const clearChecked = react.useCallback(() => {
        setChecked([])
      }, [])
      const changeFilter = react.useCallback((value) => {
        setFilter(typeof value === 'string' ? value : '')
      }, [])
      const toggleExcludeOpen = react.useCallback(() => {
        setExcludeOpen((value) => !value)
      }, [])
      const toggleExclude = react.useCallback((name) => {
        setExcludeEnabled(name, !excludeSnapshot().enabled.includes(name))
      }, [])
      const removeExclude = react.useCallback((name) => {
        removeExcludeSegment(name)
      }, [])
      const changeExcludeDraft = react.useCallback((value) => {
        setExcludeDraft(typeof value === 'string' ? value : '')
        setExcludeError(false)
      }, [])
      const addExclude = react.useCallback(() => {
        const name = excludeDraft.trim()
        if (name === '') return
        if (addExcludeSegment(name)) {
          setExcludeDraft('')
          setExcludeError(false)
        } else {
          setExcludeError(true)
        }
      }, [excludeDraft])

      return jsx.jsx(DownloadPaneView, {
        root,
        path: current,
        listing,
        t,
        sessionId,
        retryError: retryAction.state.status === 'error' ? retryAction.state.message : undefined,
        onDismissRetryError: retryAction.dismiss,
        retryState: retryAction.state,
        onRetryConfirm: retryAction.confirm,
        onRetryCancel: retryAction.cancel,
        checked: checkedPaths(checked),
        onToggleChecked: toggleChecked,
        onToggleAll: toggleAll,
        onClearChecked: clearChecked,
        filter,
        onFilterChange: changeFilter,
        sortKey,
        sortDir,
        onSortChange: changeSort,
        exclude,
        excludeOpen,
        onToggleExcludeOpen: toggleExcludeOpen,
        optionsOpen,
        onToggleOptionsOpen: () => setOptionsOpen((value) => !value),
        onToggleExclude: toggleExclude,
        onRemoveExclude: removeExclude,
        excludeDraft,
        onExcludeDraftChange: changeExcludeDraft,
        onAddExclude: addExclude,
        excludeError,
        compression,
        onToggleCompression: toggleCompression,
        recent,
        recentOpen,
        recentNow,
        onOpenRecent: openRecent,
        onCloseRecent: closeRecent,
        onClearRecent: clearRecent,
        onRetryRecent: retryRecent,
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
        // Keep the page mounted across tab switches: reopening it shows its listing
        // immediately instead of a fresh "reading" round trip (v0.6.0).
        keepMounted: true,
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
     * The taken-over file tree's static definition. It names the shipped `files` kind
     * with the highest band, so the registry resolves that kind to this implementation
     * and restores the shipped one when this registration ends.
     *
     * The guide entry is restated here on purpose: the registry lists only the guide
     * entries of the type in force, so shadowing the shipped type would otherwise drop
     * the shipped "workspace" entry from the guide page and its `workspace.files`
     * shortcut (verified against the registry: `guide()` returns the in-force type's
     * entries only). The id, order, command id and glyph therefore match the shipped
     * entry exactly.
     * @param t - copy function.
     * @returns the registry definition to register.
     */
    function filesDefinition(t) {
      return {
        id: FILES_ID,
        kind: 'files',
        priority: 'extension',
        // The shell keeps a visited body mounted through hiding and tab switches. The
        // tree's expansion, selection, automatic-refresh preference and scroll offset
        // live in the mounted component, so keeping it mounted is what makes them
        // survive a tab switch — there is no second, process-wide copy of that state.
        keepMounted: true,
        title: () => t('tree.title'),
        guide: [{
          id: 'workspace',
          commandId: 'workspace.files',
          order: 10,
          title: () => t('tree.guideTitle'),
          description: () => t('tree.guideDescription'),
          icon: primitives.GuideArtworkFiles,
        }],
      }
    }

    /**
     * Render the shipped file-tree header seat, when it exists.
     *
     * The seat is declared by the shipped tree's own body registration. Rendering a
     * seat nobody declared throws, so a composition without the shipped tree (or a
     * version that renamed the seat) degrades to no header controls instead of
     * failing the pane.
     * @param renderSlot - the slot framework's renderer, when this seat has one.
     * @param absolutePath - the directory the tree shows.
     * @returns the contributed controls, or null.
     */
    function renderFilesActions(renderSlot, absolutePath) {
      if (typeof renderSlot !== 'function') return null
      try {
        return renderSlot('sidebar.right.tab.files.actions', { absolutePath }) ?? null
      } catch (error) {
        warn(`files actions seat: ${messageOf(error)}`)
        return null
      }
    }

    /** Base class for the render boundary: React's Component, or a stand-in for test doubles. */
    const ReactComponent = typeof react.Component === 'function'
      ? react.Component
      : class Component {
        constructor(props) {
          this.props = props
          this.state = {}
        }

        setState(next) {
          this.state = Object.assign({}, this.state, typeof next === 'function' ? next(this.state) : next)
        }
      }

    /**
     * Copy block for a view that failed to render.
     * @param props - copy function.
     * @returns the fallback element tree.
     */
    function RenderErrorBlock(props) {
      const t = props.t
      return jsx.jsx('div', {
        className: 'dshwd-root',
        'data-workspace-download': 'render-error',
        role: 'alert',
        children: jsx.jsxs('div', {
          className: 'dshwd-status',
          children: [
            jsx.jsx('p', {
              className: 'dshwd-statusLine dshwd-error',
              children: t('error.renderFailed'),
            }),
            jsx.jsx(primitives.Button, {
              size: 'sm',
              onClick: () => {
                if (typeof props.onRetry === 'function') props.onRetry()
              },
              children: t('action.retry'),
            }),
          ],
        }),
      })
    }

    /**
     * Last line of defence for a rendered surface.
     *
     * The shipped shell has no product-level error boundary around
     * `sidebar.right.pane.tab`, so an exception thrown while rendering a pane unmounts the
     * whole React tree and leaves a blank page. Catching it here keeps the blast radius
     * inside this plugin's own view: the pane shows a readable notice instead, and the rest of
     * the product keeps rendering. React needs a class with `getDerivedStateFromError` for
     * this; there is no hook equivalent.
     */
    class RenderBoundary extends ReactComponent {
      /**
       * @param props - children to render and the fallback element.
       */
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      /**
       * React's first response to a render error: switch to the fallback.
       * @returns the next state.
       */
      static getDerivedStateFromError() {
        return { failed: true }
      }

      /**
       * Report the caught error once, without leaking a stack into the UI.
       * @param error - the caught value.
       */
      componentDidCatch(error) {
        warn(`render failed: ${messageOf(error)}`)
      }

      /**
       * @returns the children, or the fallback once rendering has failed. The fallback
       * is a function receiving a retry callback: retrying clears the failed state, so
       * the children remount instead of keeping the broken render in place (under
       * `keepMounted` the boundary itself is never remounted by a tab switch).
       */
      render() {
        if (this.state !== undefined && this.state !== null && this.state.failed === true) {
          const retry = () => {
            if (typeof this.setState === 'function') this.setState({ failed: false })
          }
          return typeof this.props.fallback === 'function' ? this.props.fallback(retry) : this.props.fallback
        }
        return this.props.children
      }
    }

    /**
     * The taken-over tree body, wrapped in the render boundary.
     * @param props - the slot props.
     * @returns the guarded tree.
     */
    function FilesTreeBodyGuarded(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      return jsx.jsx(RenderBoundary, {
        fallback: (retry) => jsx.jsx(RenderErrorBlock, { t, onRetry: retry }),
        children: jsx.jsx(FilesTreeBody, props),
      })
    }

    /**
     * The download page body, wrapped in the render boundary.
     * @param props - the slot props.
     * @returns the guarded page.
     */
    function DownloadPaneGuarded(props) {
      const t = react.useMemo(() => slotCopy(props.t), [props.t])
      return jsx.jsx(RenderBoundary, {
        fallback: (retry) => jsx.jsx(RenderErrorBlock, { t, onRetry: retry }),
        children: jsx.jsx(DownloadPane, props),
      })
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
      // The callback runs INSIDE the declaring package's stack: `slots.inject` subscribes
      // to declarations and registers from the subscriber's callback, which the declaring
      // package calls synchronously and without a try/catch of its own. A throw here
      // therefore fails THAT package's activation — and client boot is all-or-nothing, so it
      // takes the whole page down (see docs/lessons.md). Swallow it and degrade instead.
      const guarded = () => {
        try {
          return slots.register(options, component)
        } catch (error) {
          warn(`${label}: ${messageOf(error)}`)
          return undefined
        }
      }
      hold(ctx, () => {
        if (typeof slots.inject !== 'function') return guarded()
        return slots.inject(options.name, guarded)
      }, label)
    }

    /**
     * Register the deliverables download actions (v0.6.0, SPEC 2.16): one entry in the
     * presented-file card's action seat and one in the changed-file review row's seat.
     * Both seats are declared by `@deepseek-ai/dsh-client-ui-deliverables`; this only
     * renders into them and never declares them (AGENTS.md hard constraint 2).
     * @param ctx - browser context owning the registration.
     * @param slots - slot registry.
     * @param t - registration-time copy (the component receives its own).
     */
    function registerDeliverableActions(ctx, slots, t) {
      registerSeat(ctx, slots, {
        name: 'deliverables.file.actions',
        id: TAB_ID,
        order: 100,
        locale: NS,
      }, (props) => jsx.jsx(DeliverableAction, { ...props, source: 'presented', t: props.t !== undefined ? props.t : t }), 'workspace-download: presented file action')
      registerSeat(ctx, slots, {
        name: 'deliverables.review.file.actions',
        id: TAB_ID,
        order: 100,
        locale: NS,
      }, (props) => jsx.jsx(DeliverableAction, { ...props, source: 'changed', t: props.t !== undefined ? props.t : t }), 'workspace-download: changed file action')
    }

    /**
     * Register the preview toolbar's download entry. The file tree header draws its own
     * download control, because that seat always hands the workspace root; the tree's
     * header control follows the reader's selection instead.
     * @param ctx - browser context owning the registration.
     * @param slots - slot registry.
     * @param t - registration-time copy.
     */
    function registerDocumentAction(ctx, slots, t) {
      registerSeat(ctx, slots, {
        name: 'sidebar.right.tab.document.actions',
        id: TAB_ID,
        order: 100,
        label: () => t('action.downloadFile'),
        locale: NS,
      }, DocumentDownloadAction, 'workspace-download: document action')
    }

    /**
     * Register the standalone download page: its type, its body and its chip title.
     * @param ctx - child scope declaring `sidebarRightTabs` and the Remote services.
     * @param tabs - tab registry.
     * @param slots - slot registry.
     * @param t - registration-time copy.
     */
    function registerDownloadPage(ctx, tabs, slots, t) {
      hold(ctx, () => tabs.register(tabDefinition(t)), 'workspace-download: tab type')
      const listWorkspace = createListWorkspace(ctx)
      registerSeat(ctx, slots, {
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
        inject: () => ({ listWorkspace }),
      }, DownloadPaneGuarded, 'workspace-download: pane body')
      registerSeat(ctx, slots, {
        name: 'sidebar.right.pane.tab.title',
        key: TAB_ID,
        locale: NS,
      }, DownloadTabTitle, 'workspace-download: pane title')
    }

    /**
     * Take the shipped file tree over: its type, its body and its chip title.
     *
     * The header seat other plugins contribute to (`sidebar.right.tab.files.actions`)
     * is declared by the shipped tree, and that declaration stands even while its
     * tab is shadowed. Declaring it here as well throws
     * `slot "…" is already declared (by …)` in the slot runtime, which fails this
     * package's activation and — because client boot is all-or-nothing — the whole
     * page. This tree therefore only RENDERS that seat, never declares it.
     * @param ctx - child scope declaring `sidebarRightTabs` and the Remote services.
     * @param tabs - tab registry.
     * @param slots - slot registry.
     * @param t - registration-time copy.
     */
    function registerFilesTree(ctx, tabs, slots, t) {
      const listWorkspace = createListWorkspace(ctx)
      const watchWorkspace = createWatchWorkspace(ctx)
      // Seats first, the type last: taking the kind over before its body exists would
      // shadow the shipped tree with a pane that cannot render (the kit shows its
      // "unavailable tab" fallback instead of falling back to the shipped type).
      registerSeat(ctx, slots, {
        name: 'sidebar.right.pane.tab',
        key: FILES_ID,
        locale: NS,
        inject: () => ({ listWorkspace, watchWorkspace }),
      }, FilesTreeBodyGuarded, 'workspace-download: files body')
      registerSeat(ctx, slots, {
        name: 'sidebar.right.pane.tab.title',
        key: FILES_ID,
        locale: NS,
      }, FilesTitle, 'workspace-download: files title')
      hold(ctx, () => tabs.register(filesDefinition(t)), 'workspace-download: files type')
    }

    /** Boot-time global the host half sets from the row's profile config. */
    const BOOT_MARKER = '__DSH_WORKSPACE_DOWNLOAD__'
    /** Read-only global this plugin publishes for verification (e2e / browser). */
    const STATE_MARKER = '__DSH_WORKSPACE_DOWNLOAD_STATE__'

    /**
     * Whether this composition replaces the shipped workspace file tree.
     *
     * The host half cannot hand the browser its loader config: the client boot graph
     * carries no config, so `apply(ctx, config)` here receives `undefined`. It therefore
     * injects the mode as a boot-time global (`__DSH_WORKSPACE_DOWNLOAD__`) before the
     * client bundles run; that marker is the fact. The `config` argument remains only as a
     * fallback for unit tests and dynamically loaded packages. Anything other than
     * `'takeover'` keeps the shipped tree. See docs/configuration.md.
     * @param config - the row's config object from the loader, when present.
     * @returns the selected mode.
     */
    function filesTreeMode(config) {
      const injected = typeof globalThis !== 'undefined' ? globalThis[BOOT_MARKER] : undefined
      const injectedValue = injected !== undefined && injected !== null ? injected.filesTree : undefined
      if (injectedValue === 'takeover') return 'takeover'
      if (injectedValue === 'safe') return 'safe'
      if (config !== undefined && config !== null && config.filesTree === 'takeover') return 'takeover'
      return 'safe'
    }

    /**
     * Publish the read-only state marker the page can be probed with.
     *
     * The property is an enumerable getter without a setter: readers always see the
     * live mode and whether the takeover registration actually ran.
     * @param mode - the selected files tree mode.
     * @returns the mutable backing record (internal only).
     */
    function publishState(mode) {
      const state = { filesTree: mode, takeover: false }
      if (typeof globalThis === 'undefined') return state
      try {
        Object.defineProperty(globalThis, STATE_MARKER, {
          configurable: true,
          enumerable: true,
          get() {
            return { filesTree: state.filesTree, takeover: state.takeover }
          },
        })
      } catch (error) {
        warn(`state marker unavailable: ${messageOf(error)}`)
      }
      return state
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
    function apply(ctx, config) {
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
        injectStyles(typeof document !== 'undefined' ? document : undefined)
        // v0.9.0: the boot marker (or the row config fallback) carries the precheck
        // thresholds and the default compression; a stored toggle still wins.
        clientSettings = clientSettingsFrom(config)
        // v0.9.0 (P2 fix): re-read localStorage on every apply — a user toggle
        // written after module evaluation must survive an apply re-entry.
        const storedNow = readStoredString(COMPRESSION_STORAGE_KEY)
        if (storedNow !== 'store' && storedNow !== 'deflate') {
          compressionPreference = clientSettings.compression
        }
        const mode = filesTreeMode(config)
        const state = publishState(mode)
        whenAvailable(ctx, 'locale', (scope) => {
          const locale = serviceOf(scope, 'locale')
          if (locale === undefined || typeof locale.register !== 'function') return
          hold(scope, () => locale.register(NS, { zh, en }), 'workspace-download: dictionaries')
        })
        registerDocumentAction(ctx, slots, contextCopy(ctx))
        registerDeliverableActions(ctx, slots, contextCopy(ctx))
        whenAvailable(ctx, ['sidebarRightTabs', 'remote', 'remote.workspaceFiles'], (scope) => {
          const tabs = serviceOf(scope, 'sidebarRightTabs')
          if (tabs === undefined || typeof tabs.register !== 'function') {
            warn('tab registry unavailable; download page and file tree not registered')
            return
          }
          const pageSlots = serviceOf(scope, 'slots')
          if (pageSlots === undefined || typeof pageSlots.register !== 'function') {
            warn('slot registry unavailable; download page and file tree not registered')
            return
          }
          const pageCopy = contextCopy(scope)
          registerDownloadPage(scope, tabs, pageSlots, pageCopy)
          // Taking the shipped tree over is opt-in. Client boot is all-or-nothing: a
          // single throwing registration anywhere leaves the whole page unable to load,
          // and a browser-side outage cannot be undone from inside that page. The safe
          // default therefore leaves the shipped tree untouched and only adds the
          // download page.
          if (mode === 'takeover') {
            registerFilesTree(scope, tabs, pageSlots, pageCopy)
            let registered = true
            try {
              registered = typeof tabs.get === 'function' ? tabs.get('files')?.id === FILES_ID : true
            } catch (error) {
              registered = false
            }
            state.takeover = registered
          }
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
      sortEntries,
      formatMtime,
      SORT_KEYS,
      SortControl,
      listDetailed,
      peekListing,
      LISTING_CACHE_TTL_MS,
      LISTING_CACHE_MAX,
      normalizeDeliverable,
      compressionSnapshot,
      setCompressionPreference,
      subscribeCompression,
      recentDownloadsSnapshot,
      recentDownloadsFor,
      recordRecentDownload,
      clearRecentDownloads,
      subscribeRecent,
      recentTimeLabel,
      recentLabel,
      recentIcon,
      useDownloadAction,
      parseDeliverableActionUrl,
      DeliverableAction,
      RecentDownloads,
      RecentDownloadRow,
      ToolbarDownloadView,
      RowDownloadView,
      DownloadPaneView,
      FilesTreeView,
      FilesTreeBody,
      FilesTreeBodyGuarded,
      DownloadPaneGuarded,
      RenderBoundary,
      RenderErrorBlock,
      isListingEntry,
      sanitizeEntries,
      normalizeDownloadPaths,
      isExcludeSegment,
      normalizeExcludeList,
      defaultExcludeConfig,
      normalizeExcludeConfig,
      loadExcludeConfig,
      saveExcludeConfig,
      excludeSnapshot,
      subscribeExclude,
      updateExcludeConfig,
      setExcludeEnabled,
      addExcludeSegment,
      removeExcludeSegment,
      resetExcludeConfig,
      EXCLUDE_STORAGE_KEY,
      DEFAULT_EXCLUDE_SEGMENTS,
      normalizeFilter,
      matchesFilter,
      filterEntries,
      PRECHECK_ENTRY_THRESHOLD,
      PRECHECK_BYTES_THRESHOLD,
      clientSettingsSnapshot,
      clientSettingsFrom,
      needsPrecheckConfirmation,
      successNotice,
      ConfirmDownload,
      FilterRow,
      ExcludePanel,
      OptionsPanel,
      checkedPaths,
      toggleCheckedPath,
      toggleCheckedAll,
      allChecked,
      duplicateSelectionName,
      tabVisible,
      filesTreeMode,
      BOOT_MARKER,
      STATE_MARKER,
      DirectoryTree,
      filesDefinition,
      fileAddressFor,
      sessionFileAddress,
      injectStyles,
      CSS,
    }
    return module.exports
  },
})
