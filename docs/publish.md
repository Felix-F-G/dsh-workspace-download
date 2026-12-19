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

## 二、GitHub（第二远程，awesome-dsh-plugin 的硬性要求）

**`github.com:443` 在本 Pod 仍不通**（2026-12-18 复核：`curl https://github.com/...` → 000，`git ls-remote` 无响应）；**`api.github.com` 可达（200）**。三条可行路径：

| 方案 | 做法 | 代价 |
|---|---|---|
| **A（推荐）** 你在能上网的机器上推 | `git clone <gitee 地址>` → `git remote add github <github 地址>` → `git push -u github main` | 需要一次手动操作 |
| **B** 给 Pod 一个 GitHub token，走 `api.github.com` 建仓 + 推 commits | `api.github.com` 可达；需 token（scope `repo`） | 脚本化，但文件多时较繁琐 |
| **C** Gitee 仓库镜像 | Gitee 仓库设置 → 仓库镜像管理 → 绑定 GitHub 仓库（需要 GitHub token） | 之后自动同步，无需 Pod 网络 |

`./scripts/push.sh status` 会实时探测两个远程的 git 通道可达性。

**仓库必须是 public**（2026-12-18 核对 awesome-dsh-plugin 的 `scripts/check-submission.mjs`）：提交检查用**未认证**的 GitHub API 读 `repos/<owner>/<repo>`（404 → `repository not found`）与 `git/trees/HEAD` 取 `package.json` 的 `dsh.bundle`，私有仓库会直接红叉；目录的 stars / release 下载量统计、用户从 GitHub 安装也都依赖公开访问。npm 包本身公开，其 `repository` 必须指向这个公开 GitHub 仓库。

GitHub 仓库（已建，public，默认分支 `master`）：`https://github.com/Felix-F-G/dsh-workspace-download`（slug `Felix-F-G/dsh-workspace-download`；awesome-dsh-plugin 条目文件 `data/plugins/Felix-F-G__dsh-workspace-download.yml`）。Gitee 远端路径仍是 `dsh-file-download`。

**已推送（2026-12-18，经 `api.github.com`）**：`master` = `a34f3cf`——完整 93 个提交历史（`d920b51`）之后追加了若干快照提交（CI 工作流 `7a0055b`、npm 包重命名 `a34f3cf` 等）。**`.github/workflows/ci.yml` 已在 GitHub 上**（给 fine-grained token 补了 **Workflows: Read and write** 后推送成功）；CI run `50211921179` 全绿（host 157 / client 138 / 4 版本矩阵 / 发布自检）。
**npm 已发布（2026-12-18）**：`dsh-workspace-transfer@1.0.0` → **1.0.1**（修 bundle 注册 id；`dist-tags.latest = 1.0.1`，tarball 87.6 KB 可下载，干净 profile 装 `dsh-workspace-transfer@1.0.1` 成功）。发布 1.0.1 时 registry 的 `latest` 有约 3 分钟延迟（`+ dsh-workspace-transfer@1.0.1` 已打印但 `dist-tags.latest` 还是 1.0.0），随后变为 1.0.1——`check-npm-artifact.mjs --wait` 可覆盖。——注意新包名首发会先出现 `0.0.0-stage` 占位（`dist-tags.latest` 指向它），再发一次同版本才挂上 `1.0.0`；`scripts/check-npm-artifact.mjs` 已验 `latest=1.0.0` + tarball（87.5 KB、11 文件）。干净隔离 profile（`DSH_HOME=/tmp/dsh-npm-check`）试装 `dsh plugin --profile web add dsh-workspace-transfer@1.0.0` 成功，`--dump-config` 出现 `- id: workspace-download / name: dsh-workspace-transfer`。
**真实 profile 已重装（2026-12-18）**：旧依赖 `dsh-workspace-download` 已移除、`dsh-workspace-transfer: link:<repo>` 已装（备份在 `.backups/20261218-025420-npm-rename`）；`--dump-config` 组合行 `name: dsh-workspace-transfer`。QA profile 同步更新（`/tmp/dsh-wd-qa/home`）。
**重命名后回归**：e2e 全量 **58/58** + marker 3/3 + takeover 39/39；CI 全绿。
**2026-12-18 第二次回归（不能进入 DSH）：真实 profile 的 `package.json` 在 05:56:28 丢失了插件依赖**。确认事实：`~/.dsh/profiles/web/package.json` 里 `dependencies` 只剩 `dshmarket`、`dsh.profile.bundles` 里没有插件条目（`cordis.patch.yml` 保留着）；同一时刻 `node_modules/dsh-workspace-transfer` 符号链接还在、`pnpm-lock.yaml` 里仍列着它，且 `.plugin-manager` 没有 05:56 的操作记录——**不是** `dsh plugin remove` 造成的。宿主进程 06:43 重启后读到的 profile 里已经没有插件 → 界面回到 DSH 默认状态（无下载页/树内入口/最近下载），但**页面能正常进入**（没有 Failed to load plugins）。修复：重新 `install-local.sh`（先 backup，见 `.backups/`）或 `dsh plugin --profile web add link:<repo>`，然后刷新页面。**验收插件是否存在，以 `dsh --profile <p> --dump-config` 出现 `id: workspace-download` 与用户可见的下载入口为准，不以宿主 401 或进程活着为准**。

**2026-12-18 发现并修复的回归（页面 Failed to load plugins）**：pnpm `remove`/`add` 改名后，profile 的 `node_modules` 里**残留旧包名 `dsh-workspace-download` 的符号链接**，DSH 的 client-modules 把两个包都拉进同一个 boot batch：旧 bundle 注册 `dsh-workspace-download`、新 bundle 注册旧 id → `could not load "dsh-workspace-transfer": … loaded without registering`，整页起不来。修复两处：
1. **bundle 的 `__ModuleLoader__.load({ id })` 必须是 npm 包名 `dsh-workspace-transfer`**（Host 按 profile 依赖名建 boot graph，注册别的 id 会 `loaded without registering "包名"`）；内部标识（tab id / slot key / CSS tag / localStorage 前缀）保留 `dsh-workspace-download` 不变。
2. **清理 profile `node_modules` 残留的旧包名符号链接**（真实 profile 与 QA profile 各一个，已删）。
排查方法：`ls -la ~/.dsh/profiles/<profile>/node_modules | grep workspace`（应只有 `dsh-workspace-transfer` 一个链接）；页面 boot marker `__DSH_BOOT__.batches` 里若出现 `dsh-workspace-download` 说明还有残留。脚本 `scripts/github-push-api.mjs`（`--history` 重放 first-parent 链、`--meta` 设 description/homepage/topics；对代理 502 与限速做 12 次指数退避重试 + 120ms 节奏）。仓库已设 topics：`dsh-plugin`、`deepseek-harness`、`dsh`、`download`、`zip`、`workspace`。

## 三、npm 发布（v1.0.0，`package.json` 已改造为可发布态，版本已升 1.0.0）

> **npm 包名 = `dsh-workspace-transfer`**（不是 `dsh-workspace-download`）。npm registry 拒绝含 "download" 的包名（`400 That word is not allowed`；awesome-dsh-plugin #16643 的 `dsh-download-dock → dsh-transfer-dock` 即此原因）。GitHub 仓库名保持 `dsh-workspace-download`；awesome-dsh-plugin 通过 npm 包的 `repository` 字段（指向该仓库）自动关联，条目 `url`/`name` 仍是仓库地址。

`package.json` 已做（`scripts/check-publish-ready.mjs` 本地自检）：
- 去掉 `private`；`publishConfig: { access: "public", registry: "https://registry.npmjs.org/" }`（仓库 `.npmrc` 指向 npmmirror 用于安装，发布必须显式走 npmjs）；
- `repository` / `homepage` / `bugs` 指向 GitHub 仓库；
- `engines.dsh: ">=0.2.1-rc.3 <0.4.0-0"`——DSH 用 `semver.satisfies(..., { includePrerelease: true })` 判断：覆盖已测的 `0.2.1-rc.3`、`0.3.0-rc.2`、`0.3.0-rc.3`（以及 `0.3.0-rc.4`、`0.2.1`、`0.3.0`），排除未测的 `0.4.0-rc.1`（注意不能写 `<0.4.0`，includePrerelease 会误放 `0.4.0-rc.1`）；
- 无 `dependencies`、无构建脚本、无 `@deepseek-ai/dsh*` peers（不需要 `allowBuilds`，也没有 peer 预发布范围陷阱）；
- `npm pack` 11 个文件（`lib/` 5 + `client/client.js` + `cordis.patch.yml` + README×2 + LICENSE + package.json），不含 `test/`、`scripts/`、`docs/`、`reviews/`、`.npmrc`。

**发布命令**（token 只从环境变量传入、临时 npmrc 用完即删、不落盘）：

```sh
NPM_TOKEN=<npm automation token> ./scripts/publish-npm.sh          # 发布 + 校验产物
./scripts/publish-npm.sh --dry-run                                  # 不需要 token，只打包
NPM_TOKEN=<token> ./scripts/publish-npm.sh --otp 123456             # 若账号要求 OTP
```

**必须验产物，不是看发布提示**（新包名的坑，见 awesome-dsh-plugin contributing）：
- `npm publish` 打印 `+ name@version` 不代表能装：新包名可能只留 `0.0.0-stage` 占位，或 tarball 几分钟内 `Not found`；
- `scripts/check-npm-artifact.mjs`（`publish-npm.sh` 发布后自动调用）检查 `registry.npmjs.org/<name>` 的 `dist-tags.latest === version` **且** `dist.tarball` 可下载、解包后有 `lib/index.js`/`client/client.js`/`cordis.patch.yml`/`README.md`/`LICENSE` 与 `dsh.bundle.patch`/`engines.dsh`；
- npmmirror 可能滞后：`curl -X PUT https://registry.npmmirror.com/dsh-workspace-transfer/sync` 后等几分钟；
- 干净隔离 profile 试装（`dsh plugin add` 不装 24h 内的新版本，必须写版本号）：

```sh
DSH_HOME=/tmp/dsh-npm-check dsh plugin --profile web add dsh-workspace-transfer@<版本>
```

- 发布后：在 GitHub 仓库加 `dsh-plugin` topic；README 安装说明改为 npm 安装。

## 四、awesome-dsh-plugin 目录收录

规则来自仓库 `awesome-dsh-plugin/awesome-dsh-plugin` 的 `contributing.md`（2026-12-18 读）：

**硬性条件**
- GitHub 仓库 **public**、创建 ≥ 1 天（CI 自动检查）、真实可用代码、活跃维护；
- 仓库 `package.json` 声明 `dsh.bundle`（已有）+ 根目录 `cordis.patch.yml`（已有）；
- 仓库加 `dsh-plugin` topic；
- npm 包的 `repository` 必须指回该 GitHub 仓库（已配；npm 包名是 `dsh-workspace-transfer`，与仓库名不同，靠 `repository` 关联）；
- 描述准确、单行、句号结尾、不夸大；`en` 必填、`zh` 可选；分类选最贴切的。

**PR（只加一个文件）**：fork `awesome-dsh-plugin/awesome-dsh-plugin`，加 `data/plugins/Felix-F-G__dsh-workspace-download.yml`（本地副本：`docs/awesome-dsh-plugin/Felix-F-G__dsh-workspace-download.yml`）：

```yaml
url: https://github.com/Felix-F-G/dsh-workspace-download
name: Felix-F-G/dsh-workspace-download
category: ui
description:
  en: 'Downloads workspace files and folders from the DSH Web sidebar: streamed single-file downloads, resumable Range requests, streamed ZIP archives with exclusions, sorting and size/modified columns.'
  zh: '在 DSH Web 右侧栏下载工作区文件与文件夹：流式单文件下载、可续传的 Range 请求、带排除规则的流式 ZIP，以及排序和大小/修改时间显示。'
```

- 文件名由 `url` 推出（`owner__repo.yml`）；`name` 写 `owner/repo`；分类建议 `ui`（UI 增强）；
- 不要手写 `npm:`（自动从 registry 采集，手写会被校验拒）；
- 可选 `icon:`（GitHub 托管的方形 png/jpg/webp，~96px）；可选 `tarball:`（不需要——npm 可装，无构建脚本）；
- 本地自查（可选）：在 awesome-dsh-plugin 仓库里 `npm ci && node scripts/generate-readme.mjs`（跑 CI 同一套条目校验）；
- PR 最多 3 条；开 PR 后等 CI + 维护者 review；合并后站点自动重建、`dsh-plugin-catalog` 更新，`~/.dsh/dsh-market/refresh-catalog.sh` 或 `dshmarket` 刷新后可见；
- **PR 已开（2026-12-19 01:56 UTC）**：https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24506 —— `state: open`、1 文件 +6 行、mergeable；`PR check` 结论 `action_required`（作者 `author_association: NONE`，首次贡献者需维护者点一次 Approve workflows 才会跑；同批新贡献者 PR 都是这个状态，不是内容红）。维护者批准后 `PR check` 跑完，`Submission gate`（`workflow_run`）才跑仓库年龄/`dsh.bundle` 检查——仓库 2026-12-18 00:33 UTC 创建，2026-12-19 08:33 北京时间满 1 天，gate 会自动转绿。**无需再推任何东西**；等维护者 review / 自动合并即可。
- **已 fork 并提交分支（2026-12-18）**：`Felix-F-G/awesome-dsh-plugin` 的 `add-dsh-workspace-download` 分支上已加 `data/plugins/Felix-F-G__dsh-workspace-download.yml`（commit `7f5cb72`，基于上游 `main` `664ad7aa`）。**开 PR 一步需要你点一下**（token 有 Contents: RW 可 fork/建分支/提交，但没有 Pull requests: RW，`POST /pulls` → 403）：
  https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/compare/main...Felix-F-G:awesome-dsh-plugin:add-dsh-workspace-download?expand=1
  （或 fork 页面 → Compare & pull request）。
- **仓库年龄**：GitHub 仓库 2026-12-18T00:33:50Z 创建，**2026-12-19 08:33（北京时间）** 满 1 天。现在开 PR 会先红 `repository is X days old (needs 1)`——gate 会自动重跑并在满 1 天后转绿（gate 原文：`this check re-runs by itself ... No need to resubmit, push, or close and reopen`）；不着急就等满 1 天再开。
- **白名单注意**：PR 标题不要写「tsx / tests / scripts」等字样；当前标题与正文只用插件描述，linter 按原样检查。
- **仓库年龄**：GitHub 仓库 2026-12-18T00:33:50Z 创建，**2026-12-19 08:33（北京时间）** 满 1 天。提前开 PR 会先红 `repository is X days old (needs 1)`——gate 会自动重跑并在满 1 天后转绿（gate 原文：`this check re-runs by itself ... No need to resubmit, push, or close and reopen`）；不着急就等满 1 天再开。

**顺序建议**：先建 GitHub 仓库（≥ 1 天）→ 发 npm（`repository` 已指向 GitHub）→ 验产物 → 提 awesome-dsh-plugin PR。

## 五、GitHub Actions CI

`.github/workflows/ci.yml`（push 到 `master`/`main` 与 PR 触发）跑：
1. `node --test 'test/host/**/*.test.mjs'`（host 单测）；
2. `node --test 'test/client/**/*.test.mjs'`（客户端契约 + 跨包组合测试）；
3. `./scripts/compat-matrix.sh`（真实 slot 运行时 + 官方 `sidebar-files` bundle × 4 个宿主版本：`0.2.1-rc.3`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`；2 加载顺序 × 2 `filesTree` 模式）；
4. `node scripts/check-publish-ready.mjs`（发布清单自检）。

说明：
- **GitHub 上的 `.github/workflows/` 目前没有**：经 `api.github.com` 用 fine-grained token 推 tree 时，只要树里包含 `.github/workflows/*`，GitHub 就以 403 `Resource not accessible by personal access token` 拒绝（该 token 没有 **Workflows: Read and write** 权限）。所以 `scripts/github-push-api.mjs --skip-workflows` 推了不含 workflow 的快照（`7089bed`）；`ci.yml` 在 Gitee 与本地仓库里。启用 CI 二选一：① 在 GitHub 上把 `ci.yml` 放到 `.github/workflows/ci.yml`（网页 Add file）或在你的本机 `git push`；② 给 token 加 Workflows 权限后重推（`--skip-workflows` 去掉）。
- CI 里 `NPM_CONFIG_REGISTRY=https://registry.npmjs.org/`（仓库 `.npmrc` 指向 npmmirror，GitHub runner 上直接用 npmjs）；
- `boot-smoke --matrix` 先找 shell bundle 里的运行时（≤0.2.x 内联），再找 `dsh-client-ui-slots`（0.3+ 拆包）；`0.2.1-rc.3` 的 `slots` 包是非压缩的另一形态，所以顺序是 shell → slots；
- e2e（`scripts/qa-e2e.sh`）需要本机安装 DSH 并起隔离实例（约 8 分钟，依赖 `/opt/clawmanager-dsh` 布局），**不进 CI**；本地验收时跑；
- 本地等价命令：`NPM_CONFIG_REGISTRY=https://registry.npmjs.org/ MATRIX_DIR=/tmp/dsh-matrix-ci MATRIX_VERSIONS="0.2.1-rc.3 0.3.0-rc.2 0.3.0-rc.3 0.3.0-rc.4" ./scripts/compat-matrix.sh`。

## 六、安装方式（给别人用）

```sh
# 从 npm 装（推荐，预构建安装，无需构建授权）
dsh plugin --profile web add dsh-workspace-transfer

# 从 GitHub 装（pnpm 走 git）
dsh plugin --profile web add git+https://github.com/Felix-F-G/dsh-workspace-download.git

# 从 Gitee 装
dsh plugin --profile web add git+https://gitee.com/felix-f-g/dsh-file-download.git

# 本地开发用 link
dsh plugin --profile web add link:/path/to/dsh-workspace-download
```

装完刷新 Web 页面；默认 `safe` 模式不动官方文件树。

---

日常维护（改代码 → 验证 → 发版 → 回滚 → 改包名清单）见 [`docs/maintenance.md`](maintenance.md)。
