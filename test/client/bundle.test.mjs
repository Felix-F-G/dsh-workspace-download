/**
 * Client-bundle contract test: the browser half is a DSH client bundle, so it must
 * register one factory through `window.__ModuleLoader__.load`, export the Cordis plugin
 * shape, and register its entries against the right seats.
 *
 * The bundle is executed with a fake loader and a fake `require`, which is enough to
 * prove the module contract without a browser: the real page supplies the same
 * factory/require pair from the shell's module table.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createBrowserContext, createRemote, findAll, loadBundle, render } from './harness.mjs'

/** The four registrations that need the workspace files Remote namespace. */
const REMOTE_SCOPE = 'sidebarRightTabs,remote,remote.workspaceFiles'

/** Boot markers the page and the client exchange; cleaned between tests. */
const BOOT_MARKER = '__DSH_WORKSPACE_DOWNLOAD__'
const STATE_MARKER = '__DSH_WORKSPACE_DOWNLOAD_STATE__'

afterEach(() => {
  delete globalThis[BOOT_MARKER]
  delete globalThis[STATE_MARKER]
})

/**
 * Apply the plugin and return its registration record.
 * @param options - fake context options.
 * @returns the plugin, the context and the record.
 */
function mount(options = {}, config = { filesTree: 'takeover' }) {
  const { plugin } = loadBundle()
  const browser = createBrowserContext(options)
  plugin.apply(browser.ctx, config)
  return { plugin, browser, registrations: browser.registrations }
}

test('the shipped file tree is left alone unless the takeover is opted into', () => {
  const { registrations } = mount({}, {})
  assert.equal(registrations.tabTypes.filter((definition) => definition.kind === 'files').length, 0)
  assert.equal(
    registrations.slots.filter(({ registration }) => registration.key === 'dsh-workspace-download/files').length,
    0,
  )
  // The download page and the preview action are still there.
  assert.equal(registrations.tabTypes.filter((definition) => definition.kind === 'workspaceDownload').length, 1)
})

test('the bundle exports the object-form Cordis plugin', () => {
  const { registration, plugin, required } = loadBundle()
  assert.equal(registration.id, 'dsh-workspace-transfer')
  assert.equal(typeof registration.factory, 'function')
  assert.equal(plugin.name, 'workspace-download')
  assert.equal(typeof plugin.apply, 'function')
  // Hard gate only: optional services must never be declared here, because Cordis
  // parks a plugin whose inject is unmet and every entry would die with it.
  assert.deepEqual(plugin.inject, ['slots'])
  for (const specifier of required) {
    assert.ok(
      ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'].includes(specifier),
      `unexpected require: ${specifier}`,
    )
  }
})

test('applying the plugin fills the preview toolbar seat', () => {
  const { registrations } = mount()
  const actionSeats = registrations.slots.filter(({ registration }) => registration.name === 'sidebar.right.tab.document.actions')
  assert.equal(actionSeats.length, 1)
  const [documentAction] = actionSeats
  assert.equal(documentAction.registration.name, 'sidebar.right.tab.document.actions')
  assert.equal(documentAction.registration.id, 'dsh-workspace-download')
  assert.equal(typeof documentAction.registration.order, 'number')
  assert.equal(documentAction.registration.locale, 'workspace-download')
  assert.equal(typeof documentAction.registration.label, 'function')
  assert.equal(documentAction.registration.label(), '下载当前文件')
})

test('applying the plugin registers the workspaceDownload page type', () => {
  const { registrations } = mount()
  const pageTypes = registrations.tabTypes.filter((definition) => definition.kind === 'workspaceDownload')
  assert.equal(pageTypes.length, 1)
  const [definition] = pageTypes
  assert.equal(definition.id, 'dsh-workspace-download')
  assert.equal(definition.priority, 'extension')
  assert.equal(typeof definition.title, 'function')
  assert.equal(definition.title(), '下载')
  assert.equal(definition.multiple, undefined, 'one page per kind and pane')
  assert.ok(Array.isArray(definition.guide) && definition.guide.length === 1)
  const [entry] = definition.guide
  assert.equal(entry.id, 'download')
  assert.equal(typeof entry.order, 'number')
  assert.equal(entry.title(), '下载文件')
  assert.equal(entry.description(), '从会话工作区下载文件或文件夹')
  // A page type recognizes no address.
  assert.equal(definition.patterns, undefined)
  assert.equal(definition.canOpen, undefined)

  const bodies = registrations.slots.filter(({ registration }) => registration.name === 'sidebar.right.pane.tab')
  const pageBody = bodies.find(({ registration }) => registration.key === 'dsh-workspace-download')
  const pageChip = registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab.title'
      && registration.key === 'dsh-workspace-download')
  assert.ok(pageBody !== undefined, 'page body seat')
  assert.ok(pageChip !== undefined, 'page chip title seat')
  // Keyed seats are addressed by `key`, never by `id`.
  assert.equal(pageBody.registration.id, undefined)
  assert.equal(typeof pageBody.component, 'function')
  assert.equal(typeof pageChip.component, 'function')
})

test('applying the plugin takes the file tree over from the shipped type', () => {
  const { registrations } = mount()
  const filesTypes = registrations.tabTypes.filter((definition) => definition.kind === 'files')
  assert.equal(filesTypes.length, 1)
  const [definition] = filesTypes
  assert.equal(definition.id, 'dsh-workspace-download/files')
  // The extension band shadows the shipped builtin and hands it back on unregister.
  assert.equal(definition.priority, 'extension')
  assert.equal(definition.title(), '文件')
  // The body is kept mounted across hiding and tab switches, so the tree's expansion,
  // selection, scroll offset and listings survive a tab switch (P2-2).
  assert.equal(definition.keepMounted, true)
  // The registry lists only the in-force type's guide entries, so shadowing the
  // shipped type would drop its "workspace" entry unless we restate it.
  assert.equal(definition.guide.length, 1)
  const [entry] = definition.guide
  assert.equal(entry.id, 'workspace')
  assert.equal(entry.commandId, 'workspace.files')
  assert.equal(entry.order, 10)
  assert.equal(entry.title(), '工作区文件')
  assert.equal(definition.patterns, undefined)

  const body = registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download/files')
  const chip = registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab.title'
      && registration.key === 'dsh-workspace-download/files')
  assert.ok(body !== undefined, 'tree body seat')
  assert.ok(chip !== undefined, 'tree chip title seat')
  // The header seat is declared by the SHIPPED tree and stays declared while its tab
  // is shadowed. Declaring it again throws `slot "…" is already declared`, which fails
  // this package's activation and the whole client boot (see compat.test.mjs).
  assert.equal(body.registration.children, undefined)
  const injected = body.registration.inject()
  assert.equal(typeof injected.listWorkspace, 'function')
  assert.equal(typeof injected.watchWorkspace, 'function')
})

test('the download page and the tree are registered from the declared scope', () => {
  const { plugin, registrations } = mount()
  const injection = registrations.injections.find((entry) => entry.includes('remote.workspaceFiles'))
  assert.equal(injection, REMOTE_SCOPE)
  // The exported inject list stays the hard gate only.
  assert.deepEqual(plugin.inject, ['slots'])
  // Both entry points live in that one scope.
  assert.equal(registrations.tabTypes.length, 2)
})

test('the dictionaries are registered in both languages with identical keys', () => {
  const { registrations } = mount()
  assert.equal(registrations.localeRegistrations.length, 1)
  const [{ namespace, dictionaries }] = registrations.localeRegistrations
  assert.equal(namespace, 'workspace-download')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh'])
  const zhKeys = Object.keys(dictionaries.zh).sort()
  assert.deepEqual(Object.keys(dictionaries.en).sort(), zhKeys)
  for (const dictionary of [dictionaries.zh, dictionaries.en]) {
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', `${key} is text`)
      assert.notEqual(value.trim(), '', `${key} is not empty`)
    }
  }
  // The ui-spec's new tree keys, and every key the code looks up, exist in both.
  const table = { ...dictionaries.zh, ...dictionaries.en }
  for (const key of [
    'tab.title',
    'guide.title',
    'guide.description',
    'action.download',
    'action.downloading',
    'action.downloadFile',
    'action.refresh',
    'action.retry',
    'tree.title',
    'tree.downloadSelected',
    'tree.downloadWorkspace',
    'tree.selectFolder',
    'tree.expand',
    'tree.collapse',
    'tree.autoRefresh.enable',
    'tree.autoRefresh.disable',
    'tree.empty',
    'tree.truncated',
    'tree.error',
    'tree.retry',
    'tree.noWorkspace',
    'tree.skippedLinks',
    'pane.breadcrumb',
    'pane.root',
    'pane.loading',
    'pane.empty',
    'pane.truncated',
    'pane.noWorkspace',
    'row.openDir',
    'row.downloadDir',
    'row.downloadFile',
    'row.unsupported',
    'select.item',
    'select.selectAll',
    'select.deselectAll',
    'select.selectAllAria',
    'select.deselectAllAria',
    'select.clear',
    'select.count',
    'select.downloadSelected',
    'error.invalidParams',
    'error.duplicateNames',
    'error.sessionNotFound',
    'error.notFound',
    'error.outsideWorkspace',
    'error.notRegularFile',
    'error.notDirectory',
    'error.notDownloadable',
    'error.tooLarge',
    'error.readFailed',
    'error.unauthorized',
    'error.remoteUnavailable',
    'error.unavailable',
    'error.network',
    'error.unknown',
    'error.renderFailed',
  ]) {
    assert.equal(typeof table[key], 'string', `missing copy key: ${key}`)
  }
})

test('apply never throws and degrades when optional services are missing', () => {
  const { plugin } = loadBundle()
  for (const services of [
    { locale: false },
    { sidebarRightTabs: false },
    { remote: false },
    { workspaceFiles: false },
    { locale: false, sidebarRightTabs: false, remote: false, workspaceFiles: false },
  ]) {
    const browser = createBrowserContext({ services })
    assert.doesNotThrow(() => plugin.apply(browser.ctx))
    // The preview toolbar entry never depends on the optional services.
    const actionSeats = browser.registrations.slots
      .filter(({ registration }) => registration.name.endsWith('.actions'))
    assert.deepEqual(actionSeats.map(({ registration }) => registration.name), [
      'sidebar.right.tab.document.actions',
      'deliverables.file.actions',
      'deliverables.review.file.actions',
    ])
  }
})

test('apply survives a broken context instead of failing startup', () => {
  const { plugin } = loadBundle()
  assert.doesNotThrow(() => plugin.apply(undefined))
  assert.doesNotThrow(() => plugin.apply({}))
  assert.doesNotThrow(() => plugin.apply({ slots: null }))
  assert.doesNotThrow(() => plugin.apply({
    slots: {
      inject: () => {
        throw new Error('slot seat is not declared')
      },
      register: () => () => {},
    },
    get: () => undefined,
  }))
})

test('the download page and the tree wait for the workspace files namespace', async () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext({ services: { remote: false } })
  plugin.apply(browser.ctx, { filesTree: 'takeover' })
  // Only the preview toolbar entry is registered while the namespace is missing.
  assert.equal(browser.registrations.tabTypes.length, 0)
  assert.equal(browser.registrations.slots
    .filter(({ registration }) => registration.name.endsWith('.actions')).length, 3)
  assert.ok(
    browser.registrations.pending.includes(REMOTE_SCOPE),
    'the page and the tree scope is parked until the namespace arrives',
  )

  const remote = createRemote()
  browser.provide('remote', remote)
  assert.equal(browser.registrations.tabTypes.length, 2, 'both entry points register')
  const body = browser.registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download')
  const { listWorkspace } = body.registration.inject()
  const signal = new AbortController().signal
  const listed = await listWorkspace('session-1', '/workspace', signal)
  assert.equal(listed.ok, true)
  assert.deepEqual(remote.calls[0], { sessionId: 'session-1', path: '/workspace', signal })
})

test('the entries never read the Remote namespace without declaring it', async () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext({ strictRemote: true })
  plugin.apply(browser.ctx, { filesTree: 'takeover' })
  // The un-injected root context throws on the namespace property, like Cordis does.
  assert.throws(() => browser.ctx.remote.workspaceFiles, /without inject/)
  const tree = browser.registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download/files')
  assert.ok(tree !== undefined, 'the tree registered from its declared child scope')
  const { listWorkspace } = tree.registration.inject()
  const listed = await listWorkspace('session-1', '/workspace', undefined)
  assert.equal(listed.ok, true, 'the declared child scope can read the namespace')
})

test('the registered slot components render without a browser', () => {
  const { registrations } = mount()
  const t = (key) => `copy:${key}`
  const standard = { sessionId: 'session-1', t, useSessions: () => undefined }
  const documentAction = registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.tab.document.actions')
  const button = findAll(render(documentAction.component({ ...standard, absolutePath: '/workspace/demo/notes.md' })), 'Button')[0]
  assert.equal(button.type, 'Button')
  assert.equal(button.props['data-workspace-download'], 'action')
  assert.equal(button.props['aria-busy'], 'false')
  assert.equal(button.props.children, 'copy:action.downloadFile')
  assert.equal(button.props['aria-label'], 'copy:action.downloadFile')
  assert.equal(typeof button.props.onClick, 'function')

  const pageBody = registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download')
  const pane = render(pageBody.component({
    ...standard,
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    useTabInfo: () => ({ tab: { signal: new AbortController().signal, title: '下载' } }),
    listWorkspace: async () => ({ ok: true, value: { entries: [], truncated: false } }),
  }))
  assert.equal(pane.type, 'div')
  assert.equal(pane.props['data-workspace-download'], 'pane')
  assert.equal(pane.props['data-path'], '/workspace/demo')

  const treeBody = registrations.slots
    .find(({ registration }) => registration.name === 'sidebar.right.pane.tab'
      && registration.key === 'dsh-workspace-download/files')
  const tree = render(treeBody.component({
    ...standard,
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    useTabInfo: () => ({ tab: { id: 'tab-1', signal: new AbortController().signal, title: '文件', actions: { bindCommands: () => () => {}, openResource: () => {} } } }),
    listWorkspace: async () => ({ ok: true, value: { entries: [], truncated: false } }),
    watchWorkspace: () => {},
    renderSlot: () => null,
  }))
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-files-state'], 'tree')
  assert.equal(tree.props['data-files-root'], '/workspace/demo')
})


test('the injected boot marker decides the tree mode with no config argument', () => {
  globalThis[BOOT_MARKER] = { filesTree: 'takeover' }
  const { registrations } = mount({}, {})
  assert.equal(registrations.tabTypes.filter((definition) => definition.kind === 'files').length, 1)
  assert.deepEqual(globalThis[STATE_MARKER], { filesTree: 'takeover', takeover: true })
})

test('the injected safe marker wins over a takeover config fallback', () => {
  globalThis[BOOT_MARKER] = { filesTree: 'safe' }
  const { registrations } = mount({}, { filesTree: 'takeover' })
  assert.equal(registrations.tabTypes.filter((definition) => definition.kind === 'files').length, 0)
  assert.deepEqual(globalThis[STATE_MARKER], { filesTree: 'safe', takeover: false })
})

test('with no marker and no config the state reports safe', () => {
  // `null` rather than `undefined`: the helper's default parameter is the takeover config.
  const { registrations } = mount({}, null)
  assert.equal(registrations.tabTypes.filter((definition) => definition.kind === 'files').length, 0)
  assert.deepEqual(globalThis[STATE_MARKER], { filesTree: 'safe', takeover: false })
})

test('the state marker is a read-only getter', () => {
  globalThis[BOOT_MARKER] = { filesTree: 'takeover' }
  mount({}, {})
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, STATE_MARKER)
  assert.equal(typeof descriptor.get, 'function')
  assert.equal(descriptor.set, undefined, 'no setter is installed')
  assert.throws(() => {
    globalThis[STATE_MARKER] = { filesTree: 'safe', takeover: false }
  }, TypeError)
  assert.deepEqual(globalThis[STATE_MARKER], { filesTree: 'takeover', takeover: true })
})
