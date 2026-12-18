#!/bin/sh
# 把本仓库以 link: 依赖装进真实 web profile（默认 ~/.dsh）。
# 会写工作区之外的文件，本 Pod 内需要 danger-full-access 审批。
# 装完靠 HMR 热挂载；刷新浏览器页面即可看到入口。
#
# 用法:
#   ./scripts/install-local.sh          # 安装 / 更新链接
#   ./scripts/install-local.sh rollback # 从最近一次备份恢复
#   ./scripts/install-local.sh status   # 看当前依赖与组合结果
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
PROFILE=${DSH_PROFILE:-web}
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
# pnpm refuses to mix store locations inside one profile, so reuse the store the
# profile already uses (read from its .modules.yaml) unless the caller overrides.
PROFILE_STORE=$(node -e '
  try {
    const yaml = require("node:fs").readFileSync(process.argv[1], "utf8");
    const m = /"?storeDir"?\s*:\s*"?([^"\n]+)"?/.exec(yaml);
    if (m) process.stdout.write(m[1].trim());
  } catch {}
' "$PROFILE_DIR/node_modules/.modules.yaml" 2>/dev/null || true)
STORE=${DSH_STORE_DIR:-${PROFILE_STORE:-$ROOT/.pnpm-store}}
# Rollback points live in the repository's own .backups/ (gitignored): outside the
# workspace root is where a real "download the whole workspace" walks, but the QA
# data root is wiped by every e2e run, so it must not hold the only rollback copy.
BACKUP_ROOT="$ROOT/.backups"
PKG=dsh-workspace-transfer

case "${1:-install}" in
  install)
    [ -f "$PROFILE_DIR/package.json" ] || { echo "profile not found: $PROFILE_DIR" >&2; exit 1; }
    stamp=$(date +%Y%m%d-%H%M%S)
    backup="$BACKUP_ROOT/$stamp"
    mkdir -p "$backup"
    cp "$PROFILE_DIR/package.json" "$backup/package.json"
    [ -f "$PROFILE_DIR/pnpm-lock.yaml" ] && cp "$PROFILE_DIR/pnpm-lock.yaml" "$backup/pnpm-lock.yaml"
    [ -f "$PROFILE_DIR/cordis.patch.yml" ] && cp "$PROFILE_DIR/cordis.patch.yml" "$backup/cordis.patch.yml"
    echo "backup: $backup"
    echo "installing link:$ROOT into $PROFILE_DIR"
    # `link:` needs no registry; --offline keeps the QA bootstrap (and the real
    # install) from waiting on the network when the link target is all that is added.
    dsh plugin --profile "$PROFILE" add "link:$ROOT" --offline --store-dir "$STORE"
    echo
    echo "composed row:"
    DSH_HOME="$DSH_HOME" dsh --profile "$PROFILE" --dump-config | grep -A2 "id: workspace-download" || {
      echo "WARNING: the workspace-download row is missing from the composed config" >&2
      exit 1
    }
    # --- integrity guards (2026-12-18: a renamed package left a stale old-name
    # symlink in node_modules that put the old bundle and the new one in the same
    # client boot batch, and the page died with "Failed to load plugins") ---
    stale=$(ls -1 "$PROFILE_DIR/node_modules" 2>/dev/null | grep -E '^dsh-workspace-(download|transfer)$' | grep -vx "$PKG" || true)
    if [ -n "$stale" ]; then
      echo "WARNING: stale package link(s) in $PROFILE_DIR/node_modules: $stale" >&2
      echo "  these make DSH load two bundles for this plugin and can break client boot;" >&2
      echo "  remove them: rm -f $PROFILE_DIR/node_modules/$stale" >&2
      exit 1
    fi
    node -e '
      const fs = require("node:fs");
      const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const dep = m.dependencies?.[process.argv[2]];
      const bundles = m.dsh?.profile?.bundles ?? [];
      if (dep === undefined || !bundles.includes(process.argv[2])) {
        console.error("WARNING: profile manifest lost the plugin (dependency=" + dep + ", bundles=" + bundles.join(",") + ")");
        process.exit(1);
      }
    ' "$PROFILE_DIR/package.json" "$PKG" || exit 1
    echo
    echo "installed. refresh the Web page; the host row loads through HMR."
    echo "rollback: $0 rollback"
    ;;
  rollback)
    latest=$(ls -1d "$BACKUP_ROOT"/*/ 2>/dev/null | sort | tail -1)
    [ -n "$latest" ] || { echo "no backup found under $BACKUP_ROOT" >&2; exit 1; }
    cp "$latest/package.json" "$PROFILE_DIR/package.json"
    [ -f "$latest/pnpm-lock.yaml" ] && cp "$latest/pnpm-lock.yaml" "$PROFILE_DIR/pnpm-lock.yaml"
    [ -f "$latest/cordis.patch.yml" ] && cp "$latest/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml"
    ( cd "$PROFILE_DIR" && pnpm install --store-dir "$STORE" )
    echo "rolled back to $latest"
    ;;
  status)
    echo "profile: $PROFILE_DIR"
    echo "stale old-name links: $(ls -1 "$PROFILE_DIR/node_modules" 2>/dev/null | grep -E '^dsh-workspace-(download|transfer)$' | grep -vx "$PKG" | tr '\n' ' ' || true)"
    node -e '
      const fs = require("node:fs");
      const p = process.argv[1];
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      console.log("dependency:", m.dependencies?.["dsh-workspace-transfer"] ?? "(absent)");
      console.log("bundles:", (m.dsh?.profile?.bundles ?? []).join(", "));
    ' "$PROFILE_DIR/package.json"
    DSH_HOME="$DSH_HOME" dsh --profile "$PROFILE" --dump-config | grep -A2 "id: workspace-download" || echo "composed row: (absent)"
    ;;
  *)
    echo "usage: $0 install|rollback|status" >&2
    exit 2
    ;;
esac
