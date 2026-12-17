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
export const name = 'dsh-qa-workspace-changes-stub'

const MAIN_SESSION = 'session-qa-main-0001'
const WORKSPACE = '/tmp/dsh-wd-qa/workspace'

/** The summary the fixture Session announces at seq 2 (the shape the route reads). */
const SUMMARY = {
  cwd: WORKSPACE,
  files: [
    { path: 'deliverables/report.txt', display: 'report.txt' },
    { path: 'deliverables/中文 交付物.txt', display: '中文 交付物.txt' },
    { path: 'deliverables', display: 'deliverables' },
    { path: 'deliverables/missing.txt', display: 'missing.txt' },
  ],
}

export function apply(ctx) {
  const bySession = new Map([[MAIN_SESSION, new Map([[2, SUMMARY]])]])
  ctx.provide('workspaceChanges', {
    summary: (sessionId, seq) => bySession.get(sessionId)?.get(seq),
    diff: async () => undefined,
  })
}
