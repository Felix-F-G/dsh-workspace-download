#!/usr/bin/env node
/**
 * Build every fixture the e2e suite needs, entirely inside the isolated QA root
 * (`QA_DIR`, default `/tmp/dsh-wd-qa`). Never touches the real profile or `~/.dsh`.
 *
 * The QA root lives **outside the repository on purpose**: the route caps a whole
 * workspace download at 20000 entries / 2 GiB, and the repository itself is the
 * workspace a real GUI session downloads. Fixtures kept under the repo used to push
 * that real "download the whole workspace" request into 413.
 *
 * Fixtures:
 * - `<QA_DIR>/workspace/`        session `main` cwd: normal tree with Chinese
 *                                names, nested dirs, an empty dir, two symlinks.
 * - `<QA_DIR>/workspace-limits/` session `limits` cwd: sparse files over the byte
 *                                limits and a directory over MAX_ENTRIES.
 * - `<QA_DIR>/outside/`          a directory outside every session workspace
 *                                (fence test).
 * - `<QA_DIR>/home/sessions/`    persisted session headers (v4 zstd JSONL frames)
 *                                whose `cwd` points at the workspaces above, plus
 *                                a `root` session whose cwd is the repository
 *                                (the real "download the whole workspace" case).
 * - `<QA_DIR>/fixtures.json`     manifest consumed by `test/e2e/*.test.mjs`.
 *
 * Session fixture choice: the on-disk format is version 4 (header frame first,
 * one event per row). `ctx.sessions.get()` returns undefined for these
 * never-opened sessions, so the route must fall back to
 * `ctx.sessionPersistence.stat()`, which only reads the header frame. Writing a
 * single checksummed zstd frame with that header is therefore the smallest
 * artifact the backend accepts — verified with
 * `dsh headless --session-id <id>`, which adopts the fixture instead of
 * reporting `session "<id>" does not exist`.
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** QA data root: outside the repository, so fixtures never pollute a real
 * "download the whole workspace" request. `scripts/qa-e2e.sh` exports QA_DIR. */
const QA = process.env.QA_DIR ?? path.join(process.env.TMPDIR ?? '/tmp', 'dsh-wd-qa')
const WORKSPACE = path.join(QA, 'workspace')
const LIMITS = path.join(QA, 'workspace-limits')
const OUTSIDE = path.join(QA, 'outside')
const SESSIONS_ROOT = path.join(QA, 'home', 'sessions')

const MAIN_SESSION_ID = 'session-qa-main-0001'
const LIMITS_SESSION_ID = 'session-qa-limits-0001'
/** Session whose cwd is the repository itself: the real GUI's workspace root. */
const ROOT_SESSION_ID = 'session-qa-root-0001'

/** Mebibyte and gibibyte helpers for the sparse limit fixtures. */
const MiB = 1024 * 1024
const GiB = 1024 * MiB

/** Write one text file, creating parent directories. */
function writeText(absolute, text) {
  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, text)
}

/** Create an empty sparse file of `bytes` (no disk blocks allocated). */
function writeSparse(absolute, bytes) {
  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, '')
  truncateSync(absolute, bytes)
}

/** Recreate one symlink unconditionally. */
function writeSymlink(absolute, target) {
  mkdirSync(path.dirname(absolute), { recursive: true })
  rmSync(absolute, { force: true })
  symlinkSync(target, absolute)
}

/** True when the expensive opt-in fixture already exists (marker check). */
function fixtureComplete(dir) {
  try {
    return readdirSync(dir).includes('.complete')
  } catch {
    return false
  }
}

/**
 * Encode a session id as one safe path segment (mirrors the backend's `encodeSegment`).
 * @param raw - session id.
 * @returns filesystem-safe segment.
 */
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (const ch of raw) {
    if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) out += ch
    else out += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Build the readable project directory key for a cwd (mirrors the backend's
 * `projectKey`).
 * @param cwd - session working directory.
 * @returns one project directory name.
 */
function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (const ch of cwd) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/u, '') || 'root').slice(0, 251)}--`
}

/**
 * Materialize one persisted v4 session whose header carries `cwd`.
 * The backend stores a concatenation of independent zstd frames; a metadata-only
 * `stat` reads the first frame, so one checksummed header frame is a complete
 * fixture. Any previous artifact for the same id is replaced to keep the fixture
 * deterministic.
 * @param id - session id.
 * @param cwd - session working directory (the download root).
 */
function writeSession(id, cwd) {
  const dir = path.join(SESSIONS_ROOT, projectKey(cwd), encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  rmSync(path.join(dir, 'session.v4.jsonl.zstd'), { force: true })
  rmSync(path.join(dir, 'session.lock'), { force: true })
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: 1760000000000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  }
  const frame = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  })
  writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), frame)
}

/**
 * Append one durable event row as its own checksummed zstd frame to a session fixture.
 *
 * v4 event rows must be contiguous from `seq: 0`; a row that breaks the chain is
 * rejected by the reader (reported as a torn record). Call this after `writeSession`
 * and before the CLI adoption probe, which appends later events after ours.
 * @param id - session id written by {@link writeSession}.
 * @param cwd - the session's cwd (selects the project directory).
 * @param row - the event row: `{ type, seq, time, data }`.
 */
function appendSessionEvent(id, cwd, row) {
  const file = path.join(SESSIONS_ROOT, projectKey(cwd), encodeSegment(id), 'session.v4.jsonl.zstd')
  const frame = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  })
  writeFileSync(file, Buffer.concat([readFileSync(file), frame]))
}

// --- main workspace: the normal download tree ---------------------------------
mkdirSync(WORKSPACE, { recursive: true })
writeText(path.join(WORKSPACE, 'tree', 'hello.txt'), 'hello world\n')
writeText(path.join(WORKSPACE, 'tree', '中文 文件名.txt'), '中文内容\n')
writeText(path.join(WORKSPACE, 'tree', 'nested', 'a.txt'), 'a\n')
writeText(path.join(WORKSPACE, 'tree', 'nested', 'deep', 'b.txt'), 'b\n')
mkdirSync(path.join(WORKSPACE, 'tree', 'empty-dir'), { recursive: true })
writeSymlink(path.join(WORKSPACE, 'tree', 'link-to-hello.txt'), 'hello.txt')
writeSymlink(path.join(WORKSPACE, 'tree', 'escape-link.txt'), '../../outside/secret.txt')

// --- v0.4.0: exclude fixtures (SPEC.md §2.9) -------------------------------
// `tree` carries the names a real JS workspace has: `node_modules` at two depths,
// `.git` at two depths, `__pycache__`, a directory that merely *contains* the string
// (`subnode_modules`, NOT excluded by the exact-name rule), and a symlink whose own name
// is `node_modules` (exclusion wins over the symlink skip count). The workspace root
// also has a `node_modules` of its own for the whole-workspace exclude case.
writeText(path.join(WORKSPACE, 'tree', 'node_modules', 'pkg', 'index.js'), 'export default 1\n')
writeText(path.join(WORKSPACE, 'tree', 'node_modules', 'pkg', 'readme.md'), 'package readme\n')
writeText(path.join(WORKSPACE, 'tree', 'nested', 'node_modules', 'inner.js'), 'inner\n')
writeText(path.join(WORKSPACE, 'tree', '.git', 'HEAD'), 'ref: refs/heads/main\n')
writeText(path.join(WORKSPACE, 'tree', 'nested', '.git', 'config'), '[core]\n')
writeText(path.join(WORKSPACE, 'tree', '__pycache__', 'mod.pyc'), 'pyc\n')
writeText(path.join(WORKSPACE, 'tree', 'subnode_modules', 'keep.txt'), 'keep\n')
writeText(path.join(WORKSPACE, 'node_modules', 'mine.txt'), 'workspace-level node_modules\n')
writeSymlink(path.join(WORKSPACE, 'tree', 'subnode_modules', 'node_modules'), '../nested/a.txt')

// --- v0.4.0: multi-select fixtures (SPEC.md §2.8) ---------------------------
// `v4/` is selected in mixed batches: files at the archive root, directories as
// `<name>/` subtrees, one empty directory, two files sharing the basename `hello.txt`
// (top-level name collision), and a file named `nested` (collides with `v4/nested`).
writeText(path.join(WORKSPACE, 'v4', 'alpha.txt'), 'alpha\n')
writeText(path.join(WORKSPACE, 'v4', 'beta.txt'), 'beta\n')
writeText(path.join(WORKSPACE, 'v4', 'nested', 'a.txt'), 'a\n')
writeText(path.join(WORKSPACE, 'v4', 'nested', 'deep', 'c.txt'), 'c\n')
mkdirSync(path.join(WORKSPACE, 'v4', 'empty'), { recursive: true })
writeText(path.join(WORKSPACE, 'v4', 'dupA', 'hello.txt'), 'A\n')
writeText(path.join(WORKSPACE, 'v4', 'dupB', 'hello.txt'), 'B\n')
writeText(path.join(WORKSPACE, 'v4', 'other', 'nested'), 'file named nested\n')

// --- v0.5.0: Range / kind=list fixtures -------------------------------------
// `v5/` is the listing + range tree. Names are chosen so code-point order differs
// from case-insensitive order (`B.txt` < `Z.txt` < `a.txt`), includes a UTF-8 name, an
// empty file (Range on a 0-byte file is 416), a symlink to a file, a symlink to a
// directory and a broken symlink (listing reports the target type / `other`).
// `known.txt` carries a fixed mtime so the listing's `mtimeMs` can be pinned.
writeText(path.join(WORKSPACE, 'v5', 'B.txt'), 'B\n')
writeText(path.join(WORKSPACE, 'v5', 'Z.txt'), 'Z\n')
writeText(path.join(WORKSPACE, 'v5', 'a.txt'), 'a\n')
writeText(path.join(WORKSPACE, 'v5', 'alpha.txt'), 'alpha\n')
writeText(path.join(WORKSPACE, 'v5', 'known.txt'), 'known\n')
writeText(path.join(WORKSPACE, 'v5', 'empty.txt'), '')
writeText(path.join(WORKSPACE, 'v5', '中文.txt'), '中文\n')
writeText(path.join(WORKSPACE, 'v5', 'dir-a', 'inside.txt'), 'in\n')
mkdirSync(path.join(WORKSPACE, 'v5', 'dir-b'), { recursive: true })
writeSymlink(path.join(WORKSPACE, 'v5', 'link-to-file'), 'a.txt')
writeSymlink(path.join(WORKSPACE, 'v5', 'link-to-dir'), 'dir-a')
writeSymlink(path.join(WORKSPACE, 'v5', 'broken-link'), 'nope.txt')
const KNOWN_MTIME_MS = 1700000000000
utimesSync(path.join(WORKSPACE, 'v5', 'known.txt'), KNOWN_MTIME_MS / 1000, KNOWN_MTIME_MS / 1000)

// --- outside: never inside a session workspace --------------------------------
writeText(path.join(OUTSIDE, 'secret.txt'), 'secret\n')

// --- limits workspace: sparse files over the byte caps -------------------------
writeSparse(path.join(LIMITS, 'huge-sparse.bin'), 600 * MiB)
for (const name of ['a-1g.bin', 'b-1g.bin', 'c-1g.bin']) {
  writeSparse(path.join(LIMITS, 'oversize', name), 1 * GiB)
}
// HEAD zero-read probe: a file whose mode denies reading. HEAD of its directory must
// still answer 200 with statistics (metadata only); the GET of the same directory cannot
// produce a valid archive because the body read is refused. The file is recreated each run
// because a 000 file cannot be overwritten in place.
const UNREADABLE = path.join(LIMITS, 'unreadable')
writeText(path.join(UNREADABLE, 'keep.txt'), 'kept\n')
rmSync(path.join(UNREADABLE, 'secret.bin'), { force: true })
writeFileSync(path.join(UNREADABLE, 'secret.bin'), 'top secret content\n')
chmodSync(path.join(UNREADABLE, 'secret.bin'), 0o000)

// --- MAX_ENTRIES fixture, opt-in via QA_E2E_MANY=1 ----------------------------
// A flat directory with 20001 files costs minutes here: this sandboxed overlay
// slows file creation superlinearly with the directory entry count (~7ms/file at 500
// entries, ~250ms/file at 7000). Spread over 200 small directories the same 20201
// entries (200 dirs + 20000 files + marker) stay near ~8ms/file, so the one-time
// build is a few minutes instead of tens. The default e2e run covers the file-bytes
// and total-bytes limits (both sparse and instant) and skips this case unless the
// fixture was built by an explicit `QA_E2E_MANY=1 ./scripts/qa-e2e.sh` run.
const MANY = path.join(LIMITS, 'many')
const MANY_GROUPS = 200
const MANY_FILES_PER_GROUP = 100
const MANY_ENTRIES = MANY_GROUPS * MANY_FILES_PER_GROUP + MANY_GROUPS + 1
let manyReady = fixtureComplete(MANY)
if (process.env.QA_E2E_MANY === '1' && !manyReady) {
  console.log(`building MAX_ENTRIES fixture (${MANY_ENTRIES} entries, one-time) ...`)
  rmSync(MANY, { recursive: true, force: true })
  for (let group = 0; group < MANY_GROUPS; group += 1) {
    const dir = path.join(MANY, `g-${String(group).padStart(3, '0')}`)
    mkdirSync(dir, { recursive: true })
    for (let index = 0; index < MANY_FILES_PER_GROUP; index += 1) {
      writeFileSync(path.join(dir, `f-${String(index).padStart(3, '0')}.txt`), '')
    }
  }
  writeFileSync(path.join(MANY, '.complete'), '')
  manyReady = true
}

// --- v0.6.0: deliverables fixture (SPEC.md §2.16) ---------------------------
// The main session gets one `deliverables/presented` event at seq 0 (the fixture's
// first event; the adoption probe appends later events after it). Its `files` list
// covers: a plain file, a UTF-8 name, a directory (409) and a missing path (404).
writeText(path.join(WORKSPACE, 'deliverables', 'report.txt'), 'report body\n')
writeText(path.join(WORKSPACE, 'deliverables', '中文 交付物.txt'), '交付物内容\n')

// --- persisted sessions ------------------------------------------------------
mkdirSync(SESSIONS_ROOT, { recursive: true })
writeSession(MAIN_SESSION_ID, WORKSPACE)
appendSessionEvent(MAIN_SESSION_ID, WORKSPACE, {
  type: 'deliverables/presented',
  seq: 0,
  time: 1760000001000,
  data: {
    turn: 1,
    callId: 'call-qa-deliverable',
    files: [
      { path: 'deliverables/report.txt', description: 'the report' },
      { path: 'deliverables/中文 交付物.txt' },
      { path: 'deliverables' },
      { path: 'deliverables/missing.txt' },
    ],
  },
})
writeSession(LIMITS_SESSION_ID, LIMITS)
writeSession(ROOT_SESSION_ID, ROOT)

const manifest = {
  root: ROOT,
  workspace: { main: WORKSPACE, limits: LIMITS, outside: OUTSIDE, root: ROOT },
  main: { sessionId: MAIN_SESSION_ID, cwd: WORKSPACE },
  limits: { sessionId: LIMITS_SESSION_ID, cwd: LIMITS },
  rootSession: { sessionId: ROOT_SESSION_ID, cwd: ROOT },
  limitsFixture: { fileBytes: 600 * MiB, oversizeBytes: 3 * GiB, entryCount: MANY_ENTRIES, manyReady },
  files: {
    hello: 'tree/hello.txt',
    chinese: 'tree/中文 文件名.txt',
    chineseBaseName: '中文 文件名.txt',
    nested: 'tree/nested/deep/b.txt',
    emptyDir: 'tree/empty-dir',
    zipTarget: 'tree',
    zipRoot: '.',
    symlink: 'tree/link-to-hello.txt',
    outsideFile: '../outside/secret.txt',
    outsideDir: '../outside',
    unreadable: 'unreadable',
    v4: 'v4',
    v4Alpha: 'v4/alpha.txt',
    v4Beta: 'v4/beta.txt',
    v4Nested: 'v4/nested',
    v4Deep: 'v4/nested/deep',
    v4Empty: 'v4/empty',
    v4DupA: 'v4/dupA/hello.txt',
    v4DupB: 'v4/dupB/hello.txt',
    v4OtherNested: 'v4/other/nested',
    treeNodeModules: 'tree/node_modules',
    treeNestedNodeModules: 'tree/nested/node_modules',
    treeSubNodeModules: 'tree/subnode_modules',
    treeExcludedLink: 'tree/subnode_modules/node_modules',
    treeGit: 'tree/.git',
    treePycache: 'tree/__pycache__',
    v5: 'v5',
    v5Hello: 'v5/known.txt',
    v5Empty: 'v5/empty.txt',
    v5KnownMtimeMs: 1700000000000,
    deliverableReport: 'deliverables/report.txt',
    deliverableChinese: 'deliverables/中文 交付物.txt',
    deliverableChineseBaseName: '中文 交付物.txt',
    deliverableDir: 'deliverables',
    deliverableMissing: 'deliverables/missing.txt',
  },
  deliverable: { sessionId: MAIN_SESSION_ID, seq: 0, indexes: { report: 0, chinese: 1, dir: 2, missing: 3 } },
  symlinksInTree: 3,
  // Whole-workspace scans cover tree (3 symlinks) + v5 (3 symlinks).
  symlinksInWorkspace: 6,
  // v0.4.0 fixtures: names the exclude / statistics-header cases pin.
  excludeFixture: {
    defaultExcludes: ['node_modules', '.git', '__pycache__'],
  },
}
writeFileSync(path.join(QA, 'fixtures.json'), `${JSON.stringify(manifest, null, 2)}\n`)

// --- self-check: the real CLI must adopt the fixture sessions ----------------
const dshHome = path.join(QA, 'home')
for (const [label, id, cwd] of [
  ['main', MAIN_SESSION_ID, WORKSPACE],
  ['limits', LIMITS_SESSION_ID, LIMITS],
  ['root', ROOT_SESSION_ID, ROOT],
]) {
  let output = ''
  try {
    output = execFileSync('dsh', ['headless', '--json', '--session-id', id, 'hi'], {
      cwd,
      env: { ...process.env, DSH_HOME: dshHome, DEEPSEEK_API_KEY: '' },
      encoding: 'utf8',
      timeout: 60000,
    })
  } catch (error) {
    output = String(error.stdout ?? '') + String(error.stderr ?? '')
  }
  if (!output.includes(`"sessionId":"${id}"`)) {
    throw new Error(`session fixture ${id} was not adopted by dsh:\n${output.slice(0, 2000)}`)
  }
  console.log(`[evidence] session fixture adopted by dsh headless --session-id ${id} (cwd=${cwd})`)
}

console.log(`fixtures ready: main=${MAIN_SESSION_ID} limits=${LIMITS_SESSION_ID} root=${ROOT_SESSION_ID}`)
console.log(`qa-root=${QA}`)
console.log(`workspace=${WORKSPACE}`)
