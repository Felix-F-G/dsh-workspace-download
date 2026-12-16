# 发布与托管

主仓库推 **Gitee**；GitHub 因本 Pod 网络受限（代理拦截 github.com:443，实测 `git ls-remote` 502），
需要在你本地网络推或走 Gitee 的仓库镜像。

## 一、Gitee（主仓库，已建好）

- 仓库：`https://gitee.com/felix-f-g/dsh-file-download`（**私有**）
- 本地已配远程 `gitee`（不含凭据），分支 `master` → 远端 `main`
- 首次推送已完成（27 提交 / 50 文件）

### 日常推送（令牌用完即可删）

令牌不落盘，每次推送临时传入：

```sh
GITEE_REPO="https://felix-f-g:<令牌>@gitee.com/felix-f-g/dsh-file-download.git" \
  ./scripts/push.sh gitee
```

推完检查：`grep -c '<令牌>' .git/config` 应为 `0`（脚本会重置 remote，但 `push -u` 可能写入带令牌的 upstream，需要时手动 `git config --unset branch.master.remote`）。

### 首次建仓的做法（留档）

仓库已是干净的可推送状态：

```sh
git log --oneline        # 每个提交都可单独回滚
git status --short       # 应为空
```

### 建仓并推送

1. 在 Gitee 新建**空**仓库（不要勾选初始化 README / .gitignore / LICENSE，否则会冲突）。
2. 推送（令牌只从环境变量传入，不写盘、不进提交）：

```sh
# HTTPS + 私人令牌（推荐，Pod 内没有 SSH key）
GITEE_REPO="https://<用户名>:<令牌>@gitee.com/<用户名>/dsh-workspace-download.git" \
  ./scripts/push.sh gitee

# 或先手动配远程
git remote add gitee "https://<用户名>:<令牌>@gitee.com/<用户名>/dsh-workspace-download.git"
git push -u gitee HEAD:main
```

3. 推送后**立刻把远程地址里的令牌删掉**，避免它留在 `.git/config`：

```sh
git remote set-url gitee "https://gitee.com/<用户名>/dsh-workspace-download.git"
```

### 首次推送后的仓库设置

- 默认分支设为 `main`（本地分支是 `master`，推送时已映射为 `main`）。
- 加 LICENSE（已有，MIT）、README（已有中英双份）、Topics：`dsh` `deepseek-harness` `plugin` `download`。
- 若之后要发 npm：去掉 `package.json` 的 `private`，并补 `engines.dsh` / `peerDependencies` 版本线。

## 二、GitHub（第二远程）

本 Pod 内 `git ls-remote https://github.com/...` 报 `CONNECT tunnel failed, response 502`，**推不了**。三条可行路径：

| 方案 | 做法 | 代价 |
|---|---|---|
| **A（推荐）** 你在能上网的机器上推 | `git clone <gitee 地址>` → `git remote add github <github 地址>` → `git push -u github main` | 需要一次手动操作 |
| **B** Gitee 仓库镜像 | Gitee 仓库设置 → 仓库镜像管理 → 绑定 GitHub 仓库（需要 GitHub token） | 之后自动同步，无需 Pod 网络 |
| **C** 换代理 | 给 Pod 配一个放行 github.com:443 的代理，再 `./scripts/push.sh github` | 取决于公司网络策略 |

`./scripts/push.sh status` 会实时探测两个远程的 git 通道可达性。

## 三、安装方式（给别人用）

```sh
# 从 Gitee 直接装（pnpm 走 git）
dsh plugin --profile web add git+https://gitee.com/<用户名>/dsh-workspace-download.git

# 本地开发用 link
dsh plugin --profile web add link:/path/to/dsh-workspace-download
```

装完刷新 Web 页面；默认 `safe` 模式不动官方文件树。
