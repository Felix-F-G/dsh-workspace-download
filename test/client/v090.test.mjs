/**
 * v0.9.0 client contract tests: the options panel split (compression moved out of the
 * exclude panel), tree sorting / modification time, and the recent-downloads menu in the
 * taken-over tree header.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findByProp, loadBundle, render } from './harness.mjs'

function seam() {
  return loadBundle().plugin.__test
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
