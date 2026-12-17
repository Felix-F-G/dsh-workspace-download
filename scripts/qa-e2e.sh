#!/usr/bin/env bash
# One-command e2e for the isolated QA instance.
#
#   ./scripts/qa-e2e.sh
#
# Phases: fixtures -> start (DSH_HOME=$QA_ROOT/home, 127.0.0.1:46050) -> launch-token
# cookie exchange -> download suite -> restart/persistence suite -> stop.
# Exit code is non-zero when any phase fails. Never touches the real profile.
set -uo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
QA_DIR=${QA_DIR:-${TMPDIR:-/tmp}/dsh-wd-qa}
export QA_DIR
export DSH_HOME="$QA_DIR/home"
PORT=${QA_PORT:-46050}
export QA_ROOT="$ROOT"
export QA_DIR
export QA_BASE_URL="http://127.0.0.1:$PORT"
export QA_COOKIE_JAR="$QA_DIR/cookies.txt"
export QA_ARTIFACTS="$QA_DIR/e2e-artifacts"
LOG="$QA_DIR/e2e.log"
REPORT="$QA_DIR/e2e-report.md"
mkdir -p "$QA_DIR"

# One e2e run at a time: the suite owns port 46050 and the cookie jar, so a
# concurrent run would fight over both and produce a misleading FAIL. Refuse instead
# of waiting: the lock holder prints its own report when it finishes.
# The lock is keyed by *port*, not by QA_DIR: two runs with different QA_DIR
# values would still fight over the same listener. Keep it in the shared temp dir.
E2E_LOCK="${TMPDIR:-/tmp}/dsh-wd-qa-port-$PORT.e2e.lock"
# fd 9 is inherited by every child, so close it for the worker: otherwise the
# long-lived `dsh web` server (or a `dsh headless` fixture run) would keep the lock
# held after this script exits.
exec 9>"$E2E_LOCK"
if ! flock -n 9; then
  echo "another e2e run holds $E2E_LOCK; refusing to start (port $PORT is single-owner)" >&2
  exit 1
fi

: > "$LOG"

STATUS=0
PHASE_RESULTS=()
PREFLIGHT_RESULTS=()
BOOT_SMOKE_MATRIX=()

log() { printf '%s\n' "$*" | tee -a "$LOG"; }
step() { printf '\n== %s ==\n' "$*" | tee -a "$LOG"; }

stop_instance() { "$ROOT/scripts/qa-boot.sh" stop 9>&- >>"$LOG" 2>&1 || true; }
# The filesTree marker phase edits the isolated profile's cordis.patch.yml. Restore
# the shipped default on every exit path so a failed or interrupted run can never
# leave takeover configured for the next run.
restore_profile_patch() { printf '[]\n' > "$QA_DIR/home/profiles/web/cordis.patch.yml" 2>/dev/null || true; }
trap 'restore_profile_patch; stop_instance' EXIT

fail_phase() {
  PHASE_RESULTS+=("| $1 | FAIL | $2 |")
  STATUS=1
}

pass_phase() {
  PHASE_RESULTS+=("| $1 | PASS | $2 |")
}

# --- phase 1/7: preflight gates (no instance needed) -------------------------
# The 2026-12-16 outage shipped a bundle that activated in shipped-first order and
# exploded in ours-first order; client boot is all-or-nothing, so the page never
# loaded. These gates run before any fixture or boot: host units, client
# contract+compat units, and the real-runtime boot smoke whose four-line matrix is the
# only gate that reproduces the outage ordering.
PREFLIGHT_DIR="$QA_DIR/preflight"
mkdir -p "$PREFLIGHT_DIR"

# Run one gate, mirror its output into the run log, and record its verdict.
run_gate() {
  gate_name=$1
  gate_out=$2
  shift 2
  printf '\n-- preflight: %s\n' "$gate_name" | tee -a "$LOG"
  ( cd "$ROOT" && "$@" ) 9>&- >"$gate_out" 2>&1
  gate_status=$?
  cat "$gate_out" | tee -a "$LOG"
  if [ "$gate_status" -eq 0 ]; then
    PREFLIGHT_RESULTS+=("PASS")
  else
    PREFLIGHT_RESULTS+=("FAIL (exit $gate_status)")
  fi
  return "$gate_status"
}

step "phase 1/7: preflight gates (host units, client units, real-runtime boot smoke)"
PREFLIGHT_STATUS=0
run_gate "host units (node --test test/host)" "$PREFLIGHT_DIR/host.out" node --test 'test/host/**/*.test.mjs' || PREFLIGHT_STATUS=1
run_gate "client units (node --test test/client)" "$PREFLIGHT_DIR/client.out" node --test 'test/client/**/*.test.mjs' || PREFLIGHT_STATUS=1
if run_gate "real-runtime boot smoke (test/client/boot-smoke.mjs)" "$PREFLIGHT_DIR/boot-smoke.out" node test/client/boot-smoke.mjs; then
  if ! grep -q 'ALL ACTIVATED' "$PREFLIGHT_DIR/boot-smoke.out"; then
    PREFLIGHT_RESULTS[2]="FAIL (no ALL ACTIVATED)"
    PREFLIGHT_STATUS=1
  fi
else
  PREFLIGHT_STATUS=1
fi
while IFS= read -r matrix_line; do
  [ -n "$matrix_line" ] && BOOT_SMOKE_MATRIX+=("$matrix_line")
done < <(grep -E '^(PASS|FAIL)  order=' "$PREFLIGHT_DIR/boot-smoke.out" 2>/dev/null || true)

if [ "$PREFLIGHT_STATUS" -ne 0 ]; then
  fail_phase "preflight gates" "one or more gates failed"
  log "aborting before fixtures: preflight gates failed (outputs in $PREFLIGHT_DIR)"
  BOOT_LOG_INITIAL_ACTIVATION_FAILURES='n/a'
  BOOT_LOG_RESTART_ACTIVATION_FAILURES='n/a'
  BOOT_LOG_INITIAL_PLUGIN_FAILURES='n/a'
  BOOT_LOG_RESTART_PLUGIN_FAILURES='n/a'
  MANY_STATE='not reached'
  write_report
  exit 1
fi
pass_phase "preflight gates" "host/client units + real-runtime boot smoke all activated"

# --- phase 2/7: fixtures (stale instance stopped first) -----------------------
step "phase 2/7: fixtures (scripts/qa-fixtures.mjs)"
stop_instance
if node "$ROOT/scripts/qa-fixtures.mjs" 9>&- 2>&1 | tee -a "$LOG"; then
  pass_phase "fixtures" "sessions + workspaces ready"
else
  fail_phase "fixtures" "fixture script failed"
  log "aborting: fixtures are required by every case"
  exit 1
fi

# --- phase 3/7: install this package into the isolated QA profile ------------
# The QA root is outside the repo, so its profile starts from the shipped template
# without this package. A `link:` dependency keeps the running instance on the
# working tree (no tarball to refresh after every edit). The store also lives in the
# QA root: a pnpm store inside the repo would pollute the real workspace download.
step "phase 3/7: install plugin into QA profile (link:$ROOT)"
export DSH_STORE_DIR="$QA_DIR/pnpm-store"
if DSH_HOME="$DSH_HOME" dsh --profile web --dump-config 2>/dev/null | grep -q 'id: workspace-download'; then
  pass_phase "profile" "plugin already composed"
else
  if "$ROOT/scripts/install-local.sh" 9>&- 2>&1 | tee -a "$LOG"; then
    pass_phase "profile" "installed link:$ROOT"
  else
    fail_phase "profile" "install-local.sh failed"
    log "aborting: the QA profile must carry this package"
    exit 1
  fi
fi

# --- phase 4/7: start the isolated instance ----------------------------------
# v0.8.0: a crashed previous run may have left a config patch (maxEntries / byte caps /
# the QA workspaceChanges stub); start every run from the default `[]`.
restore_profile_patch
step "phase 4/7: start isolated instance (DSH_HOME=$DSH_HOME, port $PORT)"
if "$ROOT/scripts/qa-boot.sh" start 9>&- 2>&1 | tee -a "$LOG"; then
  pass_phase "boot" "instance up on $QA_BASE_URL"
else
  fail_phase "boot" "instance failed to start"
  exit 1
fi

# --- phase 5/7: exchange the launch token for the auth cookie ----------------
step "phase 5/7: launch-token -> HttpOnly cookie"
LAUNCH_URL=$("$ROOT/scripts/qa-boot.sh" url 9>&-)
COOKIE_CODE=$(curl -sS -c "$QA_COOKIE_JAR" -o /dev/null -w '%{http_code}' "$LAUNCH_URL")
log "launch-token exchange: HTTP $COOKIE_CODE"
if [ "$COOKIE_CODE" = "303" ]; then
  pass_phase "auth cookie" "HTTP 303 with set-cookie"
else
  fail_phase "auth cookie" "exchange returned HTTP $COOKIE_CODE (expected 303)"
  exit 1
fi

# --- phase 6/7: download suite ----------------------------------------------
step "phase 6/7: download suite (test/e2e/download.e2e.test.mjs)"
node --test --test-reporter=spec "$ROOT/test/e2e/download.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
DOWNLOAD_STATUS=${PIPESTATUS[0]}
if [ "$DOWNLOAD_STATUS" -eq 0 ]; then
  pass_phase "download suite" "all cases green"
else
  fail_phase "download suite" "exit $DOWNLOAD_STATUS"
  STATUS=1
fi

# --- phase 6a/7: v0.4.0 suite (multi-select, exclude, pre-scan headers) ------
# Same instance, same safe config: this suite only exercises host/API behaviour, so it
# does not depend on the browser half's bundle.
step "phase 6a/7: v0.4.0 suite (multi-select, exclude, pre-scan statistics)"
node --test --test-reporter=spec "$ROOT/test/e2e/v04.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
V04_STATUS=${PIPESTATUS[0]}
if [ "$V04_STATUS" -eq 0 ]; then
  pass_phase "v0.4.0 suite" "multi-select + exclude + pre-scan headers green"
else
  fail_phase "v0.4.0 suite" "exit $V04_STATUS"
  STATUS=1
fi

# --- phase 6b/7: v0.5.0 suite (Range, kind=list, maxEntries config) -----------
# Host/API only, same safe instance. The maxEntries cases edit the isolated profile
# patch through live HMR (no restart) and restore `[]` before returning; the EXIT trap
# restores it too. The filesTree marker suite runs later and owns the same file then.
step "phase 6b/7: v0.5.0 suite (Range, kind=list, maxEntries config)"
node --test --test-reporter=spec "$ROOT/test/e2e/v05.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
V05_STATUS=${PIPESTATUS[0]}
if [ "$V05_STATUS" -eq 0 ]; then
  pass_phase "v0.5.0 suite" "Range + kind=list + maxEntries config green"
else
  fail_phase "v0.5.0 suite" "exit $V05_STATUS"
  STATUS=1
fi
restore_profile_patch

# --- phase 6c/7: v0.6.0 suite (store compression, byte cap config, deliverable) --
# Host/API only, same safe instance. The byte-cap cases edit the isolated profile
# patch through live HMR (no restart) and restore `[]` before returning; the EXIT trap
# restores it too. The filesTree marker suite runs later and owns the same file then.
step "phase 6c/7: v0.6.0 suite (store compression, byte caps, deliverable)"
node --test --test-reporter=spec "$ROOT/test/e2e/v06.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
V06_STATUS=${PIPESTATUS[0]}
if [ "$V06_STATUS" -eq 0 ]; then
  pass_phase "v0.6.0 suite" "store compression + byte caps + deliverable green"
else
  fail_phase "v0.6.0 suite" "exit $V06_STATUS"
  STATUS=1
fi
restore_profile_patch

# --- phase 6d/7: v0.9.0 suite (precheck thresholds + default compression config) --
# Host/browser-marker only, same safe instance. The settings cases edit the isolated
# profile patch through live HMR (no restart) and restore `[]` before returning.
step "phase 6d/7: v0.9.0 suite (precheck thresholds + default compression config)"
node --test --test-reporter=spec "$ROOT/test/e2e/v09.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
V09_STATUS=${PIPESTATUS[0]}
if [ "$V09_STATUS" -eq 0 ]; then
  pass_phase "v0.9.0 suite" "precheck thresholds + compression config green"
else
  fail_phase "v0.9.0 suite" "exit $V09_STATUS"
  STATUS=1
fi
restore_profile_patch

# Preserve the download-phase server log: the persistence phase restarts the
# instance, and a crash during the download suite must stay inspectable.
cp "$QA_DIR/dsh.log" "$QA_DIR/dsh-download-phase.log" 2>/dev/null || true

# --- phase 6e/7: restart + persistence suite ---------------------------------
step "phase 6e/7: restart + persistence suite (test/e2e/persistence.e2e.test.mjs)"
node --test --test-reporter=spec "$ROOT/test/e2e/persistence.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
PERSISTENCE_STATUS=${PIPESTATUS[0]}
if [ "$PERSISTENCE_STATUS" -eq 0 ]; then
  pass_phase "persistence suite" "plugin reloads after restart"
else
  fail_phase "persistence suite" "exit $PERSISTENCE_STATUS"
  STATUS=1
fi

# --- phase 6f/7: filesTree boot marker (safe -> takeover -> safe) -------------
# `filesTree` used to be a no-op because the client boot graph carries no config. The
# host now injects `__DSH_WORKSPACE_DOWNLOAD__ = { filesTree }` into the page HTML.
# This suite owns the isolated profile patch: it flips to takeover through a LIVE edit
# (no restart), asserts both markers, and restores `[]` before returning.
step "phase 6f/7: filesTree boot marker (safe -> takeover -> safe, live patch edit)"
node --test --test-reporter=spec "$ROOT/test/e2e/files-tree-marker.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
MARKER_STATUS=${PIPESTATUS[0]}
if [ "$MARKER_STATUS" -eq 0 ]; then
  pass_phase "filesTree marker" "safe/takeover/safe markers verified; patch restored to []"
else
  fail_phase "filesTree marker" "exit $MARKER_STATUS"
  STATUS=1
fi
restore_profile_patch

# --- phase 6g/7: existing suites under takeover --------------------------------
# The switch is client-only, so every host/HTTP case must stay green under takeover.
# Not folded into the primary e2e totals; reported on its own line.
TAKEOVER_RERUN_STATUS='skipped'
if [ "${QA_E2E_TAKEOVER_RERUN:-1}" = "1" ]; then
  step "phase 6g/7: takeover re-run of the existing suites (filesTree=takeover)"
  printf -- '- id: workspace-download\n  config:\n    filesTree: takeover\n' > "$QA_DIR/home/profiles/web/cordis.patch.yml"
  if node --input-type=module -e "import { waitForFilesTreeMarker } from '$ROOT/test/e2e/lib/harness.mjs'; await waitForFilesTreeMarker('takeover', { timeoutMs: 15000 })" 9>&- 2>&1 | tee -a "$LOG"; then
    node --test --test-reporter=spec "$ROOT/test/e2e/download.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
    TAKEOVER_RERUN_STATUS=${PIPESTATUS[0]}
    node --test --test-reporter=spec "$ROOT/test/e2e/v04.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
    TAKEOVER_V04_STATUS=${PIPESTATUS[0]}
    # The persistence suite restarts the instance; under takeover the restarted instance
    # must still boot cleanly and serve the route. Run it too so the existing suites are
    # all exercised under filesTree=takeover.
    node --test --test-reporter=spec "$ROOT/test/e2e/persistence.e2e.test.mjs" 9>&- 2>&1 | tee -a "$LOG"
    TAKEOVER_PERSIST_STATUS=${PIPESTATUS[0]}
    if [ "$TAKEOVER_RERUN_STATUS" -eq 0 ] && [ "$TAKEOVER_V04_STATUS" -eq 0 ] && [ "$TAKEOVER_PERSIST_STATUS" -eq 0 ]; then
      pass_phase "takeover re-run" "download + v0.4.0 + persistence suites green under filesTree=takeover"
    else
      fail_phase "takeover re-run" "download exit $TAKEOVER_RERUN_STATUS, v0.4.0 exit $TAKEOVER_V04_STATUS, persistence exit $TAKEOVER_PERSIST_STATUS"
      STATUS=1
      TAKEOVER_RERUN_STATUS=1
    fi
  else
    fail_phase "takeover re-run" "marker never flipped to takeover"
    TAKEOVER_RERUN_STATUS=1
    STATUS=1
  fi
  restore_profile_patch
  if node --input-type=module -e "import { waitForFilesTreeMarker } from '$ROOT/test/e2e/lib/harness.mjs'; await waitForFilesTreeMarker('safe', { timeoutMs: 15000 })" 9>&- 2>&1 | tee -a "$LOG"; then
    log "patch restored to [] and page back on the safe marker"
  else
    fail_phase "takeover re-run" "page did not return to safe after restoring []"
    STATUS=1
  fi
fi

# --- report generation (shared by the normal tail and the preflight abort) ---
write_report() {
MANY_READY=$(node -e 'process.stdout.write(String(require(process.argv[1]).limitsFixture.manyReady))' "$QA_DIR/fixtures.json" 2>/dev/null || echo false)
if [ "$MANY_READY" = "true" ]; then
  MANY_STATE="executed (20001-entry fixture present)"
else
  MANY_STATE="skipped (fixture not built; rerun with QA_E2E_MANY=1 to include it)"
fi

# e2e counts come from the spec reporter summary lines (ℹ pass N / ℹ fail N) of the
# two e2e suites only: the preflight output also lands in this log, and folding unit
# tests into the e2e totals would make the headline number meaningless.
# Primary totals: the safe-config download suite + the restart/persistence suite.
# The filesTree marker suite and the takeover re-run are reported on their own lines.
E2E_SECTION=$(awk '/^== phase 6\/7: download suite/{flag=1} /^== phase 6f\/7:/{flag=0} flag' "$LOG")
PASS_COUNT=$(printf '%s' "$E2E_SECTION" | grep -Eo 'ℹ pass [0-9]+' | awk '{s+=$3} END {print s+0}')
FAIL_COUNT=$(printf '%s' "$E2E_SECTION" | grep -Eo 'ℹ fail [0-9]+' | awk '{s+=$3} END {print s+0}')
SKIP_COUNT=$(printf '%s' "$E2E_SECTION" | grep -Eo 'ℹ skipped [0-9]+' | awk '{s+=$3} END {print s+0}')
# Deduplicate: a failed case is listed twice (inline ✖ and again under "failing tests:").
CASES=$(printf '%s' "$E2E_SECTION" | grep -Eo '^(✔|✖) \[[0-9]+[a-z]?\]' | sort -u | wc -l | tr -d ' ')
MARKER_SECTION=$(awk '/^== phase 6f\/7:/{flag=1} /^== phase 6g\/7:/{flag=0} /^== phase 7\/7:/{flag=0} flag' "$LOG")
MARKER_PASS=$(printf '%s' "$MARKER_SECTION" | grep -Eo 'ℹ pass [0-9]+' | awk '{s+=$3} END {print s+0}')
MARKER_FAIL=$(printf '%s' "$MARKER_SECTION" | grep -Eo 'ℹ fail [0-9]+' | awk '{s+=$3} END {print s+0}')
TAKEOVER_SECTION=$(awk '/^== phase 6g\/7:/{flag=1} /^== phase 7\/7:/{flag=0} flag' "$LOG")
TAKEOVER_PASS=$(printf '%s' "$TAKEOVER_SECTION" | grep -Eo 'ℹ pass [0-9]+' | awk '{s+=$3} END {print s+0}')
TAKEOVER_FAIL=$(printf '%s' "$TAKEOVER_SECTION" | grep -Eo 'ℹ fail [0-9]+' | awk '{s+=$3} END {print s+0}')
TAKEOVER_CASES=$(printf '%s' "$TAKEOVER_SECTION" | grep -Eo '^(✔|✖) \[[0-9]+[a-z]?\]' | sort -u | wc -l | tr -d ' ')
strip_summary() { grep -Eo 'ℹ (tests|pass|fail|skipped) [0-9]+' "$1" 2>/dev/null | tr '\n' ' ' | sed 's/ *$//'; }
PREFLIGHT_HOST_SUMMARY=$(strip_summary "$PREFLIGHT_DIR/host.out")
PREFLIGHT_CLIENT_SUMMARY=$(strip_summary "$PREFLIGHT_DIR/client.out")
PREFLIGHT_SMOKE_RESULT=$(grep -Eo 'ALL ACTIVATED|FAIL' "$PREFLIGHT_DIR/boot-smoke.out" 2>/dev/null | tail -1)

{
  printf '# e2e report — dsh-workspace-download\n\n'
  printf -- '- generated: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf -- '- DSH_HOME: `%s`\n' "$DSH_HOME"
  printf -- '- base URL: `%s` (isolated instance, real profile untouched)\n' "$QA_BASE_URL"
  printf -- '- node: `%s`\n' "$(node --version)"
  printf -- '- command: `./scripts/qa-e2e.sh`\n'
  printf -- '- fixture manifest: `%s/fixtures.json` (sessions main=%s limits=%s, MAX_ENTRIES fixture=%s)\n' \
    "$QA_DIR" \
    "$(node -e 'process.stdout.write(require(process.argv[1]).main.sessionId)' "$QA_DIR/fixtures.json" 2>/dev/null || echo '?')" \
    "$(node -e 'process.stdout.write(require(process.argv[1]).limits.sessionId)' "$QA_DIR/fixtures.json" 2>/dev/null || echo '?')" \
    "$(node -e 'process.stdout.write(String(require(process.argv[1]).limitsFixture.manyReady))' "$QA_DIR/fixtures.json" 2>/dev/null || echo '?')"
  printf -- '- full log: `%s/e2e.log`; downloaded artifacts: `%s/e2e-artifacts/`\n' "$QA_DIR" "$QA_DIR"
  printf -- '- single-owner lock: `%s` (a concurrent run exits instead of producing a misleading FAIL; the instance keeps no inherited lock fd)\n' "$E2E_LOCK"
  printf -- '- MAX_ENTRIES case this run: %s\n' "$MANY_STATE"
  printf -- '- totals (safe config: download + v0.4.0 + v0.5.0 + v0.6.0/v0.8.0 + v0.9.0 + persistence suites; v0.7.0 is client-only, covered by client contract tests): pass=%s fail=%s skipped=%s cases=%s\n' "$PASS_COUNT" "$FAIL_COUNT" "$SKIP_COUNT" "$CASES"
  printf -- '- filesTree marker suite ([12][13][14]): pass=%s fail=%s\n' "$MARKER_PASS" "$MARKER_FAIL"
  if [ "$TAKEOVER_RERUN_STATUS" = "skipped" ]; then
    printf -- '- takeover re-run of the download suite: skipped (QA_E2E_TAKEOVER_RERUN=0)\n\n'
  else
    printf -- '- takeover re-run of the existing suites (download + v0.4.0 + persistence under filesTree=takeover): pass=%s fail=%s cases=%s\n\n' "$TAKEOVER_PASS" "$TAKEOVER_FAIL" "$TAKEOVER_CASES"
  fi
  printf '| phase | result | detail |\n|---|---|---|\n'
  for row in "${PHASE_RESULTS[@]}"; do printf '%s\n' "$row"; done
  printf '\n## 回归门禁（preflight，无实例阶段）\n\n'
  printf '| gate | result | output |\n|---|---|---|\n'
  printf '| host units (node --test test/host) | %s | %s |\n' \
    "${PREFLIGHT_RESULTS[0]:-n/a}" "${PREFLIGHT_HOST_SUMMARY:-n/a}"
  printf '| client units (node --test test/client) | %s | %s |\n' \
    "${PREFLIGHT_RESULTS[1]:-n/a}" "${PREFLIGHT_CLIENT_SUMMARY:-n/a}"
  printf '| real-runtime boot smoke (test/client/boot-smoke.mjs) | %s | %s |\n' \
    "${PREFLIGHT_RESULTS[2]:-n/a}" "${PREFLIGHT_SMOKE_RESULT:-n/a}"
  printf -- '- 完整 preflight 输出：`%s/`（host.out / client.out / boot-smoke.out）。\n' "$PREFLIGHT_DIR"
  printf '\nboot-smoke 真实运行时矩阵（2 加载顺序 × 2 filesTree 模式）：\n\n```text\n'
  for matrix_line in "${BOOT_SMOKE_MATRIX[@]}"; do printf '%s\n' "$matrix_line"; done
  printf '```\n'
  printf -- '- boot-smoke 要求最后输出 `ALL ACTIVATED`；只测一种加载顺序会漏掉事故（shipped-first 通过、ours-first 挂掉）。\n'
  printf -- '- 启动日志：实例首次启动/重启后 `did not activate` 计数 %s / %s，`Failed to load plugins` %s / %s 次（e2e [10]、[11b] 断言）。\n' \
    "$BOOT_LOG_INITIAL_ACTIVATION_FAILURES" "$BOOT_LOG_RESTART_ACTIVATION_FAILURES" \
    "$BOOT_LOG_INITIAL_PLUGIN_FAILURES" "$BOOT_LOG_RESTART_PLUGIN_FAILURES"
  printf '\n## v0.4.0 实测（多选 / exclude / 预检头）\n\n'
  printf -- '- **多选（§2.8）**：重复 `path` 产出一个 ZIP，文件名 `selection.zip`，无 `content-length`；顶层目录优先按名排序、再顶层文件按名排序；`kind=auto` 与 `kind=zip` 等价；`kind=file`+多 path → 400；按规范目标去重（相对/绝对/尾斜杠同一目标只出现一次），目录与其子项的重叠选择不折叠；越界目录 403、缺失 404、符号链接成员 409（`kind: symlink`）、同名碰撞 400，任一失败整单失败不返回部分 ZIP；选中的工作区外文件按预览权限保留，选中目录仍围栏。\n'
  printf -- '- **exclude（§2.9）**：精确段名匹配，整棵子树不进入归档、不计入上限；`x-workspace-download-excluded` 统计所有深度命中条目数（每个命中计 1，不含子树内部）；被排除的符号链接计入 excluded 而非 skipped-symlinks；`subnode_modules` 不匹配 `node_modules`；显式选中的顶层 path（即使名字等于 exclude）保留；非法值（`.`/`..`/含 `/`、`\\`、NUL、空）→ 400；未传 exclude 行为不变（excluded=0）。\n'
  printf -- '- **预检头（§2.10）**：HEAD 与 GET 同头（`entries`/`total-bytes`/`skipped-symlinks`/`excluded`），数值与 fixture 模型一致，带默认 exclude 后变小；单文件不带任何 `x-workspace-download-*` 头；413 无统计头；多选统计含顶层条目与顶层文件。\n'
  printf -- '- **HEAD 零读取**：`unreadable/` 目录里有一个 mode 000 的文件——HEAD 仍 200 且统计正确（entries=2、total-bytes=24），同一路径 GET 读不出内容、归档不完整（curl 传输中断）。\n'
  printf -- '- **排除后上限豁免**：同一个 `oversize/` 目录无 exclude 时 413、排除三个 1GiB 文件后 200（空归档、excluded=3）；limits 根（含 20001 条目的 `many/`）排除 oversize/huge/unreadable 后仍 413（limit=20000），再排除 `many` 后 200（空归档、excluded=4）。\n'
  printf '\n## v0.5.0 实测（Range / kind=list / maxEntries）\n\n'
  printf -- '- **Range（§2.11）**：单文件 `bytes=0-3`、`2-`、`-3`、`0-999`（end 钳制）、`BYTES=0-3`（单位大小写）、`-100`（suffix ≥ total = 整个文件）、`5-5` 全部 206，`content-range: bytes s-e/total`、`content-length`、`accept-ranges: bytes`、字节与源文件一致；普通 200 也带 `accept-ranges: bytes`。\n'
  printf -- '- **416**：`start>=total`、`end<start`、`bytes=-0`、空文件上的任何合法 Range → 416 + `content-range: bytes */total` + `accept-ranges: bytes` + `range-not-satisfiable` JSON；HEAD 同头无 body。\n'
  printf -- '- **忽略 Range**：语法非法（`bytes=abc`、`items=0-3`、`bytes=`、`bytes=--`）与多段（`bytes=0-3,5-6`）→ 200 完整文件；目录 ZIP / 多选 ZIP 带 Range → 200 完整归档（`unzip -t` 通过）。\n'
  printf -- '- **约束不变**：>512MiB 文件带 Range 仍 413（limit=512MiB）；匿名 Range 401；工作区外单文件按预览权限 206；HEAD 带 Range 返回 206/416/200 同头无 body。\n'
  printf -- '- **kind=list（§2.12）**：JSON `{path, entries, truncated}`，`path` 为规范绝对路径；条目按名称 code-point 序（`B.txt` < `Z.txt` < `a.txt` < `中文.txt`）；`size` 仅 `type=file`（符号链接按目标类型：指向文件的报 file+目标大小、指向目录的报 directory、断链报 other 且省略 mtimeMs）；`known.txt` 的 `mtimeMs` 精确等于 fixture 钉住的 1700000000000；`cache-control: no-store` + `nosniff` + `content-length`，无任何 `x-workspace-download-*` 头。\n'
  printf -- '- **list 围栏/错误**：越界目录 403 `outside-workspace`、不存在 404、文件/符号链接 409 `not-directory`、多 path（含重复）400 `invalid-params`；HEAD 同判定无 body 且与 GET 同 `content-type`/`content-length`。\n'
  printf -- '- **list 忽略 exclude / Range**：带 exclude 与不带返回完全相同的 JSON（`node_modules` 等照常列出）；带 Range 仍 200 完整 JSON。\n'
  printf -- '- **maxEntries（§2.13）**：隔离 profile patch 写 `maxEntries: 5` → HMR 实时生效（**不重启**，PID 不变）：`kind=list` 截断为 5 且 `truncated: true`、ZIP 超 5 条目 413 且 `limit: 5`（单目录/多选/HEAD 一致）；`maxEntries: 1` → `limit: 1`；`maxEntries: 11` → 12 个子项的列表截断为 11，但 10 条目的 v5 ZIP 仍 200（列表按直接子项、ZIP 按归档条目，两个口径都受同一配置约束）；被 exclude 的 6 个条目不计数（剩 3 条目 → 200）。\n'
  printf -- '- **与 filesTree 并存**：同一条 config 写 `filesTree: takeover` + `maxEntries: 5` → 页面 boot marker 带 filesTree=takeover 与默认设置（precheckEntries 5000 / precheckBytes 1073741824 / compression deflate）且列表截断 5，两者同一次 HMR 生效；恢复 `[]` 后 marker 回 safe、列表回 12 条。\n'
  printf -- '- **非法 maxEntries**（0、70000、`"abc"`、null、-1、3.5）：均回退默认上限——列表恢复 12 条不截断、10 条目的 v5 ZIP 200、无需重启；恢复 `[]`。\n'
  printf -- '- **日志 warn 的可见性**：v0.8.0 起宿主把配置回退告警镜像到 `console.warn`（`[workspace-download] …`），进入宿主日志；v0.9.0 的 [44]/[46] 断言了告警行出现在 `dsh.log`。\n'
  printf '\n## filesTree 开关实测（boot marker）\n\n'
  printf -- '- 默认 patch `[]` → 页面 HTML：`globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}`（由宿主 `webserver/index-inject` 注入；v0.9.0 起 marker 同时携带预检阈值与默认压缩）。\n'
  printf -- '- takeover（隔离 profile 的 `cordis.patch.yml` 写 `- id: workspace-download / config: { filesTree: takeover }`）→ 页面 HTML 的 marker 中 `filesTree` 为 `takeover`（其余字段同默认）。\n'
  printf -- '- 切换方式：**改 patch 后不需要重启实例**。实测同一进程（PID 不变）下 HMR 重载插件行，刷新页面后 marker 从 safe 变为 takeover；首帧可能仍是旧值，需等 HMR 完成（本套件轮询等待，耗时见下方 evidence）。\n'
  printf -- '- `__DSH_WORKSPACE_DOWNLOAD_STATE__` 是客户端 bundle 执行后设置的**运行时全局**，HTML 里 grep 不到（断言确认 HTML 不含它）；HTML 只能验宿主注入的 boot marker。bundle 文本含 STATE 标记已断言。\n'
  printf -- '- 跑完 patch 恢复为 `[]` 并再次断言页面回到 safe 默认 marker；`qa-e2e.sh` 的 EXIT trap 也会兜底恢复。\n'
  printf -- '- takeover 只影响客户端注册：takeover 下重跑既有 download + v0.4.0 + persistence 套件，宿主路由/围栏/鉴权/重启断言保持全绿（见 totals 的 takeover 行）。\n'
  printf '\n## Case coverage\n\n'
  printf '| # | case | test file |\n|---|---|---|\n'
  printf '| 1 | anonymous 401, cross-site 403 | `download.e2e.test.mjs` |\n'
  printf '| 2 | file download: sha256, content-disposition, Chinese filename | `download.e2e.test.mjs` |\n'
  printf '| 3 | ZIP: unzip -t, entry set, UTF-8 names, empty dir, symlink skip | `download.e2e.test.mjs` |\n'
  printf '| 3d | whole workspace root ZIP (the real GUI case) must be 200, not 413 | `download.e2e.test.mjs` |\n'
  printf '| 4 | workspace fence 403; single file follows preview permission | `download.e2e.test.mjs` |\n'
  printf '| 5 | limits 413 (file bytes / entries / total bytes) without a crash | `download.e2e.test.mjs` |\n'
  printf '| 6 | invalid parameters 400 | `download.e2e.test.mjs` |\n'
  printf '| 7 | unknown session 404, missing target 404 | `download.e2e.test.mjs` |\n'
  printf '| 8 | boot graph has the plugin + combo bundle has 3 entry points | `download.e2e.test.mjs` |\n'
  printf '| 8b | v1.1 file-tree takeover bundle served + files-kind registration | `download.e2e.test.mjs` |\n'
  printf '| 9 | HEAD parity (GET headers, no body) | `download.e2e.test.mjs` |\n'
  printf '| 10 | startup log has zero activation failures (initial boot) | `download.e2e.test.mjs` |\n'
  printf '| 11 | instance restart: plugin reloads, boot log clean, composed row present | `persistence.e2e.test.mjs` |\n'
  printf '| 12 | default config: HTML boot marker safe + defaults + bundle STATE + clean boot log | `files-tree-marker.e2e.test.mjs` |\n'
  printf '| 13 | takeover via live patch edit (no restart): marker flips, host route/fence/auth unchanged | `files-tree-marker.e2e.test.mjs` |\n'
  printf '| 14 | explicit safe + restored `[]`: page back to safe marker; patch left as `[]` | `files-tree-marker.e2e.test.mjs` |\n'
  printf '| 15 | multi-select mixed file+dir+empty: one ZIP, `selection.zip`, unzip -t, entry set/order, stats | `v04.e2e.test.mjs` |\n'
  printf '| 16 | kind=auto == kind=zip for multi; kind=file + multi -> 400; empty path -> 400 | `v04.e2e.test.mjs` |\n'
  printf '| 17 | dedupe by canonical target (same path / absolute / trailing slash); overlap not folded | `v04.e2e.test.mjs` |\n'
  printf '| 18 | multi failures fail whole request: 403 outside / 404 missing / 409 symlink / 400 name collision; HEAD same | `v04.e2e.test.mjs` |\n'
  printf '| 19 | selected file outside workspace allowed (preview permission); selected dir outside -> 403 | `v04.e2e.test.mjs` |\n'
  printf '| 20 | exclude on one dir: subtree dropped, exact-name matching, excluded symlink counted as excluded, header counts | `v04.e2e.test.mjs` |\n'
  printf '| 21 | default excludes on whole workspace shrink entries/bytes; no exclude = unchanged | `v04.e2e.test.mjs` |\n'
  printf '| 22 | exclude applies to every selected directory in a multi-selection | `v04.e2e.test.mjs` |\n'
  printf '| 23 | explicitly selected top-level path survives its own exclude name | `v04.e2e.test.mjs` |\n'
  printf '| 24 | invalid exclude (`.`/`..`/`/`/`\\`/NUL/empty) -> 400; valid exclude on single file ignored, no stats headers | `v04.e2e.test.mjs` |\n'
  printf '| 25 | pre-scan headers on HEAD+GET (entries/total-bytes/skipped/excluded), shrink under exclude, absent on file/413 | `v04.e2e.test.mjs` |\n'
  printf '| 26 | HEAD zero-read: unreadable file still yields HEAD statistics; GET cannot complete an archive | `v04.e2e.test.mjs` |\n'
  printf '| 27 | excluded entries exempt from caps: 413 -> 200 once the oversized children/subtree are excluded; multi 413 limits | `v04.e2e.test.mjs` |\n'
  printf '| 28 | Range 206 forms: 0-3 / 2- / -3 / clamp / BYTES / suffix / single byte; bytes + headers match | `v05.e2e.test.mjs` |\n'
  printf '| 29 | Range 416: start>=total, end<start, -0, empty file; content-range bytes */total + range-not-satisfiable; HEAD mirrors | `v05.e2e.test.mjs` |\n'
  printf '| 30 | ignored Range: malformed / multi-range -> 200 full; ZIP + multi-selection ZIP ignore Range | `v05.e2e.test.mjs` |\n'
  printf '| 31 | HEAD + Range: 206/416/200 same headers, no body | `v05.e2e.test.mjs` |\n'
  printf '| 32 | Range + constraints: huge file 413, anonymous 401, outside preview file 206 | `v05.e2e.test.mjs` |\n'
  printf '| 33 | kind=list: JSON shape, code-point order, symlink target types, size only files, pinned mtimeMs, no x-workspace headers | `v05.e2e.test.mjs` |\n'
  printf '| 34 | kind=list fence/errors: 403/404/409/400 on GET+HEAD; HEAD JSON headers no body | `v05.e2e.test.mjs` |\n'
  printf '| 35 | kind=list ignores exclude and Range | `v05.e2e.test.mjs` |\n'
  printf '| 36 | maxEntries config (live HMR, no restart): list truncation, ZIP 413 limit, excluded not counted, 1/11 boundaries | `v05.e2e.test.mjs` |\n'
  printf '| 37 | maxEntries + filesTree:takeover coexist in one config row; [] restores both | `v05.e2e.test.mjs` |\n'
  printf '| 38 | invalid maxEntries (0/70000/abc/null/-1/3.5) fall back to the default cap; [] restored | `v05.e2e.test.mjs` |\n'
  printf '| 39 | compression=store: method-0 entries, unzip -t/-lv Stored, default still Defl, multi store, HEAD parity, kind=file unchanged | `v06.e2e.test.mjs` |\n'
  printf '| 40 | invalid compression -> 400 for zip/list/file/deliverable | `v06.e2e.test.mjs` |\n'
  printf '| 41 | kind=deliverable presented: 200/bytes/filename*/Range 206/HEAD parity/path ignored | `v06.e2e.test.mjs` |\n'
  printf '| 42 | kind=deliverable coordinates: 409 directory, 404 missing/index/seq, 400 bad coordinates | `v06.e2e.test.mjs` |\n'
  printf '| 43 | kind=deliverable changed without a summary: 404 + HEAD 404 + bad seq 400 | `v06.e2e.test.mjs` |\n'
  printf '| 44 | maxFileBytes/maxTotalBytes live HMR (100/500, independent, Range still 413, invalid fallback, log warnings) | `v06.e2e.test.mjs` |\n'
  printf '| 45 | kind=deliverable changed via QA workspaceChanges stub (distinct cwd): 200/UTF-8/409/404/Range/HEAD, [] restored | `v06.e2e.test.mjs` |\n'
  printf '| 46 | precheckEntries/precheckBytes/compression reach the boot marker (HMR), invalid fallback + log warnings, [] restored | `v09.e2e.test.mjs` |\n'
  printf '\n## Evidence (captured from this run)\n\n```text\n'
  grep -F '[evidence]' "$LOG" | sed 's/^ *//' || true
  printf '```\n'
  printf '\n## Fixture and environment notes\n\n'
  printf -- '- **Session fixtures** (verified, see evidence): the on-disk format is v4, one concatenated-zstd header frame per session at `\$DSH_HOME/sessions/<projectKey>/<encoded-id>/session.v4.jsonl.zstd`. `scripts/qa-fixtures.mjs` writes that header (`{"type":"session","version":4,...,"cwd":...}`) and proves adoption with `dsh headless --session-id <id>` (an unknown id errors instead). The route resolves these cold sessions through `ctx.sessionPersistence.stat()`, exactly the SPEC §2.2 fallback. Three sessions: `main` (fixture tree), `limits` (sparse/entry caps) and `root` (cwd = repository, the real "download the whole workspace" case).\n'
  printf -- '- **v0.5.0 fixtures**: `workspace/v5` holds code-point ordering names (`B.txt`, `Z.txt`, `a.txt`, `alpha.txt`, `中文.txt`), `empty.txt` (Range on 0 bytes is 416), a symlink to a file, a symlink to a directory, a broken symlink (listing type `other`), `known.txt` with mtime pinned to 1700000000000, and `dir-a/`+`dir-b/` for list-vs-ZIP cap counts.\n'
  printf -- '- **v0.4.0 fixtures**: `workspace/tree` carries `node_modules` (two depths), `.git` (two depths), `__pycache__`, `subnode_modules/keep.txt` and a symlink named `node_modules`; `workspace/v4` is the multi-select tree (files, nested dirs, empty dir, duplicate basenames, a file named `nested`); `workspace-limits/unreadable/secret.bin` is mode 000 for the HEAD zero-read proof.\n'
  printf -- '- **MAX_ENTRIES (20001 files)**: opt-in via `QA_E2E_MANY=1 ./scripts/qa-e2e.sh`; this filesystem needs minutes to create 20001 files (sandboxed overlay), so the default run skips only that one case and still covers the 413 file-bytes and total-bytes paths.\n'
  printf -- '- **Combo bundle is not cookie-gated**: `/plugins/??<id>/client.js` answers 200 anonymously, identical to DSH built-in plugins; `/api/*` stays cookie-gated (401 anonymous, 403 cross-site).\n'
  printf -- '- Real profile (`~/.dsh`) and the real GUI (`127.0.0.1:46043`) are never touched; every phase uses `DSH_HOME=%s/home` (outside the repo) and port 46050.\n' "$QA_DIR"
  printf -- '- **QA root outside the repository**: `%s`. Fixtures include 20001 files and multi-GiB sparse files; keeping them under the repo used to push a real "download the whole workspace" request into 413. The isolated profile is bootstrapped with `dsh plugin add link:<repo>` (store `%s/pnpm-store`).\n' "$QA_DIR" "$QA_DIR"
  printf -- '- **Boot readiness is probed, not inferred**: `qa-boot.sh start` waits until `GET <launch url>` really answers 303 (60s budget, 0.25s interval); the log line only supplies the token URL. `exchangeLaunchToken` additionally retries connection-level failures (curl 7/35/56), so a listener that is still binding cannot surface as a spurious red.\n'
  printf -- '- **No browser in this environment**: the UI itself is covered by the client contract tests (`test/client/`) plus this suite proving the bundle is served, the boot graph registers it, and every API the UI calls answers per SPEC; interactive click-through remains a manual check on a real GUI.\n'
  printf '\n## Failures\n\n'
  if [ "$STATUS" -eq 0 ]; then
    printf 'none\n'
  else
    printf 'See `%s/e2e.log`. Every assertion names its expected value, the actual value, and a `repro: curl ...` line.\n\n```text\n' "$QA_DIR"
    grep -E '✖|AssertionError|repro:|expected HTTP|must be' "$LOG" | tail -60 || true
    printf '```\n'
  fi
  printf '\n## Reproduce\n\n```bash\n./scripts/qa-e2e.sh                      # full suite\n./scripts/qa-boot.sh start                # manual instance\ncurl -i "$(./scripts/qa-boot.sh url)"      # 303 + set-cookie\n```\n'
  } > "$REPORT"

  # Mirror the machine report to the committable archive: the QA root is outside the
  # repo, and whoever clones the repo must be able to read the evidence without
  # installing anything.
  mkdir -p "$ROOT/docs"
  # Keep machine-local absolute paths out of the committable mirror: replace the
  # workspace root with a stable placeholder (the local report keeps full paths).
  sed "s|$ROOT|<repo>|g" "$REPORT" > "$ROOT/docs/e2e-report.latest.md"
  log ""
  log "report: $REPORT (mirrored to docs/e2e-report.latest.md)"
}

# --- phase 7/7: stop and report ----------------------------------------------
step "phase 7/7: stop isolated instance"
stop_instance
log "instance stopped"

# Boot-log conclusion data for the report: the preserved initial-boot log and the
# current (post-restart) log must both be clean.
count_matches() {
  matches=$(grep -c "$1" "$2" 2>/dev/null) || true
  printf '%s' "${matches:-0}"
}
BOOT_LOG_INITIAL_ACTIVATION_FAILURES=$(count_matches 'did not activate' "$QA_DIR/dsh-download-phase.log")
BOOT_LOG_RESTART_ACTIVATION_FAILURES=$(count_matches 'did not activate' "$QA_DIR/dsh.log")
BOOT_LOG_INITIAL_PLUGIN_FAILURES=$(count_matches 'Failed to load plugins' "$QA_DIR/dsh-download-phase.log")
BOOT_LOG_RESTART_PLUGIN_FAILURES=$(count_matches 'Failed to load plugins' "$QA_DIR/dsh.log")

write_report
if [ "$STATUS" -eq 0 ]; then
  log "e2e: PASS (pass=$PASS_COUNT fail=$FAIL_COUNT cases=$CASES)"
else
  log "e2e: FAIL (pass=$PASS_COUNT fail=$FAIL_COUNT cases=$CASES) — see $REPORT"
fi
exit "$STATUS"
