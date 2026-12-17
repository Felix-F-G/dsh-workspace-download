# SPEC — dsh-workspace-download v0.9.0

> 冻结的接口契约。host-dev 与 client-dev 都以本文件为准；改契约必须先改这里并在任务板留痕。

## 1. 目标

在 DSH Web 右侧栏为「工作区文件」补充**下载**能力：

1. 下载单个文件（流式，不占内存）。
2. 下载文件夹（流式 ZIP，任意文件夹，不只是工作区根）。
3. 三个入口：文件树头部、预览工具栏、独立「下载」页。

非目标：**写操作**（上传/删除/移动）不做。断点续传（§2.11）、批量多选（§2.8）、目录排除（§2.9）、大目录预检（§2.10）等已按版本逐步放开。

## 2. 宿主路由契约

```
GET|HEAD /api/workspace.download?sessionId=<id>&path=<path>&kind=auto|file|zip
```

- 鉴权：由 Connection 的 exact Fetch route 完成（cookie + Host/Origin + owner Peer）。插件内**不得**再实现鉴权，也不得放宽。
- 路由注册：`ctx.connection.fetch.register({ path, methods: ['GET','HEAD'], requestBody: 'buffered', fetch })`，`ctx.effect` 持有 disposer。

### 2.1 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `sessionId` | 是 | 非空字符串；会话作用域与授权锚点 |
| `path` | 是 | 非空、无 NUL；绝对路径或相对工作区根的路径。**可出现多次**（批量选择，见 §2.8）；单 `path` 行为不变 |
| `kind` | 否 | `auto`（默认，按目标类型决定）\| `file` \| `zip` |

参数非法一律 `400`，错误体见 2.6。

### 2.2 会话作用域解析

**会话必须存在（live 或 stored），否则 `404 session-not-found`。** 只有部署完全没有挂载会话存储时，才退化为 fallback root 并标记降级：

```
live   = ctx.get('sessions')?.get(sessionId)?.header?.cwd
stored = (await ctx.get('sessionPersistence')?.stat(sessionId))?.header?.cwd

若 live 或 stored 命中 → root = 命中的 cwd，sessionsVerified = true
若两者都可用但都查不到   → 404 session-not-found
若两者都不可用（未挂载） → root = ctx.get('sandboxPolicy')?.workspaceRoot，sessionsVerified = false
若 workspaceRoot 也没有   → 404 session-not-found（与 2.6 一致；2.6 无 503 码）
```

降级模式（`sessionsVerified = false`）只影响**目录围栏的根**，不授予额外权限：root 与调用者身份无关，任何已认证 owner 本来就能读工作区根下的目录。

**修订记录（2026-12-16，P2-2）**：原公式字面执行会让不存在的会话也拿到 `workspaceRoot`、永不 404，与下一行冲突；评审确认实现选择了更安全的一侧，契约按实现改写。

### 2.3 目标判定（`auto`）

对 `path` 执行 `ctx.fs.lstat(path, { cwd: root })`：

| lstat 结果 | `auto` 行为 | `kind=file` | `kind=zip` |
|---|---|---|---|
| `undefined` | `404 not-found` | 同左 | 同左 |
| 普通文件 | 文件下载 | 文件下载 | `409 not-directory` |
| 目录 | ZIP 下载（须围栏） | `409 not-regular-file` | ZIP 下载（须围栏） |
| 符号链接 | `409 not-regular-file`（`kind: symlink`） | 同左 | `409 not-directory` |
| 其他 | `409 not-regular-file`（`kind: other`） | 同左 | `409 not-directory` |

**围栏规则**

- **目录 ZIP**：解析后的目标必须满足 `ctx.fs.contains(workspaceRootTarget, dirTarget)`，否则 `403 outside-workspace`。工作区根取 2.2 的 `root`。
- **单文件**：与「预览」同权限——不额外做工作区包含检查（预览可读即可下载）。
- ZIP 内部遇到符号链接条目：**跳过**并在响应头 `x-workspace-download-skipped-symlinks` 报告数量；不跟随、不逃逸。

### 2.4 响应头

| 场景 | 头 |
|---|---|
| 文件 | `content-type: application/octet-stream`、`content-length`（stat.bytes 已知时）、`content-disposition: attachment; filename="<ascii 回退>"; filename*=UTF-8''<百分号编码>`、`x-content-type-options: nosniff` |
| 目录 | `content-type: application/zip`、`content-disposition: attachment; filename="<dirname>.zip"; filename*=UTF-8''<...>`、`x-content-type-options: nosniff` |
| 任意 | `cache-control: no-store` |

文件名清洗：取目标 basename；去掉 `/`、`\`、控制字符；空则用 `download`；`filename*` 用 RFC 5987 编码（`encodeURIComponent` 后再处理 `'()` 等）。

### 2.5 上限（默认值；v0.5.0+ 可配置，见 §2.13/§2.14）

| 常量 | 默认值 | 可配置 | 超限行为 |
|---|---|---|---|
| `MAX_FILE_BYTES` | 512 MiB | `config.maxFileBytes`（§2.14） | `413 too-large`（下载前判断 stat.bytes） |
| `MAX_ENTRIES` | 20000 | `config.maxEntries`（§2.13） | `413 too-large`（预扫描后判断） |
| `MAX_TOTAL_BYTES` | 2 GiB | `config.maxTotalBytes`（§2.14） | `413 too-large`（预扫描后判断） |
| `READ_CHUNK_BYTES` | 1 MiB | 否 | 流式读取窗口 |

目录 ZIP 流程：**先预扫描**（`listDir` 递归收集 `{relPath, size, kind}`，受 `MAX_ENTRIES` 约束）→ 计算总量 → 超限直接 `413`（此时尚未发送响应体）→ 通过则流式写出。

### 2.6 错误体

```json
{ "error": "<code>", "message": "<人类可读>" }
```

| code | HTTP | 触发 |
|---|---|---|
| `invalid-params` | 400 | 缺参/空参/NUL/非法 kind |
| `session-not-found` | 404 | 会话不存在 |
| `not-found` | 404 | 目标不存在 |
| `outside-workspace` | 403 | 目录目标不在工作区内 |
| `not-regular-file` | 409 | 期望文件但目标非普通文件（附 `kind`） |
| `not-directory` | 409 | 期望目录但目标非目录 |
| `range-not-satisfiable` | 416 | 单文件 `Range` 不可满足（§2.11） |
| `too-large` | 413 | 超上限（附 `limit`）；单文件在 `size` 未知时按 fail-closed 直接 413 |
| `read-failed` | 500 | 读取失败（附安全化的 message） |

错误响应不得泄漏宿主绝对路径以外的敏感信息；不得包含堆栈。

### 2.7 HEAD

与 GET 走同一校验与头计算（参数、会话、围栏、上限全部生效，`400/403/404/409/413` 都能在 HEAD 上返回），**不产生响应体**，且**真的零文件读取**（目录只扫元数据）。ZIP 的 `content-length` 未知时省略该头。

因此 HEAD 的错误响应**没有 JSON 错误体**，客户端只能按状态码映射文案（见 4.2）。

### 2.8 多选（重复 `path`，v0.4.0）

`path` 可出现多次：`?sessionId=…&path=a&path=b&kind=zip`。单 `path` 行为与 §2.3/§2.4 完全不变；`path` ≥ 2 时无论 `kind=auto` 还是 `kind=zip` 都产出**一个 ZIP**，`kind=file` + 多 `path` → `400 invalid-params`；任一 `path` 为空 → `400`。

- 布局：每个选中项挂在归档根，顶层名取规范目标 basename（经 §3 的段清洗）；目录成为 `<name>/` 子树（空目录保留、内含符号链接跳过并计数），普通文件成为 `<name>` 条目。顶层顺序：目录优先、按名排序，再文件按名；目录内同 §3。
- 围栏：每个选中目录都必须 `ctx.fs.contains` 工作区，任一越界 → 整单 `403 outside-workspace`；选中文件沿用 §2.3 预览权限。
- 目标判定：选中项必须是普通文件或目录；符号链接 → `409 not-regular-file`（`kind: symlink`），其他 → 同码（`kind: other`），不存在 → `404 not-found`。任一失败即整单失败，**不返回部分 ZIP**；全部判定在响应头产生前完成。
- 去重：按解析后的规范目标去重，保留首次出现；重叠选择（目录与其子项）各自保留，不折叠。
- 同名碰撞：两个不同目标映射到同一顶层归档名 → `400 invalid-params`。
- 上限：`MAX_ENTRIES`、`MAX_TOTAL_BYTES` 对整单所有 `path` 汇总；`MAX_FILE_BYTES` 对每个选中的顶层普通文件单独生效（`size` 未知按 §2.6 fail-closed），目录内文件只受 `MAX_TOTAL_BYTES` 约束（同单目录下载）。超限 → `413 too-large`（附 `limit`），在响应前。
- 响应头：`content-type: application/zip`、`content-disposition` 文件名为 `selection.zip`、`x-content-type-options: nosniff`、`cache-control: no-store`、无 `content-length`；`x-workspace-download-skipped-symlinks` 为所有选中项跳过数之和。
- HEAD 与 GET 同判定，无响应体、零文件读取。

### 2.9 排除规则（`exclude`，v0.4.0）

`exclude` 可重复：`&exclude=node_modules&exclude=.git`。每个值是一个**段名**；扫描目录时，任何名字等于某个 `exclude` 值的条目（文件或目录）连同其子树被跳过，不进入归档、不计入上限。未传 `exclude` 时行为不变（全部包含）。默认排除列表由客户端决定并显式传入（`node_modules`、`.git`、`__pycache__`），宿主不设默认值。

- 适用单目录、多选；HEAD 与 GET 都按同一规则计算（影响条目数/总大小/跳过计数）。
- 响应头新增 `x-workspace-download-excluded: <n>`：**所有深度**上命中排除的条目个数（每个命中条目计 1，不含其子树内部）；无 `exclude` 时为 0；单文件下载（无扫描）不带该头。
- `exclude` 值必须是单个段名（不含 `/`、`\`、NUL），且不能是 `.` 或 `..`；非法值 → `400 invalid-params`。
- **排除只作用于扫描发现的子条目，不作用于显式选中的顶层 `path` 目标**（多选里显式点选的目录/文件即使名字与 `exclude` 相同也保留）。
- 名字匹配的排除**优先于**符号链接跳过计数：被排除的符号链接计入 `excluded`，不计入 `x-workspace-download-skipped-symlinks`。
- 被排除的条目不参与 `MAX_ENTRIES` / `MAX_TOTAL_BYTES` / 同名碰撞校验。

### 2.10 大目录预检（HEAD 统计头，v0.4.0）

`HEAD` 在 `kind=zip`（单目录或多选）时，除既有头外**额外返回**（仅在完成预扫描后）：

- `x-workspace-download-entries: <n>` —— 归档条目总数（文件 + 目录，与 `MAX_ENTRIES` 同口径；单目录下载**不含下载根自身**，多选含顶层条目与顶层文件）；
- `x-workspace-download-total-bytes: <n>` —— 归档内文件总字节数（与 `MAX_TOTAL_BYTES` 同口径，排除后）；
- `x-workspace-download-skipped-symlinks: <n>`（既有）；
- `x-workspace-download-excluded: <n>`（§2.9）。

**GET 也携带以上统计头**（HEAD 与 GET 同头：HEAD 就是 GET 的头 + 空 body）。超限 `413` 时预扫描提前失败，**没有任何统计头**。单文件下载（`kind=file` / `auto`→文件）不带任何 `x-workspace-download-*` 头。

客户端在 HEAD 预检后若 `entries > 5000` 或 `total-bytes > 1 GiB`（阈值客户端常量），先弹确认再触发 GET 下载；用户取消则不发起 GET。HEAD 仍为零文件读取（只扫描元数据）。

### 2.11 断点续传（`Range`，v0.5.0）

仅对**单文件下载**（`kind=file`，或 `kind=auto` 解析为文件）生效；目录 ZIP 忽略 `Range` 返回完整 200。

- 请求头 `Range: bytes=<start>-<end>`（也支持 `bytes=<start>-`、`bytes=-<suffix>`）。
- 文件响应头新增 `accept-ranges: bytes`（200、206、416 都带）。
- 合法且可满足：`206 Partial Content`，`content-range: bytes <start>-<end>/<total>`，`content-length: <end-start+1>`，`content-type: application/octet-stream`，`content-disposition` 同 200，`x-content-type-options: nosniff`、`cache-control: no-store`。正文只读该字节区间（流式）。
- 不可满足（`start >= total`，`end < start`，`bytes=-0`，空文件上的任何合法 Range）：`416`，`content-range: bytes */<total>`，错误体 `{ "error": "range-not-satisfiable", "message": ... }`（§2.6 新增错误码）。
- `end` 超出文件末尾时钳制到 `total-1`；单位大小写不敏感（`BYTES=…` 接受）；`bytes=-N` 中 `N >= total` 表示整个文件。
- 语法不合法或多段 `Range`（含逗号）：**忽略 `Range`，返回完整 200**（RFC 允许）。
- 空文件（total=0）：任何 `Range` 都按不可满足处理（416，`content-range: bytes */0`）。
- 既有约束不变：`MAX_FILE_BYTES` 仍按完整文件大小判断（大文件即使只请求一段也 413）；鉴权/围栏/会话作用域/HEAD 同判定不变。
- HEAD 带 `Range` 时返回与 GET 相同的 206 头、无 body。

### 2.12 目录明细列表（`kind=list`，v0.5.0）

`GET /api/workspace.download?sessionId=…&path=<dir>&kind=list` 返回 JSON 目录明细（含大小与修改时间），供下载页展示/排序：

```json
{
  "path": "<绝对路径>",
  "entries": [
    { "name": "docs", "type": "directory", "mtimeMs": 1700000000000 },
    { "name": "notes.md", "type": "file", "size": 1234, "mtimeMs": 1700000000000 }
  ],
  "truncated": false
}
```

- 目标必须是目录且**围栏在工作区内**（同 §2.3 目录规则；越界 `403 outside-workspace`，不存在 `404 not-found`，非目录 `409 not-directory`；不 follow symlink 判定目录）。
- **多 `path` + `kind=list` → `400 invalid-params`**；`kind=list` 忽略 `exclude` 与 `Range`（列表反映真实目录）。
- `path` 为规范绝对路径（`processPath`）；条目按**名称 code-point 序**；`type` 为 `file|directory|other`（符号链接按目标类型报告，与官方 `workspaceFiles.list` 同口径）；`size` 仅普通文件；`mtimeMs` 优先取后端 `fs.stat` 的 `mtimeMs`，当前后端 `FsInfo` 无该字段时对 host-backed 目标用宿主 `node:fs` stat 补齐，取不到则省略。
- 条目上限用 `maxEntries`（§2.13）；`truncated` 表示被截断。
- 鉴权同路由（Connection）；HEAD 返回同头无 body（`content-type: application/json`）；不产生 ZIP；响应带 `content-length`。
- 响应带 `cache-control: no-store`、`x-content-type-options: nosniff`；不带任何 `x-workspace-download-*` 头。

### 2.13 配置 `maxEntries`（v0.5.0）

profile patch 的 `- id: workspace-download` 行 `config.maxEntries`（整数 1..65535，默认 20000）覆盖 `MAX_ENTRIES`；非法值（0、负数、65536、非整数、字符串、null）warn 一次并用默认值。`MAX_FILE_BYTES` 与 `MAX_TOTAL_BYTES` 仍为常量。`maxEntries` 同时约束 ZIP 预扫描（单目录/多选）与 `kind=list` 的条目数；超限 `413` 的 `limit` 为生效的 `maxEntries`。

### 2.14 配置 `maxFileBytes` / `maxTotalBytes`（v0.6.0）

profile patch 的 `- id: workspace-download` 行 `config` 新增两个可选整数（默认值不变）：

| 字段 | 默认 | 约束 |
|---|---|---|
| `maxFileBytes` | 512 MiB（536870912） | 整数 1..2^53-1；非法（0、负数、非整数、字符串、null、>2^53-1）warn + 默认 |
| `maxTotalBytes` | 2 GiB（2147483648） | 整数 1..2^53-1；非法 warn + 默认 |

与 `maxEntries`（§2.13）同样贯穿所有相关判定（单文件 413 的 `limit`、ZIP 预扫描、`kind=list` 不受影响）。三者互相独立；`maxFileBytes` 仍按完整文件大小判断（Range 请求也一样）。

**ZIP32 夹取（v0.8.0）**：ZIP 响应是 classic ZIP（无 ZIP64），每个大小/偏移必须落在 32 位内。因此在 **ZIP 路径**（单目录与多选）上生效的上限为 `min(配置值, 4294967295)`（`0xffffffff`）；超限在预扫描阶段返回 `413`，`limit` 为夹取后的生效值——不会出现「200 已发出、流到一半才失败」。**单文件下载**（`kind=file`/`auto`→文件/`kind=deliverable`）不是 ZIP，不受此夹取，可用到配置值。

### 2.15 ZIP 压缩选项 `compression`（v0.6.0）

`compression=deflate`（默认）| `compression=store`。`store` 时 ZIP 条目以**不压缩（store / method 0）**写出（对已压缩文件更快、CPU 更省）；单目录与多选都生效。**任何 kind 都校验值**：非法值 → `400 invalid-params`（`compression` 空值或缺省 = `deflate`）；但只有 ZIP 响应执行 `store`（`kind=list`/`file`/`deliverable` 忽略其效果）。HEAD 与 GET 同判定。ZIP 仍是合法归档（`unzip -t` 通过）。

### 2.16 交付物下载 `kind=deliverable`（v0.6.0）

下载「交付物（presented files）」卡片或「变更文件审查」列表里的文件：

```
GET|HEAD /api/workspace.download?sessionId=<id>&seq=<n>&index=<n>&source=presented|changed&kind=deliverable
```

- `source=presented`：按 `sessionQuery.readEvent({sessionId, seq, before:0, after:0})` 找到该事件的 `deliverables/presented` 数据，取 `files[index].path`；
- `source=changed`：按 `workspaceChanges.summary(sessionId, seq)` 取 `files[index].path`，工作区根为 `summary.cwd`；
- `kind=deliverable` 时 **`path` 不要求**（传了也忽略）；`exclude`/`compression` 忽略；`Range` 生效；
- 解析出的路径按**单文件下载**语义（预览权限、`maxFileBytes`、Range 可用）返回；目标是目录/symlink/other → `409 not-regular-file`（附 `kind`）；
- 事件/索引/文件不存在或事件类型/数据不合法 → `404 not-found`；`source` 缺失/非法、`seq`/`index` 缺失或非安全整数 → `400 invalid-params`；未知会话仍按 §2.2 返回 `404 session-not-found`；所需服务（`sessionQuery` 或 `workspaceChanges`）未挂载 → `500 read-failed`；
- `source=presented` 的工作区根用 `readEvent().session.cwd ?? §2.2 root`；`source=changed` 用 `summary.cwd ?? §2.2 root`；
- 鉴权同路由（Connection）；响应头同单文件下载（`content-disposition` 用解析出的文件名）。

### 2.17 客户端配置（`precheckEntries` / `precheckBytes` / `compression`，v0.9.0）

profile patch 的 `- id: workspace-download` 行 `config` 新增三个可选字段，宿主经 boot marker（§4.1）下发给浏览器半：

| 字段 | 默认 | 约束 | 作用 |
|---|---|---|---|
| `precheckEntries` | 5000 | 正整数（1..2^53-1）；非法 warn + 默认 | 大目录确认的条目阈值（§2.10 / §4.7） |
| `precheckBytes` | 1073741824（1 GiB） | 正整数（1..2^53-1）；非法 warn + 默认 | 大目录确认的字节阈值 |
| `compression` | `deflate` | `deflate` \| `store`；非法 warn + 默认 | ZIP 默认压缩；浏览器端本地偏好（用户手动切换）优先 |

- boot marker 变为 `{ filesTree, precheckEntries, precheckBytes, compression }`（`__DSH_WORKSPACE_DOWNLOAD__` 全局）；改配置后经 HMR 生效、无需重启。
- 非法值回退默认并 warn；告警经 `logger.warn` 且镜像 `console.warn('[workspace-download] …')`，进入宿主日志。
- `compression` 配置只是**客户端默认**：宿主路由的默认仍是 `deflate`（客户端不带 `compression` 参数时）；`precheck*` 只影响客户端是否弹确认，不影响宿主上限。

## 3. ZIP 规范

- 格式：标准 ZIP（`application/zip`），deflate 压缩，支持 UTF-8 文件名（通用标志位 bit 11）。
- 条目名：相对下载目录的 POSIX 路径（`/` 分隔），目录条目以 `/` 结尾且大小为 0。
- 顺序：目录优先、同层按名字排序（稳定、可重复）。
- 空目录：必须出现条目。
- 中文/特殊字符文件名必须能被 `unzip`、`7z`、Windows 资源管理器正确还原。
- 流式：不把整个归档读进内存；边读边写。

## 4. 浏览器端契约

### 4.1 入口

浏览器半有两种模式，由 `config.filesTree` 选择（默认 `safe`，见 `docs/configuration.md`）。

**safe（默认）**

| 入口 | 槽位 | owner props | 行为 |
|---|---|---|---|
| 预览工具栏 | `sidebar.right.tab.document.actions` | `{ absolutePath }` | `kind=file` 下载当前文件 |
| 独立「下载」页 | `ctx.sidebarRightTabs.register({ kind: 'workspaceDownload', priority: 'extension' })` + `sidebar.right.pane.tab` 槽位 | — | 面包屑 + 目录列表 + 每行下载 |

官方文件树**不被改动**。

**takeover（可选）**

在上面的基础上，用本插件注册的 `kind: 'files'`（`priority: 'extension'`）接管官方文件树：

| 入口 | 实现 | 行为 |
|---|---|---|
| 树头部下载按钮 | 接管后的 `files` body **自绘** | 有选中目录 → 下载选中目录（`kind=zip`）；无选中 → 下载工作区根 |
| 树行下载按钮 | 接管后的 `files` body **自绘** | 目录 → 该目录 ZIP；文件 → 原文件 |
| 树头部「最近下载」 | 接管后的 `files` body **自绘**（v0.9.0） | 与下载页同一 `Menu`（当前会话记录、整行重试、footer 清空） |
| 树内排序/修改时间 | 接管后的 `files` body **自绘**（v0.9.0） | 与下载页同一排序控件（名称/大小/修改时间、升降序、目录优先）与行内 mtime |
| 树头部「下载选项」 | 接管后的 `files` body **自绘**（v0.9.0） | 与下载页同一 `OptionsPanel`（压缩开关） |

**关键约束（2026-12-16 事故的直接原因）**：接管时**不得声明** `sidebar.right.tab.files.actions` —— 该槽位由官方 `ui-sidebar-files` 声明，重复声明会让官方包激活失败并导致整页无法启动。接管后的树只 `renderSlot` 该槽位以承载第三方入口（如 `ui-open-in-app`），**不写 `children` 声明**。

**修订记录（2026-12-16，P2-6）**：原 4.1 把「文件树头部」写成由 `sidebar.right.tab.files.actions` 槽位提供、下载固定工作区根；v1.1 改为接管 `files` 类型并自绘头部按钮（跟随选中目录），槽位仍被渲染承载第三方入口。用户可见结果不变。

### 4.2 下载动作

1. 组装 document-relative URL（`api/workspace.download?...`，**不要**以 `/` 开头，以支持子路径挂载）。
2. `HEAD` 预检：非 2xx 时**按状态码映射**为可读文案并展示错误，**不触发下载**。（HEAD 无响应体，见 2.7；客户端可防御性地尝试解析 JSON，但主路径是状态码映射。代价是 409 的两个 `kind` 无法区分，都显示「目标类型不支持下载」。）
3. 2xx：用 `<a href download>` 交给浏览器下载管理器（不在 JS 内缓冲）。
4. 按钮状态：`idle` / `downloading` / `error`，`aria-busy`，错误可读且可重试。

**修订记录（2026-12-16，P2-1）**：原「解析错误体」与 2.7「HEAD 无响应体」不可能同时满足，契约按 HTTP 语义改写。

### 4.3 文案

- locale 命名空间 `workspace-download`，中英双语，`ctx.locale.register(NS, { zh, en })`。
- 所有图标按钮必须有 `aria-label` 与 `title`。
- 交付物/变更审查下载动作（v0.6.0）：owner 的 `pending`（原生打开进行中）与自身下载中一样呈现忙碌态（`aria-busy="true"`、禁用）；`available` 不用于禁用（下载不依赖桌面）。

### 4.4 健壮性

- 客户端 `apply` 与宿主 `apply` 均**不得抛异常**（启动全有全无）。
- 缺失依赖服务时：宿主半不注册路由并记录 warn；浏览器半不注册槽位。

### 4.5 最近下载菜单（v0.7.0）

**形态**：下载页头部时钟图标（`IconClockOutlineRegular`，`data-workspace-download="recent-toggle"`）是官方 `primitives.Menu` 的 anchor；点击打开 portal 浮层（`portal: true, dense: true, align: 'end'`）。浮层行来自 Menu 的 `children`，底部 `footer` 只有一项「清空记录」（`danger: true`，`IconCloseOutlineRegular`）。

- **行**：图标（交付物图标 / 文件夹 / `FileTypeIcon`）+ 名称（单文件或目录名；多选显示「N 项」）+ 相对时间（`primitives.relativeTime` + 官方 `time.*` 文案：刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 / N 年前；缺时间戳不显示；原语不可用时回退绝对时间 `YYYY-MM-DD HH:mm`）+ 失败标记（错误色文字「失败」+ tooltip 显示原因）。
- **成功行不显示状态文字**；`title` = 绝对时间 + 「点击重试下载」。
- **整行 = 重试**：点击行（或 Enter/Space）= 以该记录的 `/paths`、`kind`、`deliverable`、`compression`、`exclude` 走下载页的共享 `useDownloadAction`（HEAD 预检 + anchor）；点击后菜单关闭；重试失败时错误显示在页面顶部（带「关闭」按钮），不再只在行内。
- **清空**：只做**全部清除**（不做单条删除）；点「清空记录」= 清空**当前会话**的记录并关闭浮层。
- **会话隔离**：只显示当前会话的记录；其他会话的记录不显示、不清除；每会话最多 10 条（最新在前）；成功与失败都保留。
- **空状态**：无记录时浮层显示「还没有下载记录」，`footer` 为空（不显示清空）。
- **相对时间刷新**：菜单打开期间每 30 秒刷新一次 `now`（关闭时不计时）。
- 无障碍：整行是 `role="menuitem"` 的 `<button>`，`aria-label` 含名称（失败时含原因）；清空项由 Menu 的 `menuitem` 渲染。

### 4.6 列表缓存与「刷新失败」（v0.7.0）

- `DETAIL_CACHE`：按 `sessionId + path` 缓存 `kind=list` 明细；**TTL 30 秒**（过期即丢弃）；**容量上限 100 条**（超限淘汰最旧）。只有成功响应才写缓存。
- 再次打开目录/刷新时先展示缓存、后台刷新（stale-while-revalidate）；同一目录的 ready 列表在刷新期间保持显示，不闪「正在读取」。
- **刷新失败**：已有 ready 结果时保留旧列表并显示「刷新失败，显示的是上次结果」+ **重试按钮**（下载页 `data-workspace-download="stale"`；树 `data-files-row="stale"`），不闪空；首次加载失败仍显示错误块 + 重试。

### 4.7 客户端设置与选项面板（v0.9.0）

- **设置来源**：浏览器半读 boot marker（`__DSH_WORKSPACE_DOWNLOAD__`）的 `precheckEntries`/`precheckBytes`/`compression`（缺省回退默认；`config` 作为单测回退）。`apply` 把它们存为客户端设置；`needsPrecheckConfirmation` 用生效阈值。
- **预检阈值**：HEAD 预检统计 `entries > precheckEntries` 或 `totalBytes > precheckBytes` 时弹确认；边界相等不弹。
- **默认压缩**：`compressionPreference` 在无本地偏好时取配置默认；用户在选项面板切换后写入 `localStorage`，此后本地偏好优先。
- **选项面板**：下载页与接管树各有一个「下载选项」按钮（`IconSlidersTwoOutlineRegular`，`data-workspace-download="options-toggle"`）打开 `OptionsPanel`（`data-workspace-download="options-panel"`），内含「不压缩（ZIP store，更快）」开关（`data-compression="store"`）。**「排除规则」面板（盾牌）只含排除项**，不再含压缩开关。
- **树排序/修改时间**：接管树与下载页共用排序（`SORT_KEYS`、`SortControl`）：名称/大小/修改时间、升降序、目录优先；树行显示 `dshwd-size` 与 `dshwd-mtime`（`data-files-mtime`）。树工具行（`data-files-tools`）里过滤框 + 排序控件并排。
- **树头部最近下载**：接管树头部同样渲染 `RecentDownloads`（同一 `Menu`、当前会话记录、整行重试、footer 清空）；重试的确认弹窗与错误条由树体在根部渲染。


## 5. 验收标准（QA 与 Lead 共用）

见 `TASKS.md` 的「验收」小节与最终报告；核心项：

1. 预览页下载当前文件成功，中文文件名正确。
2. 文件树头部下载整个工作区 ZIP，`unzip -t` 全通过。
3. 「下载」页可打开、面包屑导航、文件行下载原文件、目录行下载 ZIP。
4. 匿名 401、跨站 403、越界目录 403。
5. 超限 413，不 OOM、不静默截断。
6. 坏参数/坏路径不导致宿主崩溃，插件加载失败不影响启动。
7. 中英文文案与 aria 属性齐全。
8. `dsh --dump-config` 无告警；真实 profile 安装后刷新即生效。
