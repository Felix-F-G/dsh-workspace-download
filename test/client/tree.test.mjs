/**
 * File-tree takeover contract test: the plugin shadows the shipped `files` type with
 * the extension band, and the body keeps the shipped behaviour (lazy listing,
 * expansion, refresh, automatic refresh, scroll restore, states) while adding a
 * per-row and a selected-folder download.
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

/** Load the plugin and its test seam. */
function loadPlugin() {
  const { plugin } = loadBundle()
  return { plugin, t: createTranslator(plugin.__test.zh), seam: plugin.__test }
}

/** Let queued promise continuations settle. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Create a controller over one fake workspace.
 * @param options - listing map, watch face and tab id.
 * @returns the controller and the faces it was given.
 */
function createTree(options = {}) {
  const { seam } = loadPlugin()
  const list = createListFace(options.tree ?? {})
  const cache = seam.treeCacheFor(options.tabId ?? 'tab-1')
  const tree = new seam.DirectoryTree({
    tabId: options.tabId ?? 'tab-1',
    sessionId: 'session-1',
    root: options.root ?? '/workspace/demo',
    cache,
    list,
    watch: options.watch,
  })
  return { tree, list, cache, seam }
}

/**
 * A listing face over one fixed directory map.
 * @param map - absolute directory path to its entries.
 * @returns the listing face with its call log.
 */
function createListFace(map) {
  const calls = []
  const list = async (sessionId, path, signal) => {
    calls.push({ sessionId, path, signal })
    const entries = map[path]
    if (entries === undefined) return { ok: false, error: { code: 'workspace-file/not-found' } }
    return { ok: true, value: { entries, truncated: false } }
  }
  list.calls = calls
  return list
}

const WORKSPACE = {
  '/workspace/demo': [
    { name: 'docs', type: 'directory' },
    { name: 'notes.md', type: 'file', size: 2048 },
    { name: 'socket', type: 'other' },
  ],
  '/workspace/demo/docs': [
    { name: 'guide.md', type: 'file', size: 128 },
  ],
}

test('the takeover definition names the shipped kind with the extension band', () => {
  const { seam, t } = loadPlugin()
  const definition = seam.filesDefinition(t)
  assert.equal(definition.kind, 'files')
  assert.equal(definition.priority, 'extension')
  assert.equal(definition.id, 'dsh-workspace-download/files')
  assert.equal(definition.title(), '文件')
  // Restated because the registry only lists the in-force type's guide entries.
  assert.equal(definition.guide.length, 1)
  assert.equal(definition.guide[0].id, 'workspace')
  assert.equal(definition.guide[0].commandId, 'workspace.files')
  assert.equal(definition.patterns, undefined)
})

test('a file address keeps workspace paths session-scoped', () => {
  const { seam } = loadPlugin()
  assert.equal(
    seam.fileAddressFor('session-1', '/workspace/demo', '/workspace/demo/notes.md'),
    'dsh-resource://file/session/session-1/notes.md',
  )
  assert.equal(
    seam.fileAddressFor('session-1', '/workspace/demo', '/workspace/demo/中文 文件.txt'),
    'dsh-resource://file/session/session-1/%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.txt',
  )
  // The workspace root itself opens the session's root address.
  assert.equal(
    seam.fileAddressFor('session-1', '/workspace/demo', '/workspace/demo'),
    'dsh-resource://file/session/session-1/',
  )
  // A path outside the workspace keeps its absolute form in that session's address.
  assert.equal(
    seam.fileAddressFor('session-1', '/workspace/demo', '/etc/hosts'),
    'dsh-resource://file/session/session-1//etc/hosts',
  )
  // A workspace-relative path is already session-scoped.
  assert.equal(
    seam.fileAddressFor('session-1', '/workspace/demo', 'docs/guide.md'),
    'dsh-resource://file/session/session-1/docs/guide.md',
  )
})

test('the tree starts at the workspace root and lists it', async () => {
  const { tree, list } = createTree({ tree: WORKSPACE })
  tree.start()
  await settle()
  const snapshot = tree.snapshot()
  assert.equal(snapshot.root, '/workspace/demo')
  assert.deepEqual(snapshot.expanded, ['/workspace/demo'])
  assert.equal(snapshot.selected, undefined)
  assert.equal(snapshot.autoRefresh, true)
  assert.equal(snapshot.levels['/workspace/demo'].kind, 'ready')
  assert.deepEqual(list.calls.map((call) => call.path), ['/workspace/demo'])
  assert.equal(list.calls[0].sessionId, 'session-1')
})

test('expanding a directory loads it and selects it', async () => {
  const { tree, list } = createTree({ tree: WORKSPACE })
  tree.start()
  await settle()
  tree.toggle('/workspace/demo/docs')
  await settle()
  const snapshot = tree.snapshot()
  assert.deepEqual(snapshot.expanded, ['/workspace/demo', '/workspace/demo/docs'])
  assert.equal(snapshot.selected, '/workspace/demo/docs')
  assert.equal(snapshot.levels['/workspace/demo/docs'].kind, 'ready')
  assert.deepEqual(list.calls.map((call) => call.path), ['/workspace/demo', '/workspace/demo/docs'])

  tree.toggle('/workspace/demo/docs')
  const collapsed = tree.snapshot()
  assert.deepEqual(collapsed.expanded, ['/workspace/demo'])
  assert.equal(collapsed.selected, '/workspace/demo/docs')
})

test('refresh reloads every open directory', async () => {
  const { tree, list } = createTree({ tree: WORKSPACE })
  tree.start()
  await settle()
  tree.toggle('/workspace/demo/docs')
  await settle()
  tree.refresh()
  await settle()
  assert.deepEqual(list.calls.map((call) => call.path), [
    '/workspace/demo',
    '/workspace/demo/docs',
    '/workspace/demo',
    '/workspace/demo/docs',
  ])
})

test('automatic refresh follows the change stream only while enabled', async () => {
  const pendingEvents = []
  const waiting = []
  const push = (event) => {
    pendingEvents.push(event)
    for (const resolve of waiting.splice(0)) resolve()
  }
  async function* watch(sessionId, path, signal) {
    assert.equal(sessionId, 'session-1')
    yield 'ready'
    for (;;) {
      if (signal !== undefined && signal.aborted) return
      if (pendingEvents.length === 0) {
        await new Promise((resolve) => waiting.push(resolve))
        continue
      }
      yield pendingEvents.shift()
    }
  }
  const { tree, list } = createTree({ tree: WORKSPACE, watch })
  tree.start()
  await settle()
  assert.deepEqual(list.calls.map((call) => call.path), ['/workspace/demo'])

  push('change')
  await settle()
  await settle()
  assert.equal(list.calls.length, 2, 'an enabled watch reloads its directory')

  tree.setAutoRefresh(false)
  await settle()
  push('change')
  await settle()
  await settle()
  assert.equal(list.calls.length, 2, 'a disabled watch leaves the listing alone')
  assert.equal(tree.snapshot().autoRefresh, false)

  tree.setAutoRefresh(true)
  await settle()
  assert.equal(list.calls.length, 3, 'turning it back on reloads once')
})

test('the scroll offset and expansion survive a remount through the cache', async () => {
  const { tree, seam } = createTree({ tree: WORKSPACE })
  const t = createTranslator(seam.zh)
  tree.start()
  await settle()
  tree.toggle('/workspace/demo/docs')
  tree.scrolled(120)
  await settle()

  // A fresh controller over the same cache restores the view state.
  const restored = new seam.DirectoryTree({
    tabId: 'tab-1',
    sessionId: 'session-1',
    root: '/workspace/demo',
    cache: seam.treeCacheFor('tab-1'),
    list: async () => ({ ok: true, value: { entries: [], truncated: false } }),
  })
  const snapshot = restored.snapshot()
  assert.equal(snapshot.scrollTop, 120)
  assert.equal(snapshot.selected, '/workspace/demo/docs')
  assert.deepEqual(snapshot.expanded, ['/workspace/demo', '/workspace/demo/docs'])
  assert.equal(t('tree.title'), '文件')
})

test('disposing aborts reads and forgets the tab cache', async () => {
  const { seam } = loadPlugin()
  const pending = []
  const list = (sessionId, path, signal) => new Promise((resolve) => {
    pending.push({ signal, resolve })
  })
  const cache = seam.treeCacheFor('tab-dispose')
  const tree = new seam.DirectoryTree({
    tabId: 'tab-dispose',
    sessionId: 'session-1',
    root: '/workspace/demo',
    cache,
    list,
  })
  tree.start()
  await settle()
  assert.equal(pending.length, 1)
  tree.dispose()
  assert.equal(pending[0].signal.aborted, true)
  assert.notEqual(seam.treeCacheFor('tab-dispose'), cache, 'the cache row is forgotten')
})

/** One snapshot for the pure view tests. */
function snapshotOf(overrides = {}) {
  return {
    root: '/workspace/demo',
    levels: {
      '/workspace/demo': {
        kind: 'ready',
        entries: [
          { name: 'docs', type: 'directory' },
          { name: 'notes.md', type: 'file', size: 2048 },
          { name: 'socket', type: 'other' },
        ],
        truncated: false,
      },
      '/workspace/demo/docs': {
        kind: 'ready',
        entries: [{ name: 'guide.md', type: 'file', size: 128 }],
        truncated: false,
      },
    },
    expanded: ['/workspace/demo'],
    selected: undefined,
    autoRefresh: true,
    scrollTop: 0,
    ...overrides,
  }
}

/**
 * Render the tree view with one snapshot.
 * @param props - snapshot, copy and gesture overrides.
 * @returns the rendered tree.
 */
function renderTree(props = {}) {
  const { seam, t } = loadPlugin()
  return render(seam.FilesTreeView({
    snapshot: props.snapshot ?? snapshotOf(),
    t,
    sessionId: 'session-1',
    onToggle: props.onToggle ?? (() => {}),
    onOpen: props.onOpen ?? (() => {}),
    onRefresh: props.onRefresh ?? (() => {}),
    onAutoRefresh: props.onAutoRefresh ?? (() => {}),
    onScrolled: props.onScrolled ?? (() => {}),
    renderActions: props.renderActions,
  }))
}

test('the tree header shows the workspace root and downloads it by default', () => {
  const { seam, t } = loadPlugin()
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf(),
    t,
    sessionId: 'session-1',
  }))
  assert.equal(tree.props['data-files-state'], 'tree')
  assert.equal(tree.props['data-files-root'], '/workspace/demo')
  const path = findByProp(tree, 'data-files-path', true)[0]
  assert.equal(path.type, 'PathLabel')
  assert.equal(path.props.path, '/workspace/demo')
  const download = findByProp(tree, 'data-workspace-download', 'action')[0]
  assert.equal(download.type, 'Button')
  assert.equal(download.props.children, '下载工作区（ZIP）')
  assert.equal(download.props['aria-label'], '下载工作区（ZIP）')
  assert.equal(download.props['aria-busy'], 'false')
})

test('the tree header follows the selected folder', () => {
  const { seam, t } = loadPlugin()
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf({ selected: '/workspace/demo/docs', expanded: ['/workspace/demo', '/workspace/demo/docs'] }),
    t,
    sessionId: 'session-1',
  }))
  const path = findByProp(tree, 'data-files-path', true)[0]
  assert.equal(path.props.path, '/workspace/demo/docs')
  const download = findByProp(tree, 'data-workspace-download', 'action')[0]
  assert.equal(download.props.children, '下载选中文件夹（ZIP）')
  assert.equal(download.props['aria-label'], '下载选中文件夹（ZIP）')
})

test('the tree header exposes refresh, automatic refresh and the extension seat', () => {
  const reloads = []
  const toggles = []
  const { seam, t } = loadPlugin()
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf(),
    t,
    sessionId: 'session-1',
    onRefresh: () => reloads.push(1),
    onAutoRefresh: (enabled) => toggles.push(enabled),
    renderActions: (absolutePath) => ({ type: 'ExtensionSeat', props: { absolutePath } }),
  }))
  const reload = findByProp(tree, 'data-workspace-download', 'reload')[0]
  assert.equal(reload.props['aria-label'], '重新读取')
  assert.equal(reload.props.title, '重新读取')
  reload.props.onClick()
  assert.equal(reloads.length, 1)

  const auto = findByProp(tree, 'data-workspace-download', 'auto-refresh')[0]
  assert.equal(auto.props['aria-pressed'], 'true')
  assert.equal(auto.props['aria-label'], '关闭自动刷新')
  auto.props.onClick()
  assert.deepEqual(toggles, [false])

  const seat = findAll(tree, 'ExtensionSeat')[0]
  assert.equal(seat.props.absolutePath, '/workspace/demo')
})

test('directory rows expand and select, file rows open the preview', () => {
  const toggles = []
  const opens = []
  const { seam, t } = loadPlugin()
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf(),
    t,
    sessionId: 'session-1',
    onToggle: (path) => toggles.push(path),
    onOpen: (path) => opens.push(path),
  }))
  const directory = findAll(tree, 'button').find((node) => node.props['data-files-entry'] === 'directory')
  assert.equal(directory.type, 'button')
  assert.equal(directory.props['aria-expanded'], 'false')
  assert.equal(directory.props['data-files-path'], '/workspace/demo/docs')
  directory.props.onClick()
  assert.deepEqual(toggles, ['/workspace/demo/docs'])

  const file = findAll(tree, 'button').find((node) => node.props['data-files-entry'] === 'file')
  assert.equal(file.type, 'button')
  assert.equal(file.props['data-files-path'], '/workspace/demo/notes.md')
  file.props.onClick()
  assert.deepEqual(opens, ['/workspace/demo/notes.md'])

  const other = findAll(tree, 'span').find((node) => node.props['data-files-entry'] === 'other')
  assert.ok(other !== undefined, 'an unsupported target is shown but refuses to open')
  assert.equal(other.type, 'span')
  assert.equal(other.props['aria-disabled'], 'true')
  assert.equal(other.props.title, '这不是普通文件或目录，无法下载。')
})

test('each row offers the download its target type needs', () => {
  const { seam, t } = loadPlugin()
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf(),
    t,
    sessionId: 'session-1',
  }))
  const downloads = findAll(tree, 'button').filter((node) => node.props['data-workspace-download'] === 'row-download')
  assert.equal(downloads.length, 2, 'the directory and the file, not the unsupported target')
  assert.deepEqual(downloads.map((node) => node.props['aria-label']), [
    '下载文件夹 docs（ZIP）',
    '下载文件 notes.md',
  ])
  for (const node of downloads) {
    assert.equal(node.props.title, node.props['aria-label'])
    assert.equal(node.props['aria-busy'], 'false')
  }
})

test('an expanded directory renders its child level with aria-expanded', () => {
  const { seam, t } = loadPlugin()
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf({ expanded: ['/workspace/demo', '/workspace/demo/docs'] }),
    t,
    sessionId: 'session-1',
  }))
  const directory = findAll(tree, 'button').find((node) => node.props['data-files-entry'] === 'directory')
  assert.equal(directory.props['aria-expanded'], 'true')
  assert.equal(directory.props.title, '收起 docs')
  assert.ok(findByProp(tree, 'data-files-path', '/workspace/demo/docs/guide.md').length > 0)
})

test('the tree states are readable: loading, empty, truncated and failed', () => {
  const { seam, t } = loadPlugin()
  const loading = render(seam.FilesTreeView({
    snapshot: snapshotOf({ levels: {} }),
    t,
    sessionId: 'session-1',
  }))
  assert.equal(findByProp(loading, 'data-files-row', 'loading')[0].props.children, '正在读取…')

  const empty = render(seam.FilesTreeView({
    snapshot: snapshotOf({
      levels: { '/workspace/demo': { kind: 'ready', entries: [], truncated: false } },
    }),
    t,
    sessionId: 'session-1',
  }))
  assert.equal(findByProp(empty, 'data-files-row', 'empty')[0].props.children, '空目录')

  const truncated = render(seam.FilesTreeView({
    snapshot: snapshotOf({
      levels: { '/workspace/demo': { kind: 'ready', entries: [], truncated: true } },
    }),
    t,
    sessionId: 'session-1',
  }))
  assert.equal(findByProp(truncated, 'data-files-row', 'truncated')[0].props.children, '条目太多，只显示了一部分。')

  const failed = render(seam.FilesTreeView({
    snapshot: snapshotOf({
      levels: {
        '/workspace/demo': { kind: 'failed', failure: { code: 'workspace-file/not-found' } },
      },
    }),
    t,
    sessionId: 'session-1',
  }))
  const failedRow = findByProp(failed, 'data-files-row', 'failed')[0]
  const failedLine = findAll(failedRow, 'span').find((node) => node.props.role === 'alert')
  assert.equal(failedLine.props.children, '目标不存在，可能已被移动或删除。')

  const noWorkspace = render(seam.FilesTreeView({
    snapshot: snapshotOf({ root: undefined }),
    t,
    sessionId: 'session-1',
  }))
  assert.equal(noWorkspace.props['data-files-state'], 'no-workspace')
  assert.equal(findByProp(noWorkspace, 'className', 'dshwd-statusLine')[0].props.children, '这个会话没有工作区目录。')
})

test('the tree body renders its loading state from the tab props', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx, { filesTree: 'takeover' })
  const seat = browser.registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download/files')
  const t = createTranslator(plugin.__test.zh)
  const tree = render(seat.component({
    sessionId: 'session-1',
    t,
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    useTabInfo: () => ({
      tab: {
        id: 'tab-1',
        signal: new AbortController().signal,
        title: '文件',
        actions: { bindCommands: () => () => {}, openResource: () => {} },
      },
    }),
    listWorkspace: async () => ({ ok: true, value: { entries: [], truncated: false } }),
    watchWorkspace: () => {},
    renderSlot: () => null,
  }))
  assert.equal(tree.props['data-files-state'], 'tree')
  assert.equal(findByProp(tree, 'data-files-row', 'loading').length, 1)
})
