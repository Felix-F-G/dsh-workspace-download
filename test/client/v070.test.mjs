/**
 * v0.7.0 client contract tests: recent-download menu (Menu primitive, relative
 * time, per-session isolation), listing cache TTL/capacity, stale refresh
 * fallback and the deliverables `pending` state.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  createBrowserContext,
  createFetch,
  createTranslator,
  findAll,
  findByProp,
  headResponse,
  installFakeDocument,
  loadBundle,
  render,
} from './harness.mjs'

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

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test('listing cache: entries expire after the TTL', async () => {
  const { listDetailed, peekListing, LISTING_CACHE_TTL_MS } = seam()
  const previousFetch = globalThis.fetch
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ entries: [{ name: 'a.md', type: 'file', size: 3, mtimeMs: 100 }], truncated: false }),
  })
  const result = await listDetailed('session-ttl', '/ws/ttl', undefined)
  assert.equal(result.ok, true)
  const now = Date.now()
  assert.ok(peekListing('session-ttl', '/ws/ttl', now) !== undefined, 'fresh cache hit')
  assert.ok(peekListing('session-ttl', '/ws/ttl', now + LISTING_CACHE_TTL_MS - 1) !== undefined, 'still fresh just inside the TTL')
  assert.equal(peekListing('session-ttl', '/ws/ttl', now + LISTING_CACHE_TTL_MS + 1), undefined, 'expired after the TTL')
  // The expired entry was dropped: even a fresh "now" does not see it again.
  assert.equal(peekListing('session-ttl', '/ws/ttl', now), undefined, 'expired entries are dropped, not resurrected')
})

test('listing cache: the cache is bounded and evicts the oldest entry', async () => {
  const { listDetailed, peekListing, LISTING_CACHE_MAX } = seam()
  const previousFetch = globalThis.fetch
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  globalThis.fetch = async (url) => {
    const path = new URL(url, 'http://x/').searchParams.get('path')
    return { ok: true, status: 200, json: async () => ({ entries: [{ name: `${path}.md`, type: 'file', size: 1 }], truncated: false }) }
  }
  for (let index = 0; index <= LISTING_CACHE_MAX; index += 1) {
    const result = await listDetailed('session-cap', `/ws/cap/${index}`, undefined)
    assert.equal(result.ok, true)
  }
  // One beyond the cap evicted the first key; the newest is present.
  assert.equal(peekListing('session-cap', '/ws/cap/0', Date.now()), undefined, 'oldest entry evicted')
  assert.ok(peekListing('session-cap', `/ws/cap/${LISTING_CACHE_MAX}`, Date.now()) !== undefined, 'newest entry kept')
})

test('the page keeps cached entries on a failed refresh with a stale note', () => {
  const { DownloadPaneView } = seam()
  const t = (key) => `copy:${key}`
  const page = render(DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: {
      status: 'ready',
      stale: true,
      entries: [{ name: 'notes.md', type: 'file', size: 2048 }],
      truncated: false,
    },
    t,
    sessionId: 'session-1',
    onNavigate: () => {},
    onReload: () => {},
  }))
  const stale = findByProp(page, 'data-workspace-download', 'stale')
  assert.equal(stale.length, 1)
  assert.ok(JSON.stringify(stale[0]).includes('copy:pane.stale'), 'the stale note carries its copy')
  assert.ok(findAll(stale[0], 'Button').length === 1, 'the stale note offers a retry button')
  // The cached row is still rendered, not replaced by an error state.
  assert.ok(JSON.stringify(page).includes('notes.md'))
  assert.equal(findByProp(page, 'data-workspace-download', 'failed').length, 0)
})

test('the tree keeps a ready level on a failed refresh and marks it stale', async () => {
  const { DirectoryTree } = seam()
  const calls = []
  const tree = new DirectoryTree({
    sessionId: 'session-stale-tree',
    root: '/workspace/demo',
    list: async (sessionId, path) => {
      calls.push(path)
      if (calls.length === 1) return { ok: true, value: { entries: [{ name: 'notes.md', type: 'file', size: 1 }], truncated: false } }
      return { ok: false, error: { code: 'workspace-file/io-error', message: 'boom' } }
    },
    watch: async function* empty() {},
  })
  tree.start()
  await settle()
  await settle()
  const first = tree.snapshot().levels['/workspace/demo']
  assert.equal(first.kind, 'ready')
  assert.equal(first.stale, undefined)
  tree.load('/workspace/demo')
  await settle()
  await settle()
  const second = tree.snapshot().levels['/workspace/demo']
  assert.equal(second.kind, 'ready', 'a failed refresh must not blank a ready level')
  assert.equal(second.stale, true)
  assert.equal(second.entries.length, 1, 'the cached entries stay visible')
  tree.dispose()
})

test('the tree view shows a stale note above the cached rows', () => {
  const { FilesTreeView } = seam()
  const t = (key) => `copy:${key}`
  const snapshot = {
    root: '/workspace/demo',
    levels: {
      '/workspace/demo': {
        kind: 'ready',
        stale: true,
        entries: [{ name: 'notes.md', type: 'file', size: 1 }],
        truncated: false,
      },
    },
    expanded: ['/workspace/demo'],
    selected: undefined,
    checked: [],
    autoRefresh: true,
    scrollTop: 0,
  }
  const tree = render(FilesTreeView({
    snapshot,
    t,
    sessionId: 'session-1',
    onToggle: () => {},
    onOpen: () => {},
    onRefresh: () => {},
    onAutoRefresh: () => {},
    onScrolled: () => {},
  }))
  const stale = findByProp(tree, 'data-files-row', 'stale')
  assert.equal(stale.length, 1)
  assert.ok(JSON.stringify(stale[0]).includes('copy:pane.stale'), 'the stale row carries its copy')
  assert.ok(findAll(stale[0], 'Button').length === 1, 'the stale row offers a retry button')
  assert.ok(JSON.stringify(tree).includes('notes.md'), 'the cached row stays visible')
})

test('deliverables: the owner pending prop shows the busy state on the download button', () => {
  const { DeliverableAction } = seam()
  const t = (key) => `copy:${key}`
  const props = {
    actionUrl: 'api/present.open?sessionId=s&seq=2&index=1',
    source: 'presented',
    sessionId: 's',
    t,
  }
  const busy = render(DeliverableAction({ ...props, pending: true }))
  const busyButton = findAll(busy, 'Button')[0]
  assert.equal(busyButton.props['aria-busy'], 'true')
  assert.equal(busyButton.props.disabled, true)
  const idle = render(DeliverableAction({ ...props, pending: false }))
  const idleButton = findAll(idle, 'Button')[0]
  assert.equal(idleButton.props['aria-busy'], 'false')
  assert.equal(idleButton.props.disabled, false)
})

// --- v0.8.0: independent-review fixes ------------------------------------------

test('the tree exclude panel renders the compression toggle (P1 regression)', () => {
  const { FilesTreeView } = seam()
  const t = (key) => `copy:${key}`
  const snapshot = {
    root: '/workspace/demo',
    levels: { '/workspace/demo': { kind: 'ready', entries: [{ name: 'notes.md', type: 'file', size: 1 }], truncated: false } },
    expanded: ['/workspace/demo'],
    selected: undefined,
    checked: [],
    autoRefresh: true,
    scrollTop: 0,
  }
  const toggles = []
  const tree = render(FilesTreeView({
    snapshot,
    t,
    sessionId: 'session-1',
    excludeOpen: true,
    optionsOpen: true,
    exclude: { items: [{ name: 'node_modules', enabled: true }, { name: '.git', enabled: true }], enabled: ['node_modules', '.git'] },
    compression: 'store',
    onToggleCompression: () => toggles.push('toggled'),
    onToggle: () => {},
    onOpen: () => {},
    onRefresh: () => {},
    onAutoRefresh: () => {},
    onScrolled: () => {},
  }))
  // v0.9.0: the exclude panel is exclusions only; the compression toggle lives in
  // the separate options panel — both render without throwing.
  assert.equal(findByProp(tree, 'data-workspace-download', 'exclude-panel').length, 1)
  assert.equal(findByProp(tree, 'data-workspace-download', 'options-panel').length, 1)
  assert.equal(findAll(tree, 'input').filter((node) => node.props['data-exclude-toggle'] !== undefined).length, 2, 'the exclude panel lists the provided exclusions')
  const boxes = findByProp(tree, 'data-compression', 'store')
  assert.equal(boxes.length, 1, 'the tree options panel shows the compression toggle')
  assert.equal(boxes[0].props.checked, true)
  boxes[0].props.onChange()
  assert.deepEqual(toggles, ['toggled'])
  assert.equal(findByProp(tree, 'data-files-row', 'failed').length, 0)
})

test('a retry honours the recorded compression over the current preference', async () => {
  const fakeDocument = installFakeDocument()
  restores.push(() => fakeDocument.restore())
  installStorage()
  const fetchImpl = createFetch(() => headResponse(200, { 'content-disposition': 'attachment; filename="a.txt"' }))
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const { useDownloadAction, setCompressionPreference } = seam()
  const t = (key) => key
  // Current preference store; the record says deflate → the retry sends deflate (no param).
  setCompressionPreference('store')
  const action = useDownloadAction({ sessionId: 's-comp', t })
  await action.run({ paths: ['/ws/a.txt'], kind: 'file', compression: 'deflate' })
  const url = new URL(fetchImpl.calls[0].url, 'http://x/')
  assert.equal(url.searchParams.get('compression'), null, 'a recorded deflate must not become store')
  // Record says store; current preference deflate → the retry keeps store.
  setCompressionPreference('deflate')
  await action.run({ paths: ['/ws/a.txt'], kind: 'file', compression: 'store' })
  const second = new URL(fetchImpl.calls[1].url, 'http://x/')
  assert.equal(second.searchParams.get('compression'), 'store', 'a recorded store must be kept')
  setCompressionPreference('deflate')
})

test('recent reload keeps each session capped at ten (P2 regression)', () => {
  const s1 = Array.from({ length: 10 }, (_, index) => ({ sessionId: 's1', paths: [`/ws/a${index}.txt`], kind: 'file', compression: 'deflate', names: [`a${index}.txt`], at: 1000 + index, ok: true }))
  const s2 = Array.from({ length: 3 }, (_, index) => ({ sessionId: 's2', paths: [`/ws/b${index}.txt`], kind: 'file', compression: 'deflate', names: [`b${index}.txt`], at: 2000 + index, ok: true }))
  installStorage({ 'dsh-workspace-download.recent': JSON.stringify([...s1, ...s2]) })
  const { recentDownloadsFor, recentDownloadsSnapshot } = seam()
  assert.equal(recentDownloadsFor('s1').length, 10, 'session s1 keeps ten')
  assert.equal(recentDownloadsFor('s2').length, 3, 'session s2 keeps its three records after reload')
  assert.equal(recentDownloadsSnapshot().length, 13, 'the stored list keeps both sessions')
})

test('recent reload sanitizes malformed entries and names', () => {
  installStorage({
    'dsh-workspace-download.recent': JSON.stringify([
      { sessionId: 's1', paths: ['/ws/a.txt'], kind: 'file', names: [{}], at: 1000, ok: true },
      { sessionId: 's1', paths: ['/ws/b.txt'], names: ['b.txt'], at: 1001, ok: 'yes' },
      { nope: true },
    ]),
  })
  const { recentDownloadsFor, recentLabel } = seam()
  const records = recentDownloadsFor('s1')
  assert.equal(records.length, 2, 'malformed entries are dropped')
  assert.deepEqual(records[1].names, [], 'non-string names are filtered out')
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  assert.equal(typeof recentLabel(records[1], t), 'string', 'a label is always a string')
  assert.equal(records[0].ok, true, 'a non-false ok stays true')
})

test('recent: failed deliverable labels and folder icons', () => {
  const { recentLabel, recentIcon, render: _unused } = { ...seam(), render: undefined }
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  assert.equal(recentLabel({ kind: 'deliverable', paths: [], names: [], ok: false }, t), 'recent.deliverable')
  const folder = render(recentIcon({ kind: 'zip', paths: ['/ws/docs'], names: ['docs'], directory: true }))
  assert.equal(folder.type, 'IconFolderCloseRegular', 'a single-directory record draws the folder icon')
})

test('parseDeliverableActionUrl rejects missing or empty coordinates', () => {
  const { parseDeliverableActionUrl } = seam()
  assert.equal(parseDeliverableActionUrl('api/present.open?sessionId=s'), undefined)
  assert.equal(parseDeliverableActionUrl('api/present.open?sessionId=s&seq=&index=1'), undefined)
  assert.equal(parseDeliverableActionUrl('api/present.open?sessionId=s&seq=1&index='), undefined)
  assert.deepEqual(parseDeliverableActionUrl('api/present.open?sessionId=s&seq=0&index=0'), { sessionId: 's', seq: 0, index: 0 })
})

// --- v0.9.0: client settings from the boot marker ------------------------------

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
