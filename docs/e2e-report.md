# e2e 报告 — dsh-workspace-download（v1.1 + 启动门禁 + filesTree boot marker）

> 在仓库的**隔离实例**上做端到端验证的归档，另含浏览器启动前的**真实运行时回归门禁**与
> `filesTree` 开关的 boot marker 实测。任何人不装浏览器、不碰真实 profile，按下面命令即可复现。
>
> 环境：Pod（Linux）+ Node 24 + DSH `0.2.1-rc.3`；无浏览器，浏览器侧由 `test/client/`
> 契约测试 + `test/client/boot-smoke.mjs` 真实运行时冒烟覆盖，本报告覆盖「门禁 → 宿主路由 →
> 组合 → 重启持久化 → 客户端 bundle 可加载 → filesTree 开关」。

## 一句话结论

**preflight 3 条门禁全过；e2e — 安全态 26/26 + filesTree marker 3/3 + takeover 下重跑既有 26/26 全绿**
（含 `MAX_ENTRIES` 上限、整工作区根 ZIP、v1.1 文件树接管 bundle、启动日志零激活失败、实例重启持久化）。
`filesTree` 改 patch 后**不需要重启实例**（同一 PID 下 HMR 生效，约 2–3s 后页面 marker 变化），跑完 patch 自动恢复 `[]`。

## 怎么复现

```bash
cd DSH-Plugin
QA_E2E_MANY=1 ./scripts/qa-e2e.sh     # preflight → fixtures → 启动 → 换 cookie → 26 用例 → 重启 → marker 3 用例 → takeover 重跑 26 → 停止
QA_E2E_TAKEOVER_RERUN=0 ./scripts/qa-e2e.sh  # 跳过 takeover 重跑（默认开启）
cat "$QA_DIR/e2e-report.md"            # 本次运行的机器报告（默认 /tmp/dsh-wd-qa/e2e-report.md）
cat docs/e2e-report.latest.md          # 同一份机器报告在仓库内的镜像（每次运行覆盖）
```

- `QA_DIR` 默认 `/tmp/dsh-wd-qa`（可用环境变量覆盖）。**夹具在工作区之外**：2 万多个文件 +
  数 GiB 稀疏文件若放进仓库，会让真实「下载整个工作区」请求撞上 20000 条目 / 2 GiB 上限（锋哥在真实
  GUI 上撞到过，`3d` 用例就是这条的回归锁）。
- 端口固定 `46050`，`DSH_HOME=$QA_DIR/home`；不碰真实 profile（`~/.dsh`）和真实 GUI（`127.0.0.1:46043`）。
- 单实例锁按**端口**取（`$TMPDIR/dsh-wd-qa-port-46050.*.lock`）：并发跑会直接拒绝启动，不会互相 kill 出假 FAIL。
- 不加 `QA_E2E_MANY=1` 时跳过 `MAX_ENTRIES`（20001 条目）一条用例；该夹具建一次约数分钟，之后复用。

## 回归门禁（preflight，无实例阶段）

`scripts/qa-e2e.sh` 在任何 fixture / 启动之前先跑三条门禁，任一失败立即退出（退出码非 0）并写出报告：

| gate | 命令 | 结果 |
|---|---|---|
| host units | `node --test 'test/host/**/*.test.mjs'` | PASS（66/66） |
| client units | `node --test 'test/client/**/*.test.mjs'` | PASS（57/57） |
| real-runtime boot smoke | `node test/client/boot-smoke.mjs` | PASS（`ALL ACTIVATED`） |

boot-smoke 真实运行时矩阵（真实槽位运行时 + 真实官方 sidebar-files bundle，2 加载顺序 × 2 filesTree 模式）：

```text
PASS  order=shipped-first filesTree=safe      kinds[files=@deepseek-ai/dsh-client-ui-sidebar-files, workspaceDownload=dsh-workspace-download]
PASS  order=shipped-first filesTree=takeover  kinds[files=dsh-workspace-download/files, workspaceDownload=dsh-workspace-download]
PASS  order=ours-first    filesTree=safe      kinds[workspaceDownload=dsh-workspace-download, files=@deepseek-ai/dsh-client-ui-sidebar-files]
PASS  order=ours-first    filesTree=takeover  kinds[workspaceDownload=dsh-workspace-download, files=dsh-workspace-download/files]
```

- 为什么必须两种顺序：2026-12-16 事故版本 **shipped-first 通过、ours-first 挂**（重复声明官方槽位），
  只测一种顺序会漏。
- 完整 preflight 输出在 `$QA_DIR/preflight/`（`host.out` / `client.out` / `boot-smoke.out`）。
- **启动日志结论**：实例首次启动与重启后，`did not activate` 计数 0 / 0，`Failed to load plugins` 0 / 0 次
  （由 e2e `[10]` 与 `[11b]` 显式断言；client boot 是全有全无，一条注册期异常就会把用户锁在 DSH 外）。

## filesTree 开关实测（boot marker，2026-12-16）

`filesTree` 之前是空操作（客户端 boot 图不携带 config）；现在宿主经 `webserver/index-inject`
注入 `globalThis.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree }`，客户端公布只读运行时全局
`__DSH_WORKSPACE_DOWNLOAD_STATE__ = { filesTree, takeover }`。

| 配置 | 页面 HTML 里的 boot marker | 结果 |
|---|---|---|
| 默认 patch `[]` | `globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"safe"}` | ✅（[12]） |
| `config: { filesTree: takeover }` | `{"filesTree":"takeover"}` | ✅（[13]） |
| 显式 `filesTree: safe` | `{"filesTree":"safe"}` | ✅（[14]） |
| 恢复 `[]` | `{"filesTree":"safe"}`，patch 文件回到 `[]` | ✅（[14]，EXIT trap 兜底） |

- **改 patch 后不需要重启实例**：实测同一 PID（`qa-boot` 未重启）下，写完 takeover patch 后
  刷新页面即可看到 marker 变化；HMR 重载有 2–3s 的延迟窗口（等待耗时见 `e2e.log` 的 `[evidence] filesTree=…`），
  轮询等待即可，不是需要重启。回退 safe 同理（约 2.4s）。
- `__DSH_WORKSPACE_DOWNLOAD_STATE__` 是客户端 bundle 执行后设置的**运行时全局**，HTML 里 grep 不到
  （[12] 显式断言 HTML 不含它）；HTML 只能验宿主注入的 boot marker。同时断言 bundle 文本含 STATE 标记。
- takeover 期间**既有 26 条 e2e 在 takeover 配置下重跑仍全绿**（download 23 + persistence 3），
  说明开关只影响客户端注册，不影响宿主路由/围栏/鉴权/重启；boot-smoke 的 4 行矩阵本就含两种 filesTree 模式。
- 所有 marker 断言同时检查 boot 日志 `did not activate` 为 0、无 `Failed to load plugins`。

## e2e 用例清单（26 条：下载 23 + 重启持久化 3；另 3 条 filesTree marker）

| # | 用例 | 断言要点 |
|---|---|---|
| 1 | 匿名访问 | GET/HEAD 无 cookie → 401 |
| 1b | 跨站 / 伪造 Host | `Origin` / `Host` 伪造 + 合法 cookie → 403 |
| 2 | 单文件 | 200、sha256 与源一致、octet-stream、content-length、no-store、nosniff、`filename*=UTF-8''hello.txt` |
| 2b | 中文文件名 | 绝对路径、字节一致、`filename*` 解码为 `中文 文件名.txt`、ASCII 回退、无 CR/LF |
| 2c | 嵌套文件 | 200、字节一致 |
| 3 | 整工作区 ZIP | `unzip -t`、条目集合与源目录一致、目录优先+名字排序、符号链接跳过计数、解压后中文名正确 |
| 3d | **整工作区根 ZIP（真实 GUI 场景）** | **200 而不是 413**、`unzip -t`、含 `package.json`/`lib/index.js`/`client/client.js`、无路径逃逸、无 `workspace-limits/` 夹具残留 |
| 3b | 子目录 ZIP | 子目录相对名、空目录条目、UTF-8 中文条目、符号链接计数 |
| 3c | 符号链接 | 直接目标 409 `not-regular-file`（`kind: symlink`）；`kind=file` 409；`kind=zip` 409 `not-directory` |
| 4 | 目录围栏 | `../outside`、绝对越界、`..` → 403 `outside-workspace` |
| 4b | 单文件越界 | 按 SPEC §2.3「与预览同权限」→ 200（明确断言） |
| 4c | kind 不匹配 | 目录当文件 / 文件当 ZIP → 409 |
| 5 | 单文件上限 | 600 MiB 稀疏 → 413 `too-large` + `limit: 536870912`，无响应体 |
| 5b | 条目上限 | 20001 条目目录 → 413 `too-large` + `limit: 20000` |
| 5c | 总量上限 | 3 GiB 稀疏目录 → 413 `too-large` |
| 5d | 413 后健康 | 每次 413 后 `GET /` 200、普通下载仍 200（同一进程） |
| 6 | 坏参数 | 缺/空 `sessionId`/`path`、非法 `kind`、NUL → 400 `invalid-params` |
| 7 | 会话不存在 | 404 `session-not-found` |
| 7b | 目标不存在 | 404 `not-found` |
| 8 | 启动图 + bundle | boot 图含插件条目、combo URL 200、bundle 含三个槽位名/`workspaceDownload`/`whenAvailable`/`tabs.register`/双语下载文案/`aria-busy` |
| 8b | **v1.1 文件树接管** | combo URL 200、`content-type` JS、含 `dsh-workspace-download/files` 接管标识与 `dsh-workspace-download/ui`、`__ModuleLoader__.load`、`whenAvailable`、中英文案 |
| 9 | HEAD | 文件 HEAD 头与 GET 一致且无 body；ZIP HEAD 200 无 body、未知长度省略 `content-length`；坏参数 HEAD 400；匿名 HEAD 401 |
| 10 | **启动日志零激活失败（首次启动）** | `dsh.log` 中 `did not activate` 计数 0、无 `Failed to load plugins`、含 boot banner |
| 11 | 重启后仍可用 | 真 `qa-boot stop/start` + 重换 cookie：boot 图仍有插件、bundle 200、文件下载字节不变、匿名 401 |
| 11b | 重启后日志零激活失败 | 重启后 `dsh.log` 同样 0 / 0，且无 `workspace-download … Error` |
| 11c | 组合仍含插件行 | `DSH_HOME=$QA_DIR/home dsh --profile web --dump-config` 含 `workspace-download` 行 |
| 12 | 默认配置 boot marker | HTML 含 `{"filesTree":"safe"}`、HTML 不含 STATE 全局、bundle 含 STATE 标记、启动日志干净 |
| 13 | takeover 实时切换 | 写 takeover patch **不重启**，同一 PID 下 marker 变 `{"filesTree":"takeover"}`；bundle 仍 200；宿主路由 200 / 围栏 403 / 匿名 401 不变；日志干净 |
| 14 | 恢复默认 | 显式 safe → `{"filesTree":"safe"}`；恢复 `[]` → safe；patch 文件确为 `[]` |

## 就绪与稳定性（本轮修的两处）

1. **启动就绪是探测出来的**：`qa-boot.sh start` 不再"日志出现 URL 行即就绪"，而是循环
   `GET <launch url>` 直到真正返回 303（最多 60s、每 0.25s 一次），日志行只用于取 token URL。
   此前日志行先于监听/处理器就绪，紧接着的 token 交换偶发 `curl: (56) Recv failure`。
2. **token 交换有连接级重试**：`exchangeLaunchToken` 对 curl exit 7/35/56（拒绝连接/握手/连接被重置）
   重试最多 5 次、间隔 0.5s；任何 HTTP 响应（哪怕是错误状态）不重试，避免把真实错误藏掉。
3. 连续两轮完整 e2e：**118s / 112s，均 26/26 全绿**（含 MAX_ENTRIES 与重启）。

## fixture 做法（不依赖浏览器或真实会话）

1. **工作区**（`$QA_DIR/`）：`workspace/`（会话 `main`：中文名、嵌套、空目录、2 个符号链接）、
   `workspace-limits/`（会话 `limits`：600 MiB 稀疏、3×1 GiB 稀疏目录、20001 条目目录）、`outside/`（围栏用例）。
2. **session fixture**：会话存储是 `<DSH_HOME>/sessions/<projectKey>/<encoded-id>/session.v4.jsonl.zstd`，文件为多帧 zstd
   拼接，第一帧即 header 行（`{"type":"session","version":4,"id":…,"cwd":…}`）。`scripts/qa-fixtures.mjs`
   用 `zlib.zstdCompressSync(header+"\n", { params: { ZSTD_c_checksumFlag: 1 } })` 写一帧，并用
   `dsh headless --session-id <id>` 自检（未知 id 会报 `session ... does not exist`，能识别才算 fixture 有效）。
   三个会话：`main`（夹具树）、`limits`（上限夹具）、`root`（cwd = 仓库根，真实「下载整个工作区」场景）。
3. **20001 条目夹具**：默认跳过；`QA_E2E_MANY=1` 时一次性构建（`.complete` 标记复用），构建耗时数分钟属本 Pod
   沙箱文件系统特性，不是产品问题。

## 性能观察（如实记录）

| 请求 | 实测 |
|---|---|
| 单文件 / 小目录 ZIP | 数十毫秒（热）/ 亚秒级（冷） |
| 整工作区根 ZIP（约 800 条目、~1.2 MB） | 约 1–3 s |
| 20001 条目目录 → 413 | 热缓存 5–35 s 波动（沙箱 FS stat 成本），冷缓存可到分钟级；结果为 413 且实例不崩 |

## 遗留风险

1. **无浏览器**：UI 点击流由 `test/client/` 契约测试 + `boot-smoke` 真实运行时组合覆盖；交互仍需在真实 GUI 手工验收。
2. **combo bundle 匿名可 200**：与 DSH 内置插件一致（静态资源），`/api/*` 仍严格 cookie 门禁。
3. **MAX_ENTRIES 用例默认跳过**：需 `QA_E2E_MANY=1` 才执行（夹具建一次数分钟）。
4. **QA 数据根在工作区外**：`/tmp/dsh-wd-qa`，避免夹具污染真实工作区下载；不要把它改回仓库内。
