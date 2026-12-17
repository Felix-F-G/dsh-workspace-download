/**
 * QA-only stand-in for the `workspaceChanges` service (NOT shipped).
 *
 * `kind=deliverable&source=changed` resolves its file through
 * `ctx.get('workspaceChanges').summary(sessionId, seq)`, which the real service keeps
 * in memory only for a live Session (turn events + file tools). The isolated e2e
 * instance never runs an agent turn (no model credentials), so this stub supplies a
 * fixed summary for the fixture Session. The e2e suite disables the real
 * `workspace-changes` row and inserts this plugin through the isolated profile patch
 * for the changed-file cases only, then restores `[]`.
 */
import path from 'node:path'

export const name = 'dsh-qa-workspace-changes-stub'

/** QA root: `QA_DIR`, else the parent of `DSH_HOME`, else the default under TMPDIR. */
const QA_DIR = process.env.QA_DIR
  ?? (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? path.dirname(process.env.DSH_HOME)
    : path.join(process.env.TMPDIR ?? '/tmp', 'dsh-wd-qa'))
const MAIN_SESSION = 'session-qa-main-0001'

/**
 * The summary the fixture Session announces at seq 2 (the shape the route reads).
 * Its `cwd` is `workspace/deliverables`, deliberately DIFFERENT from the fixture
 * session's own cwd (`workspace`): a relative `report.txt` only resolves when the
 * route really uses `summary.cwd` as the root (v0.8.0).
 */
const SUMMARY = {
  cwd: path.join(QA_DIR, 'workspace', 'deliverables'),
  files: [
    { path: 'report.txt', display: 'report.txt' },
    { path: '中文 交付物.txt', display: '中文 交付物.txt' },
    { path: '.', display: 'deliverables' },
    { path: 'missing.txt', display: 'missing.txt' },
  ],
}

/**
 * Only the changed-file route is covered while this stub is active: the real
 * `workspace-changes` is disabled in the isolated profile patch, so live summaries
 * and diffs are not produced (the e2e does not open the UI in that window).
 */
export function apply(ctx) {
  const bySession = new Map([[MAIN_SESSION, new Map([[2, SUMMARY]])]])
  ctx.provide('workspaceChanges', {
    summary: (sessionId, seq) => bySession.get(sessionId)?.get(seq),
    diff: async () => undefined,
  })
}
