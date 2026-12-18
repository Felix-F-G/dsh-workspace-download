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
 * Usage: node scripts/github-push-api.mjs [--dry-run] [--meta] [--history]
 *   --meta also sets the repository description/homepage and the `dsh-plugin` topic
 *   (needs Administration: read and write on a fine-grained token, or the classic `repo` scope).
 *   --history replays the whole local commit history (every commit on the first-parent
 *   chain, with its original message/author/date) instead of a single HEAD snapshot;
 *   blobs and trees are reused when their content already exists remotely.
 *   --skip-workflows leaves `.github/workflows/*` out of the snapshot (a fine-grained token
 *   without the "Workflows: Read and write" permission is refused when a tree contains one).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const API = 'https://api.github.com'
const DRY = process.argv.includes('--dry-run')
const META = process.argv.includes('--meta')
const HISTORY = process.argv.includes('--history')
const SKIP_WORKFLOWS = process.argv.includes('--skip-workflows')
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
  // The Pod's egress proxy intermittently answers 502 on the CONNECT tunnel; retry
  // transport failures and 5xx with backoff, never 4xx (a real API refusal).
  const attempts = 12
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      // Gentle pacing: the Pod's egress proxy dislikes bursts on the tunnel.
      await new Promise((resolve) => setTimeout(resolve, 120))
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
      // Retry transport-level 5xx and GitHub's rate-limit refusals (429, or a 403 whose
      // body says rate limit / secondary rate limit); never retry other 4xx.
      const rateLimited = response.status === 429
        || (response.status === 403 && /rate limit|abuse|secondary/i.test(JSON.stringify(parsed ?? '')))
      if ((response.status >= 500 || rateLimited) && attempt + 1 < attempts) {
        lastError = `HTTP ${response.status}`
        await new Promise((resolve) => setTimeout(resolve, rateLimited ? 15000 : Math.min(30000, 1500 * 2 ** attempt)))
        continue
      }
      return { status: response.status, body: parsed }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      if (attempt + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(30000, 1500 * 2 ** attempt)))
        continue
      }
    }
  }
  throw new Error(`GitHub API ${method} ${urlPath} failed after ${attempts} attempts: ${lastError}`)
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
  // `.git` is a directory; a submodule entry (commit) is not part of this plugin.
  if (meta[1] !== 'blob') continue
  if (SKIP_WORKFLOWS && filePath.startsWith('.github/workflows/')) continue
  entries.push({ mode: meta[0], type: meta[1], sha: meta[2], path: filePath })
}
const modeBit = (entry) => (entry.mode === '100755' ? '100755' : '100644')
console.log(`HEAD has ${entries.length} files (${entries.filter((entry) => entry.mode === '100755').length} executable)${SKIP_WORKFLOWS ? ' [.github/workflows/* skipped]' : ''}`)

const message = messageOverride ?? git('log', '-1', '--format=%B', 'HEAD')
if (DRY && !HISTORY) {
  console.log(`dry run: would push ${entries.length} files to ${REPO}`)
  for (const entry of entries.slice(0, 8)) console.log(`  ${entry.mode} ${entry.path}`)
  console.log('  ...')
  process.exit(0)
}

if (HISTORY && DRY) {
  const commitList = git('rev-list', '--first-parent', '--reverse', 'HEAD').split('\n').filter(Boolean)
  const blobShas = new Set()
  for (const sha of commitList) {
    for (const record of git('ls-tree', '-r', '-z', sha).split('\0')) {
      if (record === '') continue
      const parts = record.slice(0, record.indexOf('\t')).split(' ')
      if (parts[1] === 'blob') blobShas.add(parts[2])
    }
  }
  console.log(`history dry run: ${commitList.length} commits, ${blobShas.size} unique blobs -> ${REPO}`)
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

// --- history mode: replay every commit on the first-parent chain -------------------------
if (HISTORY) {
  const commitList = git('rev-list', '--first-parent', '--reverse', 'HEAD').split('\n').filter(Boolean)
  // Every blob any commit in the chain references, once.
  const blobBySha = new Map()
  for (const sha of commitList) {
    for (const record of git('ls-tree', '-r', '-z', sha).split('\0')) {
      if (record === '') continue
      const tab = record.indexOf('\t')
      const parts = record.slice(0, tab).split(' ')
      if (parts[1] !== 'blob') continue
      if (!blobBySha.has(parts[2])) {
        blobBySha.set(parts[2], { mode: parts[0] === '100755' ? '100755' : '100644', paths: [] })
      }
      blobBySha.get(parts[2]).paths.push(record.slice(tab + 1))
    }
  }
  console.log(`history: ${commitList.length} commits, ${blobBySha.size} unique blobs`)
  if (DRY) {
    console.log('dry run: would replay the whole first-parent history')
    process.exit(0)
  }
  // Upload each unique blob once; GitHub returns the same git sha for the same content.
  const remoteBlob = new Map()
  let uploaded = 0
  for (const [sha] of blobBySha) {
    const bytes = execFileSync('git', ['cat-file', '-p', sha], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
    const blob = await api('POST', `/repos/${REPO}/git/blobs`, { content: bytes.toString('base64'), encoding: 'base64' })
    if (blob.status !== 201) {
      console.error(`github-push-api: blob ${sha.slice(0, 7)} failed: HTTP ${blob.status} ${JSON.stringify(blob.body).slice(0, 200)}`)
      process.exit(1)
    }
    remoteBlob.set(sha, blob.body.sha)
    uploaded += 1
    if (uploaded % 50 === 0) console.log(`  blobs: ${uploaded}/${blobBySha.size}`)
  }
  console.log(`blobs done: ${uploaded}`)
  // Replay commits oldest -> newest, with their original message/author/date.
  let previous
  for (const sha of commitList) {
    const meta = git('show', '-s', '--format=%an%n%ae%n%aI%n%cn%n%ce%n%cI', sha).split('\n')
    const message = git('show', '-s', '--format=%B', sha)
    const treeEntries = []
    for (const record of git('ls-tree', '-r', '-z', sha).split('\0')) {
      if (record === '') continue
      const tab = record.indexOf('\t')
      const parts = record.slice(0, tab).split(' ')
      if (parts[1] !== 'blob') continue
      treeEntries.push({
        path: record.slice(tab + 1),
        mode: parts[0] === '100755' ? '100755' : '100644',
        type: 'blob',
        sha: remoteBlob.get(parts[2]),
      })
    }
    const tree = await api('POST', `/repos/${REPO}/git/trees`, { tree: treeEntries })
    if (tree.status !== 201) {
      console.error(`github-push-api: tree for ${sha.slice(0, 7)} failed: HTTP ${tree.status} ${JSON.stringify(tree.body).slice(0, 200)}`)
      process.exit(1)
    }
    const commit = await api('POST', `/repos/${REPO}/git/commits`, {
      message,
      tree: tree.body.sha,
      ...(previous === undefined ? {} : { parents: [previous] }),
      author: { name: meta[0], email: meta[1], date: meta[2] },
      committer: { name: meta[3], email: meta[4], date: meta[5] },
    })
    if (commit.status !== 201) {
      console.error(`github-push-api: commit ${sha.slice(0, 7)} failed: HTTP ${commit.status} ${JSON.stringify(commit.body).slice(0, 200)}`)
      process.exit(1)
    }
    previous = commit.body.sha
  }
  // Replace whatever the branch points at (the snapshot chain) with the replayed history.
  const ref = await api('PATCH', `/repos/${REPO}/git/refs/heads/${branch}`, { sha: previous, force: true })
  if (ref.status !== 200) {
    console.error(`github-push-api: ref update failed: HTTP ${ref.status} ${JSON.stringify(ref.body).slice(0, 200)}`)
    process.exit(1)
  }
  console.log(`history pushed: ${REPO} ${branch} -> ${previous.slice(0, 7)} (${commitList.length} commits)`)
  console.log(`https://github.com/${REPO}/tree/${branch}`)
  if (META) {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    const patched = await api('PATCH', `/repos/${REPO}`, { description: pkg.description, homepage: pkg.homepage })
    console.log(`meta: description/homepage ${patched.status === 200 ? 'set' : `not set (HTTP ${patched.status})`}`)
  }
  process.exit(0)
}

// --- bootstrap an empty repository -------------------------------------------------------
// The Git Data API refuses to create blobs while the repository has no commit at all
// (HTTP 409 "Git Repository is empty"). The Contents API can create the first commit on
// an empty repository, so the first file goes through it and becomes the new commit's
// parent; everything else is then pushed with the Git Data API in one commit.
if (parentSha === undefined) {
  const seed = entries.find((entry) => entry.path === '.gitignore') ?? entries[0]
  const seedPut = await api('PUT', `/repos/${REPO}/contents/${encodeURIComponent(seed.path)}`, {
    message: 'chore: initial commit',
    content: readFileSync(path.join(ROOT, seed.path)).toString('base64'),
    branch,
  })
  if (seedPut.status !== 201) {
    console.error(`github-push-api: bootstrapping an empty repository failed: HTTP ${seedPut.status} ${JSON.stringify(seedPut.body).slice(0, 300)}`)
    process.exit(1)
  }
  parentSha = seedPut.body.commit.sha
  console.log(`bootstrap commit: ${parentSha.slice(0, 7)} (${seed.path})`)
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
  if (tree.status === 403 && entries.some((entry) => entry.path.startsWith('.github/workflows/'))) {
    console.error('hint: the tree contains .github/workflows/* — a fine-grained token needs the "Workflows: Read and write" repository permission (or a classic token with the "repo" + "workflow" scopes); GitHub refuses the tree otherwise.')
  }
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
