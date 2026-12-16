/**
 * Client-bundle contract test: the browser half is a DSH client bundle, so it must
 * register one factory through `window.__ModuleLoader__.load`, export the Cordis
 * plugin shape, and register the three download entries against the right seats.
 *
 * The bundle is executed with a fake loader and a fake `require`, which is enough
 * to prove the module contract without a browser: the real page supplies the same
 * factory/require pair from the shell's module table.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBrowserContext, createRemote, findAll, loadBundle, render } from './harness.mjs'

test('the bundle exports the object-form Cordis plugin', () => {
  const { registration, plugin, required } = loadBundle()
  assert.equal(registration.id, 'dsh-workspace-download')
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

test('applying the plugin fills both toolbar seats with download controls', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx)
  const { slots } = browser.registrations
  const actionSeats = slots.filter(({ registration }) => registration.name.endsWith('.actions'))
  assert.equal(actionSeats.length, 2)
  const files = actionSeats.find(({ registration }) => registration.name === 'sidebar.right.tab.files.actions')
  const document = actionSeats.find(({ registration }) => registration.name === 'sidebar.right.tab.document.actions')
  assert.ok(files !== undefined, 'file tree header seat')
  assert.ok(document !== undefined, 'preview toolbar seat')
  for (const entry of actionSeats) {
    const { registration } = entry
    assert.equal(registration.id, 'dsh-workspace-download')
    assert.equal(typeof registration.order, 'number')
    assert.equal(registration.locale, 'workspace-download')
    assert.equal(typeof registration.label, 'function')
  }
  assert.equal(files.registration.label(), '下载整个工作区（ZIP）')
  assert.equal(document.registration.label(), '下载当前文件')
})

test('applying the plugin registers the workspaceDownload page type', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx)
  const { tabTypes, slots } = browser.registrations
  assert.equal(tabTypes.length, 1)
  const [definition] = tabTypes
  assert.equal(definition.id, 'dsh-workspace-download')
  assert.equal(definition.kind, 'workspaceDownload')
  assert.equal(definition.priority, 'extension')
  assert.equal(typeof definition.title, 'function')
  assert.equal(definition.title(), '下载')
  assert.equal(definition.multiple, undefined, 'one page per kind and pane')
  assert.ok(Array.isArray(definition.guide) && definition.guide.length === 1)
  const [entry] = definition.guide
  assert.equal(entry.id, 'download')
  assert.equal(typeof entry.order, 'number')
  assert.equal(typeof entry.title, 'function')
  assert.equal(typeof entry.description, 'function')
  assert.equal(entry.title(), '下载文件')
  assert.equal(entry.description(), '从会话工作区下载文件或文件夹')
  // A page type recognizes no address.
  assert.equal(definition.patterns, undefined)
  assert.equal(definition.canOpen, undefined)

  const body = slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab')
  const chip = slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab.title')
  assert.ok(body !== undefined, 'page body seat')
  assert.ok(chip !== undefined, 'page chip title seat')
  // Keyed seats are addressed by `key`, never by `id`.
  assert.equal(body.registration.key, 'dsh-workspace-download')
  assert.equal(body.registration.id, undefined)
  assert.equal(chip.registration.key, 'dsh-workspace-download')
  assert.equal(typeof body.component, 'function')
  assert.equal(typeof chip.component, 'function')
})

test('the download page is registered from a scope that declares the Remote namespace', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx)
  const injection = browser.registrations.injections.find((entry) => entry.includes('remote.workspaceFiles'))
  assert.equal(injection, 'sidebarRightTabs,remote,remote.workspaceFiles')
  // The exported inject list stays the hard gate only.
  assert.deepEqual(plugin.inject, ['slots'])
})

test('the page body receives its listing face through the seat inject', () => {
  const { plugin } = loadBundle()
  const remote = { calls: [], workspaceFiles: { list: async () => ({ ok: true, value: { entries: [], truncated: false } }) } }
  const browser = createBrowserContext({ remote })
  plugin.apply(browser.ctx)
  const body = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab')
  const injected = body.registration.inject()
  assert.equal(typeof injected.listWorkspace, 'function')
})

test('the dictionaries are registered in both languages with identical keys', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx)
  const { localeRegistrations } = browser.registrations
  assert.equal(localeRegistrations.length, 1)
  const [{ namespace, dictionaries }] = localeRegistrations
  assert.equal(namespace, 'workspace-download')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh'])
  const zhKeys = Object.keys(dictionaries.zh).sort()
  const enKeys = Object.keys(dictionaries.en).sort()
  assert.deepEqual(enKeys, zhKeys, 'the two dictionaries carry the same keys')
  for (const dictionary of [dictionaries.zh, dictionaries.en]) {
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', `${key} is text`)
      assert.notEqual(value.trim(), '', `${key} is not empty`)
    }
  }
  // Every key the bundle looks up at render time exists in both dictionaries.
  const lookup = (key) => key
  const table = {
    ...dictionaries.zh,
    ...dictionaries.en,
  }
  for (const key of [
    'tab.title',
    'guide.title',
    'guide.description',
    'action.download',
    'action.downloading',
    'action.downloadWorkspace',
    'action.downloadFile',
    'action.refresh',
    'action.retry',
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
    'error.invalidParams',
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
  ]) {
    assert.equal(typeof table[lookup(key)], 'string', `missing copy key: ${key}`)
  }
})

test('apply never throws and degrades when optional services are missing', () => {
  const { plugin } = loadBundle()
  for (const services of [
    { locale: false },
    { sidebarRightTabs: false },
    { remote: false },
    { locale: false, sidebarRightTabs: false, remote: false },
  ]) {
    const browser = createBrowserContext({ services })
    assert.doesNotThrow(() => plugin.apply(browser.ctx))
    // The two toolbar entries never depend on the optional services.
    const toolbarSeats = browser.registrations.slots
      .map(({ registration }) => registration.name)
      .filter((name) => name.endsWith('.actions'))
    assert.deepEqual(toolbarSeats.sort(), [
      'sidebar.right.tab.document.actions',
      'sidebar.right.tab.files.actions',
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

test('the download page waits for the workspace files namespace', async () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext({ services: { remote: false } })
  plugin.apply(browser.ctx)
  // Only the page waits; the two toolbar entries are already registered.
  assert.equal(browser.registrations.tabTypes.length, 0)
  const actionSeats = browser.registrations.slots
    .filter(({ registration }) => registration.name.endsWith('.actions'))
  assert.equal(actionSeats.length, 2)
  assert.ok(
    browser.registrations.pending.includes('sidebarRightTabs,remote,remote.workspaceFiles'),
    'the page scope is parked until the namespace arrives',
  )

  const remote = createRemote()
  browser.provide('remote', remote)
  assert.equal(browser.registrations.tabTypes.length, 1, 'the page registers once the namespace arrives')
  const body = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab')
  const { listWorkspace } = body.registration.inject()
  const signal = new AbortController().signal
  const listed = await listWorkspace('session-1', '/workspace', signal)
  assert.equal(listed.ok, true)
  assert.deepEqual(remote.calls[0], { sessionId: 'session-1', path: '/workspace', signal })
})

test('the page never reads the Remote namespace without declaring it', async () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext({ strictRemote: true })
  plugin.apply(browser.ctx)
  // The un-injected root context throws on the namespace property, like Cordis does.
  assert.throws(() => browser.ctx.remote.workspaceFiles, /without inject/)
  const body = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab')
  assert.ok(body !== undefined, 'the page registered from its declared child scope')
  const { listWorkspace } = body.registration.inject()
  const listed = await listWorkspace('session-1', '/workspace', undefined)
  assert.equal(listed.ok, true, 'the declared child scope can read the namespace')
})

test('the toolbar entries register while the namespace is missing', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext({ services: { workspaceFiles: false } })
  plugin.apply(browser.ctx)
  const actionSeats = browser.registrations.slots
    .filter(({ registration }) => registration.name.endsWith('.actions'))
  assert.equal(actionSeats.length, 2)
  assert.equal(browser.registrations.tabTypes.length, 0)
  assert.ok(browser.registrations.pending.includes('sidebarRightTabs,remote,remote.workspaceFiles'))
})

test('the registered slot components render without a browser', () => {
  const { plugin } = loadBundle()
  const browser = createBrowserContext()
  plugin.apply(browser.ctx)
  const t = (key) => `copy:${key}`
  const standard = { sessionId: 'session-1', t, useSessions: () => undefined }
  const files = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.tab.files.actions')
  const documentAction = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.tab.document.actions')
  const filesElement = findAll(render(files.component({ ...standard, absolutePath: '/workspace/demo' })), 'Button')[0]
  const documentElement = findAll(render(documentAction.component({ ...standard, absolutePath: '/workspace/demo/notes.md' })), 'Button')[0]
  assert.equal(filesElement.type, 'Button')
  assert.equal(documentElement.type, 'Button')
  assert.equal(filesElement.props['data-workspace-download'], 'action')
  assert.equal(filesElement.props['aria-busy'], 'false')
  // The file tree seat always hands the workspace root, so the control says so.
  assert.equal(filesElement.props.children, 'copy:action.downloadWorkspace')
  assert.equal(filesElement.props['aria-label'], 'copy:action.downloadWorkspace')
  assert.equal(filesElement.props.title, 'copy:action.downloadWorkspace')
  assert.equal(documentElement.props['aria-label'], 'copy:action.downloadFile')
  assert.equal(typeof filesElement.props.onClick, 'function')

  const body = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab')
  const pane = render(body.component({
    ...standard,
    useSessions: (selector) => selector({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
    useTabInfo: () => ({ tab: { signal: new AbortController().signal, title: '下载' } }),
    listWorkspace: async () => ({ ok: true, value: { entries: [], truncated: false } }),
  }))
  assert.equal(pane.type, 'div')
  assert.equal(pane.props['data-workspace-download'], 'pane')
  assert.equal(pane.props['data-path'], '/workspace/demo')

  const chip = browser.registrations.slots.find(({ registration }) => registration.name === 'sidebar.right.pane.tab.title')
  const title = render(chip.component({ ...standard, useTabInfo: () => ({ tab: { title: '下载' } }) }))
  assert.equal(title[0].type, 'IconDownloadOutlineRegular')
  assert.equal(title[1], '下载')
})
