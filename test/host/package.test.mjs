/**
 * Publish-manifest contract test (v1.0.0): package.json must stay publishable and
 * installable as a DSH bundle — no `private`, a GitHub repository linked from npm,
 * `engines.dsh` covering the DSH versions this plugin was verified against, and the
 * `dsh.bundle.patch` / `dsh.client` declarations `dsh plugin add` needs.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

test('package.json is publishable to npm (not private, public access, npmjs registry)', () => {
  assert.equal(pkg.name, 'dsh-workspace-transfer')
  assert.equal(pkg.private, undefined, 'a published package must not be private')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
  assert.equal(pkg.license, 'MIT')
  assert.equal(typeof pkg.description, 'string')
  assert.ok(pkg.description.trim().length > 0)
  assert.equal(pkg.publishConfig?.access, 'public')
  // The repository .npmrc points at the npmmirror registry for installs; publish must
  // still target npm's own registry explicitly.
  assert.equal(pkg.publishConfig?.registry, 'https://registry.npmjs.org/')
})

test('package.json links the npm package to its GitHub repository (awesome-dsh-plugin rule)', () => {
  assert.equal(pkg.repository?.type, 'git')
  assert.equal(pkg.repository?.url, 'git+https://github.com/Felix-F-G/dsh-workspace-download.git')
  assert.equal(pkg.homepage, 'https://github.com/Felix-F-G/dsh-workspace-download#readme')
  assert.equal(pkg.bugs?.url, 'https://github.com/Felix-F-G/dsh-workspace-download/issues')
})

test('engines.dsh covers the verified DSH versions and stops before the untested 0.4 line', () => {
  assert.equal(pkg.engines?.dsh, '>=0.2.1-rc.3 <0.4.0-0')
  // No @deepseek-ai/dsh* peerDependencies: engines.dsh decides alone (and avoids the
  // node-semver prerelease trap a peer range would bring).
  const dshPeers = Object.keys(pkg.peerDependencies ?? {}).filter((name) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
  assert.deepEqual(dshPeers, [])
})

test('the bundle manifest and shipped files are declared', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.main, 'lib/index.js')
  assert.equal(pkg.exports?.['.'], './lib/index.js')
  assert.equal(pkg.exports?.['./client'], './client/client.js')
  assert.equal(pkg.exports?.['./cordis.patch.yml'], './cordis.patch.yml')
  assert.ok(Array.isArray(pkg.files))
  for (const entry of ['lib', 'client', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(entry), `files must ship ${entry}`)
  }
  for (const file of ['cordis.patch.yml', 'lib/index.js', 'client/client.js', 'README.md', 'LICENSE']) {
    assert.ok(existsSync(path.join(ROOT, file)), `${file} must exist at the repository root`)
  }
  // No runtime dependencies: a published install needs no build approval and no peer range.
  assert.equal(pkg.dependencies, undefined)
})

// --- 2026-12-18 incident guards -------------------------------------------------
// The page died with "Failed to load plugins: could not load <package>: ... loaded
// without registering <package>" because the bundle registered under its old module
// id after the npm package was renamed. The DSH client-modules loader requires the
// bundle's __ModuleLoader__.load id to equal the profile dependency (package) name.
test('the client bundle registers under the exact npm package name', () => {
  const source = readFileSync(path.join(ROOT, 'client', 'client.js'), 'utf8')
  const match = /window\.__ModuleLoader__\.load\(\{\s*(?:\/\/[^\n]*\n\s*)*id:\s*'([^']+)'/u.exec(source)
  assert.ok(match !== null, 'client.js must call window.__ModuleLoader__.load({ id, factory })')
  assert.equal(match[1], pkg.name, 'the __ModuleLoader__ id must equal package.json name (DSH boot graph is keyed by the package name)')
  // The cordis patch row must also name the package (the host half loads by it).
  const patch = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, new RegExp(`name:\\s*'${pkg.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}'`, 'u'), 'cordis.patch.yml must insert the package under its own name')
})

test('the publish preflight catches a registration-id mismatch', () => {
  // scripts/check-publish-ready.mjs duplicates this assertion so a release cannot be
  // cut with a mismatched id; the script is run in CI as well.
  const script = readFileSync(path.join(ROOT, 'scripts', 'check-publish-ready.mjs'), 'utf8')
  assert.match(script, /__ModuleLoader__/u, 'check-publish-ready.mjs must verify the bundle registration id')
})
