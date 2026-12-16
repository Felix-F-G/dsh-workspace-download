/**
 * Client-bundle contract test: the browser half is a DSH client bundle, so it must
 * register a factory through `window.__ModuleLoader__.load`, export the Cordis
 * plugin shape, and register into the sidebar seat when applied.
 *
 * The bundle is executed with a fake loader and a fake `require`, which is enough
 * to prove the module contract without a browser: the real page supplies the same
 * factory/require pair from the shell's module table.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const BUNDLE = fileURLToPath(new URL('../../client/client.js', import.meta.url))

/** Minimal React stand-ins: elements stay plain data so assertions read them. */
const jsxRuntime = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
  Fragment: 'Fragment',
}

const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [initial, () => {}],
  useMemo: (factory) => factory(),
  useCallback: (callback) => callback,
  useRef: (value) => ({ current: value }),
  useEffect: () => {},
}

/** Load the bundle and return the plugin object its factory exported. */
function loadBundle() {
  const registrations = []
  globalThis.window = {
    __ModuleLoader__: {
      load: (registration) => registrations.push(registration),
    },
  }
  const source = readFileSync(BUNDLE, 'utf8')
  new Function('window', source)(globalThis.window)
  assert.equal(registrations.length, 1, 'the bundle registers exactly one factory')
  const [registration] = registrations
  assert.equal(registration.id, 'dsh-workspace-download')
  const require = (specifier) => {
    if (specifier === 'react') return react
    if (specifier === 'react/jsx-runtime') return jsxRuntime
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { Button: 'Button', Menu: 'Menu' }
    throw new Error(`unexpected require: ${specifier}`)
  }
  return registration.factory(require)
}

/** Apply the plugin against a slot registry that records what it registers. */
function applyWithFakeSlots(plugin) {
  const registrations = []
  const ctx = {
    slots: {
      inject: (name, callback) => callback(),
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  return registrations
}

test('the bundle exports the Cordis plugin shape', () => {
  const plugin = loadBundle()
  assert.equal(plugin.name, 'workspace-download')
  assert.deepEqual(plugin.inject, ['slots'])
  assert.equal(typeof plugin.apply, 'function')
})

test('applying the plugin fills the file tree header seat', () => {
  const registrations = applyWithFakeSlots(loadBundle())
  assert.equal(registrations.length, 1)
  const [{ options }] = registrations
  assert.equal(options.name, 'sidebar.right.tab.files.actions')
  assert.equal(options.id, 'workspace-download')
  assert.equal(typeof options.order, 'number')
})

test('the header action renders a labelled download control', () => {
  const [{ component }] = applyWithFakeSlots(loadBundle())
  const element = component({ absolutePath: '/workspace/demo', sessionId: 'session-demo' })
  assert.equal(element.type, 'Button')
  assert.equal(element.props.children, '下载')
  assert.equal(element.props['aria-label'], '下载当前文件夹')
  assert.equal(typeof element.props.onClick, 'function')
})
