/**
 * Composition compatibility test: our bundle and the shipped sidebar bundles must
 * be able to activate in ONE client composition.
 *
 * This is the regression test for a real outage: the takeover tree declared
 * `sidebar.right.tab.files.actions` as a child slot, the shipped
 * `ui-sidebar-files` package declares the same slot, and the slot runtime throws
 * `slot "…" is already declared (by …)`. Client boot is all-or-nothing, so that
 * single throw left the whole page unable to boot ("web boot: 1 entry did not
 * activate").
 *
 * The test drives the real bundles through a slot registry that enforces the same
 * declaration rule as the shipped one (`registerFactory` in the Web shell):
 * declaring a child slot twice throws.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const OURS = path.join(ROOT, 'client', 'client.js')
// The shipped `@deepseek-ai/*` packages the bundle composes with. Locally that is the
// Pod's DSH installation; CI installs the same package(s) from npm and points here.
const SHIPPED = process.env.DSH_SHIPPED_DIR ?? '/opt/clawmanager-dsh/node_modules/@deepseek-ai'
/**
 * The shipped bundle whose SLOT DECLARATION this plugin must not repeat.
 *
 * `ui-sidebar-files` is the one that declares `sidebar.right.tab.files.actions`; the
 * outage happened when the takeover tree declared it too. `ui-sidebar-right` and
 * `ui-sidebar-documentpreview` are absent because they need a live layout/Remote
 * adapter to activate, and this plugin never declares a seat either of them owns — it
 * only registers entries into them, which the slot runtime allows repeatedly.
 */
const SHIPPED_SIDEBAR = [`${SHIPPED}/dsh-client-ui-sidebar-files/lib/client.js`]

/** React stand-ins: elements stay plain data, hooks are inert. */
function fakeReact() {
  /** Minimal class-component base so the render boundary's class definition is real. */
  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }

    setState(next) {
      this.state = Object.assign({}, this.state, typeof next === 'function' ? next(this.state) : next)
    }
  }
  Component.prototype.isReactComponent = {}
  return {
    Component,
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [initial, () => {}],
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore: () => undefined,
    Fragment: 'Fragment',
    createContext: () => ({ Provider: 'Provider', Consumer: 'Consumer' }),
    useContext: () => undefined,
    memo: (component) => component,
    lazy: (factory) => factory,
    forwardRef: (component) => component,
  }
}

/** Slot registry that enforces the shipped duplicate-declaration rule. */
function createSlotRegistry() {
  const declared = new Map()
  const entries = []
  return {
    entries,
    declared,
    register(options, component) {
      for (const name of Object.keys(options.children ?? {})) {
        if (declared.has(name)) {
          throw new Error(`slot "${name}" is already declared (by ${declared.get(name)})`)
        }
        declared.set(name, options.id ?? options.key ?? options.name)
      }
      entries.push({ options, component })
      return () => {}
    },
    inject(_name, callback) {
      return callback()
    },
    renderSlot(name) {
      if (!declared.has(name)) throw new Error(`slot "${name}" is not declared`)
      return null
    },
  }
}

/** Load one client bundle and return the plugin object its factory exported. */
function loadPlugin(bundlePath, requireImpl) {
  const registrations = []
  const window = { __ModuleLoader__: { load: (registration) => registrations.push(registration) } }
  const source = readFileSync(bundlePath, 'utf8')
  new Function('window', source)(window)
  assert.equal(registrations.length, 1, `${bundlePath} registers one factory`)
  return registrations[0].factory(requireImpl)
}

/** A callable, chainable stand-in for a schema builder: every access returns itself. */
function createZodStub() {
  const stub = new Proxy(function schema() {}, {
    get: () => stub,
    apply: () => stub,
    construct: () => stub,
  })
  return stub
}

/** Require implementation shared by the bundles under test. */
function createRequire() {
  const react = fakeReact()
  const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'Fragment' }
  const primitives = new Proxy({}, { get: (_target, key) => (typeof key === 'string' ? key : undefined) })
  return (specifier) => {
    if (specifier === 'react') return react
    if (specifier === 'react/jsx-runtime') return jsx
    if (specifier === 'react-dom') return { createPortal: (node) => node }
    if (specifier === '@deepseek-ai/dsh-client-ui-dockkit') return {}
    if (specifier === 'zod') return createZodStub()
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    if (specifier === '@deepseek-ai/dsh-client-store') {
      // Only the shape the shipped bundles touch at activation time matters here:
      // `defineStore` returns a handle the slot registration declares.
      const defineStore = (spec) => {
        let state = spec.init()
        const actions = {}
        for (const [name, action] of Object.entries(spec.actions ?? {})) {
          actions[name] = (...args) => { state = action(state, ...args) }
        }
        return { actions, getSnapshot: () => state, subscribe: () => () => {}, store: {} }
      }
      return {
        defineStore,
        createSnapshotStore: (initial) => ({
          get: () => initial,
          set: () => {},
          store: { getSnapshot: () => initial, subscribe: () => () => {} },
          useStore: (selector) => selector(initial),
        }),
        notifySubscribers: () => {},
      }
    }
    if (specifier === '@deepseek-ai/cordis') return { Context: class {}, Service: class {} }
    throw new Error(`unexpected require: ${specifier}`)
  }
}

test('the takeover tree never re-declares the shipped files action seat', () => {
  const plugin = loadPlugin(OURS, createRequire())
  const slots = createSlotRegistry()
  const ctx = {
    slots,
    locale: { register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: {},
    remote: { workspaceFiles: { list: async () => ({ entries: [], truncated: false }), changes: () => {} } },
    'remote.workspaceFiles': { list: async () => ({ entries: [], truncated: false }), changes: () => {} },
    inject: (_names, callback) => callback(ctx),
    get: (name) => ctx[name],
    effect: (callback) => callback(),
    on: () => () => {},
  }
  plugin.apply(ctx, { filesTree: 'takeover' })
  const treeEntry = slots.entries.find((entry) => entry.options.key === 'dsh-workspace-download/files')
  assert.ok(treeEntry !== undefined, 'the tree body seat is registered')
  assert.equal(treeEntry.options.children, undefined, 'the tree body declares no child slot')
})

test('our bundle and the shipped files bundle activate in one composition', () => {
  const slots = createSlotRegistry()
  const context = {
    slots,
    locale: { register: () => () => {}, bind: () => (key) => key },
    shortcuts: { register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { tabsIn: () => [] },
    remote: { workspaceFiles: { list: async () => ({ entries: [], truncated: false }), changes: () => ({}) } },
    'remote.workspaceFiles': { list: async () => ({ entries: [], truncated: false }), changes: () => ({}) },
    inject: (_names, callback) => callback(context),
    get: (name) => context[name],
    effect: (callback) => callback(),
    on: () => () => {},
    provide: () => {},
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  }

  const shipped = SHIPPED_SIDEBAR.map((bundle) => loadPlugin(bundle, createRequire()))
  const ours = loadPlugin(OURS, createRequire())

  // Either activation order must work: bundle order is not a contract.
  const orders = [
    [...shipped, ours],
    [ours, ...shipped],
  ]
  for (const order of orders) {
    const registry = createSlotRegistry()
    const scoped = { ...context, slots: registry }
    for (const plugin of order) {
      assert.doesNotThrow(() => plugin.apply(scoped, { filesTree: 'takeover' }), `apply ${plugin.name}`)
    }
    const declaredSeats = [...registry.declared.keys()].filter((name) => name === 'sidebar.right.tab.files.actions')
    assert.equal(declaredSeats.length, 1, 'the files action seat is declared exactly once')
  }
})
