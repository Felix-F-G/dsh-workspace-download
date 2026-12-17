# e2e 报告 — dsh-workspace-download（v0.9.0：预检阈值/默认压缩配置 · 选项面板 · 树内排序/mtime/最近下载 + 启动门禁 + filesTree boot marker）

> 在仓库的**隔离实例**上做端到端验证的归档，另含浏览器启动前的**真实运行时回归门禁**、
> `filesTree` 开关的 boot marker 实测与 v0.4.0/v0.5.0 宿主特性实测。任何人不装浏览器、不碰真实 profile，
> 按下面命令即可复现。
>
> 环境：Pod（Linux）+ Node 24 + DSH `0.2.1-rc.3`；无浏览器，浏览器侧由 `test/client/`
> 契约测试 + `test/client/boot-smoke.mjs` 真实运行时冒烟覆盖，本报告覆盖「门禁 → 宿主路由 →
> 组合 → 重启持久化 → 客户端 bundle 可加载 → filesTree 开关 → 多选/exclude/预检头 → Range/list/maxEntries → store/字节上限/交付物」。

## 一句话结论

**preflight 3 条门禁全过；e2e（安全态）58/58 + filesTree marker 3/3 + takeover 下重跑既有 39/39 全绿**。
v0.9.0 新增 1 条（`[46]`：`precheckEntries`/`precheckBytes`/`compression` 经 boot marker 下发、HMR 生效、非法回退 + 日志告警）；
v0.8.0 的 `[45]`（`kind=deliverable&source=changed` 成功路径，经 QA 替身）与 `[39]`–`[44]` 仍全绿；
v0.6.0 新增 6 条（`[39]`–`[44]`：`compression=store` 的 Stored ZIP、非法 compression 400、`kind=deliverable` 的 presented 下载/Range/HEAD、坐标 400/404/409、changed 无 summary 404、`maxFileBytes`/`maxTotalBytes` 配置与非法值回退）全部通过；
v0.5.0 的 11 条、v0.4.0 的 13 条与既有用例保持全绿（含 `MAX_ENTRIES` 上限、整工作区根 ZIP、v1.1 文件树接管 bundle、启动日志零激活失败、实例重启持久化）。
`filesTree`、`maxEntries`、`maxFileBytes`/`maxTotalBytes` 改 patch 后**不需要重启实例**（同一 PID 下 HMR 生效，约 1–3s 后页面/列表变化），跑完 patch 自动恢复 `[]`。

## 怎么复现

```bash
cd DSH-Plugin
QA_E2E_MANY=1 ./scripts/qa-e2e.sh     # preflight → fixtures → 启动 → 换 cookie → 下载 23 + v0.4.0 13 + v0.5.0 11 + v0.6.0 7 + v0.9.0 1 → 重启 → marker 3 → takeover 重跑 39 → 停止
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
| host units | `node --test 'test/host/**/*.test.mjs'` | PASS（153/153） |
| client units | `node --test 'test/client/**/*.test.mjs'` | PASS（133/133） |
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

## v0.4.0 实测（多选 / exclude / 预检头，2026-12-17）

用例文件 `test/e2e/v04.e2e.test.mjs`，13 条（`[15]`–`[27]`）。期望的条目集合与统计数字由一个**独立的 fixture 模型**
（`walkArchive`/`multiModel`，直接遍历磁盘）算出，再与响应头/`unzip -Z1` 对比，并钉了几个字面锚点防止模型随实现漂移。

| # | 覆盖点 | 关键断言 |
|---|---|---|
| 15 | 多选混合 | `path=alpha.txt&path=nested&path=empty&path=beta.txt` → 一个 ZIP，`selection.zip`，无 `content-length`；目录优先按名、再文件按名（深度优先）；空目录保留；`unzip -t`；stats 7 entries / 15 B |
| 16 | kind 语义 | `kind=auto` 与 `kind=zip` 对多选产出相同归档；`kind=file`+多 path → 400；空 path、缺 path → 400；HEAD 同规则 |
| 17 | 去重 | 同一文件三种写法（重复、相对、绝对）只出现一次；目录与带尾斜杠写法只出现一次；目录与其子项**重叠不折叠**（两者都保留） |
| 18 | 整单失败 | 越界目录 403、缺失 404、符号链接成员 409（`kind: symlink`）、同名碰撞 400（两文件同名 / 文件撞目录名），无部分 ZIP 字节；HEAD 同判定 |
| 19 | 权限边界 | 选中的工作区外文件按预览权限 200；选中越界目录 403 |
| 20 | 单目录 exclude | `exclude=node_modules` 去掉两处 node_modules 子树；`subnode_modules` 不匹配；名字是 `node_modules` 的符号链接计 excluded 不计 skipped；`x-workspace-download-excluded` 计数；默认三项（node_modules/.git/__pycache__）：21 条目/104 B → 9/34 B（excluded=6, skipped=2）；未传 exclude 不变（excluded=0） |
| 21 | 工作区根 exclude | 默认排除后 24 条目/71 B/excluded=7；不传 exclude 全部保留（38 条目） |
| 22 | 多选 exclude | 选中目录里的排除生效；`tree`+`alpha.txt` 混合 17/72 B |
| 23 | 显式顶层豁免 | 显式选中的 `node_modules` 顶层目录保留；显式 `hello.txt` 与 `tree`（exclude=hello.txt）：顶层保留、`tree/hello.txt` 被排除（22/104 B, excluded=1） |
| 24 | 非法 exclude | `.`、`..`、`a/b`、`a\b`、空、含 NUL → 400；单文件 + 合法 exclude 忽略且不带统计头 |
| 25 | 预检头 | HEAD 与 GET 同头（entries/total-bytes/skipped-symlinks/excluded）；带 exclude 变小；单文件无任何 `x-workspace-download-*`；413（单文件/目录/多选）无统计头；多选统计含顶层条目与顶层文件 |
| 26 | HEAD 零读取 | `unreadable/`（内含 mode 000 文件）：HEAD 200 且 stats 正确（2 条目/24 B）；同路径 GET 读不出内容、归档无效（curl 18） |
| 27 | 排除后上限豁免 | `oversize/` 无 exclude 413、排除三个 1 GiB 文件后 200（空归档 22 B，excluded=3）；limits 根排除 oversize/huge/unreadable 后因 `many/`（20001 条目）仍 413（limit=20000，`[5b]` 已单独钉住），再排除 `many` 后 200（空归档，excluded=4）；多选顶层文件超限报 `limit=512MiB`、汇总超限报 `limit=2GiB`，排除了也不豁免显式选中的顶层文件 |

**发现/备注**：
1. 无功能缺陷。`[15]` 最初按"目录优先"误写了锚点：SPEC §3 的排序是**每个父目录内**目录优先、名字排序、深度优先——`nested/a.txt` 在 `nested/deep/` 之前，实现与规格一致，是测试锚点写错（已按模型修正）。
2. 本 Pod 的 `/tmp` 是 NFS，主机负载 130 时 20001 条目预扫描从 5 s 慢到 128 s+（server CPU 空闲，纯 NFS 元数据延迟）。因此 `[5b]` 的超时放宽到 480 s；`[27]` 不重复做第二次全量扫描，用 `[5b]` 413 + 排除后 200 成对证明豁免。
3. `[23]` 的一个观察：`exclude=hello.txt` 时顶层显式选中的 `hello.txt` 与扫描到的 `tree/hello.txt` 不构成同名碰撞（顶层名 `hello.txt` vs `tree/hello.txt` 不同），符合 SPEC。

## v0.5.0 实测（Range / kind=list / maxEntries，2026-12-17）

用例文件 `test/e2e/v05.e2e.test.mjs`，11 条（`[28]`–`[38]`）。

| # | 覆盖点 | 关键断言 |
|---|---|---|
| 28 | Range 206 各形式 | `bytes=0-3`、`2-`、`-3`、`0-999`（end 钳制）、`BYTES=0-3`（单位大小写）、`-100`（suffix ≥ total = 整文件）、`5-5`：206 + `content-range: bytes s-e/total` + `content-length` + `accept-ranges: bytes` + 与源文件字节一致；普通 200 也带 `accept-ranges: bytes`；`kind=file`/绝对路径/`kind=auto`/嵌套文件同一分支 |
| 29 | 416 | `start>=total`、`end<start`、`bytes=-0`、空文件上任何合法 Range → 416 + `content-range: bytes */total` + `accept-ranges: bytes` + JSON `range-not-satisfiable`；HEAD 同头无 body |
| 30 | 忽略 Range | 语法非法（`bytes=abc`、`items=0-3`、`bytes=`、`bytes=--`）与多段（`bytes=0-3,5-6`、`bytes=5-2,8-9`）→ 200 完整文件；目录 ZIP 与多选 ZIP 带 Range → 200 完整归档（`unzip -t` 通过） |
| 31 | HEAD + Range | 206/416/200 头与 GET 一致、无 body；ZIP HEAD + Range → 200 无 `content-range` |
| 32 | 约束不变 | 600 MiB 稀疏文件带 `bytes=0-0` 仍 413（`limit=512MiB`）；匿名 Range 401；工作区外单文件按预览权限 206（`bytes 0-2/7`） |
| 33 | kind=list 明细 | JSON `{path, entries, truncated}`；`path` = 规范绝对路径；名称 code-point 序（`B.txt` < `Z.txt` < `a.txt` < `中文.txt`）；`size` 仅 `type=file`（符号链接按目标类型：指向文件→file+目标大小、指向目录→directory、断链→other 且无 mtimeMs）；`known.txt` 的 `mtimeMs` 精确 = 1700000000000；`link-to-file`/`link-to-dir` 的 mtimeMs 等于目标；`no-store`+`nosniff`+`content-length`，无任何 `x-workspace-download-*`；`tree` 列表 10 条、`escape-link.txt` 报 file(7) |
| 34 | list 围栏/错误/HEAD | 越界目录（相对/`..`/绝对）403 `outside-workspace`、不存在 404、文件与符号链接 409 `not-directory`、两 path（含重复）400 `invalid-params`；HEAD 同判定无 body；HEAD 200 与 GET 同 `content-type`/`content-length` |
| 35 | list 忽略 exclude/Range | 带 exclude 与不带返回完全相同的 JSON（`node_modules` 照常列出）；带 Range（含不可满足值）仍 200 完整 JSON |
| 36 | maxEntries=5（HMR，不重启） | 列表截断为前 5 个 code-point 名称且 `truncated: true`；tree 列表截断 5、1 子项目录不截断；v5/tree/multi ZIP → 413 `limit: 5`；HEAD ZIP 413 无统计头；被 exclude 的 6 条不计数（剩 3 条 → 200，excluded=6, skipped=3）；单文件下载不受影响；`maxEntries=1` → `limit: 1`；`maxEntries=11` → 12 子项列表截断为 11 但 10 条目的 v5 ZIP 仍 200（列表按直接子项、ZIP 按归档条目） |
| 37 | maxEntries + filesTree 并存 | 同一条 config 写 `filesTree: takeover` + `maxEntries: 5` → boot marker `{"filesTree":"takeover"}` 且列表截断 5，同一次 HMR 生效；恢复 `[]` 后 marker 回 safe、列表回 12 条 |
| 38 | 非法 maxEntries | `0`、`70000`、`"abc"`、`null`、`-1`、`3.5`：每个都先切到 5（截断）再切非法值，列表回到 12 条不截断、v5/tree ZIP 200（默认上限生效）、PID 不变、日志零激活失败；恢复 `[]` |

**发现/备注**：
1. 无功能缺陷（Range 的钳制/忽略/416 语义、list 的类型/排序/mtime、maxEntries 的 HMR 生效与非法值回退都与 SPEC 一致）。
2. **日志 warn 可见性**：非法 `maxEntries`（以及非法 `filesTree`）时插件调用 `ctx.logger.warn`（单测 `test/host/index.test.mjs` 已断言），但 web 组合默认**不把插件 logger.warn 输出到 stderr / `dsh.log`**（`dsh-app-boot` 的 exporter 只在启动失败时导出 warn/error）。实测 `maxEntries: 0` 与 `filesTree: bogus` 重启后日志均无该告警，而回退行为正确。若要日志可见，需要宿主/组合侧加 exporter 或改用 console.warn——本套件因此断言「回退行为 + 启动日志零激活失败」，不把 warn 行当 e2e 断言。请 lead 决定是否提给 host-dev。
3. 边界观察：`maxEntries=11` 时 v5 列表截断（12 个直接子项）但 ZIP 200（10 个归档条目）——列表上限按直接子项、ZIP 上限按归档条目，同一配置两种口径，与 SPEC §2.13 一致。
4. 新增 v5 夹具后，整工作区扫描的符号链接数 3 → 6、默认排除后的统计变为 35 条目/99 B/excluded=7（已更新既有 `[3]`/`[21]` 锚点；v5 自身无默认排除名）。

## v0.9.0 实测（预检阈值 / 默认压缩配置 / 树内排序、mtime、最近下载，2026-12-17）

| # | 覆盖点 | 关键断言 |
|---|---|---|
| 46 | 客户端设置经 boot marker 下发（§2.17 / §4.7） | 默认 patch：marker = `{filesTree:"safe", precheckEntries:5000, precheckBytes:1073741824, compression:"deflate"}`；写 `precheckEntries: 100` + `precheckBytes: 2048` + `compression: store` → HMR（PID 不变）后 marker 带 100/2048/store；写非法值 `0`/`-1`/`"gzip"` → marker 回默认、宿主日志含 `[workspace-download] the precheckEntries/precheckBytes/compression …` 三条告警；恢复 `[]` → 默认 marker、PID 不变、日志零激活失败 |

**说明**：v0.9.0 的选项面板拆分、树内排序/修改时间/最近下载入口是浏览器端行为，由 `test/client/v090.test.mjs`（树排序、mtime、工具行、头部最近下载菜单、页面选项/排除面板分离）与 boot-smoke 覆盖；e2e 只验宿主下发。marker 断言统一用 `markerRaw(mode, overrides)`（含新字段的完整 JSON），旧套件 `[12]`–`[14]`、v05 `[37]` 同步更新。

## v0.8.0 实测（changed 交付物成功路径 / 配置告警可见 / 菜单与 stale 打磨，2026-12-17）

| # | 覆盖点 | 关键断言 |
|---|---|---|
| 45 | `kind=deliverable&source=changed`（QA 替身） | 默认 patch 下真实 `workspaceChanges` 没有该会话摘要 → 404；改隔离 profile patch：`- id: workspace-changes` `disabled: true` + `- insert: [{id: qa-workspace-changes, name: dsh-qa-workspace-changes-stub}]`（`scripts/qa-workspace-changes-stub/` 提供 `summary(sessionId, seq)` 固定摘要，`cwd=/tmp/dsh-wd-qa/workspace`，`files[0..3]` = report.txt / 中文 交付物.txt / deliverables / missing.txt）→ HMR（PID 不变）后 `source=changed&seq=2`：index 0 → 200 + 字节与源一致 + `content-disposition` report.txt + `accept-ranges: bytes`；index 1 → 200 + UTF-8 `filename*`；index 2 → 409 `not-regular-file`；index 3 → 404 `not-found`；`Range: bytes=0-5` → 206 + `content-range: bytes 0-5/12`；HEAD 同头无 body；恢复 `[]` 后回到 404；日志零激活失败 |

**说明**：真实 `workspaceChanges.summary` 只在实时会话的 `session/event`（`turn/start`、`tool/result`、`turn/end`）上计算并保存在内存，隔离实例不跑 agent turn，所以用**测试替身**提供同形状的 `summary`（只用于 changed 成功路径；`presented` 仍走真实 `sessionQuery`）。替身是 QA-only 代码，不随插件发布。
另：v0.8.0 把配置回退告警镜像到 `console.warn`（host 单测断言），e2e 侧的「非法值回退」用例仍断言回退行为 + 启动日志零激活失败。

## v0.6.0 实测（store 压缩 / 字节上限配置 / 交付物下载，2026-12-17）

用例文件 `test/e2e/v06.e2e.test.mjs`，6 条（`[39]`–`[44]`）。`kind=deliverable` 的成功路径靠夹具事件：
main 会话的 v4 日志在 header 帧后追加一个 `deliverables/presented` 事件（**seq 必须从 0 连续**，否则读取端报
`complete frame contains a torn JSONL record`），`files` 依次是普通文件、UTF-8 文件名、目录、缺失路径；
随后 CLI 采纳探针（`dsh headless --session-id`）把后续事件接在它后面。

| # | 覆盖点 | 关键断言 |
|---|---|---|
| 39 | `compression=store` | v5 单目录 ZIP 200、`unzip -t` 通过、`unzip -lv` 全部 `Stored`（无 `Defl`）；默认（deflate）ZIP 含 `Defl`；多选 ZIP 也 store；条目顺序与统计头与 deflate 一致；HEAD 200 无 body 且头与 GET 相同；`kind=file` 带 `compression=store` 字节不变 |
| 40 | 非法 compression | `gzip` 对 `kind=zip`/`list`/`file`/`deliverable` 均 400 `invalid-params`（任何 kind 都校验值） |
| 41 | deliverable presented 成功 | `kind=deliverable&seq=0&index=0&source=presented` → 200、字节与源文件一致、`content-disposition` 为 `report.txt`、`accept-ranges: bytes`、无 ZIP 统计头；UTF-8 名 `中文 交付物.txt` 的 `filename*` 解码正确、ASCII fallback 为 `__ ___.txt`；`Range: bytes=0-5` → 206 + `content-range`；HEAD 同头无 body；多余 `path` 被忽略（仍按坐标取文件） |
| 42 | deliverable 坐标/目标校验 | 目录 → 409 `not-regular-file` 且 `kind: directory`；缺失文件/越界 index/未知 seq → 404 `not-found`；未知会话 → 404 `session-not-found`；缺 source、非法 source、缺 seq/index、非数字 seq、负 index、小数 index → 400 `invalid-params` |
| 43 | deliverable changed 错误路径 | 无 `workspace/changes` 摘要 → 404 `not-found`（HEAD 同 404 无 body）；非数字 seq → 400 |
| 44 | `maxFileBytes`/`maxTotalBytes` 配置 | 基线 `limit` 536870912 / 2147483648；patch 写 `maxFileBytes: 100` + `maxTotalBytes: 500` → HMR 后 413 `limit` 100 / 500（PID 不变）；小目录仍 200；超大文件带 `Range: bytes=0-1` 仍 413（按完整大小判）；只改一个时另一个保持默认（独立）；非法值 `0`/`"abc"`/`null` 各自回退默认；恢复 `[]` 后回到 512MiB/2GiB、日志零激活失败 |

**发现/备注**：
1. 无功能缺陷。`kind=deliverable` 的 **changed 成功路径**未做 e2e：`workspaceChanges.summary` 由宿主在会话运行中根据 `workspace/changes` 事件与真实文件改动实时计算，夹具里没有对应摘要，因此 e2e 只覆盖 changed 的 404/400/HEAD；成功路径由宿主单测（按官方 `summary` 形状构造）覆盖。
2. **v4 事件 seq 连续性**：往夹具日志追加事件行时 seq 必须从 0 开始连续（本夹具在 header 后直接放 seq 0 的 presented 事件，再让 CLI 探针追加后续事件）；seq 不连续会被读成 torn record——这是排查 QA 草稿 `torn JSONL record` 的根因。
3. 新增 `deliverables/` 夹具（1 目录 + 2 文件）后，整工作区默认排除锚点从 35 条目/99 B 变为 **38 条目/127 B**（v04 `[21]` 已更新）；无 exclude 为 52 条目/226 B。
4. 全量本轮墙钟约 8 分钟（NFS 慢：`[5b]` 20001 条目扫描在 load ~45 时占数分钟）。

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

## e2e 用例清单（58 条：下载 23 + v0.4.0 13 + v0.5.0 11 + v0.6.0 6 + v0.8.0 1 + v0.9.0 1 + 重启持久化 3；另 3 条 filesTree marker）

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
| 15–27 | **v0.4.0 多选 / exclude / 预检头** | 见 v0.4.0 一节表格（13 条） |
| 28–38 | **v0.5.0 Range / kind=list / maxEntries** | 见 v0.5.0 一节表格（11 条） |
| 39–44 | **v0.6.0 store 压缩 / 字节上限配置 / deliverable** | 见 v0.6.0 一节表格（6 条） |
| 45 | **v0.8.0 changed 成功路径（QA 替身）** | 见 v0.8.0 一节 |
| 46 | **v0.9.0 客户端设置经 boot marker 下发** | 见 v0.9.0 一节 |

## 就绪与稳定性（本轮修的两处）

1. **启动就绪是探测出来的**：`qa-boot.sh start` 不再"日志出现 URL 行即就绪"，而是循环
   `GET <launch url>` 直到真正返回 303（最多 60s、每 0.25s 一次），日志行只用于取 token URL。
   此前日志行先于监听/处理器就绪，紧接着的 token 交换偶发 `curl: (56) Recv failure`。
2. **token 交换有连接级重试**：`exchangeLaunchToken` 对 curl exit 7/35/56（拒绝连接/握手/连接被重置）
   重试最多 5 次、间隔 0.5s；任何 HTTP 响应（哪怕是错误状态）不重试，避免把真实错误藏掉。
3. 连续两轮完整 e2e：**118s / 112s，均 26/26 全绿**（含 MAX_ENTRIES 与重启）。

## fixture 做法（不依赖浏览器或真实会话）

1. **工作区**（`$QA_DIR/`）：`workspace/`（会话 `main`：中文名、嵌套、空目录、3 个符号链接；v0.4.0 起 `tree/` 加
   `node_modules`×2、`.git`×2、`__pycache__`、`subnode_modules/keep.txt`、名为 `node_modules` 的符号链接；`v4/` 多选树）、
   `workspace-limits/`（会话 `limits`：600 MiB 稀疏、3×1 GiB 稀疏目录、20001 条目目录、`unreadable/` 含 mode 000 文件）、
   `outside/`（围栏用例）；v0.5.0 起 `workspace/v5/` 是 Range/list 夹具（code-point 命名、空文件、指向文件/目录的符号链接、
   断链、mtime 钉在 1700000000000 的 `known.txt`、`dir-a/`+`dir-b/`）。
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
| 20001 条目目录 → 413 | 热缓存 5–35 s（安静时）到 128 s+（主机高负载时，NFS 元数据延迟）；结果为 413 且实例不崩 |

## 遗留风险

1. **无浏览器**：UI 点击流由 `test/client/` 契约测试 + `boot-smoke` 真实运行时组合覆盖；交互仍需在真实 GUI 手工验收。
2. **combo bundle 匿名可 200**：与 DSH 内置插件一致（静态资源），`/api/*` 仍严格 cookie 门禁。
3. **MAX_ENTRIES 用例默认跳过**：需 `QA_E2E_MANY=1` 才执行（夹具建一次数分钟）。
4. **QA 数据根在工作区外**：`/tmp/dsh-wd-qa`，避免夹具污染真实工作区下载；不要把它改回仓库内。
5. **插件 logger.warn 不落到 dsh.log**（见 v0.5.0 一节）：非法配置的回退行为已 e2e 验证，warn 调用由宿主单测覆盖；若要在日志中看到告警需宿主侧改导出通道。
6. **NFS `/tmp` 上的 20001 条目扫描**：安静时 5s、主机高负载时 128s+；`[5b]` 超时已放宽到 480s。
