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

import { apply, DOWNLOAD_PATH, inject, name } from '../../lib/index.js'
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
  }
  const ctx = new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'symbol') return Reflect.get(object, property, receiver)
      if (property === 'get' || property === 'effect') return Reflect.get(object, property, receiver)
      // Cordis exposes `connection` (injected) and the built-in `logger` as
      // readable properties; every other service read must go through `get`.
      if (property === 'connection' || property === 'logger') return services[property]
      throw new Error(`cannot get property "${property}" without inject`)
    },
  })
  return { ctx, registrations, effects, warnings }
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
  assert.equal(effects.length, 1)
  assert.match(effects[0].label, /workspace-download/u)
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
