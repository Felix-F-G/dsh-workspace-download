#!/usr/bin/env node
/**
 * Browser-boot composition smoke — the regression gate for the 2026-12-16 outage.
 *
 * Why this exists
 * ---------------
 * `test/client/compat.test.mjs` drives a hand-written stand-in for the slot runtime. That
 * stand-in reproduces the duplicate-declaration rule, but it cannot prove the real runtime
 * behaves the same, and it does not model the other throwing registrations (keyed/list
 * duplicates, undeclared seats) or the fact that a declaration listener runs inside the
 * DECLARER's stack. This tool closes that gap: it extracts the **real** slot runtime class
 * from the shipped Web shell bundle and activates the **real** shipped
 * `@deepseek-ai/dsh-client-ui-sidebar-files` bundle together with our bundle in one
 * composition, in both load orders and both `filesTree` modes.
 *
 * What "pass" means
 * -----------------
 * Every activation returned normally and the shipped package was never the one that failed.
 * That is exactly the condition the outage violated: the shipped package failed to activate,
 * and client boot is all-or-nothing, so the page never loaded.
 *
 * What it does NOT prove
 * ---------------------
 * No browser is involved: React is faked, so a successful `apply` is not a rendered page.
 * Treat it as "no registration-time explosion", not "the UI works".
 *
 * Usage
 * -----
 *   node test/client/boot-smoke.mjs [--shell-dir <dir>] [--shipped <path>] [--bundle <our client.js>]
 *   node test/client/boot-smoke.mjs --matrix /tmp/dsh-matrix          # compatibility matrix (see below)
 *
 * Compatibility matrix (roadmap #10)
 * ----------------------------------
 * `--matrix <dir>` walks `<dir>/<version>/`, expecting a checked-out host tree in each:
 *   <dir>/<version>/package/dist/assets/index-*.js    (dsh-web-frontend shell; <= 0.2.x
 *                                                        carries the slot runtime inline)
 *   <dir>/<version>/sidebar-files/package/lib/client.js (dsh-client-ui-sidebar-files)
 *   <dir>/<version>/slots/package/lib/client.js         (dsh-client-ui-slots; shells >= 0.3
 *                                                        split the slot runtime into its own package)
 * The runtime source is looked up in the shell first and in `slots` second, so both
 * layouts work (the 0.2.1-rc.3 `slots` package is a different, non-minified shape).
 * Each version must report ALL ACTIVATED; the script prints one line per version and exits
 * non-zero if any fails. `scripts/compat-matrix.sh` fetches the tarballs and runs this.
 *
 * It is a standalone gate, not a `node --test` case: it shells out to the shipped shell
 * bundle's own runtime class and prints a four-line matrix. `test/client/compat.test.mjs`
 * covers the same rule as a normal unit test; this tool is the stronger, real-runtime check
 * to run before installing into a real profile.
 * Exits 0 when every combination activates, 1 otherwise (and prints the failing message).
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_SHELL_DIR = '/opt/clawmanager-dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets'
const DEFAULT_SHIPPED = '/opt/clawmanager-dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-files/lib/client.js'
const DEFAULT_BUNDLE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'client', 'client.js')
const RUNTIME_ANCHOR = 'is not declared (a parent entry\'s children table must declare it)'

/** Parse `--flag value` pairs. */
function argOf(name, fallback) {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : process.argv[index + 1]
}

const shellDir = argOf('--shell-dir', DEFAULT_SHELL_DIR)
const shippedPath = argOf('--shipped', DEFAULT_SHIPPED)
const bundlePath = argOf('--bundle', DEFAULT_BUNDLE)
const matrixDir = argOf('--matrix', undefined)

/**
 * Find the source that carries the slot runtime: the shell bundle on older hosts, the
 * separate `dsh-client-ui-slots` bundle from 0.3 on.
 * @param dir - directory to search (shell assets dir, or a lib dir in the matrix).
 * @returns the bundle source.
 */
function findRuntimeSource(dir) {
  const candidates = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.js') && !name.endsWith('.map')) : []
  for (const name of candidates) {
    const source = readFileSync(path.join(dir, name), 'utf8')
    if (source.includes(RUNTIME_ANCHOR)) return source
  }
  return undefined
}

/**
 * Find the shipped Web shell bundle that carries the slot runtime.
 * @returns the bundle source.
 */
function readShellBundle(dir = shellDir) {
  const source = findRuntimeSource(dir)
  if (source !== undefined) return source
  throw new Error(`no bundle under ${dir} carries the slot runtime`)
}

/**
 * Extract the real slot runtime class from the shell bundle.
 *
 * The anchor is the runtime's own undeclared-seat message; the class body is brace-matched
 * from the enclosing `class {`. Anchoring on behaviour (not a line number) keeps this working
 * across shell rebuilds, and a missing anchor fails loudly instead of silently passing.
 * @param shell - the shell bundle source.
 * @returns the extracted class source plus the globals it needs.
 */
function extractSlotRuntime(shell) {
  const anchor = shell.indexOf('is not declared (a parent entry\'s children table must declare it)')
  if (anchor === -1) throw new Error('slot runtime anchor missing: the shell bundle changed shape')
  const classStart = shell.lastIndexOf('class{', anchor)
  if (classStart === -1) throw new Error('slot runtime class not found before the anchor')
  let depth = 0
  let end = -1
  for (let index = classStart + 'class'.length; index < shell.length; index += 1) {
    if (shell[index] === '{') depth += 1
    else if (shell[index] === '}') {
      depth -= 1
      if (depth === 0) { end = index + 1; break }
    }
  }
  if (end === -1) throw new Error('slot runtime class is not brace-balanced')
  const body = shell.slice(classStart, end)
  // The class references a few module-level helpers: older shells use a frozen empty array
  // named `i1`; the 0.3 slots package uses `NO_ENTRIES` and `hocCell`. Each is declared here
  // (const, only if the body does not already declare it) so the class evaluates standalone.
  // Any other free identifier still shows up as a ReferenceError, which the smoke reports.
  const helpers = [
    body.includes('NO_ENTRIES') ? 'const NO_ENTRIES = Object.freeze([]);' : '',
    body.includes('hocCell(') && !body.includes('function hocCell') ? 'function hocCell(entry) { return JSON.stringify([entry.options.key, entry.options.id]) }' : '',
    body.includes('i1') ? 'const i1 = Object.freeze([]);' : '',
  ].join(' ')
  const factory = new Function(`${helpers} return ${body};`)
  return factory()
}

/** A callable, chainable stand-in for a schema builder. */
function createZodStub() {
  const stub = new Proxy(function schema() {}, { get: () => stub, apply: () => stub, construct: () => stub })
  return stub
}

/** React stand-ins: elements stay plain data, hooks are inert. */
const React = {
  Component: class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }

    setState(next) {
      this.state = Object.assign({}, this.state, typeof next === 'function' ? next(this.state) : next)
    }
  },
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
  createRef: () => ({ current: null }),
  Children: { map: () => [] },
  cloneElement: (element) => element,
  isValidElement: () => false,
}
const JSX = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'Fragment' }
const PRIMITIVES = new Proxy({}, { get: () => () => null })
const STORE = {
  defineStore: () => ({ getSnapshot: () => ({ byTab: {} }), subscribe: () => () => {} }),
  createSnapshotStore: () => ({ getSnapshot: () => ({}), subscribe: () => () => {}, update: () => {} }),
  notifySubscribers: () => {},
}
const CORDIS = { Service: class {}, Context: class {} }

/**
 * Evaluate one client bundle and return the plugin object its factory exported.
 * @param source - the bundle source.
 * @returns the plugin object.
 */
function loadBundle(source) {
  const registrations = []
  new Function('window', source)({ __ModuleLoader__: { load: (registration) => registrations.push(registration) } })
  if (registrations.length !== 1) throw new Error('a client bundle must register exactly one factory')
  // Specifiers the shipped bundles may ask for. Newer hosts split some packages into
  // `/client` subpaths and add more; every unknown `@deepseek-ai/*` gets a no-op
  // stand-in so a host's internal imports do not fail the composition check. What is
  // being verified is slot/registry activation, not any of these modules' behaviour.
  const require = (specifier) => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime') return JSX
    if (specifier === 'react-dom') return { createPortal: (element) => element }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives' || specifier === '@deepseek-ai/dsh-client-ui-primitives/client') return PRIMITIVES
    if (specifier === '@deepseek-ai/dsh-client-store') return STORE
    if (specifier === '@deepseek-ai/cordis') return CORDIS
    if (specifier === 'zod' || specifier === 'zod/v4') return createZodStub()
    if (specifier === '@deepseek-ai/dsh-client-ui-dockkit') return new Proxy({}, { get: () => () => null })
    if (specifier.startsWith('@deepseek-ai/')) {
      return new Proxy({}, { get: () => () => null })
    }
    throw new Error(`unexpected require: ${specifier}`)
  }
  return registrations[0].factory(require)
}

/**
 * Build one shared composition: the sidebar kit's seats, the shipped tab registry rule, and the
 * services both plugins declare in `inject`.
 * @param SlotRuntime - the extracted runtime class.
 * @returns the composition facade.
 */
function createComposition(SlotRuntime) {
  const runtime = new SlotRuntime()
  // The 0.3 slots bundle reads `runtime.entries(...)`/`entriesOfSlot(...)`; the 0.2 class
  // keeps entries inside its records only. Provide the same accessors when absent.
  if (typeof runtime.entries !== 'function') {
    runtime.entries = function entries(key) {
      return [...(this.records.get(key)?.entries ?? [])]
    }
  }
  if (typeof runtime.entriesOfSlot !== 'function') {
    runtime.entriesOfSlot = function entriesOfSlot(key) {
      const spec = this.records.get(key)?.spec
      const list = [...(this.records.get(key)?.entries ?? [])]
      if (spec?.kind === 'keyed') {
        const seen = new Set()
        return list.filter((entry) => {
          const cell = entry.options?.key
          if (seen.has(cell)) return false
          seen.add(cell)
          return true
        })
      }
      return list
    }
  }
  runtime.register({
    name: 'root',
    children: {
      'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
      'sidebar.right.pane.tab.title': { kind: 'keyed', scope: 'session' },
      'sidebar.right.tab.document.actions': { kind: 'list', scope: 'session' },
      'sidebar.right.tab.guide.actions': { kind: 'list', scope: 'root' },
      'sidebar.right.tab.menu.item': { kind: 'list', scope: 'session' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
    },
  }, 'sidebar kit')

  const locales = new Map()
  const kinds = new Map()
  const ids = new Set()
  const RANKS = { extension: 3, builtin: 2, fallback: 1 }
  /** Register one tab type with the shipped registry's coexistence rule. */
  function registerTabType(definition) {
    if (ids.has(definition.id)) throw new Error(`sidebarRight: tab type id "${definition.id}" is already registered`)
    const band = definition.priority ?? 'extension'
    const held = kinds.get(definition.kind)
    const coexists = held !== undefined && band !== 'fallback' && held.band !== 'fallback'
      && held.band !== band && held.shadowed === undefined
    if (held !== undefined && !coexists) throw new Error(`sidebarRight: tab kind "${definition.kind}" is already registered (${held.band})`)
    ids.add(definition.id)
    const slot = held ?? { inForce: undefined, shadowed: undefined }
    const entry = { definition, band }
    if (slot.inForce === undefined) slot.inForce = entry
    else if (RANKS[band] > RANKS[slot.inForce.band]) { slot.shadowed = slot.inForce; slot.inForce = entry }
    else slot.shadowed = entry
    kinds.set(definition.kind, slot)
    return () => {
      ids.delete(definition.id)
      const current = kinds.get(definition.kind)
      if (current === undefined) return
      if (current.inForce !== entry) { current.shadowed = undefined; return }
      if (current.shadowed === undefined) kinds.delete(definition.kind)
      else { current.inForce = current.shadowed; current.shadowed = undefined }
    }
  }

  const services = {
    slots: {
      register: (options, component) => runtime.register(options, component),
      registerFactory: (options, component) => runtime.registerFactory(options, component),
      inject: (name, callback) => callback(),
      renderSlot: () => null,
      spec: (name) => runtime.spec(name),
      // The 0.3 slots runtime added a factory registry; expose the same runtime under both names.
      registerSlot: (options, component) => runtime.register(options, component),
    },
    locale: {
      register: (namespace, dictionaries) => {
        if (locales.has(namespace)) throw new Error(`locale namespace "${namespace}" is already registered`)
        locales.set(namespace, dictionaries)
        return () => locales.delete(namespace)
      },
      bind: (namespace) => (key) => locales.get(namespace)?.zh?.[key] ?? key,
      getSnapshot: () => ({ language: 'zh' }),
    },
    sidebarRightTabs: {
      register: registerTabType,
      // The 0.3 sidebar-files bundle reads the registry through these (the 0.2 API had
      // no `entries()`/`candidates()`/`subscribe()` on this facade).
      entries: () => [...kinds.values()].flatMap((slot) => [slot.inForce, slot.shadowed].filter(Boolean).map((entry) => entry.definition)),
      candidates: () => [],
      subscribe: () => () => {},
    },
    sidebarRight: { commandTarget: () => undefined, openTabFromTarget: () => {} },
    shortcuts: { register: () => () => {}, catalog: [] },
    remote: { workspaceFiles: { list: async () => ({ ok: true, value: { entries: [], truncated: false } }), changes: async function* () {}, stat: async () => ({}) } },
    'remote.workspaceFiles': { list: async () => ({ ok: true, value: { entries: [], truncated: false } }), changes: async function* () {}, stat: async () => ({}) },
    sessions: { get: () => undefined, list: { getSnapshot: () => ({ byId: {} }) } },
    resources: { register: () => () => {} },
    theme: { overrideTokens: () => () => {} },
  }

  /**
   * Build a Cordis-shaped context: declared services are properties, undeclared reads throw.
   * @param declared - the plugin's inject list.
   * @param effects - effect disposers collected for teardown.
   * @returns the context proxy.
   */
  function makeContext(declared, effects) {
    const verbs = {
      effect: (create, label) => {
        const dispose = create()
        effects.push([label, dispose])
        return dispose
      },
      inject: (deps, callback) => {
        const missing = deps.filter((dependency) => services[dependency] === undefined)
        if (missing.length > 0) return undefined
        return callback(makeContext([...declared, ...deps], effects))
      },
      get: (name) => services[name],
      on: () => () => {},
      provide: () => {},
      logger: { warn: (message) => console.log('      [warn]', String(message).slice(0, 160)) },
    }
    return new Proxy({}, {
      get(_target, property) {
        if (typeof property !== 'string') return undefined
        if (property in verbs) return verbs[property]
        if (declared.includes(property) && services[property] !== undefined) return services[property]
        throw new Error(`cannot get property "${property}" without inject`)
      },
      has: (_target, property) => typeof property === 'string'
        && (property in verbs || declared.includes(property)),
    })
  }

  return { runtime, services, locales, kinds, makeContext }
}

/**
 * Activate one plugin into the shared composition, the way the shell's loader does.
 * @param label - plugin name for the report.
 * @param plugin - the plugin object.
 * @param config - the row's config, when the plugin reads one.
 * @param composition - the shared composition.
 * @returns the activation outcome.
 */
function activate(label, plugin, config, composition) {
  const missing = (plugin.inject ?? []).filter((dependency) => composition.services[dependency] === undefined)
  if (missing.length > 0) return { label, ok: true, parked: true, missing }
  const effects = []
  try {
    plugin.apply(composition.makeContext(plugin.inject ?? [], effects), config)
    return { label, ok: true, effects }
  } catch (error) {
    return { label, ok: false, error }
  }
}

/**
 * Run one combination and report it.
 * @param SlotRuntime - the extracted runtime class.
 * @param shipped - the shipped plugin object.
 * @param ours - our plugin object.
 * @param order - `shipped-first` or `ours-first`.
 * @param takeover - whether our row opts into the file tree takeover.
 * @returns whether every activation succeeded.
 */
function runCombination(SlotRuntime, shipped, ours, order, takeover) {
  const composition = createComposition(SlotRuntime)
  // The host half's `kind: 'global'` row is what a browser reads before any client
  // bundle runs. Simulate the rendered page here: the marker is set before either
  // package activates, and our client receives no `apply` config (the boot graph
  // carries none), exactly like the real page.
  const mode = takeover ? 'takeover' : 'safe'
  globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree: mode }
  const plugins = order === 'shipped-first'
    ? [['shipped ui-sidebar-files', shipped, undefined], ['dsh-workspace-download', ours, undefined]]
    : [['dsh-workspace-download', ours, undefined], ['shipped ui-sidebar-files', shipped, undefined]]
  const outcomes = plugins.map(([label, plugin, config]) => activate(label, plugin, config, composition))
  const failed = outcomes.filter((outcome) => outcome.ok === false)
  const shippedFailed = failed.some((outcome) => outcome.label.startsWith('shipped'))
  const declared = [...composition.runtime.records.entries()]
    .filter(([, record]) => record.spec !== undefined).map(([name]) => name)
  const kindsInForce = [...composition.kinds.entries()]
    .map(([kind, slot]) => `${kind}=${slot.inForce.definition.id}`)
  const tag = `order=${order.padEnd(13)} filesTree=${takeover ? 'takeover' : 'safe    '}`
  const filesDefinition = composition.kinds.get('files')?.inForce?.definition
  const filesOk = takeover
    ? filesDefinition?.id === 'dsh-workspace-download/files' && filesDefinition?.keepMounted === true
    : filesDefinition?.id === '@deepseek-ai/dsh-client-ui-sidebar-files'
  const state = globalThis.__DSH_WORKSPACE_DOWNLOAD_STATE__
  const stateOk = state !== undefined && state !== null
    && state.filesTree === mode && state.takeover === takeover
  if (failed.length === 0 && (!filesOk || !stateOk)) {
    console.log(`FAIL  ${tag}  files definition: ${JSON.stringify(filesDefinition === undefined ? null : { id: filesDefinition.id, keepMounted: filesDefinition.keepMounted })} state: ${JSON.stringify(state)} (expected ${takeover ? 'our takeover with keepMounted' : 'the shipped tree'}, state ${JSON.stringify({ filesTree: mode, takeover })})`)
    return false
  }
  if (failed.length === 0) {
    console.log(`PASS  ${tag}  kinds[${kindsInForce.join(', ')}]`)
    return true
  }
  console.log(`FAIL  ${tag}  ${failed.map((outcome) => `${outcome.label}: ${outcome.error.message}`).join(' | ')}`)
  if (shippedFailed) console.log('      ^ the SHIPPED package failed: this is the outage shape (whole page would not boot)')
  console.log(`      declared seats: ${declared.join(', ')}`)
  return false
}

/**
 * Run the four-combination matrix for one host checkout and return whether it passed.
 * @param label - host version label for the report.
 * @param runtimeSource - source carrying the slot runtime class.
 * @param shippedSource - the shipped `ui-sidebar-files` client bundle.
 * @returns whether every combination activated.
 */
function runHost(label, runtimeSource, shippedSource) {
  const SlotRuntime = extractSlotRuntime(runtimeSource)
  const shipped = loadBundle(shippedSource)
  const ours = loadBundle(readFileSync(bundlePath, 'utf8'))
  const results = []
  for (const order of ['shipped-first', 'ours-first']) {
    for (const takeover of [false, true]) {
      results.push(runCombination(SlotRuntime, shipped, ours, order, takeover))
    }
  }
  const ok = results.every(Boolean)
  console.log(`${label}: ${ok ? 'ALL ACTIVATED' : 'ACTIVATION FAILURE'}`)
  return ok
}

if (matrixDir !== undefined) {
  // Compatibility matrix: one directory per host version, each a checked-out tarball tree.
  const versions = readdirSync(matrixDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name).sort()
  if (versions.length === 0) throw new Error(`no host versions under ${matrixDir}`)
  console.log(`our bundle    : ${bundlePath}`)
  const perVersion = []
  for (const version of versions) {
    const root = path.join(matrixDir, version)
    // Prefer the shell's own runtime when it carries one (<= 0.2.x inlines the slot
    // runtime in the shell bundle); 0.3+ split it into `dsh-client-ui-slots`.
    const runtime = findRuntimeSource(path.join(root, 'package', 'dist', 'assets'))
      ?? findRuntimeSource(path.join(root, 'slots', 'package', 'lib'))
    const shippedSource = path.join(root, 'sidebar-files', 'package', 'lib', 'client.js')
    if (runtime === undefined || !existsSync(shippedSource)) {
      console.log(`${version}: SKIP (expected package/dist/assets or slots/package/lib and sidebar-files/package/lib)`)
      perVersion.push(false)
      continue
    }
    console.log(`\n--- host ${version} ---`)
    perVersion.push(runHost(`host ${version}`, runtime, readFileSync(shippedSource, 'utf8')))
  }
  const ok = perVersion.every(Boolean)
  console.log(ok ? '\nRESULT: ALL VERSIONS ACTIVATED' : '\nRESULT: COMPATIBILITY FAILURE')
  process.exit(ok ? 0 : 1)
}

const ok = runHost('host', readShellBundle(shellDir), readFileSync(shippedPath, 'utf8'))
console.log(ok ? '\nRESULT: ALL ACTIVATED' : '\nRESULT: ACTIVATION FAILURE')
process.exit(ok ? 0 : 1)
