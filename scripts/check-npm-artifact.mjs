#!/usr/bin/env node
/**
 * Verify the *published* npm artifact (v1.0.0, `docs/publish.md` §4).
 *
 * A brand-new package name is not installable the moment `npm publish` returns: npm may
 * leave a `0.0.0-stage` placeholder as `latest`, or answer `Not found` for the tarball
 * for a few minutes. This script judges the artifact, not the publish message:
 * `dist-tags.latest` must equal the version and `dist.tarball` must download and carry
 * the bundle files.
 *
 * Usage: node scripts/check-npm-artifact.mjs [--version <v>] [--wait <seconds>] [--registry <url>]
 * @returns exit 0 when the artifact is complete, 1 otherwise.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const version = arg('--version', pkg.version)
const waitSeconds = Number(arg('--wait', '0'))
const registry = arg('--registry', 'https://registry.npmjs.org/').replace(/\/+$/u, '')
const name = pkg.name
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Read one URL as JSON; returns undefined on any failure.
 * @param url - absolute URL.
 * @returns parsed JSON, or undefined.
 */
async function getJson(url) {
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' } })
    if (!response.ok) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * Check one attempt at the registry.
 * @returns `{ ok, problems, notes }`.
 */
async function attempt() {
  const problems = []
  const notes = []
  const doc = await getJson(`${registry}/${encodeURIComponent(name)}`)
  if (doc === undefined) {
    problems.push(`registry has no package document at ${registry}/${name}`)
    return { ok: false, problems, notes }
  }
  const latest = doc['dist-tags']?.latest
  notes.push(`dist-tags.latest = ${latest}`)
  if (latest !== version) problems.push(`dist-tags.latest is ${latest}, expected ${version}`)
  const entry = doc.versions?.[version]
  if (entry === undefined) {
    problems.push(`version ${version} is not in the registry document`)
    return { ok: false, problems, notes }
  }
  if (entry.deprecated !== undefined) problems.push(`version ${version} is deprecated: ${entry.deprecated}`)
  const tarball = entry.dist?.tarball
  if (typeof tarball !== 'string') {
    problems.push(`version ${version} has no dist.tarball`)
    return { ok: false, problems, notes }
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-npm-artifact-'))
  try {
    const tgz = path.join(dir, 'package.tgz')
    let bytes
    try {
      const response = await fetch(tarball)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      bytes = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      problems.push(`tarball download failed (${tarball}): ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, problems, notes }
    }
    const { writeFileSync } = await import('node:fs')
    writeFileSync(tgz, bytes)
    execFileSync('tar', ['-xzf', tgz, '-C', dir])
    const shipped = JSON.parse(readFileSync(path.join(dir, 'package', 'package.json'), 'utf8'))
    notes.push(`tarball: ${bytes.length} bytes, ${shipped.name}@${shipped.version}`)
    if (shipped.name !== name || shipped.version !== version) problems.push(`tarball package.json is ${shipped.name}@${shipped.version}`)
    if (shipped.dsh?.bundle?.patch !== './cordis.patch.yml') problems.push('tarball package.json lost dsh.bundle.patch')
    if (typeof shipped.engines?.dsh !== 'string') problems.push('tarball package.json lost engines.dsh')
    for (const file of ['lib/index.js', 'client/client.js', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
      try {
        readFileSync(path.join(dir, 'package', file))
      } catch {
        problems.push(`tarball is missing ${file}`)
      }
    }
    for (const dirName of ['test', 'scripts', 'docs', 'reviews']) {
      try {
        readFileSync(path.join(dir, 'package', dirName))
        problems.push(`tarball unexpectedly ships ${dirName}/`)
      } catch {
        // absent is correct
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return { ok: problems.length === 0, problems, notes }
}

const started = Date.now()
for (;;) {
  const result = await attempt()
  for (const line of result.notes) console.log(`note: ${line}`)
  if (result.ok) {
    console.log(`npm artifact: OK (${name}@${version} at ${registry})`)
    process.exit(0)
  }
  const elapsed = (Date.now() - started) / 1000
  if (elapsed >= waitSeconds) {
    for (const line of result.problems) console.error(`problem: ${line}`)
    console.error(`npm artifact: FAILED (${name}@${version} at ${registry}; waited ${Math.round(elapsed)}s)`)
    process.exit(1)
  }
  console.log(`waiting for the artifact (${Math.round(elapsed)}s/${waitSeconds}s): ${result.problems[0]}`)
  await sleep(5000)
}
