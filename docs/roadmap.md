# 路线（Roadmap）

> 当前版本 **v0.3.0**：takeover 已灰度验收通过（锋哥真实 GUI），默认仍为 `safe`；
> 开关通过 boot marker 真正到达客户端；树状态缺陷与 error boundary 已修。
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

### 3. ⬜ 断点续传（Range 请求） · P2
- **为什么**：大文件下载中断后只能重来；本插件已经流式，加 Range 成本不高。
- **做什么**：路由支持 `Range: bytes=` → `206 Partial Content` + `Content-Range`；`Accept-Ranges: bytes`；上限、围栏、鉴权都复用。
- **代价**：宿主半 ~150 行 + 测试。**风险**：低（纯新增行为）。

### 4. ✅ 超大目录预扫描体验（v0.4.0 完成）
- HEAD/GET 返回 `x-workspace-download-entries` / `total-bytes` / `excluded` / `skipped-symlinks`；客户端超 5000 条目或 1 GiB 先弹确认再下载。
- 仍待：`MAX_ENTRIES` 可配置（未做）。

## 二、提升日常使用价值

### 5. 🟡 下载页与树增强 · P2（v0.4.0 完成多选 + 过滤）
- ✅ **多选 + 批量下载**（树与下载页；`selection.zip`；单文件勾选下载自身）
- ✅ **当前目录内过滤/搜索**（大小写不敏感、纯客户端）
- ⬜ **排序切换**（名称/大小/修改时间）
- ⬜ **显示大小与修改时间**（size 已显示，mtime 待做）
- **风险**：低（纯 UI + 少量宿主参数）。

### 6. 🟡 归档选项 · P2（v0.4.0 完成排除规则）
- ✅ 打包排除规则（默认 `node_modules`/`.git`/`__pycache__`，可开关/自定义）
- ⬜ 只打包、不下载（宿主侧生成并给路径）
- ⬜ 未压缩（store 模式）
- **风险**：低。

### 7. ⬜ 会话/工作区之外的「最近下载」 · P3
- 记录最近下载条目、失败原因、一键重试；注意多会话隔离。

### 8. ⬜ 与「交付物」联动 · P3
- 在 DSH 的 deliverables 卡片、改变文件审查列表里加「下载」动作（官方已有 `deliverables.file.actions`、`deliverables.review.file.actions` 席位）。
- **风险**：低（只注册条目，不声明槽位）。

## 三、长期

### 9. ⬜ 发布 npm 与官方市场
- 去掉 `private`，补 `engines.dsh`、`peerDependencies` 版本线，发布 `dsh-workspace-download`；提交到 awesome-dsh-plugin 目录。
- **风险**：低，但需要维护兼容性矩阵。

### 10. ⬜ 兼容性矩阵与 CI
- 目前只在 DSH `0.2.1-rc.3`（Web profile）验证过。把 `boot-smoke.mjs` 改成可指定 shell 目录的矩阵测试，至少覆盖「当前镜像 + 最新 rc」；CI 平台待确认。

### 11. ⬜ 桌面端 / 其他 profile
- 当前只声明 `dsh.client.platform = web`；Desktop 需要单独验证。**风险**：中（本 Pod 无法验证）。

## 四、明确不做

- **不声明官方槽位**（事故教训，见 `docs/lessons.md`）。
- **不做写操作**（上传/删除/移动）。
- **不内置分享链接**。

## 下一个迭代建议（v0.4.0「下载体验增强」）

见 `docs/roadmap.md` 末尾「迭代建议」一节（与本次回复一致）。
