#!/usr/bin/env node
/**
 * Local preflight for publishing (v1.0.0, `docs/publish.md` §3).
 *
 * Validates the publish metadata in package.json, the bundle manifest, and the exact
 * files `npm pack` would ship. It never talks to a registry and needs no credentials.
 *
 * Usage: node scripts/check-publish-ready.mjs
 * @returns exit 0 when every check passes, 1 otherwise.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const notes = []

const fail = (message) => problems.push(message)
const note = (message) => notes.push(message)

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

// --- publish metadata ---------------------------------------------------------
if (pkg.private === true) fail('package.json still has "private": true')
if (pkg.name !== 'dsh-workspace-transfer') fail(`unexpected package name: ${pkg.name}`)
if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(pkg.version)) fail(`version is not semver: ${pkg.version}`)
if (pkg.license !== 'MIT') fail(`license must be MIT, got ${pkg.license}`)
if (typeof pkg.description !== 'string' || pkg.description.trim() === '') fail('description is required')
const repoUrl = pkg.repository?.url
if (typeof repoUrl !== 'string' || !/^git\+https:\/\/github\.com\/[^/]+\/[^/]+\.git$/u.test(repoUrl)) {
  fail(`repository.url must be git+https://github.com/<owner>/<repo>.git, got ${repoUrl}`)
} else {
  const slug = repoUrl.replace(/^git\+https:\/\/github\.com\//u, '').replace(/\.git$/u, '')
  if (pkg.homepage !== `https://github.com/${slug}#readme`) fail(`homepage must be https://github.com/${slug}#readme, got ${pkg.homepage}`)
  if (pkg.bugs?.url !== `https://github.com/${slug}/issues`) fail(`bugs.url must be https://github.com/${slug}/issues, got ${pkg.bugs?.url}`)
  note(`GitHub slug: ${slug} (awesome-dsh-plugin entry file: data/plugins/${slug.replace('/', '__')}.yml)`)
}
if (typeof pkg.engines?.dsh !== 'string' || pkg.engines.dsh.trim() === '') {
  fail('engines.dsh is required (semver range, e.g. ">=0.2.1-rc.3 <0.4.0-0")')
} else {
  note(`engines.dsh: ${pkg.engines.dsh}`)
}
if (pkg.publishConfig?.registry !== 'https://registry.npmjs.org/') {
  fail(`publishConfig.registry must be https://registry.npmjs.org/ (the repo .npmrc points at the mirror), got ${pkg.publishConfig?.registry}`)
}
if (pkg.publishConfig?.access !== 'public') fail(`publishConfig.access must be public, got ${pkg.publishConfig?.access}`)
if (pkg.dependencies !== undefined && Object.keys(pkg.dependencies).length > 0) {
  fail(`unexpected runtime dependencies (would need install/build approval): ${Object.keys(pkg.dependencies).join(', ')}`)
}
if (pkg.peerDependencies !== undefined) {
  const dshPeers = Object.keys(pkg.peerDependencies).filter((name) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
  if (dshPeers.length > 0) fail(`@deepseek-ai/dsh* peers must be declared as engines.dsh instead: ${dshPeers.join(', ')}`)
}

// --- bundle registration id: DSH keys the client boot graph by the package name ----
// (2026-12-18 incident: the bundle kept its old id after the npm rename and the whole
// page failed with "could not load <package>: ... loaded without registering".)
{
  const source = readFileSync(path.join(ROOT, 'client', 'client.js'), 'utf8')
  const match = /window\.__ModuleLoader__\.load\(\{\s*(?:\/\/[^\n]*\n\s*)*id:\s*'([^']+)'/u.exec(source)
  if (match === null) fail('client/client.js has no window.__ModuleLoader__.load({ id, factory }) call')
  else if (match[1] !== pkg.name) fail(`client bundle registers under "${match[1]}" but package.json name is "${pkg.name}" (DSH boot graph is keyed by the package name)`)
  else note(`bundle registration id: ${match[1]}`)
  const patch = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  if (!patch.includes(`name: '${pkg.name}'`)) fail(`cordis.patch.yml must insert the row under name: '${pkg.name}'`)
  if (existsSync(path.join(ROOT, 'client', 'client.js'))) {
    const ids = new Set([...source.matchAll(/id:\s*'([^']+)'/gu)].map((m) => m[1]))
    if (ids.has(pkg.name) !== true) fail(`client bundle must reference its package id ${pkg.name}`)
  }
}

// --- bundle manifest -----------------------------------------------------------
if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail(`dsh.bundle.patch must be ./cordis.patch.yml, got ${pkg.dsh?.bundle?.patch}`)
if (pkg.dsh?.client?.platform !== 'web') fail(`dsh.client.platform must be web, got ${pkg.dsh?.client?.platform}`)
if (!existsSync(path.join(ROOT, 'cordis.patch.yml'))) fail('cordis.patch.yml is missing at the repository root')
if (!existsSync(path.join(ROOT, 'lib', 'index.js'))) fail('lib/index.js is missing')
if (!existsSync(path.join(ROOT, 'client', 'client.js'))) fail('client/client.js is missing')
if (!existsSync(path.join(ROOT, 'README.md'))) fail('README.md is missing')
if (!existsSync(path.join(ROOT, 'LICENSE'))) fail('LICENSE is missing')

// --- what npm pack would ship ---------------------------------------------------
let packed = []
try {
  const cache = mkdtempSync(path.join(tmpdir(), 'dsh-publish-pack-'))
  try {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--cache', path.join(cache, 'cache'), '--logs-dir', path.join(cache, 'logs')], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, NPM_CONFIG_CACHE: path.join(cache, 'cache'), NPM_CONFIG_LOGS_DIR: path.join(cache, 'logs') },
    })
    packed = JSON.parse(out)[0].files.map((file) => file.path)
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
} catch (error) {
  fail(`npm pack --dry-run failed: ${error instanceof Error ? error.message : String(error)}`)
}
if (packed.length > 0) {
  const required = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/download-route.js', 'lib/paths.js', 'lib/services.js', 'lib/zip.js', 'client/client.js', 'README.md', 'LICENSE']
  for (const name of required) {
    if (!packed.includes(name)) fail(`npm pack is missing ${name}`)
  }
  for (const name of packed) {
    if (name.startsWith('test/') || name.startsWith('scripts/') || name.startsWith('docs/') || name.startsWith('reviews/') || name === '.npmrc') {
      fail(`npm pack must not ship ${name}`)
    }
  }
  note(`npm pack: ${packed.length} files (${packed.join(', ')})`)
}

// --- report ---------------------------------------------------------------------
for (const line of notes) console.log(`note: ${line}`)
if (problems.length === 0) {
  console.log(`publish-ready: OK (${pkg.name}@${pkg.version})`)
  process.exit(0)
}
for (const line of problems) console.error(`problem: ${line}`)
console.error(`publish-ready: FAILED (${problems.length} problem${problems.length === 1 ? '' : 's'})`)
process.exit(1)
