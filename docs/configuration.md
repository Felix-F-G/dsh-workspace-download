# 配置

插件在 profile 的 `cordis.patch.yml` 里按行配置。没有配置时是**安全模式**。

```yaml
- id: workspace-download
  config:
    filesTree: safe       # 默认；官方文件树保持原样
```

## `maxEntries`

| 值 | 行为 |
|---|---|
| 整数 1..65535（默认 20000） | ZIP 预扫描（单目录/多选）与 `kind=list` 的条目上限；超限 413 的 `limit` 为生效值 |
| 缺省 | 20000 |
| 非法（0、负数、65536、非整数、字符串、null） | 回退默认 20000；告警走插件 `logger.warn`，并镜像到 `console.warn`（`[workspace-download] …`，进入宿主 stderr / `dsh.log`） |

`MAX_FILE_BYTES`（512 MiB）与 `MAX_TOTAL_BYTES`（2 GiB）为默认值。

## `maxFileBytes` / `maxTotalBytes`（v0.6.0）

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxFileBytes` | 536870912（512 MiB） | 单文件下载上限（按完整文件大小判，Range 请求也同样）；413 的 `limit` 为生效值；作为 ZIP 内顶层文件上限时夹取到 `4294967295` |
| `maxTotalBytes` | 2147483648（2 GiB） | 目录/多选 ZIP 的总大小上限；413 的 `limit` 为生效值；ZIP 路径夹取到 `4294967295`（classic ZIP32） |

取值：整数 `1..9007199254740991`；缺省用默认；非法（0、负数、非整数、字符串、null）回退默认。三者（`maxEntries`/`maxFileBytes`/`maxTotalBytes`）互相独立。

## `precheckEntries` / `precheckBytes`（v0.9.0）

| 字段 | 默认 | 说明 |
|---|---|---|
| `precheckEntries` | 5000 | 下载页/树在 HEAD 预检发现条目数超过该值时先弹确认；正整数（1..2^53-1），非法 warn + 默认 |
| `precheckBytes` | 1073741824（1 GiB） | 预检总字节超过该值时先弹确认；正整数（1..2^53-1），非法 warn + 默认 |

## `compression`（v0.9.0）

| 值 | 行为 |
|---|---|
| `deflate`（默认） | ZIP 默认压缩；无本地偏好时生效 |
| `store` | ZIP 默认不压缩（与下载页「不压缩」开关等效的默认值） |
| 非法值 | warn + `deflate` |

> 用户在选项面板手动切换后写入 `localStorage`，**本地偏好优先于配置默认**。`compression` 只是客户端默认：宿主路由在客户端不带 `compression` 参数时仍默认 `deflate`。
> 三个字段与 `filesTree` 一样经 boot marker 下发、改 patch 后 HMR 生效（无需重启）。非法值的告警走 `logger.warn` 并镜像 `console.warn`（`[workspace-download] …`），进入宿主日志。

## `filesTree`

| 值 | 行为 |
|---|---|
| `safe`（默认） | **不改动**官方工作区文件树。下载能力来自：文件树头部「下载整个工作区」按钮、文件预览工具栏「下载」按钮、以及独立的「下载」页（目录浏览 + 每行下载 + 选中下载）。 |
| `takeover` | 用本插件的文件树**接管**官方 `files` 类型：树内每行带下载按钮，点目录行选中后头部按钮下载该目录。禁用插件或改回 `safe` 即恢复官方树。 |

### 为什么默认不是 `takeover`

DSH 的浏览器端启动是**全有全无**的：任何一个客户端插件在注册期抛错，整页都会停在
`Failed to load plugins`。2026-12-16 就发生过一次——接管树重复声明了官方树已经声明的
`sidebar.right.tab.files.actions` 槽位，槽位运行时抛
`slot "…" is already declared (by …)`，导致整个页面无法进入。

该缺陷已修复（`650a7b9`）并加了回归测试（`test/client/compat.test.mjs`：把官方
`ui-sidebar-files` 的 bundle 和我们的 bundle 装进同一个组合，两种加载顺序都必须激活成功，
并断言我们**从不声明**那个槽位）。但"页面起不来"的代价太大，所以接管做成显式选项：

- 默认 `safe`：装上即用，没有页面级风险；
- 想要树内下载时再切 `takeover`，切换方式是改 profile patch 里这一行的 `config.filesTree`，然后刷新页面。

## 启用 `takeover` 的步骤

```sh
# ~/.dsh/profiles/web/cordis.patch.yml
- id: workspace-download
  config:
    filesTree: takeover
```

改完保存，HMR 会重载插件行；刷新浏览器页面后生效。回退把值改回 `safe` 或删掉 `config` 即可。

### 配置怎么传到浏览器

客户端 bundle 的启动图（`__DSH_BOOT__`）**不携带 config**，客户端插件的 `apply(ctx, config)` 拿不到宿主配置，
所以这个开关走的是宿主 → 页面的启动注入（与官方 `ui-theme` 的调色板同一机制）：

1. 宿主半在 `apply(ctx, config)` 里读 `config.filesTree`（只接受 `safe` / `takeover`，缺省 `safe`，
   其它值按 `safe` 处理并 warn）；
2. 宿主半通过 `webserver/index-inject` 推一行 `kind: 'global'`，页面把它渲染成 `<head>` 里的
   `<script>globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"…","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}</script>`，
   该经典内联脚本在 `type="module"`（defer）的 shell 模块与客户端 bundle 之前执行；
   每次渲染 index 都会重新收集这一行，所以改 patch 后刷新页面即可看到新值（无需重启实例）；
3. 客户端 `apply` 同步读取 `globalThis.__DSH_WORKSPACE_DOWNLOAD__?.filesTree`：
   `'takeover'` 才注册接管树，其余一律 `safe`（保留 `config` 形参只作单测/动态加载兜底）。

两种模式下页面都会注入该标记（`safe` 也注入 `{"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}`），便于验证。
客户端还会暴露只读的 `globalThis.__DSH_WORKSPACE_DOWNLOAD_STATE__ = { filesTree, takeover }`
（`takeover` 表示接管是否真的注册成功），可用于页面内断言：

```js
// 浏览器控制台 / e2e 断言
__DSH_WORKSPACE_DOWNLOAD__        // { filesTree: 'safe' | 'takeover' }
__DSH_WORKSPACE_DOWNLOAD_STATE__  // { filesTree, takeover: boolean }
```
