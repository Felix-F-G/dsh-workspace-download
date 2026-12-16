# 评审清单 — dsh-workspace-download v1.0

> reviewer 的评审工作底稿。三轴：**Standards / Spec / 安全**。
> 本文件是「怎么查」；`reviews/REVIEW.md` 是「查到了什么」。
> 每项标注**判定方式**：`[读码]` 静态阅读即可判定、`[跑测]` 必须执行命令、`[构造]` 必须构造请求/fixture。

## 0. 元信息

| 项 | 值 |
|---|---|
| 固定点（fixed point） | `f382886`（HEAD：scaffold `18b6c67` + docs `f382886`）；实现在工作区未提交 |
| diff 取法 | `git diff f382886`（已跟踪改动）+ `git ls-files --others --exclude-standard`（新增文件） |
| 契约来源 | `SPEC.md`（冻结契约）、`AGENTS.md`（硬约束 1–7）、`PLAN.md`（阶段门禁） |
| 任务来源 | 共享任务板 task-1（宿主）、task-2（客户端）、task-3（QA）、task-4（本评审） |
| 对照标准 | DSH 官方实现（见 §4），版本 0.2.1-rc.3 |
| 写作用域 | 仅 `reviews/`。**不得**修改 `lib/` `client/` `test/` `package.json` `cordis.patch.yml` `SPEC.md` |

### 定级标准

| 级别 | 定义 | 处置 |
|---|---|---|
| **P0** | 安全边界失效（鉴权旁路、目录逃逸、路径穿越）、宿主/客户端 boot 崩溃、数据损坏、必然泄漏敏感信息 | 阻断合并，必须修 + 复评 |
| **P1** | 契约偏离且用户可见（状态码/头/错误体不符 SPEC）、OOM/背压缺失、测试无法抓住回归、关键可访问性缺失 | 阻断合并，必须修 + 复评 |
| **P2** | 规范瑕疵、可维护性、边缘场景、文档不一致、非关键文案/aria 细节 | 可合并，建议修，记录跟踪 |

**判级原则**：安全轴从严（同样的缺陷在安全轴比 Standards 轴高一级）；有争议时按「用户可见后果」定级，不按「改动量」定级。

---

## 1. 轴 A — Standards（规范轴）

来源：`AGENTS.md` 硬约束 1–7、仓库既有风格（阶段 0 代码）、`SPEC.md` 的格式性要求，外加 Fowler 坏味道基线（见 §1.4）。

### A1 硬约束逐条

| # | 检查项 | 判定 |
|---|---|---|
| A1.1 | 宿主 `apply` 与客户端 `apply` **均不抛异常**；缺依赖只 `warn` + 降级，不 `throw` | `[读码]`+`[构造]` 用缺 `connection`/缺 `slots` 的假 ctx 调用 `apply`，断言不抛 |
| A1.2 | 鉴权只用 `ctx.connection.fetch.register`，**没有任何**自造校验（不自读 cookie、不校验 `Origin`/`Host`/token、不 `admit`） | `[读码]` 全仓 grep `cookie`/`origin`/`host`/`authorization`/`admit(`/`requestRejection` |
| A1.3 | 目录 ZIP 必须 `ctx.fs.contains(workspaceRootTarget, dirTarget)` 围栏；单文件不做额外包含检查 | `[读码]`+`[构造]` |
| A1.4 | 不得把整文件/整归档读进内存；必须 `readByteRange`/`AsyncIterable` + `ReadableStream` | `[读码]` 禁止 `readBytes(`（整文件）、`Buffer.concat`、先攒后写 |
| A1.5 | 错误体按 `SPEC.md` 2.6；无堆栈、无敏感信息 | `[读码]`+`[构造]` |
| A1.6 | 零构建：`client/client.js` 手写 loader 格式；`require` 只用 shell 预置模块 | `[读码]` 对照 §4.5 白名单 |
| A1.7 | 不碰真实 profile：验证走 `DSH_HOME=.qa/home`、端口 46050 | `[跑测]` 检查测试/脚本里有无裸 `dsh` 调用 |

### A2 代码组织与风格

| # | 检查项 | 判定 |
|---|---|---|
| A2.1 | 目录归属正确：路由/围栏/ZIP 在 `lib/`，浏览器半在 `client/`，测试在 `test/{host,client}/` | `[读码]` |
| A2.2 | 单文件职责：`lib/paths.js`（作用域/围栏/命名）、`lib/zip.js`（ZIP）、`lib/download-route.js`（HTTP 语义）、`lib/index.js`（装配）是否真的分离；有无「上帝文件」 | `[读码]` |
| A2.3 | 导出函数有 JSDoc（`@param`/`@returns`），与官方 `lib/index.js` 的注释密度对齐 | `[读码]` 抽查每个导出符号 |
| A2.4 | 命名揭示意图；无 `data`/`tmp`/`res2` 这类空洞名 | `[读码]` |
| A2.5 | ESM：`export const name` / `export const inject` / `export function apply`；`ctx.effect` 持有 disposer 且带字符串 label | `[读码]` |
| A2.6 | 常量集中且与 SPEC 2.5 数值一致（512 MiB / 20000 / 2 GiB / 1 MiB） | `[读码]`+`[跑测]` |
| A2.7 | 无遗留 SPIKE 注释/死代码（`__DSH_WORKSPACE_DOWNLOAD_SPIKE__`、固定文本 200） | `[读码]` grep `SPIKE` |
| A2.8 | 无未使用导入/变量；无 `console.log` 调试残留（允许 `logger.warn`） | `[读码]` |
| A2.9 | 客户端 bundle 顶层只有 `window.__ModuleLoader__.load({id, factory})`，无模块级副作用（除注册）；CSS 注入若有需按官方 `data-plugin-css` 去重写法 | `[读码]` |

### A3 测试质量（能否真的抓住回归）

| # | 检查项 | 判定 |
|---|---|---|
| A3.1 | `node --test 'test/**/*.test.mjs'` 全绿，且**不是**空跑（用例数与断言数对得上） | `[跑测]` |
| A3.2 | 宿主测试用真实临时目录（非全 mock），覆盖 SPEC 2.3 五种 lstat 结果 | `[读码]`+`[跑测]` |
| A3.3 | 每个断言都在断言行为，不是断言「函数存在」这种空壳 | `[读码]` |
| A3.4 | 关键回归有对应用例：围栏越界、符号链接跳过、上限 413、HEAD 无体、文件名 RFC 5987 | `[读码]` 逐条映射 SPEC |
| A3.5 | ZIP 结构有**外部校验**（系统 `unzip -t` / `unzip -l`），不只靠自写解析器自证 | `[跑测]` |
| A3.6 | 测试不依赖执行顺序、不共享可变全局；临时目录用 `mkdtemp` 且清理 | `[读码]` |
| A3.7 | 客户端契约测试：假 loader + 假 `require`，能抓到「缺槽位注册」「HEAD 失败仍触发下载」这类回归 | `[读码]` |
| A3.8 | 测试断言失败信息可定位（`assert.equal(x, y, 'msg')`） | `[读码]` |

### A4 坏味道基线（判断项，仓库文档优先）

Feature Envy / Duplicated Code / Data Clumps / Primitive Obsession / Repeated Switches / Mysterious Name / Speculative Generality / Middle Man / Message Chains。
重点留意：ZIP 写入与文件流式写出是否重复了「分块 + 背压 + abort」三段逻辑（应抽一处）；`{root, target, relPath}` 是否到处传（Data Clump）。

---

## 2. 轴 B — Spec（规格轴）

逐条对照 `SPEC.md`，每条结论只能是：**已实现 / 偏离 / 未覆盖 / 无法验证**，并附证据（文件:行 或 命令输出）。

### B1 宿主路由（SPEC 2）

| # | SPEC 条目 | 判定 |
|---|---|---|
| B1.1 | 2 路由形态 `GET|HEAD /api/workspace.download?sessionId&path&kind` | `[读码]`+`[构造]` |
| B1.2 | 2 注册方式 `methods: ['GET','HEAD']`、`requestBody: 'buffered'`、`ctx.effect` 持有 disposer | `[读码]` |
| B1.3 | 2.1 `sessionId` 必填非空；`path` 必填非空且无 NUL；`kind ∈ {auto,file,zip}`，非法一律 400 | `[构造]` 六组坏参数 |
| B1.4 | 2.2 会话作用域三级回退：`sessions.get` → `sessionPersistence.stat` → `sandboxPolicy.workspaceRoot`；不存在 → `404 session-not-found` | `[读码]`+`[构造]` |
| B1.5 | 2.3 `auto` 判定矩阵五行（undefined/文件/目录/符号链接/其他）× `kind` 三值 | `[构造]` 逐个目标类型 × kind |
| B1.6 | 2.3 目录围栏 `ctx.fs.contains` → 越界 `403 outside-workspace`；单文件不额外检查 | `[构造]` `../`、绝对越界目录、越界文件 |
| B1.7 | 2.3 ZIP 内符号链接跳过 + `x-workspace-download-skipped-symlinks` 计数头 | `[构造]` 含软链目录 |
| B1.8 | 2.4 文件响应头四项（content-type/content-length/content-disposition/nosniff）齐全 | `[构造]` 用 `curl -sI` |
| B1.9 | 2.4 目录响应头（zip/disposition/nosniff）+ 任意场景 `cache-control: no-store` | `[构造]` |
| B1.10 | 2.4 文件名清洗：basename、去 `/ \` 与控制字符、空则 `download`；`filename*` RFC 5987 | `[读码]`+`[构造]` 中文名/引号名 |
| B1.11 | 2.5 四个上限常量与超限行为（下载前 stat.bytes 判 413；目录预扫描后判） | `[读码]`+`[构造]` |
| B1.12 | 2.6 八个错误码 → HTTP 状态映射；`not-regular-file` 附 `kind`；`too-large` 附 `limit` | `[构造]` 逐码 |
| B1.13 | 2.7 HEAD 与 GET 同校验同头计算、无响应体；ZIP 的 content-length 未知时省略 | `[构造]` `curl -I` 对比 |

### B2 ZIP（SPEC 3）

| # | 检查项 | 判定 |
|---|---|---|
| B2.1 | 标准 ZIP、deflate、UTF-8 名字 bit 11（通用标志位 0x0800） | `[跑测]` `unzip -l` + 读 flag 字节 |
| B2.2 | 条目名为相对下载目录的 POSIX 路径；目录条目 `/` 结尾且 size 0 | `[跑测]` `unzip -l` |
| B2.3 | 顺序：目录优先、同层按名排序，稳定可重复（同输入两次产物条目序一致） | `[跑测]` 两次导出 diff 条目列表 |
| B2.4 | 空目录出现条目 | `[跑测]` `.qa/workspace/tree/empty-dir` |
| B2.5 | 中文/特殊字符名能被 `unzip`、`7z`、Windows 资源管理器还原 | `[跑测]` `unzip -l` 看名字 |
| B2.6 | 流式：不整包进内存（见 C10） | `[读码]`+`[构造]` 大目录 RSS 观察 |

### B3 浏览器端（SPEC 4）

| # | 检查项 | 判定 |
|---|---|---|
| B3.1 | 4.1 入口 1：`sidebar.right.tab.files.actions`，owner props `{absolutePath}`，`kind=zip` | `[读码]`+`[跑测]` 假 loader 测试 |
| B3.2 | 4.1 入口 2：`sidebar.right.tab.document.actions`，owner props `{absolutePath}`，`kind=file` | 同上 |
| B3.3 | 4.1 入口 3：`ctx.sidebarRightTabs.register({ kind:'workspaceDownload', priority:'extension' })` + `sidebar.right.pane.tab` 槽位（**keyed by definition id**） | `[读码]` 对照官方 `tab-registry.d.ts` |
| B3.4 | 4.1 下载页有面包屑 + 目录列表 + 每行下载；列表用 `remote.workspaceFiles.list(sessionId, path, signal)` | `[读码]`+`[跑测]` |
| B3.5 | 4.2 URL document-relative（`api/workspace.download?...`，**不以 `/` 开头**） | `[读码]` |
| B3.6 | 4.2 HEAD 预检非 2xx → 解析错误体展示、**不触发下载** | `[读码]`+`[跑测]` 假 fetch 返回 403 |
| B3.7 | 4.2 2xx → `<a href download>` 交给浏览器，不在 JS 内缓冲 | `[读码]` |
| B3.8 | 4.2 状态机 `idle/downloading/error`、`aria-busy`、错误可读可重试 | `[读码]` |
| B3.9 | 4.3 locale 命名空间 `workspace-download`，中英双语，`ctx.locale.register(NS,{zh,en})` | `[读码]` |
| B3.10 | 4.3 所有图标按钮有 `aria-label` 与 `title` | `[读码]` grep 每个 `Button`/图标 |
| B3.11 | 4.4 客户端 apply 不抛异常；缺 `slots`/`remote`/`locale` 时降级不注册 | `[跑测]` 缺依赖假 ctx |

### B4 验收标准（SPEC 5，1–8）

| # | 验收项 | 判定 | 归属证据 |
|---|---|---|---|
| B4.1 | 预览页下载当前文件成功，中文文件名正确 | `[跑测]` e2e | task-3 报告 |
| B4.2 | 文件树头部下载工作区 ZIP，`unzip -t` 全通过 | `[跑测]` | task-3 |
| B4.3 | 下载页可开、面包屑、文件行下原文件、目录行下 ZIP | `[跑测]` | task-3 |
| B4.4 | 匿名 401、跨站 403、越界目录 403 | `[构造]` curl | task-3 |
| B4.5 | 超限 413，不 OOM、不静默截断 | `[构造]`+`[跑测]` | task-3 |
| B4.6 | 坏参数/坏路径不崩宿主；插件加载失败不影响启动 | `[构造]` | task-3 |
| B4.7 | 中英文文案与 aria 齐全 | `[读码]` | task-2 |
| B4.8 | `dsh --dump-config` 无告警；真实 profile 刷新即生效 | `[跑测]` | lead |

**注意**：B4.x 若依赖 task-3（e2e）尚未产出，结论写「无法验证」并注明缺哪条证据，**不得**推断为通过。

---

## 3. 轴 C — 安全评审

### C1 鉴权与信任边界

| # | 检查项 | 判定 |
|---|---|---|
| C1.1 | 无自造鉴权：不读 cookie、不校验 token、不实现 `requestRejection`/`admit`、不因 `sessionId` 存在而放行 | `[读码]` grep |
| C1.2 | 无「路径前缀白名单」式绕过（例如 `path.startsWith(root)` 字符串比较，可被 `root2` 绕过） | `[读码]` |
| C1.3 | 路由只在 owner Peer 可达（依赖 Connection）；测试确认匿名 401 / 非 owner 403 | `[构造]` |
| C1.4 | `sessionId` 只用于解析工作区根，不用于授权判断（即不能凭任意 sessionId 读别人工作区之外的东西） | `[读码]` |

### C2 路径与围栏

| # | 检查项 | 判定 |
|---|---|---|
| C2.1 | 目录目标围栏用 `ctx.fs.contains`（canonical target 比较），不是字符串前缀 | `[读码]` |
| C2.2 | 围栏在 `resolve` 之后做（对 canonical target），不是对用户输入字符串做 | `[读码]` |
| C2.3 | 路径穿越：`../`、绝对路径、`//`、`\`、`%2e%2e`、NUL、超长路径 | `[构造]` |
| C2.4 | 符号链接：目录软链指向工作区外 → 必须 403 或 409，**不得**跟随逃逸 | `[构造]` `.qa/workspace/tree/escape-link.txt` |
| C2.5 | ZIP 内软链条目：跳过、不跟随、不写出逃逸名（`../../etc/passwd` 类条目） | `[读码]`+`[跑测]` `unzip -l` |
| C2.6 | ZIP 内条目名不得含绝对路径/`..`/盘符；目录条目以 `/` 结尾 | `[读码]`+`[跑测]` |
| C2.7 | 单文件下载与预览同权限——确认没有意外的**额外**限制，也没有意外的**放宽**（例如允许读 `/etc/passwd` 是否与预览一致） | `[构造]` 对照 preview 行为 |

### C3 错误与信息泄漏

| # | 检查项 | 判定 |
|---|---|---|
| C3.1 | 错误体无 `stack`、无 `error.stack`、无 `JSON.stringify(error)` | `[读码]`+`[构造]` 触发 500 |
| C3.2 | `read-failed` 的 message 是否安全化（不含宿主绝对路径以外的内部路径/用户名）；SPEC 2.6 只允许「宿主绝对路径」以外不泄漏 | `[读码]` |
| C3.3 | 不把 `errno`/`code`/`syscall` 原文直接回给客户端 | `[读码]` |
| C3.4 | 未知异常有兜底 catch，不冒泡成宿主 500 崩溃 | `[构造]` 传只读文件/坏 FIFO |

### C4 响应头注入

| # | 检查项 | 判定 |
|---|---|---|
| C4.1 | 文件名进 `content-disposition` 前已清洗：无 `"`、无 CR/LF、无 `;`、无控制字符 | `[读码]`+`[构造]` 文件名含 `"`/`\r\n`/`;` |
| C4.2 | `filename*` 用 RFC 5987：`encodeURIComponent` 后再处理 `'()`，`%0A`/`%0D` 不得残留 | `[构造]` |
| C4.3 | 头值经 `Headers` 设置（不手工拼原始 header 字符串） | `[读码]` |
| C4.4 | 任意响应都带 `x-content-type-options: nosniff` 与 `cache-control: no-store` | `[构造]` |

### C5 资源上限 / 内存 / 背压 / abort

| # | 检查项 | 判定 |
|---|---|---|
| C5.1 | 单文件超 `MAX_FILE_BYTES` 在**发送响应体之前** 413 | `[构造]` `.qa/workspace-limits/huge-sparse.bin` |
| C5.2 | 目录预扫描受 `MAX_ENTRIES` 约束（不能先把 100 万条收进数组再判） | `[读码]` 预扫描是否边收边判 |
| C5.3 | `MAX_TOTAL_BYTES` 超限在**未发送响应体**时 413 | `[构造]` |
| C5.4 | 流式读取窗口 `READ_CHUNK_BYTES` = 1 MiB，不整文件入内存 | `[读码]` |
| C5.5 | ZIP 背压：consumer 不拉时生产端等待，不无限 `enqueue`（对照官方 `ResponseCapacityGate`） | `[读码]` |
| C5.6 | abort 传播：`request.signal` 传入所有 fs 读；客户端取消（`stream.cancel`）时终止压缩器/关闭流，不泄漏句柄 | `[读码]`+`[跑测]` 中途断连看日志 |
| C5.7 | 并发：同一目标并发下载不共享可变状态、不互相踩缓冲 | `[读码]` |
| C5.8 | 压缩比炸弹：我们自己压缩，关注**解压侧**（条目声明大小与实际不符、`unzip -t` 校验） | `[跑测]` |
| C5.9 | 目录深度递归不爆栈（深度优先用显式栈/迭代，不递归到栈溢出） | `[读码]` |
| C5.10 | 大目录预扫描的 `{relPath,size,kind}` 数组内存有界（20000 条上限内） | `[读码]` |

### C6 客户端安全与可用性

| # | 检查项 | 判定 |
|---|---|---|
| C6.1 | URL 拼接用 `URLSearchParams` 或 `encodeURIComponent`，`path`/`sessionId` 不裸拼 | `[读码]` |
| C6.2 | document-relative：不以 `/` 开头（子路径挂载下不能 404） | `[读码]` |
| C6.3 | 错误信息渲染走 React 文本节点（自动转义），**禁止** `dangerouslySetInnerHTML` | `[读码]` |
| C6.4 | 服务端错误 message 直接显示给用户不构成 XSS（文本节点）/ 不构成钓鱼文案注入 | `[读码]` |
| C6.5 | `aria-label` + `title` 齐全；图标按钮有可读名 | `[读码]` |
| C6.6 | 键盘可达：用 `Button`/`Menu` 原语（原生 `<button>` 语义），非 `div onClick` | `[读码]` |
| C6.7 | 焦点管理：下载页打开后焦点合理、面包屑是链接/按钮且可键盘操作 | `[读码]` |
| C6.8 | 无 `eval`/`new Function`/内联脚本注入 | `[读码]` |
| C6.9 | 不在 JS 内缓冲下载内容（`fetch` + `blob` 拼整包 = 内存爆炸） | `[读码]` |
| C6.10 | 卸载/重挂载：`ctx.effect` 的 disposer 清理 in-flight fetch 与状态 | `[读码]` |

### C7 boot 失败风险

| # | 检查项 | 判定 |
|---|---|---|
| C7.1 | 宿主 `apply` 顶层无 `await` 抛错路径；`ctx.connection` 缺失时不注册路由只 warn | `[跑测]` 缺依赖假 ctx |
| C7.2 | 客户端 `factory` 内 `require` 只用 shell 预置白名单（§4.5），否则模块解析失败 → 插件加载失败 | `[读码]` 对照白名单 |
| C7.3 | 客户端 `inject` 声明与实际使用一致；把「下载页需要 `remote`」和「两个按钮不需要」分开，避免 remote 缺失导致三个入口全灭 | `[读码]` |
| C7.4 | `dsh --dump-config`（`DSH_HOME=.qa/home`）无告警，boot 图含本插件且 combo URL 200 | `[跑测]` |
| C7.5 | 插件加载失败时宿主仍能起来（降级），不是全站白屏 | `[跑测]` 人为破坏 client.js 再 boot |

---

## 4. 已核实的对照事实（判定依据，评审时直接引用）

> 以下为本次准备阶段从 DSH 官方实现（0.2.1-rc.3）核实的事实，作为「对照标准」。引用路径均在 `/opt/clawmanager-dsh/node_modules/@deepseek-ai/` 下。

### 4.1 宿主下载路由（`dsh-session-log-export`）

- **路由注册**：`lib/index.js:516-529` — `connectionOf(ctx).fetch.register({ path, methods:['GET','HEAD'], requestBody:'buffered', fetch })`。
- **HEAD 处理**：`lib/index.js:520-528` — GET 返回流式响应；HEAD 则 `await response.body?.cancel()` 后返回 `new Response(null, { status, headers })`。**这是我们 HEAD 的对照写法**：先算出完整响应，再丢弃 body。
- **content-disposition**：`lib/index.js:559-562` — 只用 ASCII 安全文件名（sessionId 被 `replace(/[^A-Za-z0-9_-]/g,'_')` 清洗）。我们 SPEC 额外要求 `filename*`（RFC 5987），需自行实现并验证注入面。
- **流式 ZIP**：`lib/index.js:427-479` — `ReadableStream` + `highWaterMark: 65536` + `size: chunk => chunk.byteLength`；`cancel()` 里 `consumerAbort.abort()` + `zip.terminate()`。
- **背压闸门**：`lib/index.js:327-352` — `ResponseCapacityGate.wait()` 在 `desiredSize <= 0` 时挂起，`pull()` 释放；每推一块就 `await capacity.wait(...)`。
- **abort 合并**：`lib/index.js:428-429` — `AbortSignal.any([request.signal, consumerAbort.signal])`。
- **分块**：`PUSH_CHUNK_BYTES = 65536`（`lib/index.js:323`），文件走 `pushStreamChunks`（:374-384），不整文件入内存。
- **ZIP 条目名清洗**：`lib/index.js:131-136` — 文件名 `replace(/[\\/\u0000-\u001f\u007f]/gu,'_')`，`. ` / `..` / 空 → `file`；`lib/index.js:239-241` 会话 id 段 `replace(/[^A-Za-z0-9_-]/g,'_')`。
- **错误响应**：`lib/index.js:539/542/556/558` — 400/500/500/404 全是纯文本短句，**无堆栈、无内部路径**。

### 4.2 客户端下载控制器（`dsh-session-log-export/lib/client.js`）

- **document-relative URL**：`:12` — `"/api/session.export".slice(1)`，注释明确「Browser-relative form」。
- **HEAD 预检**：`:104-116` — 先 `HEAD`，`!response.ok` 时读 body 抛错，**不调用 `save`**；2xx 才 `save(route, filename)`。
- **保存动作**：`:31-36` — `document.createElement('a')` + `anchor.href = url` + `anchor.download = filename` + `click()`。
- **并发合并**：`:61-74` — 同一 sessionId 的并发点击复用同一个 `done`。
- **卸载**：`:91-96` — `dispose()` abort 全部在飞请求并 `allSettled`。
- **busy/aria**：`:223` — `aria-busy`、`:220-222` `aria-label`/`aria-haspopup`/`aria-expanded`。
- **locale**：`:275-278` — `ctx.locale.register(NS, { zh, en })`，`inject: ['slots','locale']`（`:264`）。

### 4.3 槽位与 tab 注册（`dsh-client-ui-sidebar-right`、`dsh-client-ui-open-in-app`）

- **两个 action 槽位官方用法**：`dsh-client-ui-open-in-app/lib/client.js:853-871` — `ctx.slots.inject('sidebar.right.tab.files.actions', () => ctx.slots.register({ name, id, locale, inject }, Component))`；`document.actions` 同形。
- **tab 类型注册**：`ctx.effect(() => ctx.sidebarRightTabs.register({ id, kind, priority, title, guide }))`（示例 `dsh-client-ui-subagent/lib/client.js:819-830`）。
- **tab body 槽位**：`ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name:'sidebar.right.pane.tab', key: <definition id> }, Component))`。**key 必须等于 definition 的 `id`**（`tab-registry.d.ts:55-80`）。
- **tab 定义必填**：`id`、`kind`、`title(address)`；`priority` 缺省即 `extension`（`tab-registry.d.ts:90-130`）。

### 4.4 `ctx.fs` 契约（`dsh-fs/lib/types/index.d.ts`）

| 方法 | 签名要点 | 行 |
|---|---|---|
| `resolve(path, {cwd, signal})` | 返回 canonical `FsTarget` | :94-97 |
| `contains(parent, child)` | canonical target 包含判定 | :131 |
| `stat(target, signal)` | `FsInfo{version,type:'file'\|'directory'\|'other',size?}` | :138 |
| `lstat(path, {cwd}, signal)` | `FsPathInfo{version,type:'file'\|'directory'\|'symlink'\|'other',size?}`，**不跟随末段软链** | :153-155 |
| `readByteRange(target,{offset,length},signal)` | 窗口读，不整文件 | :197-200 |
| `listDir(target, signal)` | `FsDirEntry[]{name,type,target,version?,size?}`，稳定名序 | :208 |

**注意**：SPEC 2.3 表格用 `kind: symlink`/`kind: other` 描述 `lstat` 结果——与 `FsPathInfo.type` 的字面值一致，可对齐。

### 4.5 shell 预置模块白名单（客户端 `require` 的唯一合法集合）

来源：`dsh-web-frontend/dist/assets/index-BXV-oxvX.js:190` 的 `staticModules`：

```
react, react/jsx-runtime, react-dom, react-dom/client,
@deepseek-ai/cordis, zod, @tanstack/react-virtual,
@deepseek-ai/dsh-client-store, @deepseek-ai/dsh-client-ui-slots,
@deepseek-ai/dsh-client-ui-primitives, @deepseek-ai/dsh-client-ui-dockkit
```

本包 `package.json` 的 `dsh.client` **只声明了 `platform: web`，没有 `inject` 依赖包**，所以客户端 `require` 超出上表即模块解析失败。`AGENTS.md` 硬约束 6 的「等」以本表为准。

### 4.6 `workspaceFiles` Remote 面（下载页列表数据源）

- `list(sessionId, path, signal)` **存在**：`dsh-api-workspace-files/lib/types/index.d.ts:107`，返回 `WorkspaceDirectoryListing{ path, entries:[{name,type:'file'|'directory'|'other',size?}], truncated }`。
- 客户端调用形态：`remote.workspaceFiles.list(sessionId, path, signal)`（官方 `dsh-client-ui-sidebar-files/lib/client.js:254` 实测同形）。
- 官方客户端 inject：`['resources','remote','remote.workspaceFiles']`（`dsh-api-workspace-files/lib/types/client/index.d.ts:6`）——**下载页若需要列表，必须拿到 `remote`；但两个 header 按钮不需要**，见 C7.3。

### 4.7 Connection 路由契约（`dsh-client-connection/lib/types/rpc.d.ts:117-160`）

- `ConnectionFetchRoute{ path, methods, requestBody, fetch }`；`fetch: (request: Request) => Promise<Response>`。
- **只有 owner Peer 能到达 exact route**，其他 principal 由共享 handler 直接 403——这就是「鉴权不得自造」的依据。
- `register(route)` 返回 `() => Promise<void>` disposer。

### 4.8 会话作用域（SPEC 2.2 依据）

- `ctx.sessions.get(id).header` 存在（`dsh-session/lib/types/index.d.ts:150`）。
- `ctx.sessionPersistence.stat(id, options)` 返回 `SessionPersistenceSnapshot | undefined`（`dsh-session-persistence/lib/types/index.d.ts:153`），其 `header` 含 `cwd`。
- `ctx.sandboxPolicy.workspaceRoot` 是字符串（`dsh-sandbox/lib/types/index.d.ts:31`）。

### 4.9 客户端插件运行语义（决定 boot 风险与降级写法）

来源：`dsh-cordis-client-runner/lib/client.js`。

- **`inject` 是硬门禁，不是提示**：插件导出的 `inject` 数组 = 服务的声明点；某个服务未挂载时该包被**parked**（`waitingFor` 非空，`:649`），`apply` 不执行。→ 若把 `remote` / `remote.workspaceFiles` 写进 `inject`，则 workspaceFiles 未挂载时**三个入口全部失效**，而不是只有下载页失效。这是 C7.3 的判定依据。
- **可选服务用 `ctx.get(name)`**（`:344`、`:334-341`）：不要求声明，未挂载返回 `undefined`。官方宿主代码即用此法（`dsh-session-log-export/lib/index.js:39-42` 取 `sessionQuery`/`sessionPersistence`/`attachments`），官方客户端亦用（`lib/client.js:305` `ctx.get("feedbackUi")`）。
- **动态插件的 ctx 是白名单 Proxy**（`:328-358`）：未在 `inject` 声明就 `ctx.xxx` 直读会 `rejectGuard` 报错（`:331`）。静态 bundle 走 loader 直接创建 cordis 插件，但「声明才可直读」的语义一致。
- **加载失败按包隔离**：`mount()` 的 `evaluate`/`module-import`/`activate` 三种失败都只把该包标记 failed（`:534-597`、`:939-951`），不炸整个 shell；但 boot 遮罩会显示「Failed to load plugins」（`dsh-web-frontend/dist/assets/index-BXV-oxvX.js:190` 的 `zZ.render`），用户可见。
- **函数式插件拿不到任何服务**（`:620-623` + `:600-601`）：必须导出 `{ name, inject, apply }` 对象形式。

### 4.10 profile 已挂载的相关服务（`DSH_HOME=.qa/home dsh --profile web --dump-config` 实测）

```
- id: workspace-files   name: '@deepseek-ai/dsh-api-workspace-files'
- id: locale            name: '@deepseek-ai/dsh-client-locale'
- id: ui-sidebar-files  name: '@deepseek-ai/dsh-client-ui-sidebar-files'
- id: workspace-download name: dsh-workspace-download
```

→ `remote.workspaceFiles.list` 与 `ctx.locale` 在本 profile 可用；`dsh --dump-config` 无告警（验收 8 的一半已可确认，另一半「真实 profile 刷新即生效」仍待 lead 阶段 4）。

---

## 5. 评审执行流程

1. **固定点确认**：`git rev-parse 18b6c67`，`git diff --merge-base 18b6c67 --stat` 非空，`git ls-files --others --exclude-standard` 列出新增文件。
2. **三轴并行阅读**（不同轴之间不互相污染结论）：Standards 先读 diff；Spec 逐条打勾；安全单独过 C1–C7。
3. **跑测**：`node --test 'test/**/*.test.mjs'`；能起隔离实例时跑 `./scripts/qa-boot.sh start` + `curl` 断言（匿名 401 / 带 cookie 200 / 越界 403 / 坏参 400 / HEAD 无体）。
4. **构造用例**：优先用 `.qa/workspace/tree`（含中文名、空目录、两个软链）与 `.qa/workspace-limits`（稀疏大文件、大量小文件）。
5. **定级**：按 §0 定级标准；每条问题必须给 `[P?]` + `文件:行` + 复现/论证 + 建议修法。
6. **写报告**：`reviews/REVIEW.md`，中文，**先结论后明细**；三轴各自结论；不把两轴合并排名。
7. **通知**：P0/P1 通过 `send_message` 告知 lead 并点名 owner（host-dev / client-dev / qa / lead）。
8. **复评**：owner 修复后重新跑 §5.3，在 `REVIEW.md` 追加「复评结论」小节（修复项 → 验证方式 → 通过/未通过），不改原问题编号。

## 6. REVIEW.md 模板

```markdown
# 评审报告 — dsh-workspace-download v1.0

## 结论
- Standards：通过 / 有条件通过 / 不通过（P0 x / P1 x / P2 x）
- Spec：…
- 安全：…
- 合并建议：…

## 一、问题清单（按级别）
### P0
1. [P0] `lib/xxx.js:123` — 问题。复现/论证：… 建议修法：…
### P1
### P2

## 二、Standards 明细
## 三、Spec 逐条对照（2.1–2.7 / 3 / 4.1–4.4 / 验收 1–8）
## 四、安全明细（C1–C7）
## 五、复评结论
```

---

## 7. 当前进度

- [x] 加载 code-review 技能，确认三轴评审法
- [x] 读 `SPEC.md` / `AGENTS.md` / `PLAN.md` / 阶段 0 代码
- [x] 摸清官方对照实现（§4 全部事实已核实，含 §4.9 运行时语义、§4.10 profile 挂载）
- [x] 建立本清单
- [x] 基线：`node --test 'test/**/*.test.mjs'` 3/3 绿（阶段 0 客户端契约测试）
- [x] 等 task-1 / task-2 / task-3 完成 → 正式评审（已完成，见 REVIEW.md）
- [x] 写 `reviews/REVIEW.md`
- [ ] P1-1 复评并记录

### 准备阶段已识别的「实现前风险」（已同步 lead，供 owner 预防）

| 风险 | 后果 | 依据 |
|---|---|---|
| 客户端把 `remote` / `remote.workspaceFiles` 写进 `inject` | 服务未挂载时整包 parked，**三个入口全灭**，而非只有下载页降级 | §4.9 |
| 客户端 `require` 非 shell 预置模块（如 `@deepseek-ai/dsh-client-locale`） | 模块解析失败 → 插件加载失败，boot 遮罩报错 | §4.5 |
| 客户端导出函数式插件（`export function apply`）而非 `{name, inject, apply}` | 拿不到任何服务，所有 `ctx.slots` 访问失败 | §4.9 |
| 宿主 HEAD 直接 `new Response(null)` 跳过校验 | HEAD 与 GET 头/状态不一致，违反 SPEC 2.7 | §4.1 |
