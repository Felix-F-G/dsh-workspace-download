/**
 * Fake-loader harness for the browser half.
 *
 * The bundle is a DSH client bundle, so its only load-time contract is the
 * `window.__ModuleLoader__.load({ id, factory })` registration. Executing it with
 * a fake loader, a fake `require` and a fake browser context is enough to prove
 * the module contract, the registrations it makes and the elements it renders —
 * no browser is needed for any of it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Path of the single-file bundle under test. */
export const BUNDLE = fileURLToPath(new URL('../../client/client.js', import.meta.url))

/** Specifiers the shell prebuilds for client bundles; the only ones the bundle may require. */
export const SHELL_MODULES = [
  '@deepseek-ai/dsh-client-ui-primitives',
  'react',
  'react/jsx-runtime',
]

/** Fake JSX runtime: elements stay plain data so assertions read them. */
export const jsxRuntime = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
  Fragment: 'Fragment',
}

/**
 * Fake React whose hooks are inert: state keeps its initial value, refs hold their
 * initial value, and effects never run. Components are still called, so a render is
 * a pure projection of the props a slot would hand them.
 * @returns the stand-in module.
 */
export function createReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [initial, () => {}],
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
}

/** Stand-ins for the primitives the bundle draws with. */
export const PRIMITIVES = {
  Button: 'Button',
  Toast: 'Toast',
  Tooltip: 'Tooltip',
  FileTypeIcon: 'FileTypeIcon',
  PathLabel: 'PathLabel',
  IconDownloadOutlineRegular: 'IconDownloadOutlineRegular',
  IconFolderCloseRegular: 'IconFolderCloseRegular',
  IconFolderOpenRegular: 'IconFolderOpenRegular',
  IconLoadingOutlineRegular: 'IconLoadingOutlineRegular',
  IconRefreshOutlineRegular: 'IconRefreshOutlineRegular',
  IconWarningOutlineRegular: 'IconWarningOutlineRegular',
  classifyFileType: (name) => `file:${name}`,
  fileSizeText: (bytes) => `${bytes}B`,
}

/**
 * Resolve an element tree the way a renderer would, without React: function
 * components are called with their props, fragments are flattened, and host
 * elements (`Button`, `div`, …) are returned as plain data.
 * @param element - element or children produced by the fake JSX runtime.
 * @param depth - recursion guard.
 * @returns the rendered tree.
 */
export function render(element, depth = 0) {
  if (element === null || element === undefined) return null
  if (typeof element === 'string' || typeof element === 'number') return element
  if (Array.isArray(element)) return element.map((child) => render(child, depth + 1))
  if (depth > 40) throw new Error('render recursed too deep')
  if (element.type === jsxRuntime.Fragment) {
    return render(element.props !== undefined ? element.props.children : undefined, depth + 1)
  }
  if (typeof element.type === 'function') {
    return render(element.type(element.props), depth + 1)
  }
  const props = { ...element.props }
  if (props.children !== undefined) props.children = render(props.children, depth + 1)
  return { type: element.type, props }
}

/**
 * Find every host element of one type in a rendered tree.
 * @param tree - rendered tree.
 * @param type - host element type to collect.
 * @returns the matching elements.
 */
export function findAll(tree, type) {
  const found = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node !== 'object') return
    if (node.type === type) found.push(node)
    walk(node.props !== undefined ? node.props.children : undefined)
  }
  walk(tree)
  return found
}

/**
 * Find every host element carrying one prop value in a rendered tree.
 * @param tree - rendered tree.
 * @param prop - prop name.
 * @param value - prop value to match.
 * @returns the matching elements.
 */
export function findByProp(tree, prop, value) {
  const found = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node !== 'object') return
    if (node.props !== undefined && node.props[prop] === value) found.push(node)
    walk(node.props !== undefined ? node.props.children : undefined)
  }
  walk(tree)
  return found
}

/**
 * Build a copy function over one dictionary, filling `{name}` placeholders.
 * @param dictionary - flat key to template map.
 * @returns the copy function.
 */
export function createTranslator(dictionary) {
  return (key, params) => {
    const template = dictionary[key] !== undefined ? dictionary[key] : key
    if (params === undefined || params === null) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (
      params[name] === undefined || params[name] === null ? match : String(params[name])
    ))
  }
}

/**
 * Load the bundle and return the plugin its factory exported.
 * @param options - stand-in overrides and a module record.
 * @returns the registration, the plugin object and every required specifier.
 */
export function loadBundle(options = {}) {
  const registrations = []
  globalThis.window = {
    __ModuleLoader__: {
      load: (registration) => registrations.push(registration),
    },
  }
  const required = []
  const react = options.react ?? createReact()
  const primitives = { ...PRIMITIVES, ...(options.primitives ?? {}) }
  const require = (specifier) => {
    required.push(specifier)
    if (specifier === 'react') return react
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${specifier}`)
  }
  const source = readFileSync(BUNDLE, 'utf8')
  new Function('window', source)(globalThis.window)
  assert.equal(registrations.length, 1, 'the bundle registers exactly one factory')
  const [registration] = registrations
  const plugin = registration.factory(require)
  return { registration, plugin, required, react }
}

/**
 * Build a fake browser context that records what the plugin registers.
 *
 * Optional services are read through `ctx.get`, and `ctx.inject` starts a child
 * scope only when every dependency is present — which is exactly how Cordis parks a
 * plugin. Passing `services: { locale: false }` therefore simulates an absent
 * service, not a broken one.
 * @param options - which optional services exist, and the Remote face to expose.
 * @returns the context plus the registration record.
 */
export function createBrowserContext(options = {}) {
  const services = {
    locale: options.services?.locale !== false,
    sidebarRightTabs: options.services?.sidebarRightTabs !== false,
    remote: options.services?.remote !== false,
  }
  const slots = []
  const tabTypes = []
  const localeRegistrations = []
  const effects = []
  const injections = []
  const pending = []
  const available = {
    locale: services.locale ? createLocaleService(localeRegistrations) : undefined,
    sidebarRightTabs: services.sidebarRightTabs ? createTabRegistry(tabTypes) : undefined,
    remote: services.remote ? options.remote ?? createRemote() : undefined,
  }

  const makeContext = (scopeAvailable) => {
    const ctx = {
      get: (service) => scopeAvailable[service],
      effect: (create, label) => {
        effects.push(label)
        return create()
      },
      inject: (dependencies, callback) => {
        injections.push(dependencies.join(','))
        const missing = dependencies.filter((dependency) => scopeAvailable[dependency] === undefined)
        if (missing.length > 0) {
          pending.push(missing.join(','))
          return
        }
        callback(makeContext(scopeAvailable))
      },
      slots: {
        inject: (name, callback) => {
          injections.push(name)
          return callback()
        },
        register: (registration, component) => {
          slots.push({ registration, component })
          return () => {}
        },
      },
    }
    for (const [service, value] of Object.entries(scopeAvailable)) {
      if (value !== undefined) ctx[service] = value
    }
    return ctx
  }

  const ctx = makeContext(available)
  return {
    ctx,
    services,
    available,
    registrations: { slots, tabTypes, localeRegistrations, effects, injections, pending },
    /** Expose a service that arrives after the plugin applied. */
    provide(service, value) {
      available[service] = value
    },
    /** Register a slot declaration so `slots.inject` callbacks stay inspectable. */
    slots,
  }
}

/**
 * Fake locale service recording dictionaries.
 * @param registrations - list the registration lands in.
 * @returns the service.
 */
function createLocaleService(registrations) {
  return {
    register: (namespace, dictionaries) => {
      registrations.push({ namespace, dictionaries })
      return () => {}
    },
    bind: (namespace) => (key) => {
      const registration = registrations.find((entry) => entry.namespace === namespace)
      return registration !== undefined ? registration.dictionaries.zh[key] : undefined
    },
  }
}

/**
 * Fake tab-type registry recording definitions.
 * @param registrations - list the definition lands in.
 * @returns the service.
 */
function createTabRegistry(registrations) {
  return {
    register: (definition) => {
      registrations.push(definition)
      return () => {}
    },
  }
}

/**
 * Fake workspace files Remote namespace recording every call.
 * @returns the Remote face.
 */
export function createRemote() {
  const calls = []
  const listing = { entries: [], truncated: false }
  const remote = {
    calls,
    workspaceFiles: {
      list: async (sessionId, path, signal) => {
        calls.push({ sessionId, path, signal })
        return { ok: true, value: listing }
      },
    },
  }
  return remote
}

/**
 * Install a fake document that records anchor downloads.
 * @param options - base URI to resolve against.
 * @returns the document, the created nodes and a restore function.
 */
export function installFakeDocument(options = {}) {
  const created = []
  const body = {
    children: [],
    appendChild(node) {
      this.children.push(node)
      return node
    },
    removeChild(node) {
      const index = this.children.indexOf(node)
      if (index >= 0) this.children.splice(index, 1)
      return node
    },
  }
  const document = {
    baseURI: options.baseURI ?? 'http://127.0.0.1:46043/dsh/',
    body,
    documentElement: body,
    createElement: (tagName) => {
      const node = {
        tagName,
        href: '',
        download: undefined,
        rel: undefined,
        hidden: false,
        clicked: false,
        click() {
          node.clicked = true
        },
        remove() {
          body.removeChild(node)
        },
      }
      created.push(node)
      return node
    },
  }
  globalThis.document = document
  return {
    document,
    created,
    clicked: () => created.filter((node) => node.clicked),
    restore() {
      delete globalThis.document
    },
  }
}

/**
 * A reply that answers HEAD with headers only.
 * @param status - HTTP status.
 * @param headers - header map, lower-case keys.
 * @returns the fake response.
 */
export function headResponse(status, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => headers[name.toLowerCase()] ?? null,
    },
    json: async () => {
      throw new SyntaxError('Unexpected end of JSON input')
    },
  }
}

/**
 * A reply carrying a JSON error body.
 * @param status - HTTP status.
 * @param body - parsed error body.
 * @returns the fake response.
 */
export function errorResponse(status, body) {
  return {
    status,
    ok: false,
    headers: { get: () => null },
    json: async () => body,
  }
}

/**
 * Record every fetch call and answer with a handler.
 * @param handler - answer for one call.
 * @returns the fetch stand-in with its call log.
 */
export function createFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init, calls.length)
  }
  fetchImpl.calls = calls
  return fetchImpl
}
