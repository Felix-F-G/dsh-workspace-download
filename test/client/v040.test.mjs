/**
 * v0.4.0 client contract tests: the filter row, the exclusion rules and the
 * large-archive confirmation (SPEC 2.9 / 2.10).
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  createFetch,
  createTranslator,
  findAll,
  findByProp,
  headResponse,
  loadBundle,
  render,
} from './harness.mjs'

const restores = []
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
})

function seam() {
  const { plugin } = loadBundle()
  return plugin.__test
}

test('filter: case-insensitive substring over the entry name', () => {
  const { normalizeFilter, matchesFilter, filterEntries } = seam()
  assert.equal(normalizeFilter('  DocS '), 'DocS')
  assert.equal(normalizeFilter(undefined), '')
  assert.equal(matchesFilter('README.md', 'read'), true)
  assert.equal(matchesFilter('README.md', 'zip'), false)
  assert.equal(matchesFilter('README.md', ''), true)
  const entries = [{ name: 'docs' }, { name: 'README.md' }, { name: 'package.json' }]
  assert.deepEqual(filterEntries(entries, 'read').map((entry) => entry.name), ['README.md'])
  assert.deepEqual(filterEntries(entries, ''), entries)
  assert.deepEqual(filterEntries(entries, 'nope'), [])
})

test('exclude: defaults are the three common noise directories', () => {
  const { defaultExcludeConfig, DEFAULT_EXCLUDE_SEGMENTS } = seam()
  assert.deepEqual([...DEFAULT_EXCLUDE_SEGMENTS], ['node_modules', '.git', '__pycache__'])
  const config = defaultExcludeConfig()
  assert.deepEqual(config.excluded, ['node_modules', '.git', '__pycache__'])
  assert.deepEqual(config.custom, [])
})

test('exclude: only single segment names are accepted', () => {
  const { isExcludeSegment, normalizeExcludeList } = seam()
  assert.equal(isExcludeSegment('node_modules'), true)
  assert.equal(isExcludeSegment('.git'), true)
  for (const bad of ['', 'a/b', 'a\\b', '.', '..', 'a\u0000b', 42, null]) {
    assert.equal(isExcludeSegment(bad), false, `rejects ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(normalizeExcludeList(['.git', '.git', 'bad/name', 'node_modules']), ['.git', 'node_modules'])
  assert.deepEqual(normalizeExcludeList(undefined), [])
})

test('exclude: config normalisation keeps custom names out of the defaults', () => {
  const { normalizeExcludeConfig, defaultExcludeConfig } = seam()
  assert.deepEqual(normalizeExcludeConfig(undefined), defaultExcludeConfig())
  assert.deepEqual(normalizeExcludeConfig({ excluded: ['node_modules'], custom: ['dist', 'node_modules', 'bad/x'] }), {
    excluded: ['node_modules'],
    custom: ['dist'],
  })
})

test('exclude: the URL carries repeated exclude segments after the paths', () => {
  const { downloadUrl } = seam()
  const url = downloadUrl({
    sessionId: 'session-1',
    paths: ['/workspace/a', '/workspace/b'],
    kind: 'zip',
    exclude: ['node_modules', '.git'],
  })
  const parsed = new URL(`http://x/${url}`)
  assert.deepEqual(parsed.searchParams.getAll('path'), ['/workspace/a', '/workspace/b'])
  assert.deepEqual(parsed.searchParams.getAll('exclude'), ['node_modules', '.git'])
  assert.equal(parsed.searchParams.get('kind'), 'zip')
})

test('precheck: confirmation is requested above the entry or byte thresholds only', () => {
  const { needsPrecheckConfirmation, PRECHECK_ENTRY_THRESHOLD, PRECHECK_BYTES_THRESHOLD } = seam()
  assert.equal(needsPrecheckConfirmation({ entries: PRECHECK_ENTRY_THRESHOLD, totalBytes: 0 }), false)
  assert.equal(needsPrecheckConfirmation({ entries: PRECHECK_ENTRY_THRESHOLD + 1, totalBytes: 0 }), true)
  assert.equal(needsPrecheckConfirmation({ entries: 0, totalBytes: PRECHECK_BYTES_THRESHOLD }), false)
  assert.equal(needsPrecheckConfirmation({ entries: 0, totalBytes: PRECHECK_BYTES_THRESHOLD + 1 }), true)
  // No statistics headers (older host): download directly.
  assert.equal(needsPrecheckConfirmation({ entries: undefined, totalBytes: undefined }), false)
  assert.equal(needsPrecheckConfirmation(undefined), false)
})

test('preflight reads the statistics headers and passes exclude to the request', async () => {
  const { requestDownload } = seam()
  const fetchImpl = createFetch(() => headResponse(200, {
    'x-workspace-download-entries': '12',
    'x-workspace-download-total-bytes': '2048',
    'x-workspace-download-excluded': '3',
    'content-disposition': 'attachment; filename="selection.zip"',
  }))
  const result = await requestDownload({
    sessionId: 'session-1',
    paths: ['/workspace/a', '/workspace/b'],
    kind: 'zip',
    exclude: ['node_modules'],
    fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.equal(result.entries, 12)
  assert.equal(result.totalBytes, 2048)
  assert.equal(result.excluded, 3)
  assert.equal(fetchImpl.calls.length, 1)
  const url = new URL(fetchImpl.calls[0].url, 'http://x/')
  assert.deepEqual(url.searchParams.getAll('exclude'), ['node_modules'])
  assert.deepEqual(url.searchParams.getAll('path'), ['/workspace/a', '/workspace/b'])
  assert.equal(fetchImpl.calls[0].init.method, 'HEAD')
})

test('filter row renders the query and clears on Escape', () => {
  const { FilterRow } = seam()
  const t = (key) => key
  const changes = []
  const tree = render(FilterRow({
    t,
    kind: 'pane',
    value: 'read',
    onChange: (value) => changes.push(value),
  }))
  const input = findByProp(tree, 'data-workspace-download', 'filter-input')[0]
  assert.equal(input.props.value, 'read')
  input.props.onKeyDown({ key: 'Escape' })
  assert.deepEqual(changes, [''])
  assert.ok(findByProp(tree, 'data-workspace-download', 'filter-clear').length === 1)
})

test('exclude panel renders the defaults and custom entries with toggles', () => {
  const { ExcludePanel } = seam()
  const t = (key) => key
  const tree = ExcludePanel({
    t,
    exclude: {
      items: [
        { name: 'node_modules', enabled: true },
        { name: '.git', enabled: true },
        { name: '__pycache__', enabled: false },
        { name: 'dist', enabled: false },
      ],
    },
    draft: '',
    onToggle: () => {},
    onRemove: () => {},
    onDraftChange: () => {},
    onAdd: () => {},
  })
  const boxes = []
  const visit = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) visit(child); return }
    if (node.type === 'input' && node.props?.type === 'checkbox') boxes.push(node)
    visit(node.props?.children)
    visit(node.props?.footer)
  }
  visit(tree)
  const excludeBoxes = boxes.filter((node) => node.props['data-exclude-toggle'] !== undefined)
  const compressionBoxes = boxes.filter((node) => node.props['data-compression'] === 'store')
  assert.equal(excludeBoxes.length, 4)
  assert.equal(excludeBoxes.filter((node) => node.props.checked).length, 2)
  // v0.9.0: the compression toggle moved to its own options panel.
  assert.equal(compressionBoxes.length, 0)
})

test('the options panel carries the compression toggle (v0.9.0)', () => {
  const { OptionsPanel } = seam()
  const t = (key) => key
  const changes = []
  const tree = render(OptionsPanel({ t, compression: 'store', onToggleCompression: () => changes.push('toggle') }))
  assert.ok(JSON.stringify(tree).includes('options.title'))
  const boxes = findByProp(tree, 'data-compression', 'store')
  assert.equal(boxes.length, 1)
  assert.equal(boxes[0].props.checked, true)
  boxes[0].props.onChange()
  assert.deepEqual(changes, ['toggle'])
})

test('confirm download renders the message and the two actions', () => {
  const { ConfirmDownload } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const calls = []
  const tree = render(ConfirmDownload({
    t,
    state: { status: 'confirm', entries: 6000, totalBytes: 2048, url: 'api/x', filename: 'selection.zip' },
    onConfirm: () => calls.push('confirm'),
    onCancel: () => calls.push('cancel'),
  }))
  // The Modal wrapper is a primitive; read the message and the footer buttons off the
  // element tree the component returned (the fake renderer does not descend into a
  // primitive's `footer` prop).
  const message = findByProp(tree, 'data-workspace-download', 'precheck-message')[0]
  assert.match(message.props.children, /precheck\.message/)
  const buttons = tree.props.footer.props.children
  const labels = buttons.map((node) => node.props.children)
  assert.ok(labels.includes('precheck.confirm'))
  assert.ok(labels.includes('precheck.cancel'))
  for (const button of buttons) {
    if (button.props.children === 'precheck.confirm') button.props.onClick()
    if (button.props.children === 'precheck.cancel') button.props.onClick()
  }
  assert.deepEqual(calls, ['cancel', 'confirm'])
})

test('confirm download renders nothing outside the confirm state', () => {
  const { ConfirmDownload } = seam()
  assert.equal(ConfirmDownload({ t: (key) => key, state: { status: 'idle' } }), null)
})

test('a single checked file downloads as itself (kind=auto), not as a one-entry ZIP', async () => {
  const { installFakeDocument } = await import('./harness.mjs')
  const fakeDocument = installFakeDocument()
  restores.push(() => fakeDocument.restore())
  const fetchImpl = createFetch(() => headResponse(200))
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const { plugin } = loadBundle()
  const translate = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const base = {
    root: '/workspace/demo',
    levels: { '/workspace/demo': { kind: 'ready', entries: [], truncated: false } },
    expanded: ['/workspace/demo'],
    autoRefresh: true,
    scrollTop: 0,
  }
  const button = findAll(render(plugin.__test.FilesTreeView({
    snapshot: { ...base, selected: undefined, checked: ['/workspace/demo/notes.md'] },
    t: translate,
    sessionId: 'session-1',
  })), 'Button')[0]
  await button.props.onClick()
  assert.equal(fetchImpl.calls.length, 1)
  const query = new URL(fetchImpl.calls[0].url).searchParams
  assert.deepEqual(query.getAll('path'), ['/workspace/demo/notes.md'])
  assert.equal(query.get('kind'), 'auto', 'a single file must not be forced into a ZIP')
  assert.equal(fakeDocument.clicked()[0].download, 'notes.md')
})

test('sort: directories first by name, files by the chosen key and direction', () => {
  const { sortEntries } = seam()
  const entries = [
    { name: 'zeta.md', type: 'file', size: 10, mtimeMs: 300 },
    { name: 'alpha.md', type: 'file', size: 30, mtimeMs: 100 },
    { name: 'beta', type: 'directory' },
    { name: 'mid.md', type: 'file', size: 20, mtimeMs: 200 },
  ]
  const names = (list) => list.map((entry) => entry.name)
  assert.deepEqual(names(sortEntries(entries, 'name', 'asc')), ['beta', 'alpha.md', 'mid.md', 'zeta.md'])
  assert.deepEqual(names(sortEntries(entries, 'name', 'desc')), ['beta', 'zeta.md', 'mid.md', 'alpha.md'])
  assert.deepEqual(names(sortEntries(entries, 'size', 'asc')), ['beta', 'zeta.md', 'mid.md', 'alpha.md'])
  assert.deepEqual(names(sortEntries(entries, 'size', 'desc')), ['beta', 'alpha.md', 'mid.md', 'zeta.md'])
  assert.deepEqual(names(sortEntries(entries, 'mtime', 'asc')), ['beta', 'alpha.md', 'mid.md', 'zeta.md'])
  assert.deepEqual(names(sortEntries(entries, 'mtime', 'desc')), ['beta', 'zeta.md', 'mid.md', 'alpha.md'])
})

test('sort: files without the sort value stay last', () => {
  const { sortEntries } = seam()
  const entries = [
    { name: 'no-size.md', type: 'file' },
    { name: 'big.md', type: 'file', size: 100 },
    { name: 'small.md', type: 'file', size: 1 },
  ]
  const names = (list) => list.map((entry) => entry.name)
  assert.deepEqual(names(sortEntries(entries, 'size', 'asc')), ['small.md', 'big.md', 'no-size.md'])
  assert.deepEqual(names(sortEntries(entries, 'size', 'desc')), ['big.md', 'small.md', 'no-size.md'])
})

test('mtime formatting is local and tolerant of missing values', () => {
  const { formatMtime } = seam()
  assert.equal(formatMtime(undefined), undefined)
  assert.equal(formatMtime(0), undefined)
  assert.equal(formatMtime(Number.NaN), undefined)
  const text = formatMtime(1700000000000)
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u)
})

test('sort control renders the three keys and toggles direction', () => {
  const { SortControl } = seam()
  const t = (key) => key
  const changes = []
  const tree = render(SortControl({ t, sortKey: 'size', sortDir: 'asc', onSortChange: (next) => changes.push(next) }))
  const select = tree.props.children[0]
  assert.equal(select.props.value, 'size')
  assert.deepEqual(select.props.children.map((option) => option.props.value), ['name', 'size', 'mtime'])
  select.props.onChange({ target: { value: 'mtime' } })
  const direction = tree.props.children[1].props.children
  direction.props.onClick()
  assert.deepEqual(changes, [
    { key: 'mtime', dir: 'asc' },
    { key: 'size', dir: 'desc' },
  ])
})

test('listDetailed: success returns the detailed entries and falls back on refusal', async () => {
  const { listDetailed } = seam()
  const previousFetch = globalThis.fetch
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ path: '/ws', entries: [{ name: 'a.md', type: 'file', size: 3, mtimeMs: 100 }], truncated: false }),
    }
  }
  const ok = await listDetailed('session-1', '/ws', undefined)
  assert.deepEqual(ok, { ok: true, value: { entries: [{ name: 'a.md', type: 'file', size: 3, mtimeMs: 100 }], truncated: false } })
  const url = new URL(calls[0].url, 'http://x/')
  assert.equal(url.pathname, '/api/workspace.download')
  assert.equal(url.searchParams.get('kind'), 'list')
  assert.equal(url.searchParams.get('sessionId'), 'session-1')
  assert.deepEqual(url.searchParams.getAll('path'), ['/ws'])
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')

  // A refused or malformed reply falls back (undefined) instead of throwing.
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) })
  assert.equal(await listDetailed('session-1', '/ws', undefined), undefined)
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ nope: true }) })
  assert.equal(await listDetailed('session-1', '/ws', undefined), undefined)
  globalThis.fetch = async () => { throw new TypeError('offline') }
  assert.equal(await listDetailed('session-1', '/ws', undefined), undefined)
  // No fetch at all: no request, no throw.
  delete globalThis.fetch
  assert.equal(await listDetailed('session-1', '/ws', undefined), undefined)
})
