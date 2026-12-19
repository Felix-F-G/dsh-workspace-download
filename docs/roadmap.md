# 路线（Roadmap）

> 当前版本 **v0.9.0**：核心能力 + 体验一致性收尾完成（v0.2.0 → v0.9.0 均已验收）。
> takeover 默认仍为 `safe`（灰度开启在真实 profile）；开关通过 boot marker 真正到达客户端。
> 状态标记：✅ 已完成 · ⏳ 进行中/待灰度观察 · ⬜ 未开始。
> 每项都标了为什么值得做、代价、风险等级。

## 一、先把已有能力补稳

### 1. ✅ `takeover` 走完准入并灰度开放
- 门禁已接入（`qa-e2e.sh` preflight + boot-smoke 两顺序两模式）；P2-H2 已修；**灰度已开启并在真实 GUI 验收通过**（树内行级下载 + 选中目录下载）。
- 遗留：**观察期**（内存/连接数、隐藏 tab 行为、后台会话保活），观察后决定是否把 takeover 写进默认配置。
- 关键教训：`filesTree` 开关曾因「boot 图不带 config」完全无效，已通过 `webserver/index-inject` 注入 `__DSH_WORKSPACE_DOWNLOAD__` 修复（`ab3f697`）。

### 2. ✅ 接管树的状态缺陷修复
- `P2-2` 死缓存 → `keepMounted` + 删 `TREE_CACHE`；`P2-3` 关自动刷新真断流；`P2-4` 畸形条目过滤 + `RenderBoundary`（带「重试」）；`P2-5` 软链 409 文案；`P2-11/12` 已修。
- 证据：`reviews/REVIEW.md` §11，`test/client` 72 条、`boot-smoke` 4/4。

### 3. ✅ 断点续传（Range 请求） · P2（v0.5.0 完成）
- 单文件 `Range` → 206 + `Content-Range`；416 `range-not-satisfiable`；`accept-ranges: bytes`；ZIP 忽略 Range；HEAD 同头零读取。
- 浏览器 `<a download>` 由浏览器自己发 Range 续传。

### 4. ✅ 超大目录预扫描体验（v0.4.0 完成）
- HEAD/GET 返回 `x-workspace-download-entries` / `total-bytes` / `excluded` / `skipped-symlinks`；客户端超 5000 条目或 1 GiB 先弹确认再下载。
- `MAX_ENTRIES` 可配置：v0.5.0 完成（`config.maxEntries`）；字节上限 v0.6.0 完成（`config.maxFileBytes`/`config.maxTotalBytes`）；预检阈值 v0.9.0 完成（`config.precheckEntries`/`config.precheckBytes`）。

## 二、提升日常使用价值

### 5. ✅ 下载页与树增强 · P2（v0.4.0 多选/过滤；v0.5.0 大小/mtime/排序）
- ✅ **多选 + 批量下载**（树与下载页；`selection.zip`；单文件勾选下载自身）
- ✅ **当前目录内过滤/搜索**（大小写不敏感、纯客户端）
- ✅ **排序切换**（名称/大小/修改时间，升降序，目录优先）
- ✅ **显示大小与修改时间**（下载页；`kind=list` 提供 mtime）

### 6. 🟡 归档选项 · P2（v0.4.0 完成排除规则）
- ✅ 打包排除规则（默认 `node_modules`/`.git`/`__pycache__`，可开关/自定义）
- ❌ 只打包、不下载 —— 2026-12-17 确认不做
- ✅ 未压缩（store 模式）—— v0.6.0 完成（`compression=store` + 下载页开关）
- **风险**：低。

### 7. ✅ 「最近下载」 · P3（v0.6.0 完成）
- 下载页记录最近 10 次下载（成功/失败），可重试、可清空；localStorage 持久化。

### 8. ✅ 与「交付物」联动 · P3（v0.6.0 完成）
- 在 DSH 的 deliverables 卡片（presented files）、改变文件审查列表里加「下载」动作（`deliverables.file.actions`、`deliverables.review.file.actions` 席位，只渲染不声明）；宿主 `kind=deliverable` 按坐标解析文件。

## 三、长期

### 9. ✅ 发布 npm 与官方市场（2026-12-19 完成，1.0.1）
- ✅ `package.json` 可发布态（去 `private`、`engines.dsh`、GitHub `repository`、`publishConfig`）；发布/验产物脚本；`docs/publish.md`；版本 1.0.0 → 1.0.1。
- ✅ GitHub 仓库 `Felix-F-G/dsh-workspace-download`（public）——完整历史 + 快照提交；topics/description 已设；CI 全绿。
- ✅ npm `dsh-workspace-transfer@1.0.0` 发布，1.0.1 修复 bundle 注册 id（`load id === package.json name`）；产物已验（`latest=1.0.1` + tarball）；干净 profile 试装成功。
- 🟡 awesome-dsh-plugin PR [#24506](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24506) 已开（1 文件、mergeable）；等维护者 approve/CI——不阻塞使用（可选收录）。

### 10. ✅ 兼容性矩阵与 CI（v1.0.0 完成）
- ✅ 兼容性矩阵：`scripts/compat-matrix.sh` 覆盖 0.2.1-rc.3 / 0.3.0-rc.2 / 0.3.0-rc.3 / 0.3.0-rc.4，`boot-smoke --matrix`（矩阵运行时优先 shell、其次 slots，兼容 0.2.x 内联与 0.3+ 拆包）。
- ✅ CI：`.github/workflows/ci.yml`（GitHub Actions：host/client 单测 + 4 版本兼容矩阵 + 发布清单自检；e2e 不进 CI）。

### 11. ⬜ 桌面端 / 其他 profile（暂不做）
- 当前只声明 `dsh.client.platform = web`；Desktop 需要单独验证。**风险**：中（本 Pod 无法验证）。

## 四、明确不做

- **不声明官方槽位**（事故教训，见 `docs/lessons.md`）。
- **不做写操作**（上传/删除/移动）。
- **不内置分享链接**。

## v0.7.0 已确认范围（2026-12-17，锋哥同意）

1. ✅ 列表缓存 `peekListing` 加 TTL（30s）/ 容量上限（100），刷新失败保留旧列表 + 「刷新失败，显示的是上次结果」（不闪空）。
2. ✅ `kind=deliverable` 的 **changed 成功路径** e2e：隔离实例里通过 **QA-only `workspaceChanges` 替身**（`scripts/qa-workspace-changes-stub/`；测试在隔离 profile patch 里禁用真实 `workspace-changes` 行并 insert 替身，提供固定摘要）覆盖 200/UTF-8/409/404/Range/HEAD，然后恢复 `[]`；真实 `workspaceChanges` 的内存态无法用静态夹具产生，其 `{cwd, files[].path}` 形状由 host 单测覆盖。
3. ✅ `DeliverableAction` 接 `pending`（owner 语义；`pending` 时按钮忙碌/禁用）；`available` 不用于禁用（下载不依赖桌面，刻意保留）。
4. ✅ `recent` 按会话隔离（只显示当前会话的记录；清空只清当前会话；每会话最多 10 条）。
5. ✅/🟡 **独立复评**：v0.8.0 由 fresh-context 子代理完成，见 `reviews/INDEPENDENT-REVIEW-v080.md`（reviewer 队友多次失败，改由独立子代理评审）。
6. ✅ **最近下载 UI 优化**（grilling 选型 A；Q1–Q5 全按推荐；v0.8.0 补：菜单打开期间相对时间每 30s 刷新、stale 提示加重试按钮）：
   - 形态：头部时钟图标 + 官方 `Menu` 浮层（portal、dense、align end）；行=图标+名称+`relativeTime` 相对时间+失败标记；整行点击=重试；footer「清空记录」=全部清除（当前会话）并关闭；空状态；会话隔离。
   - 详见 `SPEC.md` §4.5、`docs/ui-spec.md` §5。

## v0.9.0 已确认范围（2026-12-17，锋哥同意 A 1/2/3/4 全做）

1. ✅ **预检阈值可配置**：`config.precheckEntries`（默认 5000）/ `config.precheckBytes`（默认 1 GiB）；经 boot marker 下发（同 `filesTree` 机制）、非法回退默认；`needsPrecheckConfirmation` 用生效阈值。
2. ✅ **选项面板独立 + 默认压缩可配**：把「不压缩（store）」移出「排除规则」面板，下载页与接管树各有「下载选项」面板（滑杆图标）；`config.compression`（`deflate`/`store`，默认 `deflate`）设默认，用户本地偏好仍优先。
3. ✅ **树内排序/修改时间 + 树头部最近下载**：接管树与下载页共用排序控件（名称/大小/修改时间、升降序、目录优先）；树行显示大小 + 修改时间；树头部渲染同一 `RecentDownloads` 菜单（当前会话、整行重试、footer 清空、重试确认弹窗与错误条在树根渲染）。
4. ✅ **文档双语同步**：`README.zh.md` 补齐 0.6–0.9 功能；`README.md` 已知限制更新；`docs/acceptance.md` 补 0.6–0.9 验收项；`docs/roadmap.md` 头部版本号更新；`docs/ui-spec.md` §5/§6 更新；`docs/configuration.md` 新字段。

## 版本进度

- v0.9.0：预检阈值/默认压缩可配置（boot marker 下发）、选项面板独立、树内排序/修改时间/最近下载入口、文档双语同步。
- v0.2.0：下载路由 + 三入口；v0.3.0：takeover 灰度 + boot marker + 树状态修复；v0.4.0：多选/过滤/排除/预检 + 兼容矩阵；v0.5.0：Range/大小与修改时间/排序/`maxEntries`；v0.6.0：`maxFileBytes`/`maxTotalBytes` 配置、store 压缩、交付物下载、最近下载、列表性能优化；v0.7.0：最近下载菜单重做（官方 Menu + 相对时间 + 整行重试 + 清空 footer + 会话隔离）、缓存 TTL/容量/刷新失败降级、`pending`、交付物按钮空路径修复；v0.8.0：收尾（changed 成功路径 e2e via QA 替身、告警可见、相对时间 ticker、stale 重试按钮、独立复评 + 2 P1/3 P2 修复、ZIP32 夹取）。
- 验收记录：v0.3.0 takeover 灰度、v0.4.0、v0.5.0、v0.6.0、v0.7.0、v0.8.0 均由锋哥在真实 GUI 验收通过（2026-12-17）；v0.9.0 验收通过（2026-12-18）。
- 下一步候选（未承诺）：ZIP64（>4 GiB 目录，去掉 4 GiB 夹取）、发布类（npm/市场；GitHub 镜像受 Pod 代理限制）、真实 live `workspaceChanges` 摘要 e2e（需 mock 模型）、下载进度/取消（不推荐）。
