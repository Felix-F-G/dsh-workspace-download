# AGENTS.md — dsh-workspace-download

DSH Web 插件：为右侧栏「工作区文件」补下载能力。接口契约见 `SPEC.md`，计划见 `PLAN.md`，配置见 `docs/configuration.md`。

## 目录

| 路径 | 内容 | 归属 |
|---|---|---|
| `lib/` | 宿主半：路由、路径围栏、流式 ZIP、上限 | host-dev |
| `client/` | 浏览器半：DSH client bundle（单文件，无构建） | client-dev |
| `test/host/` | 宿主单测 | host-dev |
| `test/client/` | 浏览器半契约测试（假 loader 仿真）+ **跨包组合测试** | client-dev |
| `test/e2e/` | 隔离实例 e2e | qa |
| `docs/` | 配置、UI 规范、验收清单、e2e 归档报告 | 各自 owner |
| `reviews/` | 评审报告 | reviewer |
| `package.json` `cordis.patch.yml` `SPEC.md` `README.md` | 包与契约 | lead |

隔离数据根在**工作区之外**（`$QA_DIR`，默认 `/tmp/dsh-wd-qa`）：夹具含 2 万多个文件与数 GiB 稀疏文件，放进仓库会让真实「下载整个工作区」请求撞上上限。

## 硬约束

1. **启动全有全无**：宿主与客户端 `apply` 都不许抛异常；缺依赖只降级并 warn。
2. **浏览器端一条注册期异常 = 用户无法进入 DSH**（见 `docs/lessons.md` 的事故记录）：
   - **禁止声明别人已经声明的槽位**。`slots.register({ children })` 是"声明"，重复声明会让对方包激活失败；想用官方席位只能 `renderSlot`（渲染），不能 `children`（声明）。
   - 任何新的注册面（tab 类型、locale 命名空间、slot key、bundle 注册 id）都必须先过两道门禁：
     `node --test 'test/client/**/*.test.mjs'`（含 `compat.test.mjs`），以及
     `node test/client/boot-smoke.mjs`（**真实**槽位运行时 + **真实**官方 bundle，2 顺序 × 2 模式，必须 `ALL ACTIVATED`）。
     - 注意：只测一种加载顺序会漏——事故版本正是 `shipped-first` 通过、`ours-first` 挂掉。
     - 门禁必须保持"能变红"：`guard` 只保护**我们自己抛错**（降级为 warn），不能吞掉「我们声明了别人的槽位、导致官方包抛错」。评审已实测：新代码 + 人为加回重复声明 → 门禁 exit 1。改 guard 时要重跑这条反向验证。
   - 会替换官方 UI 的能力一律**默认关闭**，用 profile patch 的 `config` 显式开启（`docs/configuration.md`）。
3. **鉴权不得自造**：只用 `ctx.connection.fetch.register`，由 Connection 做 cookie/Host/Origin/owner 校验。
4. **目录必须围栏**：ZIP 目录目标必须在会话工作区内（`ctx.fs.contains`）；单文件与预览同权限。
5. **不得把整个文件/归档读进内存**：一律流式（`readByteRange` / `AsyncIterable` + `ReadableStream`）。
6. **错误不得泄漏**：无堆栈、无宿主敏感路径以外的信息；错误体按 `SPEC.md` 2.6。
7. **零构建**：`client/client.js` 手写 loader 格式，不引 TS/JSX 工具链；依赖只允许 shell 预置模块（`react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives` 等）。
8. **不碰真实 profile**：所有启动验证走隔离实例（`DSH_HOME=$QA_DIR/home`，端口 46050）。真实 profile 的安装/卸载只由 lead 在验收阶段执行。
9. **与 Host 名字耦合的约定改一处不够**（2026-12-18 事故，见 `docs/lessons.md`）：改 **package 名 / row id / bundle 注册 id / slot key** 时必须一次改齐并逐条验证：
   - `package.json name`、`cordis.patch.yml` 插入行的 `name`、**`client/client.js` 的 `window.__ModuleLoader__.load({ id })`**（DSH 按 profile 依赖名建 boot graph，注册 id 不等于包名 = 整页 `Failed to load plugins`）；
   - 发布自检 `node scripts/check-publish-ready.mjs` 与 `test/host/package.test.mjs` 已锁死「load id === pkg.name」；改包名时同步它们的期望值；
   - 改完真实/QA profile 后查 `ls -la <profile>/node_modules | grep dsh-workspace` **只应有一个链接**（`install-local.sh` 已加残留链接与 manifest 缺失守卫）；再查 `dsh --profile <p> --dump-config` 有插件行，最后**刷新页面看用户可见入口**；
   - **宿主 401 只代表进程活着，不代表插件在组合里**：验收以 `--dump-config` 的插件行 + 用户可见入口为准。
   - 迁移前备份（`.backups/<stamp>-<reason>`），迁移后若 IT 为恢复 DSH 删了依赖，重新 `./scripts/install-local.sh install`。

## 命令

```bash
node --test 'test/host/**/*.test.mjs'                     # 宿主单测
node --test 'test/client/**/*.test.mjs'                    # 客户端契约 + 跨包组合测试
node test/client/boot-smoke.mjs                             # 真实运行时组合冒烟（装真实 profile 前必跑）
./scripts/compat-matrix.sh                                  # 兼容性矩阵：多个 DSH 版本（0.3.0-rc.2/rc.3）上的同一冒烟
./scripts/qa-e2e.sh                                        # 隔离实例全量 e2e（含重启持久化）
./scripts/qa-boot.sh start|stop|status                     # 手动起隔离实例
./scripts/install-local.sh install|rollback|status         # 真实 profile 安装/回滚（需审批）
```

pnpm 在本 Pod 必须带 `--store-dir`（默认 store 在工作区外、沙箱拒绝写入）。

## 事故复盘要求

凡是**影响 DSH 可用性**的问题（页面起不来、宿主启动失败、用户被锁在外面），修完后必须：
1. 写进 `docs/lessons.md`：现象 → 根因 → 以后怎么做；
2. 补一条能复现该故障的自动化测试（修之前红、修之后绿）；
3. 若是全局性教训（跨项目都适用），提醒 lead 是否记入全局记忆。

## 写作用域

只改自己目录；`package.json` / `cordis.patch.yml` / `SPEC.md` 由 lead 独占。要改契约先提给 lead。
