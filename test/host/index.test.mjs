/**
 * Plugin entry tests.
 *
 * These pin the Cordis shape and the all-or-nothing startup contract
 * (SPEC.md §4.4, AGENTS.md hard constraint 1): the route is registered exactly
 * once with the right contract, the disposer is held by `ctx.effect`, and a
 * missing service only warns instead of throwing.
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  apply,
  BOOT_MARKER_GLOBAL,
  configuredByteLimit,
  configuredCompression,
  configuredLimits,
  configuredMaxEntries,
  configuredPrecheck,
  DOWNLOAD_PATH,
  FILES_TREE_MODES,
  filesTreeMode,
  inject,
  isAcceptedFilesTreeValue,
  name,
} from '../../lib/index.js'
import {
  MAX_CONFIGURED_BYTES,
  MAX_CONFIGURED_ENTRIES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
} from '../../lib/download-route.js'
import { serviceOf } from '../../lib/services.js'
import { createFakeContext, createLocalFs } from './support/local-fs.mjs'

/**
 * Build a Cordis-like host context that records route registration, effects, and
 * warnings.
 *
 * The context is strict on purpose: like Cordis, a property read of a service the
 * plugin did not declare throws `cannot get property "x" without inject`, so a
 * regression to property access fails here instead of only in a real instance.
 * `get`/`inject`/`effect`/`logger`/`on` and the injected `connection` are the
 * only readable properties.
 */
function fakeHost(options = {}) {
  const registrations = []
  const effects = []
  const warnings = []
  const listeners = new Map()
  const services = {
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    ...(options.sessionPersistence === undefined ? {} : { sessionPersistence: options.sessionPersistence }),
    ...(options.workspaceRoot === undefined ? {} : { sandboxPolicy: { workspaceRoot: options.workspaceRoot } }),
    logger: { warn: (message) => warnings.push(message) },
  }
  const hasConnection = 'connection' in options
  if (hasConnection) services.connection = options.connection
  else services.connection = {
    fetch: {
      register: (route) => {
        registrations.push(route)
        return async () => {}
      },
    },
  }
  const target = {
    get: (serviceName) => services[serviceName],
    effect: (factory, label) => {
      effects.push({ label, disposer: factory() })
    },
    // Built-in Cordis event subscription: `ctx.on(event, listener)` needs no
    // inject declaration and returns its disposer.
    on: (event, listener) => {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => {
        const at = rows.indexOf(listener)
        if (at >= 0) rows.splice(at, 1)
      }
    },
  }
  const ctx = new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'symbol') return Reflect.get(object, property, receiver)
      if (property === 'get' || property === 'effect' || property === 'on') return Reflect.get(object, property, receiver)
      // Cordis exposes `connection` (injected) and the built-in `logger` as
      // readable properties; every other service read must go through `get`.
      if (property === 'connection' || property === 'logger') return services[property]
      throw new Error(`cannot get property "${property}" without inject`)
    },
  })
  /**
   * Emit `webserver/index-inject` the way the web server does on every index
   * render: one fresh table, every listener may append rows.
   * @returns the rows the listeners pushed.
   */
  const collectIndexInjections = () => {
    const table = []
    for (const listener of listeners.get('webserver/index-inject') ?? []) listener(table)
    return table
  }
  return { ctx, registrations, effects, warnings, listeners, collectIndexInjections }
}

test('the plugin exports the Cordis shape', () => {
  assert.equal(name, 'workspace-download')
  assert.deepEqual(inject, ['connection'])
  assert.equal(DOWNLOAD_PATH, '/api/workspace.download')
  assert.equal(typeof apply, 'function')
})

test('apply registers the authenticated GET/HEAD route through ctx.effect', async () => {
  const workspace = await mkdtempWorkspace()
  const { ctx, registrations, effects } = fakeHost({ fs: createLocalFs({ cwd: workspace }) })
  apply(ctx)
  assert.equal(registrations.length, 1)
  assert.deepEqual(effects.map((effect) => effect.label).sort(), [
    'workspace-download: boot marker',
    'workspace-download: download route',
  ])
  const [route] = registrations
  assert.equal(route.path, '/api/workspace.download')
  assert.deepEqual([...route.methods], ['GET', 'HEAD'])
  assert.equal(route.requestBody, 'buffered')
  assert.equal(typeof route.fetch, 'function')
})

test('the registered handler serves a real file from the session workspace', async () => {
  const workspace = await mkdtempWorkspace()
  await writeFile(join(workspace, 'hello.txt'), 'hello route\n')
  const { ctx, registrations } = fakeHost({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: (id) => (id === 'session-1' ? { header: { id, cwd: workspace } } : undefined) },
    workspaceRoot: workspace,
  })
  apply(ctx)
  const request = new Request(
    `http://127.0.0.1${DOWNLOAD_PATH}?sessionId=session-1&path=${encodeURIComponent(join(workspace, 'hello.txt'))}`,
  )
  const response = await registrations[0].fetch(request)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'hello route\n')
})

test('a missing connection service only warns', () => {
  const { ctx, warnings } = fakeHost({ connection: undefined, fs: createLocalFs() })
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /connection fetch registry is unavailable/u)
})

test('a missing fetch registry only warns', () => {
  const { ctx, warnings } = fakeHost({ connection: {}, fs: createLocalFs() })
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /fetch registry is unavailable/u)
})

test('apply registers even without a filesystem service', async () => {
  // Registration is decoupled from activation order: a deployment that mounts `fs`
  // after this plugin still gets a working route, and a request without `fs`
  // answers a clean 500 instead of a missing route.
  const { ctx, registrations, warnings } = fakeHost()
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(registrations.length, 1)
  assert.equal(warnings.length, 0)
  const handler = registrations[0].fetch
  const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
  url.searchParams.set('sessionId', 'session-1')
  url.searchParams.set('path', 'a.txt')
  const response = await handler(new Request(url))
  assert.equal(response.status, 500)
  assert.equal((await response.json()).error, 'read-failed')
})

test('apply never throws without any context at all', () => {
  assert.doesNotThrow(() => apply(undefined))
  assert.doesNotThrow(() => apply({}))
  assert.doesNotThrow(() => apply({ logger: { warn: () => { throw new Error('logger exploded') } } }))
})

test('serviceOf returns undefined for a context without get', () => {
  // Cordis always exposes `get`, so the guard only protects against a broken or
  // partial context; it must degrade instead of throwing.
  assert.equal(serviceOf(undefined, 'fs'), undefined)
  assert.equal(serviceOf(null, 'fs'), undefined)
  assert.equal(serviceOf({}, 'fs'), undefined)
  assert.equal(serviceOf({ get: () => undefined }, 'fs'), undefined)
  assert.equal(serviceOf({ get: () => ({ name: 'fs' }) }, 'fs').name, 'fs')
  assert.equal(
    serviceOf(
      {
        get: () => {
          throw new Error('service lookup exploded')
        },
      },
      'fs',
    ),
    undefined,
  )
})

test('a throwing logger does not break startup', () => {
  const { ctx, registrations } = fakeHost({ connection: {} })
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(registrations.length, 0)
})

/** Create one isolated workspace directory. */
async function mkdtempWorkspace() {
  const base = await mkdtemp(join(tmpdir(), 'entry-test-'))
  const workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })
  return workspace
}

test('the plugin never reads a service property Cordis did not inject', async () => {
  // Cordis throws `cannot get property "x" without inject` for an undeclared
  // service read; `createFakeContext` reproduces that. Driving apply plus every
  // request path through it is the regression fence for the QA finding that the
  // route failed to activate in a real instance.
  const workspace = await mkdtempWorkspace()
  await writeFile(join(workspace, 'hello.txt'), 'hello strict\n')
  await mkdir(join(workspace, 'docs'), { recursive: true })
  await writeFile(join(workspace, 'docs', 'inner.txt'), 'inner\n')
  const outside = await mkdtemp(join(tmpdir(), 'entry-outside-'))
  await writeFile(join(outside, 'secret.txt'), 'secret\n')
  const registrations = []
  const fetched = []
  const ctx = createFakeContext({
    fs: createLocalFs({ cwd: workspace }),
    sessions: { get: (id) => (id === 'session-1' ? { header: { id, cwd: workspace } } : undefined) },
    sessionPersistence: { stat: async (id) => (id === 'cold' ? { header: { cwd: workspace } } : undefined) },
    workspaceRoot: workspace,
    logger: { warn: (message) => fetched.push({ warning: message }) },
  })
  ctx.effect = (factory, label) => fetched.push({ label, disposer: factory() })
  // The declared `connection` service is the one property Cordis allows.
  const connection = {
    fetch: {
      register: (route) => {
        registrations.push(route)
        return async () => {}
      },
    },
  }
  const baseGet = ctx.get
  ctx.get = (serviceName) => (serviceName === 'connection' ? connection : baseGet(serviceName))
  const host = new Proxy(ctx, {
    get(target, property, receiver) {
      if (property === 'connection') return connection
      const value = Reflect.get(target, property, receiver)
      if (typeof value === 'function') return value.bind(target)
      return value
    },
  })
  assert.doesNotThrow(() => apply(host))
  assert.equal(registrations.length, 1)

  const handler = registrations[0].fetch
  /** Build one download request against the strict context. */
  const request = (params, method = 'GET') => {
    const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
    return new Request(url, { method })
  }

  const file = await handler(request({ sessionId: 'session-1', path: join(workspace, 'hello.txt') }))
  assert.equal(file.status, 200)
  assert.equal(await file.text(), 'hello strict\n')

  const cold = await handler(request({ sessionId: 'cold', path: 'hello.txt' }))
  assert.equal(cold.status, 200, 'a cold session resolves through ctx.get("sessionPersistence")')

  const zip = await handler(request({ sessionId: 'session-1', path: 'docs' }, 'HEAD'))
  assert.equal(zip.status, 200)
  assert.equal(zip.headers.get('content-type'), 'application/zip')

  const refused = await handler(request({ sessionId: 'session-1', path: outside }))
  assert.equal(refused.status, 403)

  const badParams = await handler(request({}))
  assert.equal(badParams.status, 400)
})


test('the boot marker defaults to safe and rides ctx.effect', () => {
  const { ctx, effects, collectIndexInjections } = fakeHost()
  apply(ctx)
  const markerEffect = effects.find((effect) => effect.label === 'workspace-download: boot marker')
  assert.ok(markerEffect !== undefined, 'the marker listener is held by ctx.effect')
  assert.deepEqual(collectIndexInjections(), [
    { kind: 'global', name: BOOT_MARKER_GLOBAL, value: { filesTree: 'safe', precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' } },
  ])
  assert.equal(BOOT_MARKER_GLOBAL, '__DSH_WORKSPACE_DOWNLOAD__')
})

test('the boot marker carries the configured filesTree mode', () => {
  const { ctx, collectIndexInjections } = fakeHost()
  apply(ctx, { filesTree: 'takeover' })
  assert.deepEqual(collectIndexInjections(), [
    { kind: 'global', name: '__DSH_WORKSPACE_DOWNLOAD__', value: { filesTree: 'takeover', precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' } },
  ])
})

test('an unknown filesTree value falls back to safe with a warning', () => {
  const { ctx, warnings, collectIndexInjections } = fakeHost()
  assert.doesNotThrow(() => apply(ctx, { filesTree: 'bogus' }))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /filesTree config value is not one of safe\|takeover/u)
  assert.deepEqual(collectIndexInjections(), [
    { kind: 'global', name: '__DSH_WORKSPACE_DOWNLOAD__', value: { filesTree: 'safe', precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' } },
  ])
})

test('the marker is emitted fresh on every index render', () => {
  const { ctx, collectIndexInjections } = fakeHost()
  apply(ctx, { filesTree: 'takeover' })
  const first = collectIndexInjections()
  const second = collectIndexInjections()
  assert.notEqual(first, second, 'each render gets its own table')
  assert.deepEqual(second, [{ kind: 'global', name: '__DSH_WORKSPACE_DOWNLOAD__', value: { filesTree: 'takeover', precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024, compression: 'deflate' } }])
})

test('a context without ctx.on still registers the route and only warns', () => {
  const registrations = []
  const warnings = []
  const ctx = {
    get: (serviceName) => (serviceName === 'connection'
      ? { fetch: { register: (route) => { registrations.push(route); return async () => {} } } }
      : undefined),
    effect: (factory, label) => {
      const disposer = factory()
      if (label === 'workspace-download: boot marker') {
        throw new Error('cannot get property "on" without inject')
      }
      return disposer
    },
    logger: { warn: (message) => warnings.push(message) },
  }
  assert.doesNotThrow(() => apply(ctx, { filesTree: 'takeover' }))
  assert.equal(registrations.length, 1, 'the download route still registers')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /boot marker could not be registered/u)
})

test('filesTreeMode accepts only safe and takeover', () => {
  assert.deepEqual(FILES_TREE_MODES, ['safe', 'takeover'])
  assert.equal(filesTreeMode(undefined), 'safe')
  assert.equal(filesTreeMode(null), 'safe')
  assert.equal(filesTreeMode({}), 'safe')
  assert.equal(filesTreeMode({ filesTree: 'safe' }), 'safe')
  assert.equal(filesTreeMode({ filesTree: 'takeover' }), 'takeover')
  assert.equal(filesTreeMode({ filesTree: 'TAKEOVER' }), 'safe')
  assert.equal(filesTreeMode({ filesTree: 1 }), 'safe')
  assert.equal(isAcceptedFilesTreeValue(undefined), true)
  assert.equal(isAcceptedFilesTreeValue('safe'), true)
  assert.equal(isAcceptedFilesTreeValue('takeover'), true)
  assert.equal(isAcceptedFilesTreeValue('other'), false)
})

// --- v0.5.0 §2.13: maxEntries configuration ---------------------------------

test('configuredMaxEntries validates 1..65535 and falls back with a warning', () => {
  const { ctx, warnings } = fakeHost()
  assert.equal(configuredMaxEntries(ctx, undefined), MAX_ENTRIES)
  assert.equal(configuredMaxEntries(ctx, {}), MAX_ENTRIES)
  assert.equal(warnings.length, 0)
  assert.equal(configuredMaxEntries(ctx, { maxEntries: 1 }), 1)
  assert.equal(configuredMaxEntries(ctx, { maxEntries: 500 }), 500)
  assert.equal(configuredMaxEntries(ctx, { maxEntries: MAX_CONFIGURED_ENTRIES }), MAX_CONFIGURED_ENTRIES)
  assert.equal(warnings.length, 0, 'valid values never warn')
  for (const invalid of [0, -1, 65536, 1.5, '500', Number.NaN, null]) {
    const before = warnings.length
    assert.equal(configuredMaxEntries(ctx, { maxEntries: invalid }), MAX_ENTRIES, JSON.stringify(invalid))
    assert.equal(warnings.length, before + 1, JSON.stringify(invalid))
    assert.match(warnings.at(-1), /maxEntries config value must be an integer between 1 and 65535/u)
  }
})

test('apply passes config.maxEntries to the route handler', async () => {
  const workspace = await mkdtempWorkspace()
  for (let index = 0; index < 4; index += 1) await writeFile(join(workspace, `f${index}.txt`), 'x')
  /** Build a strict host around the workspace with four files. */
  function host() {
    return fakeHost({
      fs: createLocalFs({ cwd: workspace }),
      sessions: { get: () => ({ header: { cwd: workspace } }) },
      workspaceRoot: workspace,
    })
  }
  /** Issue a HEAD zip request through the registered route. */
  async function head(hosted) {
    const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
    url.searchParams.set('sessionId', 's')
    url.searchParams.set('path', workspace)
    url.searchParams.set('kind', 'zip')
    return hosted.registrations[0].fetch(new Request(url, { method: 'HEAD' }))
  }
  // cap of 3 refuses the four-entry archive, with limit = 3.
  const capped = host()
  apply(capped.ctx, { maxEntries: 3 })
  assert.equal(capped.warnings.length, 0)
  const refused = await head(capped)
  assert.equal(refused.status, 413)
  const cappedBody = await capped.registrations[0].fetch(
    new Request(`http://127.0.0.1${DOWNLOAD_PATH}?sessionId=s&path=${encodeURIComponent(workspace)}&kind=zip`),
  )
  assert.equal(cappedBody.status, 413)
  assert.equal((await cappedBody.json()).limit, 3)
  // cap of 4 admits exactly four entries.
  const exact = host()
  apply(exact.ctx, { maxEntries: 4 })
  assert.equal((await head(exact)).status, 200)
  // No config, or an invalid config, keeps the default 20000 (and warns for the latter).
  const defaulted = host()
  apply(defaulted.ctx)
  assert.equal(defaulted.warnings.length, 0)
  assert.equal((await head(defaulted)).status, 200)
  const invalid = host()
  apply(invalid.ctx, { maxEntries: 0 })
  assert.equal(invalid.warnings.length, 1)
  assert.match(invalid.warnings[0], /maxEntries/u)
  assert.equal((await head(invalid)).status, 200)
})

test('apply still registers the boot marker alongside a maxEntries config', () => {
  const { ctx, warnings } = fakeHost({ fs: createLocalFs() })
  assert.doesNotThrow(() => apply(ctx, { filesTree: 'takeover', maxEntries: 7 }))
  assert.equal(warnings.length, 0)
})

// --- v0.6.0 §2.14: maxFileBytes / maxTotalBytes configuration ----------------

test('configuredByteLimit validates 1..2^53-1 and falls back with a warning', () => {
  const { ctx, warnings } = fakeHost()
  assert.equal(configuredByteLimit(ctx, undefined, 'maxFileBytes', MAX_FILE_BYTES), MAX_FILE_BYTES)
  assert.equal(configuredByteLimit(ctx, {}, 'maxTotalBytes', MAX_TOTAL_BYTES), MAX_TOTAL_BYTES)
  assert.equal(warnings.length, 0)
  assert.equal(configuredByteLimit(ctx, { maxFileBytes: 1 }, 'maxFileBytes', MAX_FILE_BYTES), 1)
  assert.equal(configuredByteLimit(ctx, { maxFileBytes: 1024 }, 'maxFileBytes', MAX_FILE_BYTES), 1024)
  assert.equal(configuredByteLimit(ctx, { maxTotalBytes: MAX_CONFIGURED_BYTES }, 'maxTotalBytes', MAX_TOTAL_BYTES), MAX_CONFIGURED_BYTES)
  assert.equal(warnings.length, 0, 'valid values never warn')
  for (const invalid of [0, -1, 1.5, '1024', Number.NaN, null, MAX_CONFIGURED_BYTES + 1]) {
    const before = warnings.length
    assert.equal(configuredByteLimit(ctx, { maxFileBytes: invalid }, 'maxFileBytes', MAX_FILE_BYTES), MAX_FILE_BYTES, JSON.stringify(invalid))
    assert.equal(warnings.length, before + 1, JSON.stringify(invalid))
    assert.match(warnings.at(-1), /maxFileBytes config value must be an integer between 1 and 9007199254740991/u)
  }
})

test('configuredLimits resolves all three caps independently', () => {
  const { ctx, warnings } = fakeHost()
  assert.deepEqual(configuredLimits(ctx, undefined), {
    maxEntries: MAX_ENTRIES,
    maxFileBytes: MAX_FILE_BYTES,
    maxTotalBytes: MAX_TOTAL_BYTES,
  })
  assert.equal(warnings.length, 0)
  assert.deepEqual(configuredLimits(ctx, { maxEntries: 5, maxFileBytes: 100, maxTotalBytes: 200 }), {
    maxEntries: 5,
    maxFileBytes: 100,
    maxTotalBytes: 200,
  })
  assert.equal(warnings.length, 0)
  // An invalid byte cap falls back on its own without disturbing the others.
  assert.deepEqual(configuredLimits(ctx, { maxEntries: 7, maxFileBytes: 0, maxTotalBytes: 300 }), {
    maxEntries: 7,
    maxFileBytes: MAX_FILE_BYTES,
    maxTotalBytes: 300,
  })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /maxFileBytes/u)
})

test('apply passes maxFileBytes and maxTotalBytes to the route handler', async () => {
  const workspace = await mkdtempWorkspace()
  await writeFile(join(workspace, 'five.txt'), '12345')
  await writeFile(join(workspace, 'one.txt'), '1')
  await writeFile(join(workspace, 'two.txt'), '22')
  /** Build a strict host around the workspace. */
  function host() {
    return fakeHost({
      fs: createLocalFs({ cwd: workspace }),
      sessions: { get: () => ({ header: { cwd: workspace } }) },
      workspaceRoot: workspace,
    })
  }
  /** Issue a GET through the registered route. */
  async function get(hosted, params) {
    const url = new URL(`http://127.0.0.1${DOWNLOAD_PATH}`)
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
    return hosted.registrations[0].fetch(new Request(url))
  }
  // maxFileBytes = 4 refuses the five-byte file with limit 4.
  const fileCapped = host()
  apply(fileCapped.ctx, { maxFileBytes: 4 })
  assert.equal(fileCapped.warnings.length, 0)
  const refused = await get(fileCapped, { sessionId: 's', path: 'five.txt' })
  assert.equal(refused.status, 413)
  assert.equal((await refused.json()).limit, 4)
  assert.equal((await get(fileCapped, { sessionId: 's', path: 'one.txt' })).status, 200)
  // maxTotalBytes = 2 refuses the three-byte directory archive with limit 2.
  const totalCapped = host()
  apply(totalCapped.ctx, { maxTotalBytes: 2 })
  assert.equal(totalCapped.warnings.length, 0)
  const dirRefused = await get(totalCapped, { sessionId: 's', path: '.', kind: 'zip' })
  assert.equal(dirRefused.status, 413)
  assert.equal((await dirRefused.json()).limit, 2)
  // Invalid values warn and keep the defaults: the five-byte file and three-byte
  // directory both fit the default caps.
  const invalid = host()
  apply(invalid.ctx, { maxFileBytes: 0, maxTotalBytes: '2' })
  assert.equal(invalid.warnings.length, 2)
  assert.match(invalid.warnings[0], /maxFileBytes/u)
  assert.match(invalid.warnings[1], /maxTotalBytes/u)
  assert.equal((await get(invalid, { sessionId: 's', path: 'five.txt' })).status, 200)
  assert.equal((await get(invalid, { sessionId: 's', path: '.', kind: 'zip' })).status, 200)
})

// --- v0.8.0: config warnings reach the console as well as the plugin logger ------

test('an invalid config value warns through the plugin logger and mirrors to console.warn', () => {
  const { ctx } = fakeHost()
  const logged = []
  const consoleCalls = []
  ctx.logger.warn = (message) => logged.push(message)
  const previous = console.warn
  console.warn = (message) => consoleCalls.push(message)
  try {
    assert.equal(configuredMaxEntries(ctx, { maxEntries: 0 }), MAX_ENTRIES)
    assert.equal(configuredByteLimit(ctx, { maxFileBytes: 0 }, 'maxFileBytes', MAX_FILE_BYTES), MAX_FILE_BYTES)
  } finally {
    console.warn = previous
  }
  assert.equal(logged.length, 2, 'the plugin logger still receives the warning')
  assert.match(logged[0], /maxEntries config value must be an integer between 1 and 65535/u)
  assert.equal(consoleCalls.length, 2, 'the console mirror is written once per warning')
  assert.match(consoleCalls[0], /^\[workspace-download\] the maxEntries config value/u)
  assert.match(consoleCalls[1], /^\[workspace-download\] the maxFileBytes config value/u)
})

test('a throwing console.warn does not break configuration resolution', () => {
  const { ctx, warnings } = fakeHost()
  const previous = console.warn
  console.warn = () => { throw new Error('console exploded') }
  try {
    assert.doesNotThrow(() => configuredMaxEntries(ctx, { maxEntries: 0 }))
  } finally {
    console.warn = previous
  }
  assert.equal(warnings.length, 1)
  assert.equal(configuredMaxEntries(ctx, { maxEntries: 0 }), MAX_ENTRIES)
})

// --- v0.9.0: precheck thresholds and default compression config -------------------

test('configuredPrecheck validates positive integers and falls back with warnings', () => {
  const { ctx, warnings } = fakeHost()
  assert.deepEqual(configuredPrecheck(ctx, undefined), { precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024 })
  assert.deepEqual(configuredPrecheck(ctx, {}), { precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024 })
  assert.equal(warnings.length, 0)
  assert.deepEqual(configuredPrecheck(ctx, { precheckEntries: 100, precheckBytes: 1024 }), { precheckEntries: 100, precheckBytes: 1024 })
  assert.equal(warnings.length, 0, 'valid values never warn')
  for (const invalid of [0, -1, 1.5, '100', null, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const before = warnings.length
    assert.deepEqual(configuredPrecheck(ctx, { precheckEntries: invalid, precheckBytes: invalid }), { precheckEntries: 5000, precheckBytes: 1024 * 1024 * 1024 }, JSON.stringify(invalid))
    assert.equal(warnings.length, before + 2, JSON.stringify(invalid))
    assert.match(warnings.at(-2), /precheckEntries config value must be a positive integer; using 5000/u)
    assert.match(warnings.at(-1), /precheckBytes config value must be a positive integer; using 1073741824/u)
  }
})

test('configuredCompression accepts deflate|store and falls back with a warning', () => {
  const { ctx, warnings } = fakeHost()
  assert.equal(configuredCompression(ctx, undefined), 'deflate')
  assert.equal(configuredCompression(ctx, {}), 'deflate')
  assert.equal(warnings.length, 0)
  assert.equal(configuredCompression(ctx, { compression: 'store' }), 'store')
  assert.equal(configuredCompression(ctx, { compression: 'deflate' }), 'deflate')
  assert.equal(warnings.length, 0, 'valid values never warn')
  assert.equal(configuredCompression(ctx, { compression: 'gzip' }), 'deflate')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /compression config value is not one of deflate\|store; using deflate/u)
})

test('the boot marker carries the configured precheck thresholds and compression', () => {
  const { ctx, collectIndexInjections } = fakeHost()
  apply(ctx, { precheckEntries: 1000, precheckBytes: 2048, compression: 'store' })
  assert.deepEqual(collectIndexInjections(), [{
    kind: 'global',
    name: '__DSH_WORKSPACE_DOWNLOAD__',
    value: { filesTree: 'safe', precheckEntries: 1000, precheckBytes: 2048, compression: 'store' },
  }])
})
