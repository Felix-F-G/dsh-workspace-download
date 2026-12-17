# 独立评审 — dsh-workspace-download v0.8.0

- 评审基线：`8a5db9f`（`5cf1bbf` 之后仅有 docs/release 提交；代码与 `5cf1bbf` 相同）。
- 评审范围：`bcaa48a`、`e9a978a`、`3276b1f`、`5cf1bbf`；`SPEC.md` §2.14–2.16、§4.5–4.6；`scripts/qa-workspace-changes-stub/`；`test/e2e/v06.e2e.test.mjs` [39]–[45]。
- 方式：只读代码核对 + 独立跑门禁 + 针对性只读复现脚本；未修改任何代码或测试。本文件是唯一写入的文件。

## 结论

**0 P0 / 2 P1。**

**不建议直接验收**，需先处理两个 P1：

1. **P1-1（客户端，v0.6.0 引入）**：接管文件树后打开「排除」面板会抛 `ReferenceError: compression is not defined`，树体被 `RenderBoundary` 打成错误块。`FilesTreeView` 使用了未定义的 `compression` / `onToggleCompression`，而 `FilesTreeBody` 虽已定义却未传入。已用 harness 独立复现。
2. **P1-2（宿主，v0.6.0 引入配置后与 ZIP32 冲突）**：`maxFileBytes` / `maxTotalBytes` 按 SPEC 接受 1..2^53-1，但 ZIP 写入仍是 classic ZIP（无 ZIP64）。配置超过 4 GiB 后，预检可通过、200 响应头已发出，随后 `assertUint32` 抛 `RangeError`，产生中断/损坏的 ZIP。这是有效配置下的失败路径，不是假设性输入。

其余为 3 个 P2 与若干 P3，详见问题清单。

---

## 1. `kind=deliverable`

### 结论：主体实现与官方一致；changed 根逻辑正确；QA stub 有两个验证盲区

**已核对**

- **presented 校验与官方一致**：`lib/download-route.js:682-708` 的 `isPresentedData` / `isPresentedFile` 与官方 `@deepseek-ai/dsh-client-ui-deliverables/lib/index.js:25-39` 逐字段相同（`turn` 为安全整数且 ≥1、`callId` 非空字符串、`files` 数组；`path.trim()` 非空、`description` 可缺省或字符串）。
- **事件类型校验**：`lib/download-route.js:751-759` 要求 `target.type === 'deliverables/presented'`，与官方 `handlePresentOpen` 的 `target.type === "deliverables/presented" && isPresentedData(target.data)` 同口径。
- **presented 根**：`lib/download-route.js:764` 取 `read?.session?.cwd`；官方 present-open 用 `read.session.cwd ?? sandboxPolicy.workspaceRoot`。路由在 `:828` 回退到 §2.2 的 `scope.root`，符合 SPEC §2.16。
- **changed 根**：`lib/download-route.js:780-804` 调 `workspaceChanges.summary(sessionId, seq)`，用 `summary.cwd` 作为根、`summary.files[index].path` 作为文件。真实服务 `@deepseek-ai/dsh-workspace-changes/lib/index.js:1019-1023` 的 `summary(sessionId, seq)` 与 `lib/types/types.d.ts:23-41` 的 `{ cwd, files[].path }` 形状一致；stub 的形状也一致。
- **`path` 忽略**：`lib/download-route.js:273` 对 `kind=deliverable` 不读取 `path`，`:274-286` 跳过 path 校验；e2e [41] `test/e2e/v06.e2e.test.mjs:308-311` 验证带 `path=tree/hello.txt` 仍返回 report 字节。
- **`seq` / `index` 解析**：`lib/download-route.js:214-226` 只接受 `^\d+$` 且安全整数；与官方 `coordinate`（`dsh-client-ui-deliverables/lib/index.js:101-104`）同规则。e2e [42] `:342-355` 覆盖缺失、负数、小数、非数字。
- **服务缺失 500**：presented 的 `sessionQuery` 检查在 `:733-737`，changed 的 `workspaceChanges` 检查在 `:780-788`，均返回 `500 read-failed`。宿主单测 `test/host/download-route.test.mjs:2368-2372` 覆盖 changed 服务缺失。
- **单文件预览权限**：`deliverableDownload`（`lib/download-route.js:823-847`）只做 `inspectTarget` + `fileDownload`，不做工作区围栏；官方 `workspaceFiles.stat` 的文档明确“files outside it are allowed”（`@deepseek-ai/dsh-api-workspace-files/lib/index.js:479-490`），因此与预览权限一致。
- **`maxFileBytes` / `Range`**：`deliverableDownload` 把 `limits.maxFileBytes` 传给 `fileDownload`（`:846`），`fileDownload` 先按完整 `info.size` 做 `assertFileSizeWithinCap`（`:486-493`），再解析 Range（`:496`）；e2e [41] 覆盖 Range 206（`:294-298`），[44] 覆盖 Range 仍 413（`:408-411`）。
- **`exclude` / `compression` 忽略**：`deliverableDownload` 不使用二者；`compression` 仍按 §2.15 对所有 kind 校验，非法值 400（e2e [40] `:251-262`）。`exclude` 仍按 §2.9 校验后忽略效果；若 SPEC 希望 deliverable 连非法 `exclude` 也忽略，需要另行明确（当前行为是 400）。
- **QA stub 形状**：`scripts/qa-workspace-changes-stub/index.js:17-27` 只提供 `summary` / `diff`，其中 `summary` 为 `{cwd, files:[{path, display}]}`，与真实 `WorkspaceChangesSummary` 的消费字段一致；`diff` 返回 `undefined` 仅影响未使用的对比接口。

**QA stub 是否掩盖真实问题**

- **会掩盖 `summary.cwd` 是否被使用**：stub 的 `WORKSPACE` 固定为 `/tmp/dsh-wd-qa/workspace`（`scripts/qa-workspace-changes-stub/index.js:15`），恰好等于夹具 main 会话的 `cwd`（`/tmp/dsh-wd-qa/fixtures.json`）。因此 e2e [45]（`test/e2e/v06.e2e.test.mjs:448-499`）即使路由错误地使用 `scope.root` 而不是 `summary.cwd`，也会通过。宿主单测 `test/host/download-route.test.mjs:2266-2280` 确实用不同根验证了 `summary.cwd`，但 e2e 的“changed 成功路径”没有独立证明这一点。建议把 stub 的 `cwd` 设为与夹具会话 cwd 不同的目录，并放入相对该 cwd 的文件；或增加一个绝对路径/异根用例。
- **stub 硬编码环境路径**：`WORKSPACE = '/tmp/dsh-wd-qa/workspace'`、`MAIN_SESSION = 'session-qa-main-0001'`。而 `qa-e2e.sh` 支持 `QA_DIR` / `TMPDIR`（`test/e2e/lib/harness.mjs:24` 取 `QA_DIR ?? TMPDIR`），自定义 `QA_DIR` 时 [45] 会 404 并等待超时。这是 P2。
- **stub 只覆盖冷会话**：真实 `workspaceChanges` 只对实时会话在内存中保留摘要；e2e 的 main 会话是 stored/cold 会话，靠 stub 才能返回。路由在真实 live 会话下的取用路径没有 e2e，只有宿主单测；stub 会掩盖“服务只在 live 会话有摘要”这一运行约束。
- **stub 只提供 `summary`/`diff`**：禁用真实 `workspace-changes` 期间，`ui-deliverables` 的 `diff` 会拿到 `undefined`；当前 e2e 不测 UI，所以不暴露。生产不加载 stub（`package.json` 的 `files` 不含 `scripts/`），风险仅限 QA 期间。

---

## 2. `compression=store`

### 结论：实现正确；无 P1

- 参数校验对所有 kind 生效：`lib/download-route.js:264-270`，`deflate` 默认、`store` 可选，其它 400。
- ZIP 文件条目：`lib/zip.js:449-450` 计算 `store` 与 `fileMethod`；`:345-372` 的 `fileEntryChunks` 在 store 分支边写边算 CRC 与大小；local/central 头用 `fileMethod`（`:532`、`:555`），仍保留 data descriptor 和 UTF-8 标志，CRC/大小由 data descriptor 与 central directory 给出。
- 单目录与多选都传入 compression：`lib/download-route.js:382-386`、`:1202-1206`。
- `kind=list` / `kind=file` / `kind=deliverable` 不执行 store 效果：`listDownload`、`fileDownload`、`deliverableDownload` 均不接 `compression`。
- HEAD 同判定：`zipDownload` 在 `:885` 先返回无 body 的 HEAD 响应；非法 compression 在解析阶段已经 400；e2e [39] `:232-238` 检查 HEAD 头一致，[40] `:251-262` 检查非法值。
- 测试：宿主 `test/host/zip.test.mjs` 的 store CRC/大小测试、`test/host/download-route.test.mjs:2035-2120`、e2e [39] `:195-247`（`unzip -t`、条目顺序、统计头、多选、HEAD、kind=file）。
- 边界（P3）：`compression=` 空字符串被当作缺省 `deflate`（`lib/download-route.js:266-267`），而不是 400；与 `kind=` 空字符串的既有行为一致。若按 SPEC §2.15“非法值 → 400”严格解读，建议明确“空=默认”或改为 400。

---

## 3. `maxFileBytes` / `maxTotalBytes`

### 结论：配置/判定本身正确；与 classic ZIP32 的交互有 P1

**已核对**

- 配置读取：`lib/index.js:111-136`；默认 512 MiB / 2 GiB；`normalizeByteLimit` 在 `lib/download-route.js:146-155` 只接受整数 1..2^53-1；非法值 warn 后回退。独立于 `maxEntries`。
- 413 `limit` 为生效值：单文件 `assertFileSizeWithinCap`（`lib/download-route.js:399-405`）、目录/多选预检 `ScanLimitError`（`:916-934`、`:1070-1077`、`:1218-1225`）；`limit` 写入错误体（`:401-403`、`:928-930`）。
- Range 仍按完整大小：`fileDownload` 在解析 Range 前执行 `assertFileSizeWithinCap`（`:486-496`）；e2e [44] `:408-411`。
- 独立：e2e [44] `:413-425` 分别只改一个 cap；宿主单测 `test/host/index.test.mjs:439-480`、`test/host/download-route.test.mjs:1925-2035`。
- 非法回退：e2e [44] `:427-435` 覆盖 `0`、`'abc'`、`null`；宿主单测覆盖更多非法值。
- `kind=list` 不受二者影响：`listDownload` 只接 `maxEntries`（`lib/download-route.js:551-552`、`:365-368`）；与 SPEC §2.14 一致。

**P1-2：ZIP32 溢出**

- `MAX_CONFIGURED_BYTES = Number.MAX_SAFE_INTEGER`（`lib/download-route.js:100-101`），`configuredByteLimit` 按 1..2^53-1 接受（`lib/index.js:111-122`），测试还明确断言接受 `MAX_CONFIGURED_BYTES`（`test/host/index.test.mjs:448`、`test/host/download-route.test.mjs:1936`）。SPEC §2.14 也允许 2^53-1。
- 但 `lib/zip.js:23-25` 仍声明“caps（2 GiB total, 512 MiB per file）keep every size and offset inside 32 bits”，而 `assertUint32`（`:223-226`）在文件流结束后才检查 compressed/uncompressed size（`:549-550`），central directory offset 也只在 `:579-580` 检查。配置 `maxTotalBytes` 或 `maxFileBytes` > 4 GiB 后：
  - 单目录内文件 > 4 GiB 或总量 > 4 GiB 时，`scanDirectory` 通过，`zipDownload` 已在 `lib/download-route.js:886-891` 返回 200 + stream，随后 `assertUint32` 抛 `RangeError`，客户端得到中断的归档；
  - 多选顶层文件 > 4 GiB 时，`assertFileSizeWithinCap` 按 `maxFileBytes` 通过，随后同样在 ZIP 流中断。
- 建议：二选一。① 实现 ZIP64；② 在 ZIP 路径把生效 `maxFileBytes` / `maxTotalBytes` 夹到 classic ZIP 安全上限（并保证 `entries <= 65535`），在响应前返回 413 或明确配置约束；同时修正 `lib/zip.js:23-25` 注释、SPEC §2.14 与接受上限的测试。不能保留“预检通过 + 200 后中途抛错”的状态。

---

## 4. 客户端

### 结论：最近下载菜单/缓存/stale/pending 主体正确；接管树「排除」面板有 P1 回归；重试压缩与持久化有 P2

**已核对**

- **最近下载菜单**：`RecentDownloads`（`client/client.js:2416-2480`）用官方 `Menu` 的 `anchor`、`children`、`footer`、`onSelect`；`items: []`、`portal: true`、`dense: true`、`align: 'end'`。我核对了安装的 frontend bundle 中真实 `Menu` 实现（`dsh-web-frontend/dist/assets/index-BXV-oxvX.js` 的 Menu 函数），它确实支持 `children`、`footer` 数组、`onSelect(id)` 与 `anchor`，所以不是假接口。行组件 `:2369-2407`：`role="menuitem"` 的 `<button>`、名称/相对时间/失败标记/tooltip、成功行无状态文字、整行点击重试。空状态 `:2460-2466` 与 `footer: []` 正确。清空只清当前会话：`DownloadPane` 的 `clearRecentDownloads(sessionId)`（`:4035-4037`），store 的 `clearRecentDownloads(sessionId)`（`:1339-1346`）；会话隔离 `recentDownloadsFor(sessionId)`（`:1285-1295`）；`exclude` 随记录保存（`:1649-1650`）并在重试时传回（`:4056`）。测试：`test/client/v060.test.mjs:145-291`、`test/client/v070.test.mjs`。
- **相对时间**：`recentTimeLabel`（`client/client.js:711-719`）用 `primitives.relativeTime` + `time.*`，单位 `now/minutes/hours/days/months/years` 与官方一致；ticker 在菜单打开期间每 30 秒刷新（`:4042-4048`），关闭时清 interval。
- **缓存**：`DETAIL_CACHE`（`:3854-3860`），TTL 30 秒（`:3871-3885`），容量 100 条（`:3888-3904`），只有成功响应写缓存（`:3930-3935`）；页面与树都先读缓存并后台刷新（页面 `:4089-4093`，树 `:3050-3060`）；失败保留 ready 并标 stale（页面 `:4122-4139`，树 `:3246-3255`）；stale 提示带重试按钮（页面 `:2762-2777`，树 `:3411-3426`）。
- **pending**：`ToolbarDownloadView` 的 `busy = state.status === 'downloading' || pending === true`（`:1971-1991`）；`DeliverableAction` 传 `pending`（`:2531-2546`）；`ToolbarDownloadButton` 传 `pending`（`:2049-2052`）。`available` 不参与禁用，符合 §4.3。
- **交付物按钮空路径修复**：`ToolbarDownloadButton` 早退条件改为 `paths.length === 0 && normalizeDeliverable(props.deliverable) === undefined`（`:2049-2052`）；`DeliverableAction` 有合法坐标时即使 `paths=[]` 也渲染；`test/client/v070.test.mjs:161-178` 覆盖 pending；未发现该修复的回归。
- **新注册面**：`client/client.js` 中 `children: {` 计数为 0；`slots.register` 只经 `registerSeat`（`:4460-4479`）注册条目，不声明槽位；`deliverables.file.actions` / `deliverables.review.file.actions` 只注册（`:4497-4511`）。boot-smoke 4 个矩阵全 `ALL ACTIVATED`。

**P1-1：接管树「排除」面板崩溃**

- `FilesTreeView`（`client/client.js:3462` 起）在 `excludeOpen` 为真时构造 `ExcludePanel`，传了未定义的 `compression` 与 `onToggleCompression`（`:3562-3574`）。这两个变量只在 `FilesTreeBody` 里定义（`:3678`、`:3683`），但 `FilesTreeBody` 返回 `FilesTreeView` 的 props（`:3726-3785`）没有传 `compression` / `onToggleCompression`。
- 独立复现（只读脚本，用 `test/client/harness.mjs` 渲染 `FilesTreeView`，`excludeOpen: true`）：

```text
THREW: ReferenceError compression is not defined
```

- 影响：接管模式（`filesTree: takeover`）下用户点「排除」盾牌按钮，整个树体被 `FilesTreeBodyGuarded` 的 `RenderBoundary` 捕获为错误块，树不可用，直到刷新/重试；默认 safe 模式不受影响。该代码由 `e9a978a` 引入（`git blame` 显示 `compression` / `onToggleCompression` 两行来自 v0.6.0 客户端），当前测试没有渲染 `FilesTreeView` + `excludeOpen: true`。
- 建议：在 `FilesTreeBody` 的 `FilesTreeView` props 中传 `compression` 与 `onToggleCompression: toggleCompression`；补一条 `excludeOpen: true` 的 `FilesTreeView` 测试，断言渲染出压缩开关且不抛错。

**P2-1：最近下载重试不遵守记录的 `compression`**

- 记录保存了 `compression`（`client/client.js:1642`），但 `run` 用 `source.compression === 'store' ? 'store' : compressionSnapshot()`（`:1687`），把 `'deflate'` 也当成“未指定”，回退到当前偏好。`requestDownload` 同样有 `source.compression === undefined && compressionSnapshot() === 'store'` 的兜底（`:1531`）。
- 独立复现：当前偏好 `store`，以 override `{compression:'deflate'}` 调 `useDownloadAction.run`，HEAD URL 带 `compression=store`：

```text
url ...?sessionId=s-retry&path=%2Fws%2Fa.txt&exclude=node_modules&compression=store&kind=file
```

- 影响：用户先以 store 下载、后切回 deflate，重试旧记录仍发 store；反向（记录 deflate、当前 store）会把记录里的 deflate 改成 store。SPEC §4.5 要求按记录的 `compression` 重试。
- 建议：区分“override 显式给了 `deflate`”与“未给”；`source.compression === 'store' || source.compression === 'deflate'` 时直接用，仅未指定时读偏好。补一条重试压缩的客户端测试。

**P2-2：`loadRecentDownloads` 全局截断 10 条，重载后丢其他会话记录**

- `recordRecentDownload` 按会话各自保留 10 条，但 `loadRecentDownloads` 对整个数组 `.slice(0, RECENT_LIMIT)`（`client/client.js:1265-1273`）。
- 独立复现：localStorage 预置 s1 10 条 + s2 3 条，加载后：

```text
loaded total 10 s1 10 s2 0
```

- 影响：重载后 s2 的记录全部丢失，违反 SPEC §4.5「其他会话的记录不显示、不清除」和每会话 10 条的持久化语义；当前测试只测了运行时内存列表（`test/client/v060.test.mjs:238-254`），没有 reload 用例。
- 建议：加载时按 `sessionId` 分组、组内按 `at` 排序并各取 10 条，而不是全局 slice；补 reload + 多会话测试。

**P3 级客户端问题**（详见问题清单）

- 失败的 deliverable 记录没有文件名：`recentEntryFor` 只在 `filename` 非空时写入 `names`（`:1637`），失败路径传 `''`（`:1721`），于是 `recentLabel` 用 `paths.length` 兜底（`:2355-2359`），显示「0 项」。成功时由 HEAD 的 content-disposition 提供文件名，失败时没有；建议记录坐标/来源作为名称，或至少在 UI 隐藏「0 项」。
- 目录记录不显示文件夹图标：`recentEntryFor` 去掉路径末尾 `/`（`:1633`），`recentIcon` 却检查 `first.endsWith('/')`（`:2336-2347`），所以目录记录永远走 `FileTypeIcon`，不是 `IconFolderCloseRegular`；独立复现 `folder icon -> FileTypeIcon kind=file:docs`。建议记录 `directory` 标志或用 `kind/paths` 判断。
- `parseDeliverableActionUrl` 把缺失/空 `seq`、`index` 当 0：`Number(null) === 0`、`Number('') === 0`（`:2518-2521`）。独立复现：

```text
missing seq/index -> {"sessionId":"s","seq":0,"index":0}
empty seq/index -> {"sessionId":"s","seq":0,"index":0}
```

  官方 actionUrl 正常总带坐标，但畸形 URL 会退化为下载 seq 0/index 0，而不是返回 null。建议先检查 `query.get('seq')` / `query.get('index')` 非 null 且匹配 `^\d+$`。
- `loadRecentDownloads` 只校验 `sessionId/at/paths`（`:1271-1273`），不校验 `names`；若 localStorage 里 `names:[{}]`，`recentLabel` 直接把对象作为 React child（`:2355-2359`），渲染会进 `RenderBoundary` 错误块。建议对 `names`、`kind`、`ok` 做防御性过滤，或 `recentLabel` 只返回字符串。
- 死代码/遗留：`FilesTreeBody` 里 `recent` / `recentOpen` / `clearRecent`（`:3679-3688`）没有传给 `FilesTreeView`，且 `clearRecent` 调用无 sessionId 的 `clearRecentDownloads()`；`DeliverableDownloadButton`（`:2489-2501`）未使用；`RecentDownloads` 的 `setOpenInternal`（`:2424`）未使用。不影响当前功能，但建议清理，避免以后把树里的清空误接成全量清空。

---

## 5. e2e 质量

### 结论：v06 [39]–[44] 质量良好；[45] 有验证盲区；stub patch 不破坏其他套件；phase/totals 口径基本正确

**逐条**

- **[39] `compression=store`**（`test/e2e/v06.e2e.test.mjs:195-247`）：默认 deflate 有 `Defl`，store 无 `Defl` 且 `Stored`、`unzip -t` 通过、条目顺序与统计头一致、多选 store、HEAD 头一致、`kind=file` 字节不变。未发现假阳性；未逐字节比较 store/deflate 文件内容，但 `unzip -t` 覆盖 CRC。
- **[40] 非法 compression**（`:251-262`）：zip/list/file/deliverable 四种 kind 都 400。未测 HEAD 的非法 compression（宿主单测有）；未测 `compression=` 空值（当前实现按缺省，见 P3）。
- **[41] presented 成功**（`:267-314`）：report 字节、UTF-8 名、Range 206、HEAD 无 body 且头一致、`path` 忽略。未测 symlink deliverable 的 409；未测 deliverable 的 `maxFileBytes` 413；宿主单测覆盖。
- **[42] presented 错误**（`:318-356`）：目录 409、缺失文件 404、未知 index/seq 404、未知会话 404、坐标 400。未测 `source` 非法（由 [43] 的 changed 覆盖部分）、未测超长/不安全整数（宿主单测覆盖）。
- **[43] changed 无摘要**（`:360-376`）：404、坏 seq 400、HEAD 404。这里确实走了真实 `workspaceChanges` 服务（服务存在但无摘要），能证明路由的 `ctx.get` 查到真实服务；不是假阳性。
- **[44] byte caps**（`:380-444`）：默认 512MiB/2GiB → 100/500 通过 HMR 生效且 PID 不变、独立性、Range 仍 413、非法值回退、恢复 `[]`、启动日志零激活失败。覆盖扎实。缺口：未断言 v0.8 新增的 console.warn 行实际出现在日志（只在宿主单测断言）；未测 >4GiB 配置（见 P1-2）；未测 `kind=list` 不受 cap 影响（v05 的 maxEntries 用例覆盖的是另一项）。
- **[45] changed 成功**（`:448-499`）：stub 前 404 → stub 后 200/UTF-8/目录 409/缺失 404/Range/HEAD → 恢复 404；PID 不变、启动日志零激活失败。功能路径覆盖良好，但：
  - **无法证明 `summary.cwd` 被使用**：stub 的 cwd 等于夹具会话 cwd（见 §1）。宿主单测 `test/host/download-route.test.mjs:2266-2280` 已覆盖不同根；e2e 层面是盲区（P3）。
  - **stub 硬编码 `/tmp` 与 main session**：见 P2-3。
  - **stub 只覆盖冷会话**：真实服务只对 live 会话保留摘要；[45] 用 cold 会话 + stub，未覆盖真实 live 摘要路径（P3）。
  - **stub patch 的恢复**：`writeChangesStubPatch`（`:138-147`）禁用真实 `workspace-changes` 行并 insert stub；测试内 `restorePatch()`、`process.on('exit')` 与 `qa-e2e.sh` 的 `trap` 都会恢复。我核对了 `dsh --profile web --dump-config`：真实行 id 确为 `workspace-changes`（`- id: workspace-changes` / `name: '@deepseek-ai/dsh-workspace-changes'`），patch id 正确。`ui-deliverables` 的宿主 inject 含 `workspaceChanges`，stub 用 `ctx.provide('workspaceChanges', ...)` 提供，因此不会因 disable 真实行而激活失败；`dsh-download-phase.log` 也没有 `did not activate`。测试文件内用例顺序执行、`qa-e2e.sh` 各套件顺序执行，不存在并发抢 patch；正常退出路径会恢复。唯一残余风险是 SIGKILL/宿主崩溃导致 patch 残留，下一轮启动会暂时没有真实 workspace-changes，直到 v06 [45] 重写或 trap 恢复（P3）。
  - **`assertCleanBootLog` 只看宿主日志**（`:149-156`），不看浏览器客户端 boot；不过 stub 提供宿主服务，且当前 e2e 不跑浏览器，风险仅限“真实 UI 在 stub 期间 diff 404”，不影响路由用例。

**`scripts/qa-e2e.sh` phase 编号与 totals 口径**

- phase 标签为 1/7..7/7，v0.4/v0.5/v0.6/v0.7/v0.8 对应 6a/6b/6c，persistence 6d、marker 6e、takeover 6f；实际有 13 个 `step`。编号口径一致；仅末尾注释 `scripts/qa-e2e.sh:469` 仍写 `# --- phase 6/7: stop and report ---`，与 `step "phase 7/7: stop isolated instance"` 不一致（P3）。
- totals 取 `E2E_SECTION`（`scripts/qa-e2e.sh:309`）从 phase 6/7 到 phase 6e/7 之前，包含 download + v0.4.0 + v0.5.0 + v0.6.0 + persistence；不包含 marker 与 takeover，符合报告口径。`PASS_COUNT` 对 `ℹ pass` 求和（`:310`）；`CASES` 用 `^(✔|✖) \[[0-9]+[a-z]?\]` 去重计数（`:314`）。我核对现有日志：download 23 + v04 13 + v05 11 + v06 7 + persistence 3 = 57，与 `docs/e2e-report.latest.md:12` 的 `pass=57 cases=57` 一致；所有套件 `[n]` 编号无跨文件重复，所以 `cases` 未被去重吞掉。marker 3/3、takeover 39/39 单列，口径正确。
- 仅 `scripts/qa-e2e.sh:342` 的 totals 文案写 `v0.6.0/v0.7.0`，但 v0.7.0 是纯客户端改动、没有 e2e 用例；这个 v06 套件实际新增的是 v0.8 的 [45]。建议改为 `v0.6.0/v0.8.0` 或注明“v0.7.0 由客户端契约测试覆盖”（P3）。
- takeover 复跑只重跑 download + v0.4.0 + persistence（`qa-e2e.sh:257-290`，实际执行在 `:265`、`:267`、`:272`），未重跑 v0.5/v0.6；因为 takeover 是客户端开关、v0.5/v0.6 是宿主/API 用例，风险低，但“existing suites”措辞略宽（P3）。

---

## 6. 安全

### 结论：未发现 P0/P1 安全问题

- **鉴权**：路由仍只通过 `ctx.connection.fetch.register` 注册（`lib/index.js:189-205`），插件内不自造 cookie/Host/Origin/owner 校验，也没有放宽。`inject` 仍只有 `['connection']`（`lib/index.js:50`）。
- **路径围栏**：目录 ZIP（`lib/download-route.js:871-874`）、`kind=list`（`:556-559`）、多选目录（`:1124-1126`）都走 `isTargetContained`（`lib/paths.js:157-160`）；单文件与 `kind=deliverable` 按 SPEC §2.3/§2.16 走预览权限，不做工作区包含检查；这与官方 `workspaceFiles.stat` 的“files outside it are allowed”一致。
- **错误体**：`errorResponse`（`lib/download-route.js:1282-1300`）只返回 `{error,message,...extra}`，不附堆栈；`safeErrorMessage`（`:1320-1326`）压平控制字符并限 300 字符。HEAD 错误无 body（`lib/index.js` handler 的 `createDownloadHandler`，`lib/download-route.js:180-190`）。未发现新增泄漏。
- **ZIP 名称/符号链接**：`sanitizeArchiveSegment`（`lib/zip.js:161-169`）替换 `\`、`/`、控制字符并拒绝 `.`/`..`；`normalizeEntryName`（`:186-...`）再按段清洗并检查 16 位名长度；`scanDirectory` 对子项 `lstat` 后跳过 symlink/other（`lib/download-route.js:997-1005`），选中项 symlink/other 直接 409（`:1110-1115`），顶层同名碰撞 400（`:1134-1145`），归档内同名碰撞 500 read-failed（`:1015-1017`）。ZIP 中不跟随符号链接，也不写入 `..` 路径。
- **`kind=deliverable` 事件路径**：presented/changed 的文件路径来自事件摘要，按单文件预览权限处理，不做围栏；与官方 present-open/changed-open 的 `workspaceFiles.stat` 行为一致，不是新增权限放宽。`path` 参数在 deliverable 下被忽略，不会把请求 `path` 混入解析。

---

## 问题清单

### P0

无。

### P1

1. **P1-1：接管文件树打开「排除」面板时 `ReferenceError: compression is not defined`**
   - 证据：`client/client.js:3562-3574`（`FilesTreeView` 的 `ExcludePanel` 使用 `compression` / `onToggleCompression`）；`client/client.js:3678`、`:3683`（定义在 `FilesTreeBody`）；`client/client.js:3726-3785`（未传入 `FilesTreeView`）。独立复现输出 `THREW: ReferenceError compression is not defined`。
   - 建议：在 `FilesTreeBody` 返回的 `FilesTreeView` props 中传入 `compression` 与 `onToggleCompression: toggleCompression`；补 `excludeOpen: true` 的 `FilesTreeView` 渲染测试（当前 `test/client/tree.test.mjs` 无此用例）。

2. **P1-2：配置 `maxFileBytes` / `maxTotalBytes` 超过 4 GiB 时，classic ZIP 在 200 响应后中途失败**
   - 证据：`lib/download-route.js:100-101` 允许到 `Number.MAX_SAFE_INTEGER`；`lib/index.js:111-122` 接受；测试 `test/host/index.test.mjs:448` 与 `test/host/download-route.test.mjs:1936` 明确断言接受该上限；`lib/zip.js:23-25` 注释仍假定 2 GiB/512 MiB；`lib/zip.js:223-226`、`:549-550`、`:579-580` 在流式写出时抛 `RangeError`。
   - 建议：实现 ZIP64，或在 ZIP 路径将生效 cap 限制在 classic ZIP 安全范围并在响应前返回 413/400；同步修正 SPEC §2.14、`lib/zip.js` 注释与接受上限的测试；补“配置 >4GiB + 大目录/大顶层文件”的失败前判定测试。

### P2

3. **P2-1：最近下载重试不遵守记录的 `compression`**
   - 证据：`client/client.js:1642` 保存、`:1687` 取 `source.compression === 'store' ? 'store' : compressionSnapshot()`、`:1531` 的 `requestDownload` 同样兜底；独立复现 override `deflate` 时 HEAD URL 带 `compression=store`。
   - 建议：override 显式给了 `deflate` 时直接用，不要回退当前偏好；补测试。

4. **P2-2：`loadRecentDownloads` 全局截断 10 条，重载后丢其他会话记录**
   - 证据：`client/client.js:1265-1273` 的 `.slice(0, RECENT_LIMIT)`；独立复现预置 s1 10 条 + s2 3 条，加载后 `s1=10, s2=0`。SPEC §4.5 要求每会话最多 10 条、其他会话不清除。
   - 建议：按 `sessionId` 分组、组内按 `at` 排序后各取 10 条；补 reload + 多会话测试。

5. **P2-3：QA `workspaceChanges` stub 硬编码 `/tmp/dsh-wd-qa/workspace` 与 main session**
   - 证据：`scripts/qa-workspace-changes-stub/index.js:14-15`；`test/e2e/v06.e2e.test.mjs:451` 用固定 `seq = 2`；`test/e2e/lib/harness.mjs:24` 支持 `QA_DIR ?? TMPDIR`。自定义 `QA_DIR`/`TMPDIR` 时 [45] 会指向不存在的路径而超时；且 stub cwd 等于夹具 main cwd，掩盖 `summary.cwd` 是否被使用。
   - 建议：stub 从 `process.env.QA_DIR`/`TMPDIR` 推导工作区（或让测试通过配置/环境传入），并把 `cwd` 设为与夹具会话 cwd 不同的目录，以真正证明 `summary.cwd` 生效；补一个异根 e2e 或明确由宿主单测承担该断言。

### P3

6. **P3-1：失败的 deliverable 最近记录显示「0 项」** — `recentEntryFor` 只在成功拿到 `filename` 时写 `names`（`client/client.js:1637`），失败路径 `filename=''`（`:1721`），`recentLabel` 用 `paths.length` 兜底（`:2355-2359`）；独立复现 `recent.items:0`。建议记录 deliverable 名称或隐藏空名称。
7. **P3-2：目录记录的最近下载不显示文件夹图标** — `recentEntryFor` 去掉末尾 `/`（`:1633`），`recentIcon` 却检查 `first.endsWith('/')`（`:2336-2347`）；独立复现 `FileTypeIcon kind=file:docs`。建议记录 `directory` 标志或按 `kind/paths` 判断。
8. **P3-3：`parseDeliverableActionUrl` 将缺失/空 `seq`、`index` 当 0** — `client/client.js:2518-2521`；独立复现 missing/empty 都返回 `{seq:0,index:0}`。建议用 `query.get(...)` 非 null 且 `^\d+$` 校验。
9. **P3-4：`loadRecentDownloads` 不校验 `names`** — `client/client.js:1271-1273` 只过滤 `sessionId/at/paths`，`recentLabel` 直接把 `names[0]` 作为 React child（`:2355-2359`）；损坏的 localStorage 可让菜单进 `RenderBoundary` 错误块。建议防御性过滤 `names`/`kind`/`ok`。
10. **P3-5：e2e [45] 未证明 `summary.cwd`** — 见 §1、§5；stub cwd 与 main 夹具 cwd 相同。建议用异根 stub 或由宿主单测承担并注明。
11. **P3-6：e2e 未断言 v0.8 的 console.warn 可见性** — `test/e2e/v06.e2e.test.mjs:427-435` 只断言回退行为与零激活失败；`dsh-download-phase.log` 实际有 `[workspace-download] ...` 告警，但测试不检查。建议加一条日志包含断言（或明确只由宿主单测覆盖）。
12. **P3-7：`scripts/qa-e2e.sh` 注释与 totals 文案** — `:469` 注释仍写 phase 6/7（实际 step 为 7/7）；`:342` 写 `v0.6.0/v0.7.0`，但 v0.7.0 无 e2e，v06 实际覆盖到 v0.8 的 [45]。建议修正注释/文案。
13. **P3-8：`compression=` 空字符串按缺省处理** — `lib/download-route.js:266-267`；若按 SPEC §2.15“非法值 → 400”严格解读，空值也应 400。建议在 SPEC 明确“空=缺省”或改 400。
14. **P3-9：stub 只覆盖 cold 会话 + 仅提供 `summary`/`diff`** — 真实 `workspaceChanges` 只对 live 会话保留摘要，stub 禁用真实服务期间 `ui-deliverables` 的 diff 会 404；当前 e2e 不测 UI，但需注意未来 UI e2e 在 stub 窗口内的行为。建议在注释/报告中明确“仅路由 changed 成功路径，不验证 live 摘要与 diff”。
15. **P3-10：死代码/遗留** — `FilesTreeBody` 的 `recent`/`recentOpen`/`clearRecent`（`client/client.js:3679-3688`）未传入 `FilesTreeView`，且 `clearRecent` 无 sessionId；`DeliverableDownloadButton`（`:2489-2501`）未使用；`RecentDownloads` 的 `setOpenInternal`（`:2424`）未使用。建议清理，避免以后误接成全量清空。
16. **P3-11：stub patch 的崩溃残留风险** — `writeChangesStubPatch`（`test/e2e/v06.e2e.test.mjs:138-147`）禁用真实 `workspace-changes`；正常退出由测试 `restorePatch`、`process.on('exit')` 与 `qa-e2e.sh` 的 EXIT trap 恢复，SIGKILL/宿主崩溃时可能残留到下一轮启动；下一轮 phase 2/3 不检查 patch，直到 v06 [45] 重写或 trap 恢复。建议在 `qa-e2e.sh` 启动前/phase 2 强制把 `cordis.patch.yml` 恢复为 `[]`，或在测试外做“启动前清理”。

---

## 未覆盖 / 未能验证

- **未独立重跑完整 e2e**：未启动/停止隔离实例；引用了 2026-12-17T09:32Z 生成的 `docs/e2e-report.latest.md` 与 `/tmp/dsh-wd-qa/e2e.log`。我核对了日志中的套件汇总（23 + 13 + 11 + 7 + 3 = 57）与报告 `pass=57 cases=57`，但未重新执行 `./scripts/qa-e2e.sh`。
- **未在真实浏览器验证 UI**：无浏览器环境；Menu 的 `children/footer/onSelect/anchor` 是通过安装的 frontend bundle 中 Menu 实现静态核对，未实际点击；最近菜单、ticker、stale 重试按钮、pending 的视觉/交互未做浏览器级验证。
- **未真实复现 >4GiB ZIP 流中断**：需要构造 >4GiB 数据；P1-2 由配置接受上限（测试明确接受 2^53-1）、`assertUint32` 位置与 `zipChunks` 流式路径静态推出，未实际分配/传输 4GiB。
- **未运行 compat-matrix**：未跑 `./scripts/compat-matrix.sh`；boot-smoke 已跑当前版本的 4 个矩阵。
- **未验证真实 live 会话的 `workspaceChanges`**：无 LLM/agent turn；changed 成功路径由 QA stub + 宿主单测覆盖，未覆盖真实 live 摘要生成。
- **未验证 `kind=deliverable` 在真实桌面打开流程的联动**：只核对路由与官方 present-open/changed-open 的校验/权限口径，未跑桌面 Host。
- **未验证 `maxTotalBytes` > 4GiB 的 e2e**：现有 [44] 只测 100/500 与默认回退；未覆盖超大 cap 的失败前判定。
- **未验证 `compression=store` 与 `kind=deliverable` 的组合**：路由忽略 compression 效果；无专门 e2e，仅有代码路径核对。
- **未验证空 `compression` / 空 `kind` 的 SPEC 意图**：当前实现按缺省；需要 lead 明确契约。

---

## 门禁结果（独立执行）

```text
$ node --test 'test/host/**/*.test.mjs'
ℹ tests 149
ℹ pass 149
ℹ fail 0
ℹ skipped 0
ℹ duration_ms 19105.059804

$ node --test 'test/client/**/*.test.mjs'
ℹ tests 119
ℹ pass 119
ℹ fail 0
ℹ skipped 0
ℹ duration_ms 479.249136

$ node test/client/boot-smoke.mjs
[dsh-workspace-download] workspace-download: presented file action: slot "deliverables.file.actions" is not declared (a parent entry's children table must declare it)
[dsh-workspace-download] workspace-download: changed file action: slot "deliverables.review.file.actions" is not declared (a parent entry's children table must declare it)
PASS  order=shipped-first filesTree=takeover ...
PASS  order=ours-first    filesTree=safe      ...
PASS  order=ours-first    filesTree=takeover  ...
host: ALL ACTIVATED
RESULT: ALL ACTIVATED
```

说明：boot-smoke 的两条 `slot ... is not declared` 是真实运行时 stub 没有 `ui-deliverables` 槽位声明时的预期降级 warn；`ALL ACTIVATED` 为最终判定。三项门禁均绿，但未覆盖上述 P1-1（树 `excludeOpen`）与 P1-2（>4GiB ZIP）。

针对性只读复现（未写入仓库）：

```text
FilesTreeView + excludeOpen: true
  -> THREW: ReferenceError compression is not defined

useDownloadAction.run override compression=deflate（当前偏好 store）
  -> HEAD URL ...&compression=store&kind=file

localStorage 预置 s1×10 + s2×3，load 后
  -> loaded total 10 s1 10 s2 0

parseDeliverableActionUrl('api/present.open?sessionId=s')
  -> {"sessionId":"s","seq":0,"index":0}

recentLabel(failed deliverable) -> recent.items:0
recentIcon(folder record) -> FileTypeIcon kind=file:docs
```

现有 e2e 报告摘要（非本轮独立重跑）：`docs/e2e-report.latest.md` 显示 safe totals `pass=57 fail=0 skipped=0 cases=57`、marker `3/3`、takeover `39/39`；`/tmp/dsh-wd-qa/e2e.log` 的套件汇总为 download 23 + v04 13 + v05 11 + v06 7 + persistence 3。
