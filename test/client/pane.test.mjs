/**
 * Download-page contract test: the page type, its path header, its breadcrumb chips,
 * its listing states and the per-row controls.
 *
 * The page is a keyed slot body, so its registrations are addressed by `key`; the
 * views themselves are pure projections of the state the container settles, which is
 * what these tests drive directly.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createBrowserContext,
  createTranslator,
  findByProp,
  findAll,
  loadBundle,
  render,
} from './harness.mjs'

/** The plugin under test, with the Chinese dictionary as the active copy. */
function loadPlugin() {
  const { plugin } = loadBundle()
  return { plugin, t: createTranslator(plugin.__test.zh), seam: plugin.__test }
}

/** One ready listing over a mixed directory. */
const LISTING = {
  status: 'ready',
  entries: [
    { name: 'notes.md', type: 'file', size: 2048 },
    { name: 'archive', type: 'directory' },
    { name: '中文 目录', type: 'directory' },
    { name: 'socket', type: 'other' },
  ],
  truncated: false,
}

test('the breadcrumb walks from the workspace root to the current directory', () => {
  const { seam } = loadPlugin()
  assert.deepEqual(seam.breadcrumb('/workspace/demo', '/workspace/demo'), [
    { label: 'demo', path: '/workspace/demo' },
  ])
  assert.deepEqual(seam.breadcrumb('/workspace/demo', '/workspace/demo/archive/2024'), [
    { label: 'demo', path: '/workspace/demo' },
    { label: 'archive', path: '/workspace/demo/archive' },
    { label: '2024', path: '/workspace/demo/archive/2024' },
  ])
  assert.deepEqual(seam.breadcrumb('', '/workspace/demo'), [])
  // A path outside the root keeps only the root crumb.
  assert.deepEqual(seam.breadcrumb('/workspace/demo', '/etc/passwd'), [
    { label: 'demo', path: '/workspace/demo' },
  ])
})

test('a sibling named with the root as a prefix is not a descendant', () => {
  const { seam } = loadPlugin()
  // `/a/bc` is a sibling of `/a/b`, not a child of it.
  assert.deepEqual(seam.breadcrumb('/a/b', '/a/bc'), [{ label: 'b', path: '/a/b' }])
  assert.deepEqual(seam.breadcrumb('/a/b', '/a/bc/d'), [{ label: 'b', path: '/a/b' }])
  // A trailing separator on the root does not break the walk.
  assert.deepEqual(seam.breadcrumb('/a/b/', '/a/b/c'), [
    { label: 'b', path: '/a/b/' },
    { label: 'c', path: '/a/b/c' },
  ])
  // The filesystem root still walks down.
  assert.deepEqual(seam.breadcrumb('/', '/a/b').map((crumb) => crumb.path), ['/', '/a', '/a/b'])
  // Windows roots are accepted, and the child path is joined with `/`.
  assert.deepEqual(seam.breadcrumb('C:\\work', 'C:\\work\\a').map((crumb) => crumb.path), [
    'C:\\work',
    'C:\\work/a',
  ])
})

test('the page header names the current directory and reloads it', () => {
  const { seam, t } = loadPlugin()
  const reloads = []
  const tree = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: LISTING,
    t,
    sessionId: 'session-1',
    onReload: () => reloads.push(1),
  }))
  assert.equal(tree.props['data-workspace-download'], 'pane')
  assert.equal(tree.props['data-state'], 'ready')
  assert.equal(tree.props['data-path'], '/workspace/demo')
  const path = findByProp(tree, 'data-workspace-download', 'path')[0]
  assert.equal(path.type, 'PathLabel')
  assert.equal(path.props.path, '/workspace/demo')
  const reload = findByProp(tree, 'data-workspace-download', 'reload')[0]
  assert.equal(reload.props['aria-label'], '重新读取')
  assert.equal(reload.props.title, '重新读取')
  reload.props.onClick()
  assert.equal(reloads.length, 1)
})

test('the page lists directories first, each with a ZIP control', () => {
  const { seam, t } = loadPlugin()
  const navigations = []
  const tree = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: LISTING,
    t,
    sessionId: 'session-1',
    onNavigate: (path) => navigations.push(path),
    onReload: () => {},
  }))
  const rows = findByProp(tree, 'data-workspace-download', 'row')
    .filter((row) => row.type === 'li')
  assert.deepEqual(rows.map((row) => row.props['data-kind']), [
    'directory',
    'directory',
    'file',
    'other',
  ])
  assert.deepEqual(rows.map((row) => row.props['data-path']), [
    '/workspace/demo/archive',
    '/workspace/demo/中文 目录',
    '/workspace/demo/notes.md',
    '/workspace/demo/socket',
  ])

  const open = findByProp(tree, 'data-workspace-download', 'open')[0]
  assert.equal(open.type, 'button')
  assert.equal(open.props['aria-label'], '打开文件夹 archive')
  assert.equal(open.props.title, '打开文件夹 archive')
  open.props.onClick()
  assert.deepEqual(navigations, ['/workspace/demo/archive'])

  const downloads = findAll(tree, 'button').filter((node) => node.props['data-workspace-download'] === 'row-download')
  assert.equal(downloads.length, 3, 'two directories and one file are downloadable')
  assert.deepEqual(downloads.map((node) => node.props['aria-label']), [
    '下载文件夹 archive（ZIP）',
    '下载文件夹 中文 目录（ZIP）',
    '下载文件 notes.md',
  ])
  for (const control of downloads) {
    assert.equal(control.props.title, control.props['aria-label'], 'title repeats the label')
    assert.equal(control.props['aria-busy'], 'false')
  }

  const unsupported = findByProp(tree, 'data-workspace-download', 'row-unsupported')
  assert.equal(unsupported.length, 1)
  assert.equal(unsupported[0].props['aria-disabled'], 'true')
  assert.equal(unsupported[0].props.title, '这不是普通文件或目录，无法下载。')
})

test('the breadcrumb chips navigate back to an ancestor and to the root', () => {
  const { seam, t } = loadPlugin()
  const navigations = []
  const tree = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo/archive/2024',
    listing: LISTING,
    t,
    sessionId: 'session-1',
    onNavigate: (path) => navigations.push(path),
    onReload: () => {},
  }))
  const trail = findByProp(tree, 'data-workspace-download', 'breadcrumb')[0]
  assert.equal(trail.type, 'ol')
  assert.equal(trail.props['aria-label'], '当前位置')
  const crumbs = findByProp(tree, 'data-workspace-download', 'crumb')
  assert.deepEqual(crumbs.map((crumb) => crumb.props.children), ['demo', 'archive'])
  for (const crumb of crumbs) {
    assert.equal(crumb.type, 'button')
    assert.equal(crumb.props.title, crumb.props.children)
    assert.equal(crumb.props['aria-label'], crumb.props.children)
  }
  const current = findByProp(tree, 'data-workspace-download', 'crumb-current')
  assert.equal(current.length, 1)
  assert.equal(current[0].props.children, '2024')
  assert.equal(current[0].props['aria-current'], 'page')
  const separators = findByProp(tree, 'aria-hidden', 'true')
    .filter((node) => node.props.className === 'dshwd-crumbSeparator')
  assert.equal(separators.length, 2)
  crumbs[0].props.onClick()
  crumbs[1].props.onClick()
  assert.deepEqual(navigations, ['/workspace/demo', '/workspace/demo/archive'])
})

test('the listing states are readable and the failure is retryable', () => {
  const { seam, t } = loadPlugin()
  const reloads = []
  const onReload = () => reloads.push(1)
  const loading = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'loading' },
    t,
    onNavigate: () => {},
    onReload,
  }))
  assert.equal(loading.props['data-state'], 'loading')
  assert.equal(findByProp(loading, 'data-workspace-download', 'loading')[0].props.role, 'status')

  const failed = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'failed', failure: { code: 'workspace-file/not-directory' } },
    t,
    onNavigate: () => {},
    onReload,
  }))
  const alert = findByProp(failed, 'data-workspace-download', 'failed')[0]
  assert.equal(alert.props.role, 'alert')
  assert.equal(alert.props.children[0].props.children, '目标不是目录。符号链接等特殊文件不能直接打包下载。')
  const retry = alert.props.children[1]
  assert.equal(retry.type, 'Button')
  assert.equal(retry.props.children, '重试')
  retry.props.onClick()
  assert.equal(reloads.length, 1)

  const unavailable = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'failed', failure: { code: 'workspace-download/unavailable' } },
    t,
    onNavigate: () => {},
    onReload,
  }))
  assert.equal(
    findByProp(unavailable, 'data-workspace-download', 'failed')[0].props.children[0].props.children,
    '下载页暂时不可用：会话工作区服务未就绪。',
  )

  const empty = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'ready', entries: [], truncated: false },
    t,
    onNavigate: () => {},
    onReload,
  }))
  assert.equal(findByProp(empty, 'data-workspace-download', 'empty')[0].props.children.props.children, '空目录')

  const truncated = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'ready', entries: [{ name: 'notes.md', type: 'file', size: 1 }], truncated: true },
    t,
    onNavigate: () => {},
    onReload,
  }))
  assert.equal(findByProp(truncated, 'data-workspace-download', 'truncated')[0].props.children, '条目太多，只显示了一部分。')

  const noWorkspace = render(seam.DownloadPaneView({
    root: undefined,
    path: undefined,
    listing: { status: 'loading' },
    t,
    onNavigate: () => {},
    onReload,
  }))
  assert.equal(noWorkspace.props['data-state'], 'no-workspace')
  assert.equal(findByProp(noWorkspace, 'className', 'dshwd-statusLine')[0].props.children, '这个会话没有工作区目录。')
})

test('the toolbar control reports busy and error states accessibly', () => {
  const { seam, t } = loadPlugin()
  const idle = render(seam.ToolbarDownloadView({
    state: { status: 'idle' },
    t,
    label: '下载',
    ariaLabel: '下载当前文件',
    run: () => {},
    dismiss: () => {},
  }))
  const [button, toast] = idle
  assert.equal(button.type, 'Button')
  assert.equal(button.props['aria-label'], '下载当前文件')
  assert.equal(button.props['aria-busy'], 'false')
  assert.equal(button.props.disabled, false)
  assert.equal(button.props.children, '下载')
  assert.equal(toast, null)

  const busy = render(seam.ToolbarDownloadView({
    state: { status: 'downloading' },
    t,
    label: '下载',
    ariaLabel: '下载当前文件',
    run: () => {},
    dismiss: () => {},
  }))
  assert.equal(busy[0].props['aria-busy'], 'true')
  assert.equal(busy[0].props.disabled, true)
  assert.equal(busy[0].props.children, '正在下载…')
  assert.equal(busy[0].props.title, '正在下载…')

  let dismissed = 0
  const failed = render(seam.ToolbarDownloadView({
    state: { status: 'error', message: '目标太大，超过下载上限。' },
    t,
    label: '下载',
    ariaLabel: '下载当前文件',
    run: () => {},
    dismiss: () => {
      dismissed += 1
    },
  }))
  assert.equal(failed[0].props.disabled, false, 'a failure is retryable')
  assert.equal(failed[0].props['aria-busy'], 'false')
  assert.equal(failed[1].type, 'Toast')
  assert.equal(failed[1].props.text, '目标太大，超过下载上限。')
  failed[1].props.onDone()
  assert.equal(dismissed, 1)

  const notice = render(seam.ToolbarDownloadView({
    state: { status: 'idle', notice: '已跳过 2 个符号链接。' },
    t,
    label: '下载',
    ariaLabel: '下载当前文件',
    run: () => {},
    dismiss: () => {},
  }))
  const noticeToast = findAll(notice, 'Toast')[0]
  assert.equal(noticeToast.type, 'Toast')
  assert.equal(noticeToast.props.text, '已跳过 2 个符号链接。')
  assert.equal(noticeToast.props.tone, 'success')
})

test('a row control reports busy and its inline failure accessibly', () => {
  const { seam, t } = loadPlugin()
  const idle = render(seam.RowDownloadView({
    state: { status: 'idle' },
    label: '下载文件 notes.md',
    run: () => {},
  }))
  assert.equal(idle.props['data-status'], 'idle')
  const button = findByProp(idle, 'data-workspace-download', 'row-download')[0]
  assert.equal(button.props['aria-label'], '下载文件 notes.md')
  assert.equal(button.props.title, '下载文件 notes.md')
  assert.equal(button.props['aria-busy'], 'false')
  assert.equal(findByProp(idle, 'data-workspace-download', 'row-error').length, 0)

  const busy = render(seam.RowDownloadView({
    state: { status: 'downloading' },
    label: '下载文件 notes.md',
    run: () => {},
  }))
  const busyButton = findByProp(busy, 'data-workspace-download', 'row-download')[0]
  assert.equal(busyButton.props['aria-busy'], 'true')
  assert.equal(busyButton.props.disabled, true)

  const failed = render(seam.RowDownloadView({
    state: { status: 'error', message: '网络请求失败。' },
    label: '下载文件 notes.md',
    run: () => {},
  }))
  const inline = findByProp(failed, 'data-workspace-download', 'row-error')[0]
  assert.equal(inline.props.role, 'alert')
  assert.equal(inline.props.children, '网络请求失败。')
  assert.equal(
    findByProp(failed, 'data-workspace-download', 'row-download')[0].props.disabled,
    false,
    'a failure is retryable',
  )
})

test('the page container renders its listing state from the tab props', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx)
  const seat = browser.registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download')
  const t = createTranslator(plugin.__test.zh)
  const tree = render(seat.component({
    sessionId: 'session-1',
    t,
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    useTabInfo: () => ({ tab: { signal: new AbortController().signal, title: '下载' } }),
    listWorkspace: async () => ({ ok: true, value: { entries: LISTING.entries, truncated: false } }),
  }))
  assert.equal(tree.props['data-workspace-download'], 'pane')
  assert.equal(tree.props['data-path'], '/workspace/demo')
  // The container starts in its loading state; the listing effect settles later.
  assert.equal(tree.props['data-state'], 'loading')
})

test('a listing entry is opened with the joined absolute path', () => {
  const { seam } = loadPlugin()
  assert.equal(seam.joinPath('/workspace/demo', 'notes.md'), '/workspace/demo/notes.md')
  assert.equal(seam.joinPath('/workspace/demo/', 'notes.md'), '/workspace/demo/notes.md')
  assert.equal(seam.basename('/workspace/demo/notes.md'), 'notes.md')
  assert.equal(seam.basename('/workspace/demo/'), 'demo')
})

test('the tab definition is a page type, not an address type', () => {
  const { seam } = loadPlugin()
  const t = createTranslator(seam.zh)
  const definition = seam.tabDefinition(t)
  assert.equal(definition.kind, 'workspaceDownload')
  assert.equal(definition.id, 'dsh-workspace-download')
  assert.equal(definition.priority, 'extension')
  assert.equal(definition.patterns, undefined)
  assert.equal(definition.title(), '下载')
  assert.equal(definition.guide[0].icon, 'IconDownloadOutlineRegular')
  assert.equal(definition.guide[0].title(), '下载文件')
})

test('every dictionary key is bilingual and non-empty', () => {
  const { seam } = loadPlugin()
  const zhKeys = Object.keys(seam.zh).sort()
  const enKeys = Object.keys(seam.en).sort()
  assert.deepEqual(enKeys, zhKeys)
  for (const dictionary of [seam.zh, seam.en]) {
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', key)
      assert.notEqual(value.trim(), '', key)
    }
  }
  // The two dictionaries agree on the placeholder set of every key.
  for (const key of zhKeys) {
    const zhPlaceholders = [...seam.zh[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
    const enPlaceholders = [...seam.en[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
    assert.deepEqual(enPlaceholders, zhPlaceholders, key)
  }
})

test('the listing order puts directories first, then names', () => {
  const { seam } = loadPlugin()
  const ordered = seam.orderEntries([
    { name: 'zeta.md', type: 'file' },
    { name: 'b-dir', type: 'directory' },
    { name: 'alpha', type: 'file' },
    { name: 'a-dir', type: 'directory' },
  ])
  assert.deepEqual(ordered.map((entry) => entry.name), ['a-dir', 'b-dir', 'alpha', 'zeta.md'])
})
