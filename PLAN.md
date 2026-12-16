# PLAN — v1.0 执行计划

## 仓库结构

```
DSH-Plugin/                    # 仓库根（本目录即插件包）
├── package.json               # 包清单（name: dsh-workspace-download, private, dsh.bundle/client）
├── cordis.patch.yml           # bundle patch：插入 workspace-download 行
├── lib/                       # 宿主半
├── client/                    # 浏览器半（无构建的单文件 client bundle）
├── test/{host,client,e2e}/    # 测试
├── scripts/                   # qa-boot.sh 等运维脚本
├── .qa/                       # 隔离 DSH_HOME（gitignore）
├── SPEC.md                    # 冻结契约
├── PLAN.md                    # 本文件
├── AGENTS.md                  # 协作约定
├── README.md / README.zh.md   # 对外文档
├── CHANGELOG.md
├── LICENSE                    # MIT
└── .gitignore .npmrc .editorconfig
```

## 阶段与门禁

| 阶段 | 内容 | 负责人 | 门禁 |
|---|---|---|---|
| 0 ✅ | 骨架 + 最小闭环（路由 200 / 匿名 401 / boot 图含插件 / 客户端契约测试 3 绿） | lead | 已完成 |
| 1 | 宿主半 + 浏览器半并行实现（TDD） | host-dev / client-dev | 单测全绿 + 契约对齐 |
| 2 | 隔离实例 e2e | qa | 验收 1–7 全绿 |
| 3 | 双轴评审 + 安全评审 | reviewer | 无 P0/P1 |
| 4 | 真实 profile 安装 + 锋哥验收 + 文档 | lead | 验收 8 |
| 5 | 推送 Gitee（GitHub 待网络方案） | lead | 仓库干净、能 `git clone` 复现 |

## 阶段 0 已完成结论（实测）

- `dsh --dump-config`（`DSH_HOME=.qa/home`）能组合出 `workspace-download` 行。
- 隔离实例 `127.0.0.1:46050` 正常启动，`GET /api/workspace.download` 带 cookie → `200`，无 cookie → `401`。
- 页面 boot 图包含 `{"id":"dsh-workspace-download","url":"plugins/??dsh-workspace-download/client.js&rev=..."}`，combo URL 返回 200。
- 客户端 bundle 通过假 loader 契约测试（3/3）。

## 阶段 4 追加：v1.1 浏览器半改造（锋哥验收反馈）

| 项 | 状态 |
|---|---|
| 下载页 UI 按 DSH 设计规范重做（`docs/ui-spec.md`） | ✅ |
| 文件树接管（树内行级下载 + 选中目录下载） | ✅ 实现，但**默认关闭**（`filesTree: takeover`） |
| 事故：重复声明官方槽位导致整页无法进入 | ✅ 已修 + 回归测试 + `docs/lessons.md` 复盘 |
| 默认模式改 `safe`（不动官方树） | ✅ |

**决策记录**：接管能力默认关闭。理由是浏览器端起不来时用户无法自救；开放前需完成 reviewer 的注册面全量审计。

## 网络事实（影响第 5 阶段）

- Gitee：`git` 通道可用（HTTPS 走代理通）。
- GitHub：`git ls-remote` 报 `CONNECT tunnel failed, response 502` —— Pod 代理不放行 GitHub。
  → 计划：主仓库推 Gitee；GitHub 提供两种情况（能拿到你本地网络时由你推 / 或用 Gitee 的镜像导入），并把远程配置写进 `scripts/push.sh`。
