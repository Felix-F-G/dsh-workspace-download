# AGENTS.md — dsh-workspace-download

DSH Web 插件：为右侧栏「工作区文件」补下载能力。接口契约见 `SPEC.md`，计划见 `PLAN.md`。

## 目录

| 路径 | 内容 | 归属 |
|---|---|---|
| `lib/` | 宿主半：路由、路径围栏、流式 ZIP、上限 | host-dev |
| `client/` | 浏览器半：DSH client bundle（单文件，无构建） | client-dev |
| `test/host/` | 宿主单测 | host-dev |
| `test/client/` | 浏览器半契约测试（假 loader 仿真） | client-dev |
| `test/e2e/` | 隔离实例 e2e | qa |
| `.qa/` | 隔离 DSH_HOME 与临时产物（已 gitignore） | qa |
| `reviews/` | 评审报告 | reviewer |
| `package.json` `cordis.patch.yml` `SPEC.md` `README.md` | 包与契约 | lead |

## 硬约束

1. **启动全有全无**：宿主与客户端 `apply` 都不许抛异常；缺依赖只降级并 warn。
2. **鉴权不得自造**：只用 `ctx.connection.fetch.register`，由 Connection 做 cookie/Host/Origin/owner 校验。
3. **目录必须围栏**：ZIP 目录目标必须在会话工作区内（`ctx.fs.contains`）；单文件与预览同权限。
4. **不得把整个文件/归档读进内存**：一律流式（`readByteRange` / `AsyncIterable` + `ReadableStream`）。
5. **错误不得泄漏**：无堆栈、无宿主敏感路径以外的信息；错误体按 `SPEC.md` 2.6。
6. **零构建**：`client/client.js` 手写 loader 格式，不引 TS/JSX 工具链；依赖只允许 shell 预置模块（`react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives` 等）。
7. **不碰真实 profile**：所有启动验证走 `DSH_HOME=$PWD/.qa/home`、端口 `46050`。

## 命令

```bash
node --test 'test/**/*.test.mjs'                          # 全部单测
node --test 'test/host/**/*.test.mjs'                     # 宿主单测
node --test 'test/client/**/*.test.mjs'                   # 客户端契约测试
dsh --profile web --dump-config | grep -A2 workspace-download   # 组合校验（配 DSH_HOME=.qa/home）
./scripts/qa-boot.sh start|stop|status                    # 隔离实例
```

pnpm 在本 Pod 必须带 `--store-dir`（默认 store 在工作区外、沙箱拒绝写入）。

## 写作用域

只改自己目录；`package.json` / `cordis.patch.yml` / `SPEC.md` 由 lead 独占。要改契约先提给 lead。
