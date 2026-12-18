#!/usr/bin/env node
/**
 * Push the current git HEAD to a GitHub repository through `api.github.com` (v1.0.0).
 *
 * This Pod cannot reach `github.com:443` (git protocol blocked), but `api.github.com` is
 * reachable. This script reads the commit at HEAD and publishes it with the Git Data API:
 * blobs -> tree -> commit -> update ref. It does not need a local git remote and never
 * writes the token anywhere.
 *
 * Environment:
 *   GITHUB_TOKEN   fine-grained or classic token with Contents: read and write on the repo
 *   GITHUB_REPO    owner/repo (default: Felix-F-G/dsh-workspace-download)
 *   GITHUB_BRANCH  branch to update (default: the repo's default branch, resolved via API)
 *   GITHUB_MESSAGE optional commit message override (default: HEAD's subject/body)
 *
 * Usage: node scripts/github-push-api.mjs [--dry-run] [--meta]
 *   --meta also sets the repository description/homepage and the `dsh-plugin` topic
 *   (needs Administration: read and write on a fine-grained token, or the classic `repo` scope).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const API = 'https://api.github.com'
const DRY = process.argv.includes('--dry-run')
const META = process.argv.includes('--meta')
const TOKEN = process.env.GITHUB_TOKEN
const REPO = process.env.GITHUB_REPO ?? 'Felix-F-G/dsh-workspace-download'
const messageOverride = process.env.GITHUB_MESSAGE

if (!DRY && (typeof TOKEN !== 'string' || TOKEN.trim() === '')) {
  console.error('github-push-api: GITHUB_TOKEN is required (fine-grained token with Contents: read and write)')
  process.exit(2)
}

/** Run one git command in the repository and return its stdout (trimmed). */
function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}

/**
 * Call the GitHub API with the auth header.
 * @param method - HTTP method.
 * @param urlPath - path below the API root.
 * @param body - JSON body, when any.
 * @returns status, headers and parsed body.
 */
async function api(method, urlPath, body) {
  const response = await fetch(`${API}${urlPath}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${TOKEN}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-workspace-download-publish',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let parsed
  try {
    parsed = await response.json()
  } catch {
    parsed = undefined
  }
  return { status: response.status, body: parsed }
}

const head = git('rev-parse', 'HEAD')
const shortHead = head.slice(0, 7)
console.log(`local HEAD: ${shortHead} (${git('log', '-1', '--format=%s', 'HEAD')})`)

// --- the file list of HEAD: committed paths + their modes and contents -----------------
const listed = git('ls-tree', '-r', '-z', 'HEAD')
const entries = []
for (const record of listed.split('\0')) {
  if (record === '') continue
  const tab = record.indexOf('\t')
  const meta = record.slice(0, tab).split(' ')
  const filePath = record.slice(tab + 1)
  entries.push({ mode: meta[0], type: meta[1], sha: meta[2], path: filePath })
}
const modeBit = (entry) => (entry.mode === '100755' ? '100755' : '100644')
console.log(`HEAD has ${entries.length} files (${entries.filter((entry) => entry.mode === '100755').length} executable)`)

const message = messageOverride ?? git('log', '-1', '--format=%B', 'HEAD')
if (DRY) {
  console.log(`dry run: would push ${entries.length} files to ${REPO}`)
  for (const entry of entries.slice(0, 8)) console.log(`  ${entry.mode} ${entry.path}`)
  console.log('  ...')
  process.exit(0)
}

// --- repo + default branch --------------------------------------------------------------
const repoInfo = await api('GET', `/repos/${REPO}`)
if (repoInfo.status !== 200) {
  console.error(`github-push-api: cannot read ${REPO}: HTTP ${repoInfo.status} ${JSON.stringify(repoInfo.body).slice(0, 200)}`)
  process.exit(1)
}
const branch = process.env.GITHUB_BRANCH ?? repoInfo.body.default_branch
console.log(`repo: ${repoInfo.body.full_name} (${repoInfo.body.visibility}), branch: ${branch}`)

let parentSha
const refInfo = await api('GET', `/repos/${REPO}/git/ref/heads/${branch}`)
if (refInfo.status === 200) {
  parentSha = refInfo.body.object.sha
  console.log(`remote branch exists at ${parentSha.slice(0, 7)}; new commit will have this parent`)
} else if (refInfo.status === 404 || refInfo.status === 409) {
  console.log('remote branch does not exist yet; creating it as a root commit')
} else {
  console.error(`github-push-api: cannot read ref heads/${branch}: HTTP ${refInfo.status} ${JSON.stringify(refInfo.body).slice(0, 200)}`)
  process.exit(1)
}

// --- blobs ----------------------------------------------------------------------------
const blobs = []
for (const entry of entries) {
  const absolute = path.join(ROOT, entry.path)
  const bytes = readFileSync(absolute)
  const blob = await api('POST', `/repos/${REPO}/git/blobs`, {
    content: bytes.toString('base64'),
    encoding: 'base64',
  })
  if (blob.status !== 201) {
    console.error(`github-push-api: blob ${entry.path} failed: HTTP ${blob.status} ${JSON.stringify(blob.body).slice(0, 200)}`)
    process.exit(1)
  }
  blobs.push({ path: entry.path, mode: modeBit(entry), type: 'blob', sha: blob.body.sha })
  if (blobs.length % 20 === 0) console.log(`  blobs: ${blobs.length}/${entries.length}`)
}
console.log(`blobs done: ${blobs.length}`)

// --- tree -----------------------------------------------------------------------------
const tree = await api('POST', `/repos/${REPO}/git/trees`, { tree: blobs })
if (tree.status !== 201) {
  console.error(`github-push-api: tree failed: HTTP ${tree.status} ${JSON.stringify(tree.body).slice(0, 300)}`)
  process.exit(1)
}
console.log(`tree: ${tree.body.sha.slice(0, 7)}`)

// --- commit ---------------------------------------------------------------------------
const commitBody = {
  message,
  tree: tree.body.sha,
  ...(parentSha === undefined ? {} : { parents: [parentSha] }),
}
const commit = await api('POST', `/repos/${REPO}/git/commits`, commitBody)
if (commit.status !== 201) {
  console.error(`github-push-api: commit failed: HTTP ${commit.status} ${JSON.stringify(commit.body).slice(0, 300)}`)
  process.exit(1)
}
console.log(`commit: ${commit.body.sha.slice(0, 7)}`)

// --- update (or create) the ref ---------------------------------------------------------
let ref
if (parentSha === undefined) {
  ref = await api('POST', `/repos/${REPO}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.body.sha })
} else {
  ref = await api('PATCH', `/repos/${REPO}/git/refs/heads/${branch}`, { sha: commit.body.sha, force: false })
}
if (ref.status !== 200 && ref.status !== 201) {
  console.error(`github-push-api: ref update failed: HTTP ${ref.status} ${JSON.stringify(ref.body).slice(0, 300)}`)
  process.exit(1)
}
console.log(`pushed: ${REPO} ${branch} -> ${commit.body.sha.slice(0, 7)}`)
console.log(`https://github.com/${REPO}/tree/${branch}`)

if (META) {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const patched = await api('PATCH', `/repos/${REPO}`, {
    description: pkg.description,
    homepage: pkg.homepage,
  })
  if (patched.status === 200) console.log('meta: description + homepage set')
  else console.warn(`meta: description/homepage not set (HTTP ${patched.status}); needs Administration: write or classic repo scope`)
  const topics = ['dsh-plugin', 'deepseek-harness', 'dsh', 'download', 'zip', 'workspace']
  const topicResult = await api('PUT', `/repos/${REPO}/topics`, { names: topics })
  if (topicResult.status === 200) console.log(`meta: topics set (${topics.join(', ')})`)
  else console.warn(`meta: topics not set (HTTP ${topicResult.status}); add them by hand: ${topics.join(', ')}`)
}
