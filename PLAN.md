# PLAN — dsh-workspace-download

> 状态：**1.0.1 已发布，开发阶段结束**（v0.2.0 → v1.0.1；后续为需求迭代与 bug 维护）。
> 已推送私有 Gitee `https://gitee.com/felix-f-g/dsh-file-download`（`main` 与本地同步）、GitHub `https://github.com/Felix-F-G/dsh-workspace-download`（public，CI 全绿）；npm `dsh-workspace-transfer@1.0.1`（latest）。
> 日常维护见 `docs/maintenance.md`（发版 / 回滚 / 排障 / 改包名清单）。
> 复盘见 `docs/retrospective.md`；事故记录见 `docs/lessons.md`；后续路线见 `docs/roadmap.md`。

## 仓库结构

```
DSH-Plugin/                    # 仓库根（本目录即插件包）
├── package.json               # 包清单（name: dsh-workspace-transfer；仓库 dsh-workspace-download；dsh.bundle/client）
├── cordis.patch.yml           # bundle patch：插入 workspace-download 行
├── lib/                       # 宿主半（1499 行）：路由、围栏、流式 ZIP、上限
├── client/                    # 浏览器半（2391 行，单文件无构建 client bundle）
├── test/{host,client,e2e}/    # 3885 行：66 宿主单测 + 57 客户端/组合 + 26 隔离实例 e2e
├── scripts/                   # qa-boot / qa-e2e / qa-fixtures / install-local / push
├── docs/                      # 契约补充、UI 规范、验收、发布、复盘、路线
├── reviews/                   # 评审报告与启动安全检查清单
├── SPEC.md                    # 冻结契约（路由参数、状态码、ZIP 规则）
├── AGENTS.md                  # 协作与硬约束（含事故后新增的注册面门禁）
├── README.md / README.zh.md   # 对外文档
├── CHANGELOG.md
└── LICENSE                    # MIT
```

隔离数据根在**工作区之外**（`$QA_DIR`，默认 `/tmp/dsh-wd-qa`），回滚点在仓库 `.backups/`（gitignore），两者都不进提交。

## 阶段完成情况

| 阶段 | 内容 | 状态 |
|---|---|---|
| 0 | 骨架 + 最小闭环（路由 200/匿名 401、boot 图含插件、客户端契约测试） | ✅ |
| 1 | 宿主半 + 浏览器半并行实现（TDD） | ✅ |
| 2 | 隔离实例 e2e（鉴权、字节一致、ZIP、围栏、上限、重启持久化） | ✅ 26/26 |
| 3 | 双轴评审 + 安全评审 + 复评 | ✅ 0 P0 / 0 P1 |
| 4 | 真实 profile 安装 + 锋哥验收 + v1.1 UI 重做 | ✅ 安全模式验收通过 |
| 5 | 推送 Gitee（私有仓库，令牌不落盘） | ✅ 27 提交 / 50 文件 |
| 6 | 事故修复与机制补强（重复声明槽位 → 整页无法进入） | ✅ 复盘 + 真实运行时门禁 |
| 7 | v0.4.0 多选/过滤/排除/大目录预检 + 兼容矩阵 | ✅ 已验收（2026-12-17） |
| 8 | v0.5.0 Range 续传 / 大小与修改时间 / 排序 / `maxEntries` 可配置 | ✅ 已验收（2026-12-17） |
| 9 | v0.6.0 `maxFileBytes`/`maxTotalBytes` 配置 / store 压缩 / 交付物下载 / 最近下载 / 列表性能优化 | ✅ 已验收（2026-12-17） |
| 10 | v0.7.0 最近下载菜单重做（官方 Menu/相对时间/整行重试/清空 footer/会话隔离）/ 缓存 TTL+stale 降级 / `pending` / 交付物按钮空路径修复 | ✅ 已验收（2026-12-17） |
| 11 | v0.8.0 收尾：changed 成功路径 e2e（QA `workspaceChanges` 替身）/ 配置告警可见 / 相对时间 ticker / stale 重试按钮 / 独立复评（fresh 子代理，2 P1 + 3 P2 已修） | ✅ 已验收（2026-12-17） |
| 12 | v0.9.0 体验一致性：预检阈值/默认压缩可配置（boot marker）、选项面板独立、树内排序/修改时间/最近下载入口、文档双语同步、独立复评 P2/P3 修复 | ✅ 已验收（2026-12-18） |
| 13 | 1.0.0 公开发布：npm 发布 + GitHub 仓库（完整历史）+ GitHub Actions CI + awesome-dsh-plugin 目录 | ✅ 完成（2026-12-19）：GitHub 仓库与 CI 全绿；npm `dsh-workspace-transfer@1.0.0 → 1.0.1`（修注册 id）已发并验产物；真实 profile 已重装并验收；awesome-dsh-plugin PR #24506 已开（等维护者） |

## 当前默认行为（v0.2.0）

- 默认 `filesTree: safe`：**不改动官方工作区文件树**。
- 可用入口：预览工具栏「下载」、右侧栏「下载」页（面包屑 + 目录浏览 + 每行下载 + 任意文件夹 ZIP）。
- 可选 `filesTree: takeover`：接管官方 `files` 类型，树内每行下载 + 选中目录下载。**默认关闭**，因浏览器端起不来时用户无法自救；准入三条见 `docs/lessons.md` 与 `reviews/REVIEW.md` §十。

## 门禁（每次改动都要过）

```bash
node --test 'test/host/**/*.test.mjs'      # 66
node --test 'test/client/**/*.test.mjs'    # 57（含跨包组合）
node test/client/boot-smoke.mjs            # 真实槽位运行时 × 真实官方 bundle，2 顺序 × 2 模式
./scripts/qa-e2e.sh                        # preflight + 26 条隔离实例 e2e
```

## 网络事实

- Gitee：`git` HTTPS 可用（偶发 `502`，重试即可）。
- GitHub：Pod 代理不放行（`git ls-remote` 502）；推送路径见 `docs/publish.md`。
- npm / npmmirror：可用；本 Pod 的 pnpm 必须带 `--store-dir`。
