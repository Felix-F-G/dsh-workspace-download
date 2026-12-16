#!/bin/sh
# 推送脚本：主仓库推 Gitee；GitHub 视 Pod 网络可达性决定（见 README「发布」）。
#
# 用法:
#   GITEE_REPO=git@gitee.com:<user>/dsh-workspace-download.git ./scripts/push.sh gitee
#   GITHUB_REPO=git@github.com:<user>/dsh-workspace-download.git ./scripts/push.sh github
#   ./scripts/push.sh status
#
# 说明:
# - 远程地址只从环境变量读取，不写死用户名，避免把私有信息提交进仓库。
# - 本 Pod 内 GitHub 的 git 通道被代理拦截（CONNECT tunnel failed 502），
#   所以 github 子命令会先探测，再给出替代路径，不会卡住。
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

probe() {
  # $1 = url; 打印可达性结论
  if timeout 20 git ls-remote "$1" >/dev/null 2>&1; then
    echo "reachable: $1"
    return 0
  fi
  echo "unreachable: $1"
  return 1
}

case "${1:-status}" in
  status)
    echo "remotes:"
    git remote -v || true
    echo
    echo "gitee:"; probe "https://gitee.com/mirrors/git.git" >/dev/null 2>&1 && echo "  https 通道可用" || echo "  https 通道不可用"
    echo "github:"; probe "https://github.com/git/git.git" >/dev/null 2>&1 && echo "  https 通道可用" || echo "  https 通道不可用（本 Pod 代理拦截；探测偶发成功但实际 clone/push 仍会失败，以实际 push 为准）"
    ;;
  gitee)
    : "${GITEE_REPO:?请设置 GITEE_REPO，例如 git@gitee.com:user/dsh-workspace-download.git}"
    # A token may ride in the URL; persist a clean one so it never stays in .git/config.
    clean_url=$(printf '%s' "$GITEE_REPO" | sed -E 's#(https://)[^@/]+@#\1#')
    git remote get-url gitee >/dev/null 2>&1 && git remote set-url gitee "$clean_url" || git remote add gitee "$clean_url"
    git push -u "https://$(printf '%s' "$GITEE_REPO" | sed -E 's#^https://##')" HEAD:main
    echo "pushed to gitee: $clean_url"
    echo "remote 'gitee' stored without credentials: $clean_url"
    ;;
  github)
    : "${GITHUB_REPO:?请设置 GITHUB_REPO，例如 git@github.com:user/dsh-workspace-download.git}"
    if ! probe "https://github.com/git/git.git"; then
      cat >&2 <<'EOF'

GitHub 在本 Pod 内不可达（代理 502）。三个可选路径：
  1) 在你能访问 GitHub 的机器上：git clone <gitee 地址> 后 push 到 GitHub（最省事）。
  2) Gitee 仓库设置里开启「强制同步」/「仓库镜像」到 GitHub。
  3) 若你的代理放行 GitHub，导出 HTTPS_PROXY 后重跑本命令。
EOF
      exit 1
    fi
    git remote get-url github >/dev/null 2>&1 || git remote add github "$GITHUB_REPO"
    git push -u github HEAD:main
    echo "pushed to github: $GITHUB_REPO"
    ;;
  *)
    echo "usage: GITEE_REPO=... $0 gitee | GITHUB_REPO=... $0 github | $0 status" >&2
    exit 2
    ;;
esac
