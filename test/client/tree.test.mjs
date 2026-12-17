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
  const tree = new seam.DirectoryTree({
    sessionId: 'session-1',
    root: options.root ?? '/workspace/demo',
    list,
    watch: options.watch,
  })
  return { tree, list, seam }
}

/**
 * A watch face that records every stream it opens and the signal that ends it.
 * @returns the face plus its log.
 */
function createWatchFace() {
  const opened = []
  const watch = async function* watchFace(sessionId, path, signal) {
    opened.push({ sessionId, path, signal })
    yield 'ready'
    // Stay subscribed until the tree aborts this stream, exactly like the Host stream.
    await new Promise((resolve) => {
      if (signal === undefined || signal.aborted === true) {
        resolve()
        return
      }
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }
  watch.opened = opened
  return watch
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

  // A stream that opens later starts at the Host's current state, not with the events
  // this fake queued while nobody was listening.
  pendingEvents.length = 0
  tree.setAutoRefresh(true)
  await settle()
  assert.equal(list.calls.length, 3, 'turning it back on reloads once')
})

test('turning automatic refresh off ends every watch stream (P2-3)', async () => {
  const watch = createWatchFace()
  const { tree } = createTree({ tree: WORKSPACE, watch })
  tree.start()
  await settle()
  tree.toggle('/workspace/demo/docs')
  await settle()
  assert.equal(watch.opened.length, 2, 'the root and the opened directory are watched')

  tree.setAutoRefresh(false)
  for (const stream of watch.opened) {
    assert.equal(stream.signal.aborted, true, `${stream.path} watch aborted`)
  }

  // A directory opened while the switch is off starts no stream at all.
  tree.toggle('/workspace/demo/docs')
  await settle()
  tree.toggle('/workspace/demo/docs')
  await settle()
  assert.equal(watch.opened.length, 2, 'no new stream while automatic refresh is off')

  tree.setAutoRefresh(true)
  await settle()
  assert.equal(watch.opened.length, 4, 'every open directory is watched again')
  assert.equal(watch.opened.at(-1).signal.aborted, false)
})

test('the tree keeps its state in the mounted controller, not in a process-wide cache', async () => {
  const { tree } = createTree({ tree: WORKSPACE })
  tree.start()
  await settle()
  tree.toggle('/workspace/demo/docs')
  tree.scrolled(120)
  await settle()
  const snapshot = tree.snapshot()
  assert.equal(snapshot.scrollTop, 120)
  assert.equal(snapshot.selected, '/workspace/demo/docs')
  assert.deepEqual(snapshot.expanded, ['/workspace/demo', '/workspace/demo/docs'])
  assert.equal(snapshot.levels['/workspace/demo/docs'].kind, 'ready')
  // The tab type asks the shell to keep this body mounted, which is what preserves it.
  assert.equal(filesDefinitionOf().keepMounted, true)
})

test('disposing aborts reads and watch streams', async () => {
  const { seam } = loadPlugin()
  const pending = []
  const watch = createWatchFace()
  const tree = new seam.DirectoryTree({
    sessionId: 'session-1',
    root: '/workspace/demo',
    list: (sessionId, path, signal) => new Promise((resolve) => {
      pending.push({ signal, resolve })
    }),
    watch,
  })
  tree.start()
  await settle()
  assert.equal(pending.length, 1)
  const [stream] = watch.opened
  tree.dispose()
  assert.equal(pending[0].signal.aborted, true)
  assert.equal(stream.signal.aborted, true, 'the watch stream ends with the tree')
})

test('a listing with malformed rows renders instead of throwing (P2-4)', async () => {
  const { tree } = createTree()
  tree.list = async () => ({
    ok: true,
    value: {
      entries: [null, undefined, 42, 'x', { name: 7 }, { name: 'kept.md', type: 'file', size: 3 }],
      truncated: false,
    },
  })
  tree.start()
  await settle()
  const level = tree.snapshot().levels['/workspace/demo']
  assert.equal(level.kind, 'ready')
  assert.deepEqual(level.entries.map((entry) => entry.name), ['kept.md'])
})

/** The takeover definition this bundle registers, for its static flags. */
function filesDefinitionOf() {
  const { seam } = loadPlugin()
  return seam.filesDefinition(createTranslator(seam.zh))
}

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
    checked: [],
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
  assert.equal(download.props.children, '下载整个工作区（ZIP）')
  assert.equal(download.props['aria-label'], '下载整个工作区（ZIP）')
  assert.equal(download.props['aria-busy'], 'false')
  // Nothing is checked: no clear-selection tool and no batch copy.
  assert.equal(findByProp(tree, 'data-workspace-download', 'clear-selection').length, 0)
})

test('the tree header switches to the selected batch', () => {
  const { seam, t } = loadPlugin()
  let cleared = 0
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf({
      selected: '/workspace/demo/docs',
      expanded: ['/workspace/demo', '/workspace/demo/docs'],
      checked: ['/workspace/demo/docs', '/workspace/demo/notes.md'],
    }),
    t,
    sessionId: 'session-1',
    onClearChecked: () => {
      cleared += 1
    },
  }))
  // The path label still follows the current directory; the download button follows the batch.
  const path = findByProp(tree, 'data-files-path', true)[0]
  assert.equal(path.props.path, '/workspace/demo/docs')
  const download = findByProp(tree, 'data-workspace-download', 'action')[0]
  assert.equal(download.props.children, '下载选中（2）项（ZIP）')
  assert.equal(download.props['aria-label'], '下载选中（2）项（ZIP）')
  const clear = findByProp(tree, 'data-workspace-download', 'clear-selection')[0]
  assert.equal(clear.props['aria-label'], '清空选择')
  assert.equal(clear.props.title, '清空选择')
  clear.props.onClick()
  assert.equal(cleared, 1)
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

/** Build one plain element the way the fake JSX runtime does. */
function jsxElement(type, props) {
  return { type, props }
}

/** Emulate React's error-boundary contract around one boundary element. */
function renderWithBoundary(element) {
  try {
    return render(element.props.children)
  } catch (error) {
    const nextState = element.type.getDerivedStateFromError(error)
    const instance = new element.type(element.props)
    instance.state = nextState
    instance.componentDidCatch(error)
    return render(instance.render())
  }
}

test('tree rows carry a checkbox independent of the current directory', () => {
  const { seam, t } = loadPlugin()
  const toggled = []
  const navigated = []
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf({
      selected: '/workspace/demo/docs',
      expanded: ['/workspace/demo', '/workspace/demo/docs'],
      checked: ['/workspace/demo/docs'],
    }),
    t,
    sessionId: 'session-1',
    onToggle: (path) => navigated.push(path),
    onToggleChecked: (path) => toggled.push(path),
  }))
  // Only downloadable rows get a checkbox; the unsupported target has none.
  const checks = findAll(tree, 'input').filter((node) => node.props.type === 'checkbox')
  assert.deepEqual(checks.map((node) => node.props['data-files-check']), [
    '/workspace/demo/docs',
    '/workspace/demo/docs/guide.md',
    '/workspace/demo/notes.md',
  ])
  for (const check of checks) {
    assert.equal(typeof check.props['aria-label'], 'string')
    assert.equal(check.props.title, check.props['aria-label'])
    assert.match(check.props['aria-label'], /^选择 /u)
  }
  const byPath = new Map(checks.map((node) => [node.props['data-files-check'], node]))
  assert.equal(byPath.get('/workspace/demo/docs').props.checked, true, 'the checked directory is checked')
  assert.equal(byPath.get('/workspace/demo/notes.md').props.checked, false, 'an unchecked sibling is not')
  byPath.get('/workspace/demo/notes.md').props.onChange()
  assert.deepEqual(toggled, ['/workspace/demo/notes.md'])

  // Clicking the directory row itself still navigates/expands; the checkbox is separate.
  const directoryRow = findAll(tree, 'button').find((node) => node.props['data-files-entry'] === 'directory')
  directoryRow.props.onClick()
  assert.deepEqual(navigated, ['/workspace/demo/docs'])
})

test('the tree controller toggles and clears its batch selection', async () => {
  const { tree } = createTree({ tree: WORKSPACE })
  tree.start()
  await settle()
  assert.deepEqual(tree.snapshot().checked, [])
  tree.toggleChecked('/workspace/demo/notes.md')
  tree.toggleChecked('/workspace/demo/docs')
  assert.deepEqual(tree.snapshot().checked, ['/workspace/demo/docs', '/workspace/demo/notes.md'], 'stable sorted order')
  tree.toggleChecked('/workspace/demo/notes.md')
  assert.deepEqual(tree.snapshot().checked, ['/workspace/demo/docs'])
  // Selection is independent of the current directory and survives a refresh.
  tree.toggle('/workspace/demo/docs')
  tree.refresh()
  await settle()
  assert.equal(tree.snapshot().selected, '/workspace/demo/docs')
  assert.deepEqual(tree.snapshot().checked, ['/workspace/demo/docs'])
  tree.clearChecked()
  assert.deepEqual(tree.snapshot().checked, [])
})

test('malformed listing rows are dropped before any view sees them (P2-4)', async () => {
  const { seam, t } = loadPlugin()
  assert.equal(seam.isListingEntry(null), false)
  assert.equal(seam.isListingEntry(undefined), false)
  assert.equal(seam.isListingEntry('x'), false)
  assert.equal(seam.isListingEntry({ name: 7 }), false)
  assert.equal(seam.isListingEntry({ name: 'a.md', type: 'file' }), true)
  assert.deepEqual(
    seam.sanitizeEntries([null, { name: 'a.md', type: 'file' }, 42, { name: 'b', type: 'directory' }])
      .map((entry) => entry.name),
    ['a.md', 'b'],
  )

  // A pure view handed a malformed row still renders, because ordering filters it.
  const tree = render(seam.FilesTreeView({
    snapshot: snapshotOf({
      levels: {
        '/workspace/demo': {
          kind: 'ready',
          entries: [null, undefined, { name: 'notes.md', type: 'file', size: 1 }, { name: 7, type: 'file' }],
          truncated: false,
        },
      },
    }),
    t,
    sessionId: 'session-1',
  }))
  const rows = findAll(tree, 'button').filter((node) => node.props['data-files-entry'] === 'file')
  assert.equal(rows.length, 1, 'only the well-formed row renders')

  const page = render(seam.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'ready', entries: [null, { name: 7, type: 'file' }], truncated: false },
    t,
    sessionId: 'session-1',
    onNavigate: () => {},
    onReload: () => {},
  }))
  assert.equal(page.props['data-state'], 'ready')
  assert.equal(findByProp(page, 'data-workspace-download', 'empty').length, 1, 'nothing valid left: empty state')
})

test('the render boundary turns a throwing view into a readable block (P2-4)', () => {
  const { seam, t } = loadPlugin()
  // The boundary class implements React's contract.
  assert.deepEqual(seam.RenderBoundary.getDerivedStateFromError(new Error('boom')), { failed: true })
  const instance = new seam.RenderBoundary({ children: 'child', fallback: 'fallback' })
  assert.equal(instance.render(), 'child')
  instance.state = { failed: true }
  assert.equal(instance.render(), 'fallback')

  // A view that throws while rendering is caught and replaced by the readable block.
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    const boundary = {
      type: seam.RenderBoundary,
      props: {
        fallback: (retry) => jsxElement(seam.RenderErrorBlock, { t, onRetry: retry }),
        children: jsxElement(() => {
          throw new Error('boom')
        }, {}),
      },
    }
    const fallback = renderWithBoundary(boundary)
    assert.equal(fallback.props['data-workspace-download'], 'render-error')
    const alert = findByProp(fallback, 'role', 'alert')[0]
    assert.equal(alert.props['data-workspace-download'], 'render-error')
    assert.equal(
      findByProp(fallback, 'className', 'dshwd-statusLine dshwd-error')[0].props.children,
      '界面渲染失败，请重试；若仍失败，请刷新页面或切换标签页。',
    )
    const retry = findAll(fallback, 'Button')[0]
    assert.equal(retry.type, 'Button')
    assert.equal(retry.props.children, '重试')
    assert.equal(typeof retry.props.onClick, 'function')
    assert.equal(warnings.some((line) => line.includes('render failed: boom')), true)
  } finally {
    console.warn = originalWarn
  }
})

test('the render boundary retries by clearing the failed state (P2-11)', () => {
  const { seam, t } = loadPlugin()
  const instance = new seam.RenderBoundary({
    fallback: (retry) => jsxElement(seam.RenderErrorBlock, { t, onRetry: retry }),
    children: 'child',
  })
  assert.equal(instance.render(), 'child')
  instance.state = { failed: true }
  const fallback = render(instance.render())
  assert.equal(fallback.props['data-workspace-download'], 'render-error')
  const retry = findAll(fallback, 'Button')[0]
  assert.equal(retry.props.children, '重试')
  retry.props.onClick()
  assert.equal(instance.state.failed, false, 'retry clears the failed state')
  assert.equal(instance.render(), 'child', 'the children render again after retry')
})

test('both slot bodies are wrapped in the render boundary (P2-4)', () => {
  const { seam, t } = loadPlugin()
  const props = {
    t,
    sessionId: 'session-1',
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    useTabInfo: () => ({ tab: { id: 'tab-1', signal: new AbortController().signal, title: '文件', actions: {} } }),
    listWorkspace: async () => ({ ok: true, value: { entries: [], truncated: false } }),
    watchWorkspace: () => {},
    renderSlot: () => null,
  }
  const treeBoundary = seam.FilesTreeBodyGuarded(props)
  assert.equal(treeBoundary.type, seam.RenderBoundary)
  const treeFallback = treeBoundary.props.fallback(() => {})
  assert.equal(treeFallback.type, seam.RenderErrorBlock)
  const pageBoundary = seam.DownloadPaneGuarded({ ...props, useTabInfo: () => ({ tab: { signal: new AbortController().signal } }) })
  assert.equal(pageBoundary.type, seam.RenderBoundary)
  const pageFallback = pageBoundary.props.fallback(() => {})
  assert.equal(pageFallback.type, seam.RenderErrorBlock)

  // A throwing child is caught by the wrapper's boundary instead of escaping to the root.
  const throwingProps = {
    ...props,
    useSessions: () => {
      throw new Error('session selector exploded')
    },
  }
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    const fallback = renderWithBoundary(seam.FilesTreeBodyGuarded(throwingProps))
    assert.equal(fallback.props['data-workspace-download'], 'render-error')
    assert.equal(warnings.some((line) => line.includes('session selector exploded')), true)
  } finally {
    console.warn = originalWarn
  }
})


test('a hidden tab keeps no watch streams and resumes when visible again (P2-12)', async () => {
  const watch = createWatchFace()
  const { tree, list } = createTree({ tree: WORKSPACE, watch })
  tree.start()
  await settle()
  tree.toggle('/workspace/demo/docs')
  await settle()
  assert.equal(watch.opened.length, 2, 'visible tree watches its open directories')
  assert.equal(list.calls.length, 2)

  // Hidden: every stream is aborted, and nothing loads while hidden.
  tree.setVisible(false)
  for (const stream of watch.opened) {
    assert.equal(stream.signal.aborted, true, `${stream.path} watch aborted while hidden`)
  }
  const beforeHidden = list.calls.length
  tree.toggle('/workspace/demo/docs')
  tree.toggle('/workspace/demo/docs')
  await settle()
  assert.equal(watch.opened.length, 2, 'expanding while hidden opens no stream')
  assert.equal(tree.snapshot().visible, false)

  // Visible again: watchers resume and the tree catches up once.
  tree.setVisible(true)
  await settle()
  assert.equal(watch.opened.length, 4, 'every open directory is watched again')
  assert.equal(watch.opened.at(-1).signal.aborted, false)
  assert.ok(list.calls.length > beforeHidden, 'becoming visible reloads the open levels')
})

test('a hidden tab with automatic refresh off starts no stream on becoming visible (P2-12)', async () => {
  const watch = createWatchFace()
  const { tree } = createTree({ tree: WORKSPACE, watch })
  tree.start()
  await settle()
  tree.setAutoRefresh(false)
  tree.setVisible(false)
  assert.equal(watch.opened.length, 1, 'only the initial visible stream ever opened')
  tree.setVisible(true)
  await settle()
  assert.equal(watch.opened.length, 1, 'still off: visibility alone does not resume streams')

  tree.setAutoRefresh(true)
  await settle()
  assert.equal(watch.opened.length, 2, 'both conditions now hold: observation resumes')
})

test('a tree that starts hidden opens no watch stream until it becomes visible', async () => {
  const { seam } = loadPlugin()
  const watch = createWatchFace()
  const list = createListFace(WORKSPACE)
  const tree = new seam.DirectoryTree({
    sessionId: 'session-1',
    root: '/workspace/demo',
    visible: false,
    list,
    watch,
  })
  tree.start()
  await settle()
  assert.equal(watch.opened.length, 0)
  assert.equal(tree.snapshot().visible, false)
  tree.setVisible(true)
  await settle()
  assert.equal(watch.opened.length, 1, 'becoming visible opens the root watch')
})

test('tabVisible treats an absent flag as visible', () => {
  const { seam } = loadPlugin()
  assert.equal(seam.tabVisible(undefined), true)
  assert.equal(seam.tabVisible(null), true)
  assert.equal(seam.tabVisible({ id: 'tab-1' }), true)
  assert.equal(seam.tabVisible({ id: 'tab-1', visible: true }), true)
  assert.equal(seam.tabVisible({ id: 'tab-1', visible: false }), false)
})
