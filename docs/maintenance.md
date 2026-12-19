# 维护手册（v1.0.1 之后）

> 开发阶段已结束；后续是需求迭代与 bug 维护。本页是日常操作速查：改代码 → 验证 → 发版 → 同步三个地方。规范见 `AGENTS.md`、事故与硬规则见 `docs/lessons.md`。

## 一、日常流程（改一个 bug 或加一个小需求）

1. 改代码（`lib/` 宿主半 · `client/client.js` 浏览器半 · 测试在 `test/`）。
2. 跑门禁（本地）：
   ```sh
   node --test 'test/host/**/*.test.mjs'   # 宿主单测（当前 159）
   node --test 'test/client/**/*.test.mjs' # 客户端契约 + 跨包组合（当前 138）
   node test/client/boot-smoke.mjs         # 真实槽位运行时组合冒烟，必须 ALL ACTIVATED
   node scripts/check-publish-ready.mjs    # 发布清单自检（含 bundle 注册 id === 包名）
   ```
   改了真实 profile / 打包相关再跑 `./scripts/qa-e2e.sh`（隔离实例全量 58 + marker + takeover，约 8 分钟）。
3. 在真实 profile 上验证（**只有 lead 做**，先备份）：
   ```sh
   ./scripts/install-local.sh status     # 看依赖/组合行/残留链接
   ./scripts/install-local.sh install    # 备份 + link 安装 + 组合校验（带残留链接/缺依赖守卫）
   ```
   真实 profile 的 `cordis.patch.yml` 里要有 `filesTree: takeover` 才是接管树（见 `docs/configuration.md`）。
4. 发版（见第二节）。

## 二、发版（当前 1.0.1，下一个是 1.0.2 / 1.1.0 / 2.0.0）

1. 改版本号：`package.json` 的 `version` + `CHANGELOG.md` 新小节。
2. 跑门禁（上面 4 条）。
3. 发 npm（token 只从环境变量读，用完即删）：
   ```sh
   NPM_TOKEN=<npm automation token> ./scripts/publish-npm.sh
   ```
   - 脚本先 `check-publish-ready`，再 `npm publish` 到 `https://registry.npmjs.org/`（参数里显式），再 `check-npm-artifact.mjs --wait 180` 验 `dist-tags.latest === 新版本` 且 tarball 可下载。
   - **新版本有时延迟**：`npm publish` 打印 `+ pkg@ver` 后 `dist-tags.latest` 仍可能是旧值，几分钟后才变（1.0.1 实测约 3 分钟）。用 `node scripts/check-npm-artifact.mjs --version <ver> --wait 180` 等，不要只看发布提示。
   - **新包名首发**（万一以后换名）：会先出现 `0.0.0-stage` 占位且 `latest` 指向它 → 需要再发一次同版本才能挂上真实版本（awesome-dsh-plugin contributing 实测记录）。
   - 镜像 `registry.npmmirror.com` 可能滞后：`curl -X PUT https://registry.npmmirror.com/dsh-workspace-transfer/sync` 后等几分钟。
4. 推 Gitee（凭据只在命令行传入，推完清理）：
   ```sh
   GITEE_REPO="https://felix-f-g:<token>@gitee.com/felix-f-g/dsh-file-download.git" ./scripts/push.sh gitee
   ```
   然后清理 `.git/config`（`push.sh` 会重置 remote，但 `push -u` 可能写入带令牌的 upstream：`git config --unset branch.master.remote; git config --unset branch.master.merge`），确认 `grep -c <token> .git/config` 为 0。
5. 推 GitHub（本 Pod 的 `github.com:443` 不通，**走 api.github.com**）：
   ```sh
   GITHUB_TOKEN=<fine-grained token> node scripts/github-push-api.mjs --meta
   ```
   - 推的是当前 HEAD 的单次快照（父提交 = 远端当前 master）；token 需要该仓库的 **Contents: read and write**；若树里含 `.github/workflows/*` 还需要 **Workflows: read and write**；`--meta` 需要 **Administration: read and write**（否则只警告不失败）；`--history` 可重放完整 first-parent 历史（会 force 更新分支，慎用）。
   - 推完核对：GitHub Actions 的 `ci` 是否绿（`GET /repos/.../actions/runs`）。
6. 真实 profile 用新版本：本地 `link:` 不用动（指向仓库）；npm 用户自行 `dsh plugin --profile web add dsh-workspace-transfer@新版本`。

## 三、回滚 / 故障恢复

- **真实 profile 回滚**：`./scripts/install-local.sh rollback`（从 `.backups/<时间戳>/` 恢复 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml` 并 `pnpm install`）。
- **回滚 npm 版本**：`npm dist-tag add dsh-workspace-transfer@1.0.0 latest` 把 latest 指回旧版本（需要 npm 登录态/token）；或发一个修复版。
- **IT 恢复了 DSH、把插件配置删了**（2026-12-18 发生过两次）：重新 `install-local.sh install`；并核对 `~/.dsh/profiles/web/cordis.patch.yml` 里有没有：
  ```yaml
  - id: workspace-download
    config:
      filesTree: takeover
  ```
  没有就写回去（或从 `.backups/` 取）。**判断插件在不在用 `dsh --profile web --dump-config` 的 `id: workspace-download` 行 + 页面用户可见入口，不要只看宿主 401。**
- **页面 `Failed to load plugins`**：`could not load "<包名>": ... loaded without registering "<包名>"` 说明 bundle 的 `__ModuleLoader__` id 与包名不一致（改包名时漏改）；`already executed without registering` 还叠加了 `node_modules` 里残留的旧包名符号链接——查 `ls -la ~/.dsh/profiles/web/node_modules | grep dsh-workspace` 只应有一个链接并删掉多余的。详见 `docs/lessons.md` 2026-12-18 一节。
- **看组合结果**（不需要写 profile）：`DSH_HOME=<某目录> dsh --profile web --dump-config | grep -A3 "id: workspace-download"`；真实 profile 直接跑可能因 `cordis.yml` 权限失败，用 `./scripts/install-local.sh status`。

## 四、改包名时的清单（2026-12-18 事故的硬规则，一条都不能漏）

1. `package.json` 的 `name`（npm 拒绝含 `download` 的名字——当初 `dsh-workspace-download` 被 400 `That word is not allowed` 拒，才改叫 `dsh-workspace-transfer`）。
2. `cordis.patch.yml` 插入行的 `name`。
3. **`client/client.js` 的 `window.__ModuleLoader__.load({ id })`**（必须等于包名；内部 id `dsh-workspace-download` 的 tab/slot key/CSS/storage 前缀**不用改**）。
4. `scripts/check-publish-ready.mjs` 与 `test/host/package.test.mjs` 的期望值（已断言 `load id === pkg.name`、`cordis.patch.yml name === pkg.name`）。
5. profile 侧：`node_modules` 只留一个新名字的链接；`package.json` 的 `dependencies` 与 `dsh.profile.bundles` 各有一条；`cordis.patch.yml` 的 `- id: workspace-download` 覆盖行仍在（id 不变）。
6. npm 包 `repository` 必须指回 GitHub 仓库（awesome-dsh-plugin 靠它关联）；`homepage`/`bugs` 同步。
7. 改完跑 `check-publish-ready`、单测、boot-smoke，并让 lead 在真实 profile 刷新页面确认入口在。

## 五、发布渠道一览（最终状态）

| 渠道 | 位置 | 说明 |
|---|---|---|
| npm | `dsh-workspace-transfer`（latest **1.0.1**） | 主分发渠道；无依赖、无构建脚本、`engines.dsh: >=0.2.1-rc.3 <0.4.0-0` |
| GitHub | `https://github.com/Felix-F-G/dsh-workspace-download` | public；`master`；CI（`.github/workflows/ci.yml`：host/client 单测 + 4 版本兼容矩阵 + 发布清单自检）；topics `dsh-plugin` 等 |
| Gitee | `https://gitee.com/felix-f-g/dsh-file-download`（私有） | 主仓库 / 备份 |
| awesome-dsh-plugin | PR [#24506](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24506) | 社区收录目录（可选）；等维护者 approve；不阻塞使用 |

## 六、依赖与凭据

- 运行：Node ≥ 20（CI 用 24，runner 上 `node --test`）；无第三方运行依赖；DSH `>=0.2.1-rc.3 <0.4.0-0`。
- 凭据：npm automation token（发布用）、Gitee token（推送用）、GitHub fine-grained token（API 推送/开 PR/`--meta`）。**全部只在命令行里临时传入，不落盘、不进仓库**；每次用完建议撤销。
- 测试资源：隔离实例 `QA_DIR=/tmp/dsh-wd-qa`（`./scripts/qa-boot.sh start|stop|status`，端口 46050）；兼容矩阵 `MATRIX_DIR=/tmp/dsh-matrix-ci`（`./scripts/compat-matrix.sh`）。
