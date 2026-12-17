#!/bin/sh
# 兼容性矩阵：在多个 DSH 宿主版本上跑 browser-boot 组合冒烟（路线图 #10）。
#
# 做法：从 npm 拉取「宿主 shell + sidebar-files + slots」三个包，解包到
# $MATRIX_DIR/<版本>/，再让 test/client/boot-smoke.mjs 对每个版本跑
# 「2 加载顺序 × 2 filesTree 模式」的组合激活。
#
# 用法:
#   ./scripts/compat-matrix.sh                 # 拉取 MATRIX_VERSIONS 列出的版本
#   MATRIX_VERSIONS="0.3.0-rc.2 0.3.0-rc.3" ./scripts/compat-matrix.sh
#   ./scripts/compat-matrix.sh --run-only      # 不下载，只对已有目录跑冒烟
#
# 环境变量:
#   MATRIX_DIR           默认 $QA_DIR/matrix（默认 /tmp/dsh-wd-qa/matrix）
#   MATRIX_VERSIONS      默认 "0.3.0-rc.2 0.3.0-rc.3"（都是 npm 上存在的 rc）
#   MATRIX_REGISTRY      默认用 npm 配置的 registry
#
# 说明：
# - 当前运行镜像的版本（0.2.1-rc.3）由 `node test/client/boot-smoke.mjs` 默认覆盖，不必放进矩阵。
# - 0.3 起 slot 运行时从 shell 拆到了 @deepseek-ai/dsh-client-ui-slots，boot-smoke 两者都认。
# - 任一版本失败 → 退出码非 0。
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
MATRIX_DIR=${MATRIX_DIR:-${QA_DIR:-${TMPDIR:-/tmp}/dsh-wd-qa}/matrix}
MATRIX_VERSIONS=${MATRIX_VERSIONS:-"0.3.0-rc.2 0.3.0-rc.3"}
NPM_CACHE=${NPM_CACHE:-$MATRIX_DIR/.npm-cache}

if [ "${1:-}" != "--run-only" ]; then
  mkdir -p "$MATRIX_DIR" "$NPM_CACHE"
  for ver in $MATRIX_VERSIONS; do
    dir="$MATRIX_DIR/$ver"
    if [ -f "$dir/package/dist/assets/index-DhwETCdw.js" ] && [ -f "$dir/sidebar-files/package/lib/client.js" ] && [ -f "$dir/slots/package/lib/client.js" ]; then
      echo "[matrix] $ver already unpacked"
      continue
    fi
    echo "[matrix] fetching $ver ..."
    rm -rf "$dir"
    mkdir -p "$dir/package-root" "$dir/sidebar-files" "$dir/slots"
    ( cd "$dir" && npm --cache "$NPM_CACHE" pack \
        "@deepseek-ai/dsh-web-frontend@$ver" \
        "@deepseek-ai/dsh-client-ui-sidebar-files@$ver" \
        "@deepseek-ai/dsh-client-ui-slots@$ver" --pack-destination . >/dev/null )
    tar -xzf "$dir"/deepseek-ai-dsh-web-frontend-"$ver".tgz -C "$dir/package-root"
    # normalise the web-frontend layout: package/ at the version root
    if [ -d "$dir/package-root/package" ]; then
      mv "$dir/package-root/package" "$dir/package"
      rmdir "$dir/package-root"
    fi
    tar -xzf "$dir"/deepseek-ai-dsh-client-ui-sidebar-files-"$ver".tgz --one-top-level="$dir/sidebar-files"
    tar -xzf "$dir"/deepseek-ai-dsh-client-ui-slots-"$ver".tgz --one-top-level="$dir/slots"
    rm -f "$dir"/*.tgz
    echo "[matrix] $ver unpacked"
  done
fi

echo "[matrix] running boot-smoke across versions in $MATRIX_DIR"
cd "$ROOT"
node test/client/boot-smoke.mjs --matrix "$MATRIX_DIR"
