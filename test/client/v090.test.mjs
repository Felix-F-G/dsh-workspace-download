/**
 * v0.9.0 client contract tests: the options panel split (compression moved out of the
 * exclude panel), tree sorting / modification time, and the recent-downloads menu in the
 * taken-over tree header.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createBrowserContext, findAll, findByProp, loadBundle, render } from './harness.mjs'

const restores = []
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
})

function seam() {
  return loadBundle().plugin.__test
}

/** A minimal localStorage stand-in; restored after the test. */
function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial))
  const previous = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
  }
  restores.push(() => {
    if (previous === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previous
  })
  return store
}

/** One snapshot for the tree view. */
function snapshotOf(overrides = {}) {
  return {
    root: '/workspace/demo',
    levels: {
      '/workspace/demo': {
        kind: 'ready',
        entries: [
          { name: 'docs', type: 'directory' },
          { name: 'notes.md', type: 'file', size: 2048, mtimeMs: 1700000000000 },
          { name: 'small.md', type: 'file', size: 1, mtimeMs: 1700000001000 },
        ],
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

/** Render the tree view with the common gestures stubbed. */
function renderTree(props = {}) {
  const { FilesTreeView } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  return render(FilesTreeView({
    snapshot: props.snapshot ?? snapshotOf(),
    t,
    sessionId: 'session-1',
    onToggle: () => {},
    onOpen: () => {},
    onRefresh: () => {},
    onAutoRefresh: () => {},
    onScrolled: () => {},
    ...props,
  }))
}

/** The visible row paths in DOM order. */
function rowPaths(tree) {
  const rows = findByProp(tree, 'data-files-entry', 'file')
    .concat(findByProp(tree, 'data-files-entry', 'directory'))
  // findByProp returns document order across both calls only by chance; walk the tree.
  const ordered = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node !== 'object') return
    if (node.type === 'button' && node.props['data-files-entry'] !== undefined) ordered.push(node.props['data-files-path'])
    walk(node.props !== undefined ? node.props.children : undefined)
  }
  walk(tree)
  return ordered
}

test('the tree sorts by name / size / mtime with directories first', () => {
  const byName = rowPaths(renderTree({ sortKey: 'name', sortDir: 'asc' }))
  assert.deepEqual(byName, ['/workspace/demo/docs', '/workspace/demo/notes.md', '/workspace/demo/small.md'])
  const bySize = rowPaths(renderTree({ sortKey: 'size', sortDir: 'desc' }))
  assert.deepEqual(bySize, ['/workspace/demo/docs', '/workspace/demo/notes.md', '/workspace/demo/small.md'])
  const bySizeAsc = rowPaths(renderTree({ sortKey: 'size', sortDir: 'asc' }))
  assert.deepEqual(bySizeAsc, ['/workspace/demo/docs', '/workspace/demo/small.md', '/workspace/demo/notes.md'])
  const byMtime = rowPaths(renderTree({ sortKey: 'mtime', sortDir: 'desc' }))
  assert.deepEqual(byMtime, ['/workspace/demo/docs', '/workspace/demo/small.md', '/workspace/demo/notes.md'])
})

test('the tree rows show the modification time', () => {
  const tree = renderTree()
  const mtimes = findByProp(tree, 'data-files-mtime', 'true')
  assert.equal(mtimes.length, 2, 'one mtime per file row')
  assert.match(mtimes[0].props.children, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u)
})

test('the tree carries the sort control next to its filter', () => {
  const tree = renderTree({ sortKey: 'size', sortDir: 'desc' })
  const select = findByProp(tree, 'data-workspace-download', 'sort-select')[0]
  assert.equal(select.props.value, 'size')
  assert.equal(findByProp(tree, 'data-files-tools', 'true').length, 1, 'filter + sort share one tools row')
})

test('the tree header carries the recent-downloads menu', () => {
  const { FilesTreeView } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const retried = []
  const cleared = []
  const tree = render(FilesTreeView({
    snapshot: snapshotOf(),
    t,
    sessionId: 'session-1',
    recentOpen: true,
    recentNow: 1700000000000 + 5 * 60000,
    recent: [
      { sessionId: 'session-1', paths: ['/workspace/demo/notes.md'], kind: 'file', compression: 'deflate', names: ['notes.md'], at: 1700000000000, ok: true },
    ],
    onOpenRecent: () => {},
    onCloseRecent: () => {},
    onClearRecent: () => cleared.push('clear'),
    onRetryRecent: (record) => retried.push(record),
    onToggle: () => {},
    onOpen: () => {},
    onRefresh: () => {},
    onAutoRefresh: () => {},
    onScrolled: () => {},
  }))
  const menu = findByProp(tree, 'data-workspace-download', 'recent-list')
  assert.equal(menu.length, 1, 'the tree renders the recent rows')
  const retry = findByProp(tree, 'data-workspace-download', 'recent-retry')
  assert.equal(retry.length, 1)
  retry[0].props.onClick()
  assert.equal(retried.length, 1)
  assert.equal(retried[0].names[0], 'notes.md')
  assert.ok(JSON.stringify(tree).includes('recent.clear'), 'the footer clear label is present')
})

test('the page options panel is separate from the exclude panel', () => {
  const { DownloadPaneView } = seam()
  const t = (key) => `copy:${key}`
  const page = render(DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'ready', entries: [], truncated: false },
    t,
    sessionId: 'session-1',
    excludeOpen: true,
    optionsOpen: true,
    compression: 'store',
    exclude: { items: [{ name: 'node_modules', enabled: true }], enabled: ['node_modules'] },
    onNavigate: () => {},
    onReload: () => {},
  }))
  assert.equal(findByProp(page, 'data-workspace-download', 'exclude-panel').length, 1)
  assert.equal(findByProp(page, 'data-workspace-download', 'options-panel').length, 1)
  assert.equal(findByProp(page, 'data-compression', 'store').length, 1, 'compression toggle lives in the options panel only')
  assert.equal(findByProp(page, 'data-workspace-download', 'options-toggle').length, 1, 'the header offers the options toggle')
})

// --- v0.9.0 independent-review fixes -------------------------------------------

test('clientSettingsFrom falls back to the row config when no marker is present', () => {
  const { clientSettingsFrom } = seam()
  assert.deepEqual(
    clientSettingsFrom({ precheckEntries: 100, precheckBytes: 2048, compression: 'store' }),
    { precheckEntries: 100, precheckBytes: 2048, compression: 'store' },
  )
  // The marker wins over the config fallback.
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', compression: 'deflate', precheckEntries: 7 }
  try {
    assert.deepEqual(
      clientSettingsFrom({ precheckEntries: 100, precheckBytes: 2048, compression: 'store' }),
      { precheckEntries: 7, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' },
    )
  } finally {
    delete globalThis.__DSH_WORKSPACE_DOWNLOAD__
  }
})

test('a user compression toggle survives an apply re-entry (P2 regression)', () => {
  const store = new Map()
  const previousLocal = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
  }
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', compression: 'store' }
  try {
    const { plugin } = loadBundle()
    const browser = createBrowserContext({})
    plugin.apply(browser.ctx, {})
    assert.equal(plugin.__test.compressionSnapshot(), 'store', 'first apply uses the configured default')
    assert.equal(plugin.__test.clientSettingsSnapshot().compression, 'store', 'the settings snapshot reflects the marker')
    plugin.__test.setCompressionPreference('deflate')
    assert.equal(plugin.__test.compressionSnapshot(), 'deflate', 'the user toggled to deflate')
    plugin.apply(browser.ctx, {})
    assert.equal(plugin.__test.compressionSnapshot(), 'deflate', 'a second apply must not override the user preference')
  } finally {
    delete globalThis.__DSH_WORKSPACE_DOWNLOAD__
    if (previousLocal === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousLocal
  }
})

test('the tree header has an options toggle and its options panel is reachable', () => {
  const tree = renderTree({})
  assert.equal(findByProp(tree, 'data-workspace-download', 'options-toggle').length, 1, 'the tree header offers the options toggle')
  assert.equal(findByProp(tree, 'data-workspace-download', 'options-panel').length, 0, 'closed by default')
  const open = renderTree({ optionsOpen: true, compression: 'store' })
  assert.equal(findByProp(open, 'data-workspace-download', 'options-panel').length, 1)
  assert.equal(findByProp(open, 'data-compression', 'store').length, 1)
})

test('the download page recent menu sits inside the page header', () => {
  const { DownloadPaneView } = seam()
  const t = (key) => `copy:${key}`
  const page = render(DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: { status: 'ready', entries: [], truncated: false },
    t,
    sessionId: 'session-1',
    recent: [],
    recentOpen: true,
    onNavigate: () => {},
    onReload: () => {},
  }))
  const header = findByProp(page, 'data-workspace-download', 'header')[0]
  const inHeader = JSON.stringify(header).includes('recent-toggle') || JSON.stringify(header).includes('recent-empty')
  assert.ok(inHeader, 'the recent menu anchor lives in the page header')
})

// --- client settings from the boot marker (moved from v070) -------------------------

test('precheck thresholds come from the boot marker (v0.9.0)', () => {
  const { clientSettingsFrom } = seam()
  // Defaults without a marker.
  assert.deepEqual(clientSettingsFrom(undefined), { precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' })
  // The host marker carries the settings; invalid fields fall back to the defaults.
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', precheckEntries: 100, precheckBytes: 2048, compression: 'store' }
  restores.push(() => { delete globalThis.__DSH_WORKSPACE_DOWNLOAD__ })
  assert.deepEqual(clientSettingsFrom(undefined), { precheckEntries: 100, precheckBytes: 2048, compression: 'store' })
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', precheckEntries: 0, precheckBytes: -5, compression: 'gzip' }
  assert.deepEqual(clientSettingsFrom(undefined), { precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' })
  // needsPrecheckConfirmation uses the live settings (via apply) — the bundle module
  // state is per loadBundle call, so apply and the assertion come from the SAME module.
  const loaded = loadBundle()
  const browser = createBrowserContext({})
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', precheckEntries: 10, precheckBytes: 100 }
  loaded.plugin.apply(browser.ctx, {})
  const check = loaded.plugin.__test.needsPrecheckConfirmation
  assert.equal(check({ entries: 11, totalBytes: 1 }), true, '11 entries is over the configured 10')
  assert.equal(check({ entries: 10, totalBytes: 100 }), false, 'at the threshold does not confirm')
  assert.equal(check({ entries: 5, totalBytes: 101 }), true, 'over the configured byte threshold')
})

test('the configured compression default applies when no preference is stored', () => {
  // No stored preference: the boot marker's default wins.
  installStorage()
  const { plugin } = loadBundle()
  const browser = createBrowserContext({})
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', compression: 'store' }
  restores.push(() => { delete globalThis.__DSH_WORKSPACE_DOWNLOAD__ })
  plugin.apply(browser.ctx, {})
  assert.equal(plugin.__test.compressionSnapshot(), 'store', 'marker default store')
  // A stored preference overrides the configured default (install before loading: the
  // module reads localStorage when it is evaluated).
  installStorage({ 'dsh-workspace-download.compression': 'deflate' })
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: 'safe', compression: 'store' }
  const { plugin: plugin2 } = loadBundle()
  const browser2 = createBrowserContext({})
  plugin2.apply(browser2.ctx, {})
  assert.equal(plugin2.__test.compressionSnapshot(), 'deflate', 'stored preference wins over the marker default')
})

test('the taken-over tree body wires options, sort and the recent menu', () => {
  const { FilesTreeBody } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const out = render(FilesTreeBody({
    sessionId: 'session-1',
    t,
    useTabInfo: () => ({ tab: { id: 'tab-1', signal: new AbortController().signal, title: '文件' } }),
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    listWorkspace: async () => ({ ok: true, value: { entries: [], truncated: false } }),
    watchWorkspace: async function* () {},
  }))
  assert.equal(out.props['data-files-state'], 'tree')
  assert.equal(findByProp(out, 'data-workspace-download', 'options-toggle').length, 1, 'the tree body wires the options toggle')
  assert.equal(findByProp(out, 'data-workspace-download', 'sort-select').length, 1, 'the tree body wires the sort control')
  const menus = findAll(out, 'Menu')
  assert.ok(menus.length >= 1, 'the tree body renders the recent Menu')
  const anchor = render(menus[0].props.anchor)
  assert.equal(findByProp(anchor, 'data-workspace-download', 'recent-toggle').length, 1, 'the recent menu anchor is the clock button')
})
