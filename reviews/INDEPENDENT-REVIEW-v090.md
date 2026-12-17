# 独立评审 — dsh-workspace-download v0.9.0

> 评审对象：HEAD `8d3b80a`（功能 `8bce7fa` + 文档 `8d3b80a`）
> 评审方式：只读静态核对 + 独立运行门禁 + 针对客户端设置的独立复现脚本 + 读取隔离实例当前 boot marker；未运行完整 e2e（见「未覆盖项」）。
> 本文件是本次评审唯一写入的文件；未改代码、测试、文档。

## 结论

**0 P0 / 0 P1**。发现 **1 个 P2**（客户端 `apply` 重入时会把用户已切换的压缩偏好覆盖回配置默认）+ 若干 **P3**（测试覆盖、文档/报告与实现不一致、陈旧注释）。

合并建议：**可以合入**。P2 只在「同一模块实例的 `apply` 被再次调用」时触发（正常页面加载/HMR 重新求值 bundle 时不会触发），建议在 v0.9.0 或紧随的修复里改掉并补一条回归测试。

---

## 一、按评审点逐项结论与证据

### 1. 配置与 boot marker（SPEC §2.17）

**结论：通过。**

- `configuredPrecheck`：`lib/index.js:167-184`。`isPositiveInteger` 要求 `Number.isSafeInteger && >= 1`（`:152-154`），与 SPEC §2.17 的 `1..2^53-1` 一致；缺省不 warn，非法值 warn 并回退 `5000` / `1073741824`。`configuredCompression`：`lib/index.js:192-203`，只接受 `deflate|store`，非法 warn + `deflate`。
- warn 镜像：`lib/index.js:312-329`，`logger.warn` 与 `console.warn('[workspace-download] …')` 各自 try/catch，console 抛错不影响启动。
- boot marker 新形状：`lib/index.js:246-255`，`{ filesTree, precheckEntries, precheckBytes, compression }`，字段顺序与 e2e `markerRaw` 一致。
- `apply` 的 try/catch：`lib/index.js:224-259` 外层 marker guard + `:240-245` 内层配置 guard；配置函数抛错仍保留默认 marker。`filesTree` 逻辑（`:228-235`）未改。
- `filesTree` 行为不变：`filesTreeMode` / `isAcceptedFilesTreeValue` 未改；host 单测与 boot-smoke 全绿（见门禁）。
- `markerRaw` 与 e2e 断言：`test/e2e/lib/harness.mjs:208-218` 用完整默认对象生成精确 JSON，e2e 用 `assert.equal(marker.raw, markerRaw(...))` 做全字符串比较，**不是只比部分字段**；[12]/[13]/[14]（`test/e2e/files-tree-marker.e2e.test.mjs:94,122,154,160`）、v05 [37]（`test/e2e/v05.e2e.test.mjs:614,622`）、v09 [46]（`test/e2e/v09.e2e.test.mjs:88,92-93,100,108`）全部已更新。
- 实测当前隔离实例的 marker：`{"filesTree":"takeover","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}`，与 `markerRaw('takeover')` 输出逐字节一致（`node --input-type=module` 核对）。
- 备注（P3）：`lib/index.js:11-17` 顶部注释仍写「delivers the one boot-time switch (`filesTree`)」；`lib/index.js:216-217` `apply` JSDoc 的 config 字段清单仍只有 `filesTree`/`maxEntries`/`maxFileBytes`/`maxTotalBytes`；`lib/index.js:67` 的 `COMPRESSION_MODES` 注释误引 SPEC §2.15（应为 §2.17）。

### 2. 客户端设置

**结论：除 P2-1 外通过。**

- `clientSettingsFrom`（`client/client.js:1155-1172`）：marker 优先，marker 不存在时才用 `config`；非法 `precheck*` 用 `normalizePositiveInteger` 回退默认（`:1146-1148`），`compression` 非 `store` 一律 `deflate`。独立探针结果：
  - marker `{compression:'deflate'}` + config `{compression:'store'}` → `deflate`（marker 优先）；
  - 无 marker + config `{compression:'store'}` → `store`（config 回退）；
  - marker `{}`（无 compression）+ config `store` → `deflate`（marker 存在即不再回退 config；SPEC 只承诺「config 作为单测回退」，可接受）。
- `needsPrecheckConfirmation`（`client/client.js:1201-1207`）：使用 `clientSettings.precheckEntries/precheckBytes`，比较为严格 `>`；边界相等不弹。v070 测试 `:331-336` 覆盖 10/100 的相等与超出。
- `compressionPreference` 优先级：`storedCompressionPreference`（`client/client.js:1289`）在模块求值时读取 localStorage；`apply`（`:4911-4914`）只在「无合法本地偏好」时把 `compressionPreference` 设为配置默认。本地偏好优先、切换后写 localStorage（`setCompressionPreference`，`:1314-1322`）与 SPEC §4.7 一致。
- `apply` 多次调用：**P2-1**（见问题清单）。独立复现（同一 `loadBundle` 模块）：
  - 首次 `apply`，marker `store` → 快照 `store`；
  - `setCompressionPreference('deflate')`（用户切换，localStorage 写入 `deflate`）；
  - 再次 `apply` → 快照回到 `store`（被 marker 默认覆盖），尽管 localStorage 仍是 `deflate`。
- `apply` 无 marker：`clientSettingsFrom(undefined)` 回退默认；无 marker + config `store` 时 `apply` 得 `store`（独立探针）。v070 测试只覆盖了 marker 路径，**config 回退路径没有单测**（P3）。
- `__test` 暴露：`clientSettingsSnapshot` / `clientSettingsFrom` / `OptionsPanel`（`client/client.js:5041-5050`）属于测试缝；`clientSettingsSnapshot` 当前无测试引用（P3 小项）。

### 3. 选项面板独立

**结论：通过。**

- 拆分：`ExcludePanel`（`client/client.js:1910-1992`）已不含 `compression` / `onToggleCompression` / `data-compression`；`OptionsPanel`（`:2007-2037`）独占压缩开关。
- 下载页接线：`optionsOpen` 状态（`:4296`）、header 的 `options-toggle`（`:2794-2800`）、`optionsPanel`（`:2822-2828`）、`DownloadPane` 传 `optionsOpen/onToggleOptionsOpen`（`:4466-4467`）与 `compression/onToggleCompression`（`:4477-4478`）。
- 树接线：`optionsOpen`（`:3881`）、header 的 `options-toggle`（`:3685-3691`）、`optionsPanel`（`:3740-3746`）、`FilesTreeBody` 传 `optionsOpen/onToggleOptionsOpen`（`:3981-3982`）与 `compression/onToggleCompression`（`:3999-4000`）。
- 未定义变量/重复声明：`FilesTreeView` 内的 `compression`（`:3598`）、`onToggleCompression`（`:3599`）已声明；`DownloadPaneView` 内（`:2685-2687`）已声明。`node --test test/client` 全绿，未发现运行时 ReferenceError。
- 旧 checkbox 残留：`grep -n "data-compression" client/client.js` 仅 `:2024`（OptionsPanel）一处；`ExcludePanel` 内无压缩开关。独立渲染探针：`FilesTreeView({excludeOpen:true, optionsOpen:false})` → `exclude-panel:1, options-panel:0, data-compression:0`。
- `v040` 更新：`test/client/v040.test.mjs:165-179` 将排除面板的压缩开关断言从 1 改为 0，并新增 `OptionsPanel` 断言（`:172-181`），属于正确更新。
- `v070` P1-1 回归测试：`test/client/v070.test.mjs:203-241` 仍渲染 `FilesTreeView({excludeOpen:true, optionsOpen:true})` 并断言 `options-panel:1`、`data-compression:1`、`exclude` 列表 2 项、不出现 failed 行；若重新引入 v0.8.0 的 `ReferenceError: compression is not defined`，该测试仍会抛错，**精确回归仍有效**。但测试现在同时传入 `exclude` 与 `compression`，且从不渲染 `FilesTreeBody`，因此没有覆盖「`FilesTreeBody` 忘了向 `FilesTreeView` 传 `compression`/`onToggleCompression`」这一 P1-1 根因路径；测试标题仍写「exclude panel renders the compression toggle」，已名不副实（P3）。
- 树头部 `options-toggle` 无专门断言（v090 只断言了下载页的 `options-toggle`；v070 断言了树 `options-panel`），P3 覆盖缺口。

### 4. 树内排序 / 修改时间 / 最近下载

**结论：通过。**

- `treeRows` 用 `sortEntries(level.entries, props.sortKey, props.sortDir)`（`client/client.js:3532`），旧 `orderEntries` 仅剩导出/旧测试引用；默认 name/asc 与旧排序等价。
- `TreeRow` mtime：`client/client.js:3419-3421`，`formatMtime(entry.mtimeMs)` 有值才渲染 `data-files-mtime="true"`，目录/文件/other 均走 `nameContent`。
- `FilesTreeView` 接线：`sortKey/sortDir/onSortChange`（`:3619-3622`）、`recent*`（`:3623-3631`）、`retry*`（`:3632-3635`）、`treeTools` 过滤 + 排序（`:3758-3766`）、`treeRows` 传 `sortKey/sortDir`（`:3797-3805`）。
- `FilesTreeBody`：`sortKey/sortDir` 状态（`:3878-3879`）、`optionsOpen`（`:3881`）、`useRecentMenu`（`:3898`）及向 `FilesTreeView` 的全部接线（`:3935-4002`）。hooks 均在组件顶层无条件调用；真实 React 下顺序稳定。测试用 fake React 的 hooks 是 inert（`test/client/harness.mjs:32-58`），**不校验 hooks 规则**，但本次静态核对未发现条件调用。
- `useRecentMenu`（`client/client.js:4231-4267`）从原 `DownloadPane` 抽出：订阅/会话隔离、ticker（30s，仅菜单打开时）、清空当前会话、重试 override（paths/kind/deliverable/compression/exclude）、确认弹窗与错误条由页面/树根部渲染，行为与旧实现一致；`DownloadPane` 与 `FilesTreeBody` 共用（`:4308`、`:3898`）。
- 树头部 `Menu`：`RecentDownloads` 放入 `header` children（`:3691-3699`），`ConfirmDownload` 在树根（`:3815`），`retryErrorNote` 在树根（`:3768-3786`）。
- `children: {` 仍为 0：`grep -n "children: {" client/client.js` 无输出；没有新增槽位声明。新注册面只有 locale 键（`options.title`/`options.toggleAria`，`client/client.js:127-128,240-241`）和 primitives 图标 `IconSlidersTwoOutlineRegular`；boot-smoke 2 顺序 × 2 模式 `ALL ACTIVATED`。
- 说明：下载页的 `RecentDownloads` 仍渲染为 `pane` 的直接子节点，而树把 `RecentDownloads` 放进了 `header`（独立遍历探针：page Menu 路径 `["pane"]`，tree Menu 路径 `["div","div"]`）。这是 v0.7.0 已有的页面布局问题，v0.9.0 未改；SPEC §4.5 写「下载页头部时钟图标」，建议 lead 决定是否另开修复（P3，非本次引入）。

### 5. e2e

**结论：通过（[46] 为 marker 级真实 e2e；未在本评审环境执行）。**

- [46]（`test/e2e/v09.e2e.test.mjs:85-128`）：先断言默认 marker = `markerRaw('safe')`；写 `precheckEntries:100/precheckBytes:2048/compression:store` 后等 marker 变配置值并断言 PID 不变；再写非法值，等 marker 回默认，`assertCleanBootLog` 后断言三条 `[workspace-download] …` 告警进入宿主日志；最后恢复 `[]` 并断言 marker 回默认、PID 不变。断言真实，不是只查部分字段。
- `markerRaw` 不会让旧断言变松：旧断言由 `'{"filesTree":"safe"}'` 改为 `markerRaw('safe')`，后者是**完整 JSON 字符串**（含新三字段），比旧断言更严格；[12]/[13]/[14]、v05 [37] 均已更新。
- `qa-e2e.sh` phase 编号/totals：`scripts/qa-e2e.sh:229-245` 新增 6d v09，后续改为 6e 持久化 / 6f marker / 6g takeover；`:326` E2E_SECTION 截止到 6f，v09 计入 safe 主 totals；`:332-338` MARKER/TAKEOVER 分段正确；`:359` totals 文案已加 v0.9.0。v09 未加入 6g takeover 重跑是**正确的**（v09 会改写并恢复 profile patch，不能与 takeover 的 patch 并存）。
- 独立核对：当前隔离实例处于 `filesTree: takeover`，未运行 [46]（其第一步要求默认 `[]`，改写共享 patch 会干扰其他运行）；仅读取 live marker 确认新形状存在。见「未覆盖项」。
- P3：`scripts/qa-e2e.sh:399,403-407,424` 的报告生成文本仍写旧的 `{"filesTree":"safe"}`/`{"filesTree":"takeover"}`；`docs/e2e-report.md`/`latest.md` 是旧归档。`scripts/qa-e2e.sh` 的 Case coverage 表止于 38，缺 [39]-[46]。`test/e2e/lib/harness.mjs:202,259` 与 `test/e2e/files-tree-marker.e2e.test.mjs:6` 的注释/错误信息仍只写 `{filesTree}`。

### 6. 文档

**结论：核心语义一致；存在若干版本/结构陈旧项（P3）。**

- 一致项：`SPEC.md:227-239`（新字段/默认/非法回退/marker 形状/`compression` 只是客户端默认/`precheck*` 不影响宿主上限）；`docs/configuration.md:30-46`（字段、默认、非法 warn、本地偏好优先、客户端默认）；`README.md:24-30,103` 与 `README.zh.md:23-30,103`（ZIP32 4 GiB 夹取、阈值配置、树内排序/mtime/recent、选项面板）；`CHANGELOG.md` v0.9.0 条目；`docs/ui-spec.md:112-122`（选项面板/树内排序/mtime/recent）；`docs/acceptance.md:88-93`（v0.9.0 手点项）。
- 不一致项：
  - `docs/roadmap.md:3` 写 v0.9.0「均已在真实 GUI 验收」，与 `PLAN.md` 的「v0.9.0 已交付，待验收」及 `docs/acceptance.md` v0.9.0 未勾选项矛盾；`:89` 的「下一步候选：`MAX_TOTAL_BYTES`/`MAX_FILE_BYTES` 可配置、未压缩模式、交付物联动、最近下载」均已实现，属陈旧。
  - `docs/acceptance.md:69` v0.6.0 仍写「排除面板里点不压缩」，与 v0.9.0 选项面板拆分矛盾；`:85` v0.8.0 的示例用 `precheckEntries: 0`，该字段是 v0.9.0 新增，应改 `maxEntries: 0` 或移到 v0.9.0。
  - `docs/ui-spec.md` 章节号重复：已有 `## 6. 可访问性`（`:88`）、`## 7. 文案`（`:95`），新增 `## 6. 下载选项面板`（`:112`）、`## 7. 树内排序…`（`:119`）；§5.1/§5.2（`:71-86`）仍写旧头部/行/排序，未反映 options/recent/sort/mtime。
  - `docs/configuration.md:88,94` 仍写 marker 只有 `{"filesTree":"…"}`；`:17-28` 的 `maxFileBytes`/`maxTotalBytes` 未提 ZIP32 夹取（README/SPEC 已提）。
  - `SPEC.md` 中 §4.7 排在 §4.6 之前（`:314` vs `:324`），编号顺序错乱。
  - `docs/acceptance.md:69` 与 `docs/roadmap.md:3,89` 属版本状态/文案问题，不影响实现正确性。

### 7. 安全 / 回归

**结论：通过。**

- `git diff 19a0f37..HEAD -- lib/download-route.js lib/zip.js lib/services.js` 为空；路由/路径围栏/鉴权/错误体未改。
- 旧行为：`kind=deliverable`、`compression=store`、`maxEntries`、ZIP32 夹取未触及；`useDownloadAction` 对 deliverable 仍不传 `compression`（`client/client.js:1790-1791` 附近），`requestDownload` 仍按 `source.compression` 显式优先（`:1626-1631`）。
- 新客户端默认只影响无本地偏好时发送的 `compression` 值（配置 `store` 时 ZIP 走 store），不会改变宿主默认/上限；`compression` 校验仍在 host。
- 没有新增 slot 声明；`children: {` 0；boot-smoke 真实运行时 2 顺序 × 2 模式通过。
- 兼容性风险（未验证，非本次实测）：`IconSlidersTwoOutlineRegular` 是 v0.9.0 新用到的 primitives 图标；`compat-matrix` 只验证 0.3.0-rc.2/rc.3 的**激活**，boot-smoke 的 primitives 是 Proxy，不能证明旧宿主上存在该图标。若旧宿主缺该导出，渲染选项按钮时会被 RenderBoundary 捕获为错误块（不是页面无法启动）。建议在真实旧版本上跑一次渲染/或确认图标可用。

---

## 二、问题清单

### P0

无。

### P1

无。

### P2

#### P2-1 客户端 `apply` 重入会用配置默认覆盖用户已切换的压缩偏好

- **位置**：`client/client.js:1289`（`storedCompressionPreference` 在模块求值时只读一次）、`:4911-4914`（`apply` 只在「模块求值时的本地偏好非法/不存在」时应用配置默认）。
- **复现**（独立脚本，同一 `loadBundle` 模块；marker `{filesTree:'safe', compression:'store'}`，无初始本地偏好）：
  ```text
  1 after apply marker(100/2048/store): ... compressionSnapshot() = store
  2 after user toggle to deflate: ... compressionSnapshot() = deflate, stored = deflate
  3 after second apply same marker: ... compressionSnapshot() = store   ← 用户偏好被覆盖
  ```
- **影响**：正常页面加载/刷新时模块会重新求值，`storedCompressionPreference` 会重新读取 localStorage，通常不触发；但在同一模块实例的 `apply` 被再次调用时（例如 Cordis fiber 因 `inject: ['slots']` 服务替换/重激活而重跑），用户刚在选项面板切到 `deflate` 的偏好会被配置默认 `store` 覆盖，直到下一次手动切换。属于状态一致性问题，不造成页面不可用。
- **建议**：`apply` 里判断「当前是否无本地偏好」时直接读 `readStoredString(COMPRESSION_STORAGE_KEY)`，或维护 `userToggledCompression` 标志；只有用户从未切换过时才应用配置默认。补一条「apply → toggle → apply 后仍保持用户偏好」的客户端测试。

### P3

1. **文档/报告与 v0.9.0 不一致**
   - `docs/roadmap.md:3`（v0.9.0 已验收 vs `PLAN.md` 待验收/`docs/acceptance.md` 未勾选）；`:89` 下一步候选已过时。
   - `docs/acceptance.md:69`（v0.6.0 仍写排除面板里的压缩开关）；`:85`（v0.8.0 示例用 v0.9 字段 `precheckEntries`）。
   - `docs/ui-spec.md` 章节号 6/7 重复；`:71-86` §5.1/§5.2 仍写旧头部/排序。
   - `docs/configuration.md:88,94` marker 形状陈旧；`:17-28` 未提 ZIP32 夹取（README/SPEC 已提）。
   - `SPEC.md:314` §4.7 排在 §4.6 前。
   - 建议：文档提交里统一修正；roadmap 状态改为「待验收」直到锋哥确认；acceptance 旧版本条目改用当时字段。

2. **e2e 报告生成文本与 case coverage 陈旧**
   - `scripts/qa-e2e.sh:399,403-407,424` 仍输出旧的 `{"filesTree":"safe"}` / `{"filesTree":"takeover"}`；`:424` 的 Case coverage 表止于 38，缺 [39]-[46]。
   - `test/e2e/lib/harness.mjs:202,259` 与 `test/e2e/files-tree-marker.e2e.test.mjs:6` 的注释/错误信息仍写 `{filesTree}`。
   - 建议：用 `markerRaw` 或动态读取生成文本，补 [39]-[46] 行；注释同步新 marker 形状。

3. **客户端测试覆盖缺口**
   - `clientSettingsFrom` 的 **config 回退** 分支没有单测（v070 只测了 `undefined` 与 marker 两种情况，`test/client/v070.test.mjs:316-336`）。
   - v0.9.0 的设置测试放在 `v070.test.mjs`（`:316-357`），不在 `v090.test.mjs`；v090 文件头只写选项面板/树排序/mtime/recent，覆盖归属不清。
   - 树 `FilesTreeBody` 的 `useRecentMenu`/options/retry 接线没有渲染测试；v090 只直接渲染 `FilesTreeView`，v070 的 P1-1 测试也不再渲染 `FilesTreeBody`（且标题仍写「exclude panel renders the compression toggle」）。
   - 树头部 `options-toggle` 无断言；v090 只断言下载页的 `options-toggle`。
   - `v09` [46] 恢复 `[]` 后未像 files-tree-marker [14] 那样断言 patch 文件内容（只断言 marker + 退出处理器兜底）。
   - 建议：补 config 回退、apply 重入、`FilesTreeBody` 渲染（fake React 可渲染，但 hooks 是 inert，需断言 options-toggle/recent-toggle/sort-select 的接线）与树 `options-toggle` 断言。

4. **陈旧注释 / JSDoc**
   - `lib/index.js:11-17`（「the one boot-time switch (`filesTree`)」）、`:216-217`（`apply` JSDoc 未列新字段）、`:67`（`COMPRESSION_MODES` 引 §2.15，应为 §2.17）。
   - `client/client.js:1126`（`DEFAULT_COMPRESSION` 引 §2.15，应为 §2.17）。
   - 建议：随手修正，避免误导后续维护。

5. **测试缝冗余**
   - `client/client.js:1173-1175` 的 `clientSettingsSnapshot` 已导出到 `__test`，但当前测试未引用；如无计划使用可移除或补测试。
   - `orderEntries`（`:693-704`）现在仅由旧测试/导出使用，tree 已改用 `sortEntries`；可保留兼容，建议注释说明。
   - 建议：低优先级清理。

6. **（附带，非 v0.9.0 引入）下载页「最近下载」时钟不在 `header` 内**
   - 独立渲染探针：page 的 `Menu` 路径为 `["pane"]`（`client/client.js:2828-2841` 的 `recentPanel` 在 `header` 之外），tree 的 `Menu` 路径为 `["div","div"]`（在 `header` 内，`:3691`）。SPEC §4.5 写「下载页头部时钟图标」。该布局自 v0.7.0 存在，v0.9.0 未改；建议 lead 决定是否另开修复。

7. **（附带，未验证）旧宿主上的新图标可用性**
   - `compat-matrix` 仅跑激活（`scripts/compat-matrix.sh` / `boot-smoke.mjs`），primitives 是 Proxy（`test/client/boot-smoke.mjs:169`），不能证明 `IconSlidersTwoOutlineRegular` 在 0.3.0-rc.2/rc.3 的真实渲染存在；当前环境 primitives 中存在（`/opt/clawmanager-dsh/.../dsh-client-ui-workspace` 等）。建议真实旧版本 GUI 抽查或在该图标上做防御性回退。

---

## 三、未覆盖项

- **未运行完整 `./scripts/qa-e2e.sh`**：当前隔离实例（`/tmp/dsh-wd-qa`）处于 `filesTree: takeover`，v09 [46] 第一步要求默认 `[]`；运行 [46] 会改写共享 profile patch，可能干扰其他并行工作，故只读取了 live marker 并核对 `markerRaw`，未执行 [46] 与 takeover 重跑。
- **未做真实 GUI 手点**：选项面板/树内排序/树头部最近下载的实际布局、点击、滚动、视觉样式、旧宿主渲染均未在浏览器验证；仅 client 契约测试（fake React）+ boot-smoke 激活。
- **未跑 `./scripts/compat-matrix.sh`**：只确认了当前环境 0.3.0-rc.2/rc.3 目录存在；新图标在旧版本的导出未验证。
- **未测真实 `localStorage` 在浏览器多标签/跨刷新下的行为**：只用 fake storage 验证了模块求值与 apply。
- **未测 host 在 `config` 为 Proxy/异常 getter 时的行为**：代码有 try/catch，但未独立构造该场景。

---

## 四、门禁结果（本评审独立运行）

| 命令 | 结果 |
|---|---|
| `node --test 'test/host/**/*.test.mjs'` | `tests 153 / pass 153 / fail 0 / skipped 0` |
| `node --test 'test/client/**/*.test.mjs'` | `tests 133 / pass 133 / fail 0 / skipped 0` |
| `node test/client/boot-smoke.mjs` | `PASS` × 4（shipped-first/ours-first × safe/takeover），`host: ALL ACTIVATED`，`RESULT: ALL ACTIVATED` |
| 独立 live marker 检查（`curl` 隔离实例 `/`） | `{"filesTree":"takeover","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}` |
| 独立 `markerRaw` 核对 | `markerRaw('takeover')` 与 live marker 逐字节一致 |
| 独立 P2-1 复现脚本（同一 `loadBundle` 模块） | `store → deflate（用户切换）→ apply → store`，复现成功 |
| 独立配置回退探针 | marker(deflate)+config(store) → deflate；无 marker+config(store) → store；marker 无 compression+config(store) → deflate |
| 独立 `FilesTreeView` 排除面板探针 | `excludeOpen:true, optionsOpen:false` → `exclude-panel:1, options-panel:0, data-compression:0` |

> 说明：本次未运行 e2e [46]；当前隔离实例为 takeover，`[46]` 的默认 `[]` 前置断言不满足，且直接运行会改写共享 patch。门禁中的 host/client/boot-smoke 已独立复跑通过。
