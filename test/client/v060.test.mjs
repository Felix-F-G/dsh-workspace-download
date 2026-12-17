/**
 * v0.6.0 client contract tests: store compression, recent downloads, the
 * deliverables download action and the listing cache.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  createFetch,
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

/** A minimal localStorage stand-in. */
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

function seam() {
  return loadBundle().plugin.__test
}

test('compression: default deflate, store adds the parameter to ZIP URLs', () => {
  const { downloadUrl, compressionSnapshot } = seam()
  assert.equal(compressionSnapshot(), 'deflate')
  assert.equal(
    downloadUrl({ sessionId: 's', path: '/ws/docs', kind: 'zip' }),
    'api/workspace.download?sessionId=s&path=%2Fws%2Fdocs&kind=zip',
  )
  assert.equal(
    downloadUrl({ sessionId: 's', path: '/ws/docs', kind: 'zip', compression: 'store' }),
    'api/workspace.download?sessionId=s&path=%2Fws%2Fdocs&compression=store&kind=zip',
  )
})

test('compression: the preference persists in localStorage and notifies', () => {
  const storage = installStorage()
  const { setCompressionPreference, compressionSnapshot, subscribeCompression } = seam()
  const events = []
  const stop = subscribeCompression(() => events.push(compressionSnapshot()))
  setCompressionPreference('store')
  assert.equal(compressionSnapshot(), 'store')
  assert.equal(storage.get('dsh-workspace-download.compression'), 'store')
  setCompressionPreference('bogus')
  assert.equal(compressionSnapshot(), 'deflate')
  setCompressionPreference('deflate')
  stop()
  assert.deepEqual(events, ['store', 'deflate'])
})

test('compression: storage failures fall back to the default', () => {
  const previous = globalThis.localStorage
  globalThis.localStorage = {
    getItem: () => { throw new Error('denied') },
    setItem: () => { throw new Error('denied') },
  }
  restores.push(() => {
    if (previous === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previous
  })
  const { compressionSnapshot, setCompressionPreference } = seam()
  assert.equal(compressionSnapshot(), 'deflate')
  assert.doesNotThrow(() => setCompressionPreference('store'))
  assert.equal(compressionSnapshot(), 'store')
})

test('deliverable: the URL carries coordinates instead of a path', () => {
  const { downloadUrl, normalizeDeliverable } = seam()
  assert.deepEqual(normalizeDeliverable({ seq: 3, index: 0, source: 'presented' }), { seq: 3, index: 0, source: 'presented' })
  assert.equal(normalizeDeliverable({ seq: 'x', index: 0, source: 'presented' }), undefined)
  assert.equal(normalizeDeliverable({ seq: 1, index: 0, source: 'other' }), undefined)
  assert.equal(
    downloadUrl({ sessionId: 's', deliverable: { seq: 3, index: 0, source: 'presented' }, kind: 'deliverable' }),
    'api/workspace.download?sessionId=s&seq=3&index=0&source=presented&kind=deliverable',
  )
  assert.equal(
    downloadUrl({ sessionId: 's', deliverable: { seq: 1, index: 2, source: 'changed' }, kind: 'deliverable' }),
    'api/workspace.download?sessionId=s&seq=1&index=2&source=changed&kind=deliverable',
  )
})

test('deliverable: the action URL yields coordinates and the action renders a button', () => {
  const { parseDeliverableActionUrl, DeliverableAction } = seam()
  assert.deepEqual(
    parseDeliverableActionUrl('api/present.open?sessionId=s&seq=2&index=1'),
    { sessionId: 's', seq: 2, index: 1 },
  )
  assert.equal(parseDeliverableActionUrl('api/changes.open?sessionId=s&seq=x&index=1'), undefined)
  assert.equal(parseDeliverableActionUrl('no-question-mark'), undefined)
  const t = (key) => key
  const element = DeliverableAction({
    actionUrl: 'api/changes.open?sessionId=s&seq=2&index=1',
    source: 'changed',
    sessionId: 's',
    t,
  })
  assert.ok(element !== null)
  assert.equal(element.props.deliverable.source, 'changed')
  assert.equal(element.props.deliverable.seq, 2)
  assert.equal(element.props.deliverable.index, 1)
  assert.equal(DeliverableAction({ actionUrl: 'nope', t }), null)
})

test('deliverable: preflight HEAD goes to the deliverable route', async () => {
  const { requestDownload } = seam()
  const fetchImpl = createFetch(() => headResponse(200, {
    'content-disposition': 'attachment; filename="report.md"',
  }))
  const result = await requestDownload({
    sessionId: 's',
    deliverable: { seq: 2, index: 1, source: 'changed' },
    kind: 'deliverable',
    fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.equal(result.filename, 'report.md')
  const url = new URL(fetchImpl.calls[0].url, 'http://x/')
  assert.equal(url.searchParams.get('kind'), 'deliverable')
  assert.equal(url.searchParams.get('seq'), '2')
  assert.equal(url.searchParams.get('index'), '1')
  assert.equal(url.searchParams.get('source'), 'changed')
  assert.equal(url.searchParams.get('path'), null)
  assert.equal(fetchImpl.calls[0].init.method, 'HEAD')
})

test('recent: records are capped, newest first, and clearable', () => {
  installStorage()
  const { recordRecentDownload, recentDownloadsSnapshot, clearRecentDownloads } = seam()
  assert.deepEqual(recentDownloadsSnapshot(), [])
  for (let index = 0; index < 12; index += 1) {
    recordRecentDownload({ sessionId: 's', paths: [`/ws/f${index}.txt`], kind: 'file', compression: 'deflate', names: [`f${index}.txt`], at: 1000 + index, ok: true })
  }
  const list = recentDownloadsSnapshot()
  assert.equal(list.length, 10)
  assert.equal(list[0].names[0], 'f11.txt')
  assert.equal(list[9].names[0], 'f2.txt')
  clearRecentDownloads()
  assert.deepEqual(recentDownloadsSnapshot(), [])
})

test('recent: the menu renders records, relative times, retry rows and the clear footer', () => {
  const { RecentDownloads } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const now = 1700000000000 + 5 * 60000
  const records = [
    { sessionId: 's', paths: ['/ws/a.txt'], kind: 'file', compression: 'deflate', names: ['a.txt'], at: 1700000000000, ok: true },
    { sessionId: 's', paths: ['/ws/b'], kind: 'zip', compression: 'store', names: ['b'], at: 1700000001000, ok: false, message: 'failed' },
  ]
  const retried = []
  const cleared = []
  let closed = 0
  const tree = render(RecentDownloads({
    t,
    sessionId: 's',
    records,
    now,
    open: true,
    onClear: () => cleared.push('clear'),
    onClose: () => { closed += 1 },
    onRetry: (record) => retried.push(record),
    onMenuOpen: () => {},
  }))
  assert.equal(tree.type, 'Menu')
  assert.equal(tree.props.open, true)
  assert.deepEqual(tree.props.footer.map((item) => item.id), ['clear'])
  assert.equal(tree.props.footer[0].label, 'recent.clear')
  const rows = findByProp(tree, 'data-workspace-download', 'recent-row')
  assert.equal(rows.length, 2)
  // Row click = retry with the stored record; the menu closes on the click itself.
  const retryButtons = findByProp(tree, 'data-workspace-download', 'recent-retry')
  assert.equal(retryButtons.length, 2)
  retryButtons[1].props.onClick()
  assert.equal(retried.length, 1)
  assert.equal(retried[0].kind, 'zip')
  // The failed row carries the error marker; the success row does not.
  assert.equal(findByProp(tree, 'data-workspace-download', 'recent-fail-badge').length, 1)
  assert.ok(JSON.stringify(tree).includes('recent.failed'))
  // The footer select clears and closes.
  tree.props.onSelect('clear')
  assert.deepEqual(cleared, ['clear'])
  assert.equal(closed, 1)
  // The anchor is the clock toggle (it lives in the Menu's anchor prop).
  const anchor = render(tree.props.anchor)
  assert.ok(findByProp(anchor, 'data-workspace-download', 'recent-toggle').length === 1)
  // Relative time: the first record is 5 minutes old at `now`.
  assert.ok(JSON.stringify(tree).includes('time.minutes'), 'rows use the relative time primitive')
})

test('recent: an empty menu shows the empty note and no clear footer', () => {
  const { RecentDownloads } = seam()
  const tree = render(RecentDownloads({ t: (key) => key, sessionId: 's', records: [], open: true, onClear: () => {} }))
  assert.equal(tree.type, 'Menu')
  assert.deepEqual(tree.props.footer, [])
  assert.equal(findByProp(tree, 'data-workspace-download', 'recent-empty').length, 1)
  assert.equal(findByProp(tree, 'data-workspace-download', 'recent-row').length, 0)
})

test('listing cache: a successful detailed listing is shown by peekListing', async () => {
  const { listDetailed, peekListing } = seam()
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
  assert.equal(peekListing('session-cache', '/ws/cache'), undefined)
  const result = await listDetailed('session-cache', '/ws/cache', undefined)
  assert.equal(result.ok, true)
  assert.deepEqual(peekListing('session-cache', '/ws/cache'), {
    entries: [{ name: 'a.md', type: 'file', size: 3, mtimeMs: 100 }],
    truncated: false,
  })
})

test('recent: records are isolated per session, capped per session, and cleared per session', () => {
  installStorage()
  const { recordRecentDownload, recentDownloadsFor, clearRecentDownloads, recentDownloadsSnapshot } = seam()
  for (let index = 0; index < 12; index += 1) {
    recordRecentDownload({ sessionId: 's1', paths: [`/ws/a${index}.txt`], kind: 'file', names: [`a${index}.txt`], at: 1000 + index, ok: true })
  }
  recordRecentDownload({ sessionId: 's2', paths: ['/ws/b.txt'], kind: 'file', names: ['b.txt'], at: 2000, ok: true })
  const first = recentDownloadsFor('s1')
  assert.equal(first.length, 10, 'ten records per session')
  assert.equal(first[0].names[0], 'a11.txt')
  assert.deepEqual(recentDownloadsFor('s2').map((entry) => entry.names[0]), ['b.txt'])
  assert.equal(recentDownloadsSnapshot().length, 11, 'both sessions live in the stored list')
  clearRecentDownloads('s1')
  assert.deepEqual(recentDownloadsFor('s1'), [])
  assert.deepEqual(recentDownloadsFor('s2').map((entry) => entry.names[0]), ['b.txt'], 'clearing one session keeps the others')
  clearRecentDownloads()
  assert.deepEqual(recentDownloadsSnapshot(), [])
})

test('recent: a retry runs through the shared action override with the stored target', async () => {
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
  const { useDownloadAction, recentDownloadsFor } = seam()
  const t = (key) => key
  const action = useDownloadAction({ sessionId: 's-retry', t })
  await action.run({ paths: ['/ws/a.txt'], kind: 'file', compression: 'deflate', exclude: ['node_modules'] })
  assert.equal(fetchImpl.calls.length, 1, 'one HEAD preflight')
  const url = new URL(fetchImpl.calls[0].url, 'http://x/')
  assert.equal(url.searchParams.get('path'), '/ws/a.txt')
  assert.equal(url.searchParams.get('kind'), 'file')
  assert.equal(url.searchParams.get('exclude'), 'node_modules')
  const records = recentDownloadsFor('s-retry')
  assert.equal(records.length, 1, 'the retry records its own attempt')
  assert.equal(records[0].names[0], 'a.txt')
})

test('recent: relative time labels use the official wording and fall back to absolute', () => {
  const { recentTimeLabel } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${params.n}`)
  assert.equal(recentTimeLabel(1000, 1000 + 30 * 1000, t), 'time.now')
  assert.equal(recentTimeLabel(1000, 1000 + 5 * 60 * 1000, t), 'time.minutes:5')
  assert.equal(recentTimeLabel(1000, 1000 + 3 * 3600 * 1000, t), 'time.hours:3')
  assert.equal(recentTimeLabel(1000, 1000 + 2 * 86400 * 1000, t), 'time.days:2')
  assert.equal(recentTimeLabel(undefined, 1000, t), undefined)
  assert.equal(recentTimeLabel(0, 1000, t), undefined)
  assert.equal(recentTimeLabel(Number.NaN, 1000, t), undefined)
})
