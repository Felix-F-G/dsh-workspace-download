# 配置

插件在 profile 的 `cordis.patch.yml` 里按行配置。没有配置时是**安全模式**。

```yaml
- id: workspace-download
  config:
    filesTree: safe       # 默认；官方文件树保持原样
```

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
