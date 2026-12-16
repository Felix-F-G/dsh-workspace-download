# SPEC — dsh-workspace-download v1.0

> 冻结的接口契约。host-dev 与 client-dev 都以本文件为准；改契约必须先改这里并在任务板留痕。

## 1. 目标

在 DSH Web 右侧栏为「工作区文件」补充**下载**能力：

1. 下载单个文件（流式，不占内存）。
2. 下载文件夹（流式 ZIP，任意文件夹，不只是工作区根）。
3. 三个入口：文件树头部、预览工具栏、独立「下载」页。

非目标（v1.0 明确不做）：文件树行级下载、断点续传、批量多选、`.git` 排除规则、写操作。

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
| `path` | 是 | 非空、无 NUL；绝对路径或相对工作区根的路径 |
| `kind` | 否 | `auto`（默认，按目标类型决定）\| `file` \| `zip` |

参数非法一律 `400`，错误体见 2.6。

### 2.2 会话作用域解析

```
root = ctx.sessions.get(sessionId)?.header?.cwd
     ?? (await ctx.sessionPersistence?.stat(sessionId))?.header?.cwd
     ?? ctx.sandboxPolicy.workspaceRoot
```

会话不存在 → `404 session-not-found`。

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

### 2.5 上限（v1.0 常量，不做配置项）

| 常量 | 值 | 超限行为 |
|---|---|---|
| `MAX_FILE_BYTES` | 512 MiB | `413 too-large`（下载前判断 stat.bytes） |
| `MAX_ENTRIES` | 20000 | `413 too-large`（预扫描后判断） |
| `MAX_TOTAL_BYTES` | 2 GiB | `413 too-large`（预扫描后判断） |
| `READ_CHUNK_BYTES` | 1 MiB | 流式读取窗口 |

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
| `too-large` | 413 | 超上限（附 `limit`） |
| `read-failed` | 500 | 读取失败（附安全化的 message） |

错误响应不得泄漏宿主绝对路径以外的敏感信息；不得包含堆栈。

### 2.7 HEAD

与 GET 走同一校验与头计算，**不产生响应体**；ZIP 的 `content-length` 未知时省略该头。

## 3. ZIP 规范

- 格式：标准 ZIP（`application/zip`），deflate 压缩，支持 UTF-8 文件名（通用标志位 bit 11）。
- 条目名：相对下载目录的 POSIX 路径（`/` 分隔），目录条目以 `/` 结尾且大小为 0。
- 顺序：目录优先、同层按名字排序（稳定、可重复）。
- 空目录：必须出现条目。
- 中文/特殊字符文件名必须能被 `unzip`、`7z`、Windows 资源管理器正确还原。
- 流式：不把整个归档读进内存；边读边写。

## 4. 浏览器端契约

### 4.1 三个入口

| 入口 | 槽位 | owner props | 行为 |
|---|---|---|---|
| 文件树头部 | `sidebar.right.tab.files.actions` | `{ absolutePath }` | `kind=zip` 下载当前显示目录 |
| 预览工具栏 | `sidebar.right.tab.document.actions` | `{ absolutePath }` | `kind=file` 下载当前文件 |
| 独立「下载」页 | `ctx.sidebarRightTabs.register({ kind: 'workspaceDownload', priority: 'extension' })` + `sidebar.right.pane.tab` 槽位 | — | 面包屑 + 目录列表 + 每行下载 |

### 4.2 下载动作

1. 组装 document-relative URL（`api/workspace.download?...`，**不要**以 `/` 开头，以支持子路径挂载）。
2. `HEAD` 预检：非 2xx 时解析错误体并展示错误，**不触发下载**。
3. 2xx：用 `<a href download>` 交给浏览器下载管理器（不在 JS 内缓冲）。
4. 按钮状态：`idle` / `downloading` / `error`，`aria-busy`，错误可读且可重试。

### 4.3 文案

- locale 命名空间 `workspace-download`，中英双语，`ctx.locale.register(NS, { zh, en })`。
- 所有图标按钮必须有 `aria-label` 与 `title`。

### 4.4 健壮性

- 客户端 `apply` 与宿主 `apply` 均**不得抛异常**（启动全有全无）。
- 缺失依赖服务时：宿主半不注册路由并记录 warn；浏览器半不注册槽位。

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
