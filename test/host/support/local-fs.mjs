/**
 * A real local filesystem backend for host tests.
 *
 * The tests need genuine fence behavior, so this backend mirrors the production
 * `@deepseek-ai/dsh-fs-local` semantics instead of stubbing them: targets carry
 * a realpath key, `contains` compares canonical paths, `lstat` does not follow
 * the final component, and `listDir` follows children like the real backend.
 * That makes a symlink escaping the workspace behave exactly as it does in the
 * shipped product.
 */

import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Build a version token shaped like the real backend's (freshness is irrelevant here). */
function versionOf(info) {
  return `${info.mtimeMs}:${info.size}:${info.mode}`
}

/** Map a node stat/lstat result to the Harness vocabulary. */
function typeOf(info, followLinks) {
  if (info.isSymbolicLink() && !followLinks) return 'symlink'
  if (info.isFile()) return 'file'
  if (info.isDirectory()) return 'directory'
  return 'other'
}

/**
 * Resolve a path to a realpath key, repairing missing tails through the nearest
 * existing ancestor exactly like the production backend.
 */
async function resolveTargetKey(absolutePath) {
  try {
    return await realpath(absolutePath)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
  }
  const missing = []
  let current = absolutePath
  for (let depth = 0; depth < 64; depth += 1) {
    missing.unshift(current.slice(current.lastIndexOf(sep) + 1))
    current = dirname(current)
    try {
      const ancestor = await realpath(current)
      return join(ancestor, ...missing)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      if (current === dirname(current)) break
    }
  }
  return absolutePath
}

/** Probe a path, returning undefined for an absent target. */
async function probe(absolutePath, followLinks) {
  try {
    return await (followLinks ? stat(absolutePath) : lstat(absolutePath))
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw error
  }
}

/**
 * Create a local filesystem service for tests.
 * @param options - `cwd` default base for relative paths.
 * @returns an object shaped like `ctx.fs`.
 */
export function createLocalFs(options = {}) {
  const defaultCwd = options.cwd ?? process.cwd()
  return {
    /** Resolve a path to a stable realpath target. */
    async resolve(path, opts = {}) {
      const absolute = isAbsolute(path) ? path : resolvePath(opts.cwd ?? defaultCwd, path)
      return { targetKey: await resolveTargetKey(absolute), displayPath: path }
    },
    /** Return the canonical path for a target. */
    processPath(target) {
      return String(target.targetKey)
    },
    /** Canonical containment, like the production backend. */
    contains(parent, child) {
      const candidate = relative(String(parent.targetKey), String(child.targetKey))
      return candidate === '' || (candidate !== '..' && !candidate.startsWith(`..${sep}`) && !isAbsolute(candidate))
    },
    /** Followed metadata for a resolved target. */
    async stat(target) {
      const info = await probe(String(target.targetKey), true)
      if (info === undefined) return undefined
      return { version: versionOf(info), type: typeOf(info, true), size: info.size }
    },
    /** Path-shaped metadata that does not follow the final component. */
    async lstat(path, opts = {}) {
      const absolute = isAbsolute(path) ? path : resolvePath(opts.cwd ?? defaultCwd, path)
      const info = await probe(absolute, false)
      if (info === undefined) return undefined
      return { version: versionOf(info), type: typeOf(info, false), size: info.size }
    },
    /** Direct children in stable code-point name order. */
    async listDir(target) {
      const entries = await readdir(String(target.targetKey), { withFileTypes: true })
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      const result = []
      for (const entry of entries) {
        const absolute = join(String(target.targetKey), entry.name)
        const childTarget = { targetKey: await resolveTargetKey(absolute), displayPath: join(target.displayPath, entry.name) }
        const info = await probe(absolute, true)
        result.push({
          name: entry.name,
          type: info === undefined ? 'other' : typeOf(info, true),
          target: childTarget,
          ...(info === undefined ? {} : { version: versionOf(info), size: info.size }),
        })
      }
      return result
    },
    /** Read one byte window without buffering the file. */
    async readByteRange(target, range, signal) {
      signal?.throwIfAborted()
      const handle = await open(String(target.targetKey), 'r')
      try {
        const buffer = Buffer.alloc(range.length)
        const { bytesRead } = await handle.read(buffer, 0, range.length, range.offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    /** Read a whole file, bounded by the caller's cap. */
    async readBytes(target, signal, maxBytes) {
      signal?.throwIfAborted()
      const info = await probe(String(target.targetKey), true)
      if (info === undefined) throw new Error('not found')
      if (info.size > maxBytes) throw new Error('FS_TOO_LARGE')
      return readFile(String(target.targetKey))
    },
    /** Canonical file URL for a target. */
    fileUrl(target) {
      return pathToFileURL(String(target.targetKey)).href
    },
  }
}

/** Property reads a Cordis plugin may perform without declaring an inject. */
export const CONTEXT_ALLOWED_PROPERTIES = new Set(['get', 'inject', 'effect', 'logger', 'on', 'connection'])

/**
 * Build a host-context stand-in that behaves like Cordis about undeclared services.
 *
 * Real Cordis throws `cannot get property "x" without inject` for a property read
 * of a service the plugin did not declare, so the stand-in throws too. Only
 * `ctx.get` and the mixins the plugin legitimately uses are readable. This is the
 * regression fence for the QA finding that property access silently worked in the
 * earlier, permissive doubles.
 * @param options - `fs`, `sessions`, `sessionPersistence`, `workspaceRoot`, `logger`,
 *   `sessionQuery`, `workspaceChanges`, and `workspaceFiles` (v0.6.0 services).
 * @returns a context proxy plus a `services` map for assertions.
 */
export function createFakeContext({
  fs,
  sessions,
  sessionPersistence,
  workspaceRoot,
  logger,
  sessionQuery,
  workspaceChanges,
} = {}) {
  const services = {}
  if (fs !== undefined) services.fs = fs
  if (sessions !== undefined) services.sessions = sessions
  if (sessionPersistence !== undefined) services.sessionPersistence = sessionPersistence
  if (workspaceRoot !== undefined) services.sandboxPolicy = { workspaceRoot }
  if (logger !== undefined) services.logger = logger
  if (sessionQuery !== undefined) services.sessionQuery = sessionQuery
  if (workspaceChanges !== undefined) services.workspaceChanges = workspaceChanges
  const target = {
    /** Cordis service reader without an inject requirement. */
    get: (name) => services[name],
  }
  return new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'symbol') return Reflect.get(object, property, receiver)
      if (CONTEXT_ALLOWED_PROPERTIES.has(property)) return Reflect.get(object, property, receiver)
      throw new Error(`cannot get property "${property}" without inject`)
    },
  })
}
