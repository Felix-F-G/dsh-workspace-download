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

test('recent: the section renders records, retry buttons and the clear control', () => {
  const { RecentDownloads } = seam()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const records = [
    { sessionId: 's', paths: ['/ws/a.txt'], kind: 'file', compression: 'deflate', names: ['a.txt'], at: 1700000000000, ok: true },
    { sessionId: 's', paths: ['/ws/b'], kind: 'zip', compression: 'store', names: ['b'], at: 1700000001000, ok: false, message: 'failed' },
  ]
  const tree = render(RecentDownloads({ t, sessionId: 's', records, onClear: () => {} }))
  const rows = findByProp(tree, 'data-workspace-download', 'recent-row')
  assert.equal(rows.length, 2)
  const buttons = findAll(tree, 'Button')
  assert.ok(buttons.length >= 2, 'a retry button per row')
  assert.ok(findByProp(tree, 'data-workspace-download', 'recent-clear').length === 1)
  assert.ok(JSON.stringify(tree).includes('recent.ok'))
  assert.ok(JSON.stringify(tree).includes('recent.failed'))
})

test('recent: an empty section renders the empty note', () => {
  const { RecentDownloads } = seam()
  const tree = render(RecentDownloads({ t: (key) => key, sessionId: 's', records: [], onClear: () => {} }))
  assert.ok(findByProp(tree, 'data-workspace-download', 'recent').length === 1)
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
