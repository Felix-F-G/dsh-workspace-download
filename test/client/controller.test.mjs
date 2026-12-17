/**
 * Download-controller contract test: URL assembly, the HEAD preflight, the anchor
 * handoff and the readable failures (SPEC 4.2).
 *
 * A `HEAD` that does not settle 2xx must never reach the browser's download
 * manager; a 2xx must hand the settled URL over through an anchor and let the
 * browser own the transfer.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  createBrowserContext,
  createFetch,
  createTranslator,
  errorResponse,
  findAll,
  findByProp,
  headResponse,
  installFakeDocument,
  loadBundle,
  render,
} from './harness.mjs'

/** Restore the globals a test replaced. */
const restores = []
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
})

/**
 * Register the preview toolbar entry and return its rendered Button.
 * @param options - optional context services.
 * @returns the plugin's test seam, the context and the control.
 */
function mountToolbar(options = {}) {
  const { plugin } = loadBundle()
  const browser = createBrowserContext(options)
  plugin.apply(browser.ctx)
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const standard = { sessionId: 'session-1', t, useSessions: () => undefined }
  const documentAction = browser.registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.tab.document.actions')
  return {
    plugin,
    browser,
    t,
    document: findAll(render(documentAction.component({
      ...standard,
      absolutePath: '/workspace/demo/notes.md',
    })), 'Button')[0],
  }
}

test('the download URL is document-relative and carries the route parameters', () => {
  const { plugin } = loadBundle()
  const { downloadUrl } = plugin.__test
  const relative = downloadUrl({
    sessionId: 'session-1',
    path: '/workspace/demo/中文 文件.txt',
    kind: 'zip',
  })
  assert.ok(!relative.startsWith('/'), 'must not lead with a slash: sub-path mounts would break')
  assert.ok(relative.startsWith('api/workspace.download?'), relative)
  const query = new URLSearchParams(relative.slice(relative.indexOf('?') + 1))
  assert.equal(query.get('sessionId'), 'session-1')
  assert.equal(query.get('path'), '/workspace/demo/中文 文件.txt')
  assert.equal(query.get('kind'), 'zip')
  assert.ok(relative.includes('%E4%B8%AD%E6%96%87'), 'the path is percent-encoded')
})

test('the URL resolves against the document base URI, not the site root', () => {
  const { plugin } = loadBundle()
  const { absoluteUrl, downloadUrl } = plugin.__test
  const fake = installFakeDocument({ baseURI: 'http://127.0.0.1:46043/mount/dsh/' })
  restores.push(() => fake.restore())
  const relative = downloadUrl({ sessionId: 's', path: '/workspace/demo', kind: 'zip' })
  assert.equal(
    absoluteUrl(relative),
    `http://127.0.0.1:46043/mount/dsh/${relative}`,
  )
})

test('a 2xx preflight hands the download to the browser manager', async () => {
  const fakeDocument = installFakeDocument()
  restores.push(() => fakeDocument.restore())
  const fetchImpl = createFetch(() => headResponse(200, {
    'content-disposition': "attachment; filename=\"fallback.md\"; filename*=UTF-8''%E4%B8%AD%E6%96%87.md",
  }))
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const { document } = mountToolbar()
  await document.props.onClick()
  assert.equal(fetchImpl.calls.length, 1)
  const [call] = fetchImpl.calls
  assert.equal(call.init.method, 'HEAD')
  assert.equal(call.init.credentials, 'same-origin')
  assert.ok(call.url.startsWith('http://127.0.0.1:46043/dsh/api/workspace.download?'), call.url)
  const clicked = fakeDocument.clicked()
  assert.equal(clicked.length, 1, 'exactly one anchor download')
  assert.equal(clicked[0].tagName, 'a')
  assert.equal(clicked[0].download, '中文.md')
  assert.equal(clicked[0].href, call.url)
  assert.equal(fakeDocument.created.filter((node) => node.clicked).length, 1)
})

test('a non-2xx preflight shows the error and never triggers a download', async () => {
  const fakeDocument = installFakeDocument()
  restores.push(() => fakeDocument.restore())
  const fetchImpl = createFetch(() => errorResponse(413, { error: 'too-large', message: 'too big' }))
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const { document } = mountToolbar()
  await document.props.onClick()
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fakeDocument.clicked().length, 0, 'no anchor may be clicked')
  assert.equal(
    fakeDocument.created.filter((node) => node.tagName === 'a').length,
    0,
    'no anchor is even created',
  )
})

test('a failed preflight is retryable and settles the failure for copy', async () => {
  const { plugin } = loadBundle()
  const { failureText, requestDownload } = plugin.__test
  const t = (key, params) => (params === undefined ? key : `${key}:${params.message}`)
  const fetchImpl = createFetch(() => errorResponse(403, { error: 'outside-workspace', message: 'outside' }))
  const failure = await requestDownload({
    sessionId: 'session-1',
    path: '/etc',
    kind: 'zip',
    fetchImpl,
  })
  assert.equal(failure.ok, false)
  assert.equal(failure.status, 403)
  assert.equal(failure.code, 'outside-workspace')
  assert.equal(failureText(t, failure), 'error.outsideWorkspace')
})

test('a non-2xx reply without an error body falls back to the HTTP status', async () => {
  const { plugin } = loadBundle()
  const { failureText, requestDownload } = plugin.__test
  const t = (key, params) => (params === undefined ? key : `${key}:${params.message}`)
  const fetchImpl = createFetch(() => headResponse(404))
  const failure = await requestDownload({ sessionId: 's', path: '/workspace/gone', kind: 'file', fetchImpl })
  assert.equal(failure.ok, false)
  assert.equal(failure.status, 404)
  assert.equal(failure.code, undefined)
  assert.equal(failureText(t, failure), 'error.notFound')
})

test('a failed fetch is reported as copy, never as a throw', async () => {
  const { plugin } = loadBundle()
  const { failureText, requestDownload } = plugin.__test
  const t = (key, params) => (params === undefined ? key : `${key}:${params.message}`)
  const fetchImpl = createFetch(() => {
    throw new TypeError('Failed to fetch')
  })
  const failure = await requestDownload({ sessionId: 's', path: '/workspace/a', kind: 'file', fetchImpl })
  assert.equal(failure.ok, false)
  assert.equal(failure.status, 0)
  assert.equal(failure.message, 'Failed to fetch')
  assert.equal(failureText(t, failure), 'error.unavailable:Failed to fetch')
})

test('an aborted preflight settles as an abort, not as a failure', async () => {
  const { plugin } = loadBundle()
  const { requestDownload } = plugin.__test
  const controller = new AbortController()
  const fetchImpl = async (url, init) => {
    controller.abort()
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  }
  const failure = await requestDownload({
    sessionId: 's',
    path: '/workspace/a',
    kind: 'file',
    fetchImpl,
    signal: controller.signal,
  })
  assert.equal(failure.ok, false)
  assert.equal(failure.aborted, true)
})

test('the download filename prefers the encoded content-disposition', async () => {
  const { plugin } = loadBundle()
  const { filenameFromDisposition, requestDownload } = plugin.__test
  assert.equal(
    filenameFromDisposition("attachment; filename=\"fallback.zip\"; filename*=UTF-8''%E4%B8%AD%E6%96%87.zip"),
    '中文.zip',
  )
  assert.equal(filenameFromDisposition('attachment; filename="plain.txt"'), 'plain.txt')
  assert.equal(filenameFromDisposition(undefined), undefined)
  assert.equal(filenameFromDisposition('inline'), undefined)

  const fetchImpl = createFetch(() => headResponse(200))
  const file = await requestDownload({ sessionId: 's', path: '/workspace/demo/notes.md', kind: 'file', fetchImpl })
  assert.equal(file.filename, 'notes.md')
  const zip = await requestDownload({ sessionId: 's', path: '/workspace/demo', kind: 'zip', fetchImpl })
  assert.equal(zip.filename, 'demo.zip')
})

test('the preview entry requests the previewed file', async () => {
  const fakeDocument = installFakeDocument()
  restores.push(() => fakeDocument.restore())
  const fetchImpl = createFetch(() => headResponse(200))
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const { document } = mountToolbar()
  await document.props.onClick()
  assert.equal(fetchImpl.calls.length, 1)
  const query = new URL(fetchImpl.calls[0].url).searchParams
  assert.equal(query.get('kind'), 'file')
  assert.equal(query.get('path'), '/workspace/demo/notes.md')
})

test('the tree header downloads the workspace root, or the selected batch', async () => {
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
    levels: {
      '/workspace/demo': { kind: 'ready', entries: [], truncated: false },
    },
    expanded: ['/workspace/demo'],
    autoRefresh: true,
    scrollTop: 0,
  }
  // No selection: the header button downloads the whole workspace (root).
  const rootButton = findAll(render(plugin.__test.FilesTreeView({
    snapshot: { ...base, selected: undefined, checked: [] },
    t: translate,
    sessionId: 'session-1',
  })), 'Button')[0]
  await rootButton.props.onClick()
  // A selection: the header button downloads the batch as one ZIP (repeated `path`).
  const batchButton = findAll(render(plugin.__test.FilesTreeView({
    snapshot: {
      ...base,
      selected: '/workspace/demo/docs',
      checked: ['/workspace/demo/docs', '/workspace/demo/notes.md'],
    },
    t: translate,
    sessionId: 'session-1',
  })), 'Button')[0]
  await batchButton.props.onClick()
  assert.equal(fetchImpl.calls.length, 2)
  const queries = fetchImpl.calls.map((call) => new URL(call.url).searchParams)
  // No selection: the whole workspace is a ZIP. A selection uses 'auto' so one checked
  // file downloads as itself while one directory or several items become a ZIP.
  assert.deepEqual(queries.map((query) => query.get('kind')), ['zip', 'auto'])
  assert.deepEqual(queries[0].getAll('path'), ['/workspace/demo'])
  assert.deepEqual(queries[1].getAll('path'), [
    '/workspace/demo/docs',
    '/workspace/demo/notes.md',
  ])
  assert.equal(translate('tree.downloadWorkspace'), 'tree.downloadWorkspace')
})

test('a batch URL repeats path in stable order and encodes every target', () => {
  const { plugin } = loadBundle()
  const { downloadUrl } = plugin.__test
  const paths = ['/workspace/a b.txt', '/workspace/中文.md', '/workspace/x&y=1']
  const relative = downloadUrl({ sessionId: 'session-1', paths, kind: 'zip' })
  assert.ok(!relative.startsWith('/'), 'still document-relative')
  assert.ok(relative.startsWith('api/workspace.download?'), relative)
  const query = new URLSearchParams(relative.slice(relative.indexOf('?') + 1))
  assert.equal(query.get('sessionId'), 'session-1')
  assert.deepEqual(query.getAll('path'), paths, 'one path param per target, same order')
  assert.equal(query.get('kind'), 'zip')
  assert.equal(relative.split('path=').length - 1, 3, 'path appears three times')
  assert.ok(relative.includes('a+b.txt') || relative.includes('a%20b.txt'), 'space is encoded')
  assert.ok(relative.includes('%E4%B8%AD%E6%96%87.md'), 'non-ASCII is percent-encoded')
  // The order is the caller's, so the same selection always builds the same URL.
  assert.equal(downloadUrl({ sessionId: 'session-1', paths, kind: 'zip' }), relative)
  assert.notEqual(
    downloadUrl({ sessionId: 'session-1', paths: [...paths].reverse(), kind: 'zip' }),
    relative,
    'order is preserved, not silently sorted by the URL builder',
  )
  // A single target still produces the original single `path=` shape.
  assert.equal(
    downloadUrl({ sessionId: 'session-1', path: '/workspace/notes.md', kind: 'file' }),
    'api/workspace.download?sessionId=session-1&path=%2Fworkspace%2Fnotes.md&kind=file',
  )
})

test('a batch preflight failure (413/403) never triggers a download', async () => {
  const fakeDocument = installFakeDocument()
  restores.push(() => fakeDocument.restore())
  const fetchImpl = createFetch(() => errorResponse(413, { error: 'too-large', message: 'too big' }))
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  restores.push(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  const { plugin } = loadBundle()
  const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)
  const tree = render(plugin.__test.FilesTreeView({
    snapshot: {
      root: '/workspace/demo',
      levels: { '/workspace/demo': { kind: 'ready', entries: [], truncated: false } },
      expanded: ['/workspace/demo'],
      selected: undefined,
      checked: ['/workspace/demo/docs', '/workspace/demo/notes.md'],
      autoRefresh: true,
      scrollTop: 0,
    },
    t,
    sessionId: 'session-1',
  }))
  const batchButton = findAll(tree, 'Button')[0]
  await batchButton.props.onClick()
  assert.equal(fetchImpl.calls.length, 1)
  const [call] = fetchImpl.calls
  assert.equal(call.init.method, 'HEAD')
  assert.deepEqual(new URL(call.url).searchParams.getAll('path'), [
    '/workspace/demo/docs',
    '/workspace/demo/notes.md',
  ])
  assert.equal(fakeDocument.clicked().length, 0, 'no anchor is clicked on a failed preflight')
  assert.equal(fakeDocument.created.filter((node) => node.tagName === 'a').length, 0)
})

test('a batch 2xx preflight hands the same multi-path URL to the browser', async () => {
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
  const t = createTranslator(plugin.__test.zh)
  const page = render(plugin.__test.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: {
      status: 'ready',
      entries: [
        { name: 'archive', type: 'directory' },
        { name: 'notes.md', type: 'file', size: 4 },
        { name: 'socket', type: 'other' },
      ],
      truncated: false,
    },
    checked: ['/workspace/demo/archive', '/workspace/demo/notes.md'],
    t,
    sessionId: 'session-1',
    onNavigate: () => {},
    onReload: () => {},
  }))
  const batchButton = findAll(page, 'Button').find((node) => node.props.children === '下载选中（2）项')
  assert.ok(batchButton !== undefined)
  await batchButton.props.onClick()
  assert.equal(fetchImpl.calls.length, 1)
  const [call] = fetchImpl.calls
  assert.equal(call.init.method, 'HEAD')
  assert.deepEqual(new URL(call.url).searchParams.getAll('path'), [
    '/workspace/demo/archive',
    '/workspace/demo/notes.md',
  ])
  assert.equal(new URL(call.url).searchParams.get('kind'), 'auto', 'a selection lets the host decide by target type')
  const clicked = fakeDocument.clicked()
  assert.equal(clicked.length, 1)
  assert.equal(clicked[0].href, call.url, 'the anchor opens the very URL the preflight checked')
  assert.equal(clicked[0].download, 'selection.zip', 'no content-disposition: batch fallback name')
})

test('the failure copy maps known codes, statuses and unknown messages', () => {
  const { plugin } = loadBundle()
  const { failureText } = plugin.__test
  const t = (key, params) => (params === undefined ? key : `${key}:${params.message}`)
  assert.equal(failureText(t, { code: 'invalid-params' }), 'error.invalidParams')
  assert.equal(failureText(t, { code: 'session-not-found' }), 'error.sessionNotFound')
  assert.equal(failureText(t, { code: 'not-found' }), 'error.notFound')
  assert.equal(failureText(t, { code: 'outside-workspace' }), 'error.outsideWorkspace')
  assert.equal(failureText(t, { code: 'not-regular-file' }), 'error.notRegularFile')
  assert.equal(failureText(t, { code: 'not-directory' }), 'error.notDirectory')
  assert.equal(failureText(t, { code: 'too-large' }), 'error.tooLarge')
  assert.equal(failureText(t, { code: 'read-failed' }), 'error.readFailed')
  assert.equal(failureText(t, { code: 'workspace-file/not-found' }), 'error.notFound')
  assert.equal(failureText(t, { code: 'workspace-download/unavailable' }), 'error.remoteUnavailable')
  assert.equal(failureText(t, { status: 401 }), 'error.unauthorized')
  assert.equal(failureText(t, { status: 409 }), 'error.notDownloadable')
  assert.equal(failureText(t, { status: 500 }), 'error.readFailed')
  assert.equal(failureText(t, { status: 418, message: 'teapot' }), 'error.unavailable:teapot')
  assert.equal(failureText(t, { status: 418 }), 'error.unavailable:error.network')
  assert.equal(failureText(t, undefined), 'error.unavailable:error.network')
})

test('the browser handoff is skipped without a document', () => {
  const { plugin } = loadBundle()
  const { triggerBrowserDownload } = plugin.__test
  assert.equal(triggerBrowserDownload('http://127.0.0.1:46043/dsh/api/workspace.download?x=1', 'a.zip'), false)
})

test('each row requests the kind its entry type needs', async () => {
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
  const t = createTranslator(plugin.__test.zh)
  const tree = render(plugin.__test.DownloadPaneView({
    root: '/workspace/demo',
    path: '/workspace/demo',
    listing: {
      status: 'ready',
      entries: [
        { name: 'archive', type: 'directory' },
        { name: 'notes.md', type: 'file' },
      ],
      truncated: false,
    },
    t,
    sessionId: 'session-1',
    onNavigate: () => {},
    onReload: () => {},
  }))
  const downloads = findByProp(tree, 'data-workspace-download', 'row-download')
  assert.equal(downloads.length, 2)
  await downloads[0].props.onClick()
  await downloads[1].props.onClick()
  assert.equal(fetchImpl.calls.length, 2)
  const kinds = fetchImpl.calls.map((call) => new URL(call.url).searchParams.get('kind'))
  assert.deepEqual(kinds, ['zip', 'file'])
  const paths = fetchImpl.calls.map((call) => new URL(call.url).searchParams.get('path'))
  assert.deepEqual(paths, ['/workspace/demo/archive', '/workspace/demo/notes.md'])
  assert.equal(fakeDocument.clicked().length, 2, 'each 2xx hands over to the browser')
})

test('a 409 tells the reader that symbolic links cannot be downloaded (P2-5)', () => {
  const { plugin } = loadBundle()
  const { failureText, zh, en } = plugin.__test
  const t = createTranslator(zh)
  // A symbolic link lists as its target's type, so the row cannot warn up front; the
  // failure does, and the Host rejects both a link to a file and a link to a directory.
  const fileLink = failureText(t, { code: 'not-regular-file' })
  const directoryLink = failureText(t, { code: 'not-directory' })
  const bareStatus = failureText(t, { status: 409 })
  for (const message of [fileLink, directoryLink, bareStatus]) {
    assert.match(message, /符号链接/)
  }
  for (const key of ['error.notRegularFile', 'error.notDirectory', 'error.notDownloadable']) {
    assert.match(zh[key], /符号链接/, `${key} names the symbolic-link case in Chinese`)
    assert.match(en[key], /[Ss]ymbolic links/, `${key} names it in English`)
  }
})


test('a batch with two same-named targets is refused before any network request', async () => {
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
  const { requestDownload, failureText, duplicateSelectionName, zh } = plugin.__test
  assert.equal(duplicateSelectionName(['/workspace/a/x.txt', '/workspace/b/x.txt']), 'x.txt')
  assert.equal(duplicateSelectionName(['/workspace/a/x.txt', '/workspace/b/y.txt']), undefined)
  // The same target spelled with a trailing slash is one target, not a duplicate.
  assert.equal(duplicateSelectionName(['/workspace/docs', '/workspace/docs/']), undefined)
  assert.equal(duplicateSelectionName(['/workspace/a/x.txt']), undefined)

  const failure = await requestDownload({
    sessionId: 'session-1',
    paths: ['/workspace/a/x.txt', '/workspace/b/x.txt'],
    kind: 'zip',
    fetchImpl,
  })
  assert.equal(failure.ok, false)
  assert.equal(failure.code, 'duplicate-selection-name')
  assert.equal(failure.message, 'x.txt')
  assert.equal(fetchImpl.calls.length, 0, 'no doomed HEAD request is sent')
  const t = createTranslator(zh)
  const message = failureText(t, failure)
  assert.match(message, /同名条目/u)
  assert.match(message, /x\.txt/u)

  // The tree header batch path shows the same refusal without touching the network.
  const tree = render(plugin.__test.FilesTreeView({
    snapshot: {
      root: '/workspace/demo',
      levels: { '/workspace/demo': { kind: 'ready', entries: [], truncated: false } },
      expanded: ['/workspace/demo'],
      selected: undefined,
      checked: ['/workspace/a/x.txt', '/workspace/b/x.txt'],
      autoRefresh: true,
      scrollTop: 0,
    },
    t,
    sessionId: 'session-1',
  }))
  const batchButton = findAll(tree, 'Button')[0]
  await batchButton.props.onClick()
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(fakeDocument.clicked().length, 0)
})
