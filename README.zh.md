# dsh-workspace-download

[![ci](https://github.com/Felix-F-G/dsh-workspace-download/actions/workflows/ci.yml/badge.svg)](https://github.com/Felix-F-G/dsh-workspace-download/actions/workflows/ci.yml)

[English](README.md) | 中文

给 DeepSeek Harness Web 右侧栏的「工作区文件」补上下载能力：单文件直接流式下载，文件夹在宿主侧打包成流式 ZIP。无需构建、无运行时依赖。

## 它加了什么

| 位置 | 能力 |
|---|---|
| 文件预览工具栏 | **下载** —— 下载当前预览的文件 |
| 右侧栏 → **下载** 页 | 面包屑 + 目录列表 + 每行下载：文件直接下、文件夹打 ZIP —— **任意文件夹**都能下。带过滤框、多选批量下载、排除规则 |
| 任意位置（树或下载页） | 勾选若干文件/文件夹 → **下载选中** 打成一个 ZIP（`selection.zip`）；只勾一个文件则下载该文件本身 |
| 工作区文件树（可选开启） | 开 `filesTree: takeover` 后，树内每行带下载按钮，点目录行选中后头部按钮下载该目录 |

「下载」页从右侧栏的引导页（tab 条上的 `+`）进入。

### 功能一览

- **多选批量下载**：在树或下载页勾选若干文件/文件夹，一次打成一个 ZIP；顶层同名冲突会给出可读提示；重复拼写/重叠按宿主去重规则处理（v0.4.0）。
- **过滤**：下载页/树过滤框按名称筛选当前目录（不区分大小写、纯客户端、不发请求）。
- **排除规则**：打包时默认排除 `node_modules`、`.git`、`__pycache__`，可逐个开关或自定义段名（存 `localStorage`）。
- **大目录确认**：预计超过 5000 个条目或 1 GiB 时，先弹确认再下载（依据 HEAD 预检统计头）；阈值可用 `precheckEntries` / `precheckBytes` 配置（v0.9.0）。
- **断点续传**：单文件下载返回 `accept-ranges: bytes` 并支持 `Range` 请求，下载中断后可续传（浏览器自动处理）（v0.5.0）。
- **大小、修改时间与排序**：下载页与接管树每行显示大小与修改时间，可按 名称 / 大小 / 修改时间 升序或降序排序（目录始终在前）（v0.5.0；树内排序 v0.9.0）。
- **`maxEntries` 配置**（v0.5.0）：`config.maxEntries`（整数 1..65535，默认 20000）约束 ZIP 预扫描与目录明细。
- **`maxFileBytes` / `maxTotalBytes` 配置**（v0.6.0）：`config.maxFileBytes`（默认 512 MiB）/ `config.maxTotalBytes`（默认 2 GiB）覆盖单文件与目录总大小上限；ZIP 路径的生效上限夹取到 classic ZIP32 的 4 GiB（`0xffffffff`），超限预扫描直接 413。
- **不压缩（store）模式**（v0.6.0）：`compression=store` 让 ZIP 条目以 method 0 写出；下载页「下载选项」面板（v0.9.0）有开关，`config.compression` 可设默认值。
- **交付物下载**（v0.6.0）：交付物卡片（presented files）与变更文件审查行有「下载」动作（`kind=deliverable`）。
- **最近下载**（v0.7.0）：下载页与接管树头部的时钟图标打开原生 `Menu` 菜单，显示当前会话最近 10 次下载（图标 + 名称 + 相对时间 + 失败标记）；整行点击重试，footer「清空记录」清空当前会话；成功与失败都保留。
- **列表缓存与刷新失败降级**（v0.7.0）：`kind=list` 明细缓存 30 秒/100 条；刷新失败保留旧列表并显示「刷新失败，显示的是上次结果」+ 重试按钮（v0.8.0）。
- **`deliverable` 动作 `pending`**（v0.7.0）：owner 的 `pending` 时按钮忙碌/禁用。
- **配置**：`filesTree`、`maxEntries`、`maxFileBytes`、`maxTotalBytes`、`precheckEntries`、`precheckBytes`、`compression`；改 patch 后 HMR 生效（无需重启）；非法值回退默认并告警（宿主日志可见）。

### 两种模式

插件默认是**安全模式**：官方工作区文件树保持原样，浏览器端出任何问题都不会让你进不去界面。
「接管文件树」——用本插件的树替换官方 `files` 类型、换取树内行级下载——需要显式开启：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: workspace-download
  config:
    filesTree: takeover
```

为什么默认关闭、怎么改回去，见 [docs/configuration.md](docs/configuration.md)。

## 安装

> GitHub 仓库名是 **dsh-workspace-download**；npm 包名是 **dsh-workspace-transfer**（npm 拒绝含 "download" 的包名）；Gitee 远端路径是 `dsh-file-download`。
> 要求 DSH `>=0.2.1-rc.3 <0.4.0-0`（`engines.dsh`）；已在 0.2.1-rc.3 与 0.3.0-rc.2/rc.3 上验证。

```sh
# 从 npm 装（发布名 dsh-workspace-transfer）
dsh plugin --profile web add dsh-workspace-transfer

# 本地目录
dsh plugin --profile web add link:/绝对路径/dsh-workspace-download

# GitHub / Gitee 仓库
dsh plugin --profile web add git+https://github.com/Felix-F-G/dsh-workspace-download.git
dsh plugin --profile web add git+https://gitee.com/felix-f-g/dsh-file-download.git
```

装完刷新 Web 页面即可。正常 Web profile 下宿主行通过 HMR 加载，不需要重启。卸载：

```sh
dsh plugin --profile web remove dsh-workspace-transfer
```

包刻意不带构建步骤：`client/client.js` 是手写的 DSH 客户端 bundle，安装过程不会执行任何构建脚本。

## 安全

- **鉴权用宿主的，插件不自造。** 下载路由是共享 `/api` 通道上的 exact Fetch route（`ctx.connection.fetch.register`），cookie 鉴权、Host/Origin 校验、owner Peer 准入全部由 Connection 完成。匿名请求 `401`，跨站请求 `403`。
- **文件夹必须留在会话工作区内。** 越界目录一律 `403`；单文件与「预览」同权限。
- **不会顺着符号链接逃逸。** ZIP 遍历中遇到的符号链接跳过，并在响应头 `x-workspace-download-skipped-symlinks` 计数。
- **有上限。** 单文件 512 MiB，单个归档 2 GiB / 20000 条目，超限返回 `413`，不静默截断。
- **全流式。** 文件与归档都不会整包进内存，也不会在页面里缓冲。

## 路由契约

```
GET|HEAD /api/workspace.download?sessionId=<id>&path=<path>&kind=auto|file|zip
```

参数、状态码、错误码、响应头与 ZIP 规则见 [SPEC.md](SPEC.md)。

## 兼容性

在 DeepSeek Harness `0.2.1-rc.3`（Web profile）上验证。客户端半边依赖右侧栏相关包（`@deepseek-ai/dsh-client-ui-sidebar-right` / `-files` / `-documentpreview`），出厂 Web profile 已自带。

## 开发

```sh
node --test 'test/**/*.test.mjs'     # 单测与客户端契约测试
./scripts/qa-boot.sh start           # 隔离宿主，127.0.0.1:46050（DSH_HOME=.qa/home）
./scripts/qa-e2e.sh                  # 端到端套件
```

隔离实例不会碰真实 `~/.dsh`。本容器里 `pnpm` 必须带 `--store-dir`（默认 store 在工作区外）。

## 已知限制（v0.9.0）

- 树内行级下载、树内排序/修改时间与最近下载入口需要开启 `filesTree: takeover`（默认 `safe` 不动官方树，用「下载」页或树头部的整工作区下载）。
- 断点续传只对单文件生效；目录 ZIP 始终整体流式返回、忽略 `Range`。
- ZIP 是 classic ZIP（无 ZIP64）：ZIP 路径的生效大小上限夹取到 4 GiB（`4294967295`）；`maxEntries` / `maxFileBytes` / `maxTotalBytes` 可配置（**单文件**不受 4 GiB 夹取）。
- 没有「只打包不下载」；尚未发 npm / 市场（私有 Gitee 仓库），GitHub 镜像待定；无 CI。

## 许可

MIT

## 维护

发版、回滚、排障、改包名清单见 [docs/maintenance.md](docs/maintenance.md)；配置见 [docs/configuration.md](docs/configuration.md)；事故与硬规则见 [docs/lessons.md](docs/lessons.md)。
