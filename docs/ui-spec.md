# UI 规范 — 右侧栏下载界面

> 目标：插件 UI 看起来和 DSH 自带界面是同一套设计，而不是"外挂"。所有取值都从官方实现里抄来，不臆造。

## 1. 设计令牌（CSS 变量，全部来自 DSH 主题）

| 用途 | 变量 |
|---|---|
| 主文本 | `--dsw-alias-label-primary` |
| 次要文本 | `--dsw-alias-label-secondary` |
| 弱化文本 / 图标 | `--dsw-alias-label-tertiary` |
| 错误文本 | `--dsw-alias-label-error` |
| 链接 | `--dsw-alias-link` |
| 分隔线 | `--dsw-alias-border-l3`（`.5px solid`） |
| 行悬停 | `--dsw-alias-interactive-bg-hover` |
| 行按下 / 选中 | `--dsw-alias-interactive-bg-active` |
| 面板底色 | `--dsw-alias-bg-base` |
| 圆角 | `--dsw-radius-md`（行）/ `--dsw-radius-sm`（工具按钮） |
| 字号 | `var(--dsh-content-font-size-secondary, 13px)`；说明文字 12px |

**禁止**写死颜色（`#fff`、`rgb(...)`），禁止自定义字体族——跟随主题即自动适配深色模式。

## 2. 结构尺寸（抄自官方 `ui-sidebar-files`）

| 元素 | 规格 |
|---|---|
| 根容器 | `height:100%; display:flex; flex-direction:column; line-height:1.5` |
| 头部行 | 高 **38px**，`padding: 0 6px 0 16px`，`border-bottom: .5px solid var(--dsw-alias-border-l3)`，`gap:4px` |
| 内容区 | `flex:auto; min-height:0; overflow:auto; padding:8px 0 8px 8px; scrollbar-gutter:stable` |
| 行 | `padding:5px 10px`，`border-radius: var(--dsw-radius-md)`，`gap:6px`，`width:100%`，`text-align:left`，无边框、透明背景 |
| 行悬停 | `background: var(--dsw-alias-interactive-bg-hover)` |
| 层级缩进 | 每层 `padding-left: 18px` |
| 工具按钮 | `28px × 28px`，`padding:6px`，圆角 `--dsw-radius-sm`，图标 15px，悬停 `--dsw-alias-interactive-bg-hover` + 主文本色 |
| 状态行 | `padding:3px 10px`，12px，弱化色；空/错误状态整块 `padding:12px 10px` |
| 文件名 | `white-space:nowrap; text-overflow:ellipsis; overflow:hidden; min-width:0` |

## 3. 组件（用官方原语，不要手写按钮）

来自 `@deepseek-ai/dsh-client-ui-primitives`（shell 预置，直接 `require`）：

- `PathLabel`：头部显示工作区/当前目录路径（自带目录弱化、末段主色、超长左侧渐隐）。
- `FileTypeIcon`：文件行图标；`classifyFileType(name)` 给 kind。目录用文件夹图标。
- `Button`：文字按钮（`size: 'sm'`）。
- `Tooltip`：图标按钮的提示。
- `StateDot`：状态点（下载中/失败）。
- `Menu`：需要下拉时用（例如「下载」按钮的多选）。

图标：`IconDownloadOutlineRegular`、`IconRefreshOutlineRegular`、`IconChevronRightOutlineRegular`（展开箭头，若存在）、`IconFolderOutlineRegular`、`IconPauseOutlineRegular`。**取用前先确认导出存在**，不存在则退回文字或 `FileTypeIcon`。

## 4. 样式注入方式

单文件 bundle 没有构建期 CSS module，按官方同样的做法在 factory 内注入一次：

```js
const tagId = 'dsh-workspace-download/ui.css'
if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) === null) {
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-workspace-download'
  tag.dataset.pluginCss = tagId
  tag.textContent = css
  document.head.appendChild(tag)
}
```

类名统一前缀 `dshwd-`，避免与官方 CSS module 的 hash 类名冲突。

## 5. 两个界面

### 5.1 文件树（接管官方 `files` 类型，kind = `files`，band = `extension`）

- 头部：`PathLabel`（当前选中目录或工作区根）+ 右侧工具：刷新、自动刷新开关、**下载**按钮。
- 行：目录行 = 展开箭头 + 文件夹图标 + 名称 + 悬停下载图标；文件行 = 文件类型图标 + 名称 + 悬停下载图标。
- 交互：
  - 点目录行 → 选中该目录（`aria-selected`、`interactive-bg-active` 背景）并展开/收起；
  - 点文件行 → 在预览 tab 打开（`tab.actions.openResource(fileAddressFor(...))`）；
  - 悬停显示下载按钮：目录 → 该目录 ZIP；文件 → 该文件；
  - 头部「下载」按钮：有选中目录时下载选中目录，否则下载工作区根；文案随之变化。
- 状态：无工作区、加载中、空目录、截断、读取失败（每行错误说明 + 重试）、被跳过的符号链接（若有）。
- 保留官方行为：展开时拉取、刷新、自动刷新（`remote.workspaceFiles.changes` 流）、滚动位置恢复。

### 5.2 独立「下载」页

- 头部：`PathLabel` 显示当前目录 + 「重新读取」工具按钮。
- 面包屑：每个祖先是一个可点 chip，当前目录 `aria-current="page"`。
- 列表：目录优先、按名排序；行同 5.1 的行规格（图标 + 名称 + 下载按钮），目录行可点进入。
- 空/加载/错误状态：整块居中说明 + 「重试」按钮，不要裸露的 `<ul>` 默认样式。

## 6. 可访问性

- 所有图标按钮：`aria-label` + `title`（用 locale 文案）。
- 下载中：`aria-busy="true"`；错误：`role="alert"`。
- 目录行展开状态：`aria-expanded`。
- 键盘：行是原生 `<button>` 或在 `tabindex=0` 元素上响应 Enter/Space。

## 7. 文案

沿用 `workspace-download` 命名空间；新增键（zh / en 都要）：
`tree.title`、`tree.downloadSelected`、`tree.downloadWorkspace`、`tree.selectFolder`、`tree.expand`、`tree.collapse`、`tree.autoRefresh.enable`、`tree.autoRefresh.disable`、`tree.empty`、`tree.truncated`、`tree.error`、`tree.retry`、`tree.noWorkspace`、`tree.skippedLinks`。
