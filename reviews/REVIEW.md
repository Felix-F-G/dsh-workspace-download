# 评审报告 — dsh-workspace-download v1.0

> 评审对象：`05ecaa5`（feat: streamed file and folder downloads for the workspace sidebar）
> 固定点：`f382886`（HEAD 前一提交）；diff = `git diff f382886 05ecaa5`
> 评审轴：Standards（规范）/ Spec（规格）/ 安全（重点）
> 评审方法：静态阅读 + 独立对抗性探针 + 真实隔离实例（`DSH_HOME=.qa/home`，`127.0.0.1:46050`）+ 外部工具校验（`unzip`、`zipinfo`、Python `zipfile`）

---

## 结论（先看这里）

| 轴 | 结论 | P0 | P1 | P2 |
|---|---|---|---|---|
| **Standards（规范）** | **通过**（复评后） | 0 | 0 | 2 |
| **Spec（规格）** | **通过**（契约矛盾已修订；修订引入的 P2-10 也已修复） | 0 | 0 | 2 |
| **安全** | **通过**（P1 已修复复评） | 0 | **0** | 1 |

**合并建议：可以合入。P0/P1 已清零**（唯一 P1 已修复并复评通过，见 §6.2）。剩余 P2 为可选/退化路径问题，不阻断。安全边界全部实测成立：

- 鉴权**完全**由 Connection 承担，`lib/` 内零自造校验（grep `cookie|authorization|origin|admit(` 无命中）；
- 目录围栏用 `resolve`+`contains`（realpath），`../`、绝对越界、前缀同名前缀攻击、软链祖先全部拦住（实测 403/409/404）；
- `content-disposition` 注入面干净（CRLF/NUL/引号/分号实测无害化）；
- 错误体无堆栈、无内部模块路径（实测 400/403/404/409/413 全部）；
- 流式与上限成立，不 OOM；HEAD **零内容读取**（实测 `readByteRange` 调用数 = 0）；
- boot 安全：`dump-config` 无告警、boot 图含插件、重启后仍加载（e2e 23/23 通过）。

**唯一 P1** 是 ZIP 条目名边界：POSIX 合法文件名含 `\` 时会被静默改名或导致 200 + 截断归档。已在 `5f419ec` 修复并复评通过（见 §6.2）：同一份原始复现脚本现在得到 `a_b.txt` / `x_.._evil.txt`、200 且 EOCD 完整。

**测试基线（初评 `05ecaa5`）**：`node --test 'test/**/*.test.mjs'` → 92 pass / 0 fail；e2e 23/23（串行）。
**测试基线（复评 `041a2d2`）**：`node --test 'test/**/*.test.mjs'` → **100 pass / 0 fail**（host 66 + client 34，23 条 e2e 需实例）。
**过程说明**：初评时我第一次跑 `qa-e2e.sh` 得到 `pass=19 fail=27` 的假失败，原因是我与 qa 同时跑同一个固定端口 46050 的实例、互相 kill（见 P2-7，qa 已在 `cd59407` 加 `flock` 修复）。

---

## 一、问题清单

### P1

#### P1-1 ZIP 条目名未在预扫描阶段校验：反斜杠文件名被静默改名，`\..\` 导致 200 + 截断归档

> **状态：已修复并复评通过（`5f419ec`）。** 复评证据见 §6.2。以下保留原始问题描述，供追溯。

- **级别**：P1（数据完整性 / 用户可见 / 测试抓不住回归）
- **位置**：
  - `lib/zip.js:158` — `let normalized = String(name).replace(/\\/gu, '/').replace(/\/+/gu, '/')`
  - `lib/zip.js:163-164` — 归一化后含 `..` 段则 `throw new TypeError(...)`
  - `lib/download-route.js:323` — 预扫描只拼 `relativeName`，**不做任何校验**
- **复现**（真实临时目录 + 真实路由代码，非 mock）：

  ```bash
  # 建两个 POSIX 合法文件名（Linux 文件名允许反斜杠）
  printf BACKSLASH > 'ws/a\b.txt'
  printf DOTS      > 'ws/x\..\evil.txt'
  # 请求 ws 的 ZIP
  GET /api/workspace.download?sessionId=s&path=<ws>&kind=zip
  ```

  实测结果：

  | 源文件名 | 归档条目名 | 结果 |
  |---|---|---|
  | `a\b.txt` | **`a/b.txt`** | 200，静默改名为「子目录 + 文件」，归档无法还原 |
  | `x\..\evil.txt` | — | 200 且**已发出 120 字节**后流内抛 `TypeError: zip entry name must stay relative`，无 EOCD |

  第二个用例的原始输出：

  ```
  status: 200 type: application/zip
  bytes received: 120
  has EOCD: false
  stream error: TypeError: zip entry name must stay relative: x\..\evil.txt
  entries visible in raw local headers: "a/b.txt", "ok.txt"
  ```

- **论证**：
  1. `\` 在 POSIX 文件名里合法（Windows 归档用 `tar` 在 Linux 解出、脚本生成、用户手输都可能出现），不是构造出来的怪输入。
  2. `normalizeEntryName` 把 `\` 当 Windows 路径分隔符改写成 `/`，等于把**一个文件**变成**一个目录路径**——静默数据损坏，且可能与真实目录名 `a/` 冲突。
  3. 改写后若产生 `..` 段，`TypeError` 在**响应体已开始发送之后**才抛，HTTP 状态已是 200，客户端得到截断 ZIP；此时无法再按 SPEC 2.6 返回 `read-failed` 500。
  4. 现有 92 条单测 + 23 条 e2e **都没有反斜杠文件名用例**，这条回归抓不住。
- **建议修法**（对齐官方 `dsh-session-log-export/lib/index.js:131-136`）：
  1. `normalizeEntryName` 不再把 `\` 改写成 `/`；按官方做法把 `[\\/\u0000-\u001f\u007f]` 统一替换为 `_`，保持「一个文件 → 一个条目」。
  2. 把校验前移到 `scanDirectory`：每生成一个 `relativeName` 就校验（无控制字符、UTF-8 字节数 ≤ 65535 以满足 `lib/zip.js:210` 的 uint16 名字长度），非法时在**发送响应体之前**抛出 `DownloadError(500,'read-failed')`（或对不可表示的名字跳过并计数）。
  3. 补测试：反斜杠名、`\..\` 名、超长名（>65535 字节）三个用例，断言要么 200 且条目名安全、要么响应体前失败，**绝不**出现 200 + 无 EOCD。

### P2

#### P2-1 SPEC 2.7 与 SPEC 4.2 自相矛盾：HEAD 无响应体，客户端无法「解析错误体」

> **状态：已解决（SPEC 修订 `041a2d2`）。** 4.2 改为「按状态码映射」，2.7 补充「HEAD 错误无 body」。

- **位置**：`SPEC.md:104`（HEAD 不产生响应体）vs `SPEC.md:128`（非 2xx 时解析错误体）；`client/client.js:476-495`（`readFailure` 对 HEAD 调 `response.json()`，必然失败后回落到状态码）
- **论证**：两者不可能同时满足（HTTP 规定 HEAD 无 body）。实现选择了「HEAD 无 body + 客户端按状态码兜底」，行为合理，但后果是 **409 的精确 code 丢失**：`not-regular-file` 与 `not-directory` 都只显示 `error.notDownloadable`（"目标类型不支持下载"），用户分不清「是符号链接」还是「不是目录」。实测 HEAD 409 无 body，GET 409 带 `{"error":"not-regular-file","kind":"symlink"}`。
- **建议**：修订 `SPEC.md` 4.2 措辞为「非 2xx 时按状态码展示错误（HEAD 无响应体，无法读取 code）」；若要精确文案，客户端在 HEAD 失败后追加一次小范围 GET 读 JSON（或服务端在 HEAD 错误时改发 4xx + 短 body，需先确认 Connection 允许）。

#### P2-2 SPEC 2.2 公式与「会话不存在 → 404」自相矛盾，实现选了更安全的一侧

> **状态：已解决（SPEC 修订 `041a2d2`）。** 2.2 已改写为「会话必须存在，否则 404；仅无会话存储时降级 fallback root」。**但修订引入一处新的不一致，见 P2-10。**

- **位置**：`SPEC.md:37-42`；`lib/paths.js:49-68`
- **论证**：SPEC 的表达式 `sessions.get()?.header?.cwd ?? persistence.stat()?.header?.cwd ?? sandboxPolicy.workspaceRoot` 字面执行的话，**不存在的会话也会拿到 workspaceRoot**，永远不会 404；与下一行「会话不存在 → 404」冲突。实现选择「有会话存储但查不到 → 404」（`lib/paths.js:66-67`），实测真实实例 `sessionId=does-not-exist` → `404 session-not-found` ✓。这是**更安全**的读法，但属于对 SPEC 字面的偏离。
- **建议**：修订 SPEC 2.2，明确「会话必须存在（live 或 stored）才解析 root；仅当部署未挂载任何会话存储时用 fallback root 并标记降级」。同时把 `sessionsVerified:false` 的降级模式写进契约（当前是实现在无会话存储时接受任意 sessionId 用 workspaceRoot，因 root 与调用者身份无关，无越权，但契约没写）。

#### P2-3 `MAX_FILE_BYTES` 在 `size` 未知时完全不生效

> **状态：已修复并复评通过（`5f419ec`）。** 复评证据见 §6.2。

- **位置**：`lib/download-route.js:220` — `if (info.size !== undefined && info.size > MAX_FILE_BYTES)`
- **论证**：`FsInfo.size` 是可选字段（`dsh-fs` 类型：`size?: number`）。本地后端总给 size，但远程/沙箱后端可能不给；此时既不 413 也不设 `content-length`，`readFileChunks` 会**无上限读到 EOF**，违背 SPEC 2.5「512 MiB 超限 → 413」。
- **建议**：size 未知时按 SPEC 直接 `413 too-large`（fail-closed），或边读边计数、超限中断并记录（会变成截断，故推荐前者）。

#### P2-4 apply 时的 `fs` 前置检查与「按请求解析服务」设计不一致

> **状态：已修复并复评通过（`5f419ec`）。** 复评证据见 §6.2。

- **位置**：`lib/index.js:51-55`
- **论证**：`apply` 要求 `fs` 此刻已在位才注册路由；而 handler 的注释（`lib/index.js:39-41`）与实现（`lib/download-route.js:162`）都设计成「每次请求 `ctx.get('fs')`，服务被替换/重启也能跟上」。若部署里 `fs` 在 apply 之后才 ACTIVE（Cordis 允许），路由将**永不注册**，且只有一条 warn。当前 profile 顺序下 `fs` 先于本插件，实测正常，但这是顺序依赖而非契约保证。
- **建议**：去掉 `apply` 的 `fs` 前置检查，缺失时让请求走 500 `read-failed`（已有该分支）；或把 `fs` 放进 `inject`（那样插件会被 parked 而不是静默无路由，语义更诚实）。

#### P2-5 客户端 `__test` 测试接缝挂在生产导出上

> **状态：已解决（方案 a，`3caa669`）。** 复评证据见 §6.1。

- **位置**：`client/client.js:1263-1285`
- **论证**：shell 只读 `name`/`inject`/`apply`，多出的属性不会改变行为（实测 boot 图正常、e2e [8] 通过），但把内部实现（含可变字典 `zh`/`en`、`requestDownload` 等）暴露在产物导出面上，属于测试接缝泄漏；且测试直接驱动内部函数，**绕过了真实注册路径**。
- **建议**：改为测试内 `new Function` 重新求值取内部符号，或把纯函数抽到独立可 import 的文件；若保留，至少在文件头声明这是公开导出面的一部分。

#### P2-6 `lib/services.js:26` 的 own-property 回退是死代码（回答 lead 的问题 4）

> **状态：已修复并复评通过（`5f419ec`）。** 复评证据见 §6.2。

- **位置**：`lib/services.js:25-26`
- **论证**：生产 Cordis 上下文**必有** `ctx.get`（静态 Context 与动态白名单 Proxy 都提供，见 `dsh-cordis-client-runner/lib/client.js:344`），所以第 25 行先返回，第 26 行永远不可达。测试侧同样不可达：`test/host/support/local-fs.mjs:168` 与 `test/host/index.test.mjs:51` 的假 ctx **都实现了 `get`**，全仓没有任何测试触发该分支（`grep -rn serviceOf test/` 无命中）。
- **结论（针对 lead 关心点）**：**生产不可能误判**——不是「恰好不会」，而是该分支被 `typeof ctx.get === 'function'` 完全短路，Cordis 的两种上下文形态（静态 Context、动态守卫 Proxy）都满足。风险不在误判，而在于这是一段**无测试覆盖的死代码**，会让人误以为「没有 `get` 的 ctx」是受支持形态。
- **建议**：删除回退分支，只保留 `ctx.get(...)`（包一层 try/catch 返回 undefined 以保住「apply 不抛」），并给 `serviceOf` 补一条「ctx 无 get 时返回 undefined」的用例。

#### P2-7 `qa-e2e.sh` / `qa-boot.sh` 固定端口且无互斥，并发跑会互相 kill 并产出假 FAIL

> **状态：已在工作区修复（qa，未提交）。** 复评证据见 §6.3。

- **位置**：`scripts/qa-e2e.sh:13`（`PORT=${QA_PORT:-46050}`）、`:30`（`trap stop_instance EXIT`）、`scripts/qa-boot.sh`（同端口，无锁）
- **复现**：两个进程同时 `./scripts/qa-e2e.sh` → 一方的 `trap` 停掉另一方正在用的实例 → 大量 `curl: (7) Failed to connect to 127.0.0.1 port 46050`，报告 `FAIL (pass=19 fail=27)`。串行重跑 23/23 全绿。
- **论证**：这是**工具/流程缺陷**，不是产品缺陷；但它会产出误导性报告（我这次就拿到了假 FAIL），在多 agent 并发（本仓库的协作方式）下概率很高。
- **建议**：`qa-e2e.sh` 启动前 `flock` 一个 `.qa/e2e.lock`，或检测端口已被本仓实例占用时直接报「已有 e2e 在跑」并退出；`qa-boot.sh start` 增加「端口被占但不是自己的 PID」的显式报错。

#### P2-8 客户端路径比较用字符串前缀（低风险）

> **状态：已解决（`3caa669`）。** 复评证据见 §6.1。

- **位置**：`client/client.js:353` — `if (!current.startsWith(root)) return crumbs`
- **论证**：`current` 由 `joinPath(root, ...)` 派生、`root` 来自会话 cwd，非攻击面；但 `root='/a/b'`、`current='/a/bc'` 时会误判为子路径。实际调用路径构造不出该输入，属健壮性瑕疵。
- **建议**：改为按路径段比较（`current === root || current.startsWith(root + '/')`）。

#### P2-9 ZIP 流式读取对每个文件多一次 EOF 探测读（低效，非缺陷）

- **位置**：`lib/download-route.js:385-395`（`limit === undefined` 时循环到 `chunk.length === 0`）
- **论证**：实测 2 个文件共 4 次 `readByteRange`（每文件 1 次数据 + 1 次空读）。有界且不影响正确性；大目录会多 1 次 syscall/文件。
- **建议**：可选。用 `info.size` 作为 limit（ZIP 路径当前传 `undefined`），可省掉 EOF 探测。

---

#### P2-10 【新增】SPEC 2.2 修订引入的 503 分支代码未实现，且与 2.6 冲突

> **状态：已修复（`cd59407`）。** 2.2 末行改为「→ 404 session-not-found（与 2.6 一致；2.6 无 503 码）」，与实现一致，代码未改。

- **级别**：P2（契约与实现不一致；退化部署下才可达）
- **位置**：`SPEC.md:45`（「若 workspaceRoot 也没有 → `503 read-failed`」）vs `lib/paths.js:66`（`return fallback === undefined ? { found: false } : ...` → 路由抛 `404 session-not-found`）
- **实测**（无任何会话存储 + 无 workspaceRoot 的退化 ctx）：

  ```
  no stores, no workspaceRoot -> {"status":404,"body":{"error":"session-not-found",...}}
  stores present, unknown sid  -> {"status":404,"body":{"error":"session-not-found",...}}
  ```

- **两处不一致**：
  1. SPEC 说 503，代码返回 **404**；
  2. SPEC 2.2 写「503 **read-failed**」，但 SPEC 2.6 的错误码表把 `read-failed` 定为 **500**，且全表没有 503。
- **可达性**：仅当部署同时未挂载 `sessions` 与 `sessionPersistence`、且 `sandboxPolicy.workspaceRoot` 也为空——真实 profile 两者都挂载，**不可达**。
- **建议**：二选一，推荐 (a)：
  - (a) 把 SPEC 2.2 末行改为「若 workspaceRoot 也没有 → `404 session-not-found`」（与代码一致，也符合「没有可确认的会话」语义）；
  - (b) 若确实要 fail-closed 503，则代码返回 503、并在 2.6 表中新增 `503 unavailable` 一行（不要复用 `read-failed` 的 500 定义）。

## 二、Standards 轴明细（结论：有条件通过，0 P0 / 0 P1 / 4 P2）

| 检查项 | 结论 | 证据 |
|---|---|---|
| A1.1 两端 `apply` 不抛异常 | ✅ | 宿主 `lib/index.js:44-66` 全部路径 return/warn；客户端 `client/client.js:1225-1254` 整体 try/catch；`whenAvailable`/`hold` 各自 try/catch |
| A1.2 鉴权不自造 | ✅ | `grep -rniE "cookie\|authorization\|origin\|referer\|admit(\|requestRejection" lib/` 仅命中注释一行 |
| A1.3 目录围栏用 `contains` | ✅ | `lib/download-route.js:246` → `lib/paths.js:155-158`（resolve 后比较 canonical target） |
| A1.4 不整文件入内存 | ✅ | `grep readBytes\|Buffer.concat lib/` 除 `lib/zip.js` 头构造外无命中；流式窗口 1 MiB |
| A1.5 错误体按 SPEC 2.6 | ✅（1 处契约矛盾见 P2-1） | `lib/download-route.js:425-443`；实测 8 个 code 全部命中 |
| A1.6 零构建 / 白名单 require | ✅ | 仅 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives`（`client/client.js:31-33`），全在 shell `staticModules` 内 |
| A1.7 不碰真实 profile | ✅ | 所有脚本走 `DSH_HOME=$PWD/.qa/home`、端口 46050；grep 无裸 `dsh web` 之外的 profile 写入 |
| A2 代码组织（4 文件分层） | ✅ | `services` / `paths` / `zip` / `download-route` 职责清晰，无上帝文件 |
| A2.3 JSDoc 完整性 | ✅ | 每个导出符号都有 `@param`/`@returns`，与官方注释密度相当 |
| A2.7 无 SPIKE 残留 | ✅ | `grep -rn SPIKE lib/ client/` 无命中 |
| A3 测试质量 | ✅（缺口见 P1-1） | 92 单测 + 23 e2e 全绿；ZIP 用外部 `unzip`/`zipinfo`/Python `zipfile` 三重校验；假 ctx 会像 Cordis 一样对未声明属性抛错（`test/host/support/local-fs.mjs:148-176`）——这一处设计很好 |
| A4 坏味道 | ⚠️ P2-6（死代码）、P2-5（测试接缝） | 无 Duplicated Code / Feature Envy 级别问题 |
| 遗留调试输出 | ✅ | `grep console.log lib/` 无命中 |

---

## 三、Spec 轴逐条对照

图例：✅ 已实现 ｜ ⚠️ 偏离（附理由）｜ ❌ 未覆盖 ｜ ❓ 无法验证

### SPEC 2 宿主路由

| 条目 | 结论 | 证据 |
|---|---|---|
| 2 路由形态与注册（GET/HEAD、`requestBody:'buffered'`、`ctx.effect` 持 disposer） | ✅ | `lib/download-route.js:31`、`lib/index.js:56-65`；真实实例 401/403/404/400/200 全部符合 |
| 2.1 参数校验（sessionId/path/kind，NUL/超长/非法 kind → 400） | ✅ | `lib/download-route.js:122-149`；实测 400 + 正确 code |
| 2.2 会话作用域解析 | ⚠️ P2-2 | 三级回退实现，但「未知会话」按 404 处理而非公式回退到 workspaceRoot（更安全，但与字面公式不一致） |
| 2.3 `auto` 判定矩阵（5 种 lstat × 3 种 kind） | ✅ | `lib/download-route.js:191-203`；实测 file/directory/symlink/other × auto/file/zip 全部命中预期状态码 |
| 2.3 目录围栏 → 403；单文件不额外检查 | ✅ | 实测：`..`→403、绝对越界→403、`/ws-evil`→404、软链祖先→409/403；单文件越界→200（与预览同权限，符合契约） |
| 2.3 ZIP 内软链跳过 + 计数头 | ✅ | 实测 `x-workspace-download-skipped-symlinks: 2`（`tree` 目录含 2 个软链），归档内无软链条目 |
| 2.4 文件响应头四项 | ✅ | 实测 `content-type: application/octet-stream`、`content-length: 13`、`content-disposition`（含 `filename*`）、`nosniff` |
| 2.4 目录响应头 + `cache-control: no-store` | ✅ | 实测 `application/zip`、`tree.zip`、`nosniff`、`no-store` |
| 2.4 文件名清洗与 RFC 5987 | ✅ | 14 组注入用例实测：CRLF/NUL/引号/分号/全点/超长/中文 全部无害化（见 §五） |
| 2.5 四个上限常量与行为 | ⚠️ P2-3（size 未知时单文件上限失效） | `lib/download-route.js:34-40`；稀疏 512MiB+1 → 413；20001 条目 → 413；2.4 GiB 总量 → 413（e2e [5][5b][5c] 通过） |
| 2.6 八个错误码 → 状态码 | ✅ | 实测 400/403/404/409/413/500 全覆盖；`not-regular-file` 附 `kind`、`too-large` 附 `limit` |
| 2.7 HEAD 同校验同头、无响应体、ZIP 省略 content-length | ✅ | 实测 HEAD 与 GET 状态/头一致；`readByteRange` 调用数 **0**（内容零读取，仅目录元数据扫描）；HEAD 200 时 body 长度 0；ZIP `content-length` 缺失 |

### SPEC 3 ZIP 规范

| 条目 | 结论 | 证据 |
|---|---|---|
| 标准 ZIP / deflate / UTF-8 bit 11 | ✅ | Python `zipfile` 读 flags：`0x0808`（bit3 data descriptor + bit11 UTF-8）；`unzip -t` 无错 |
| 条目名相对、目录 `/` 结尾、size 0 | ✅ | `unzip -l` 输出 `empty-dir/`、`nested/`、`nested/deep/` 均为 0 字节目录条目 |
| 顺序：目录优先、同层按名排序、稳定 | ✅ | `nested/`→`nested/deep/`→`nested/deep/b.txt`→`nested/a.txt`→`hello.txt`；两次导出条目序一致（纯码点比较，不受 locale 影响） |
| 空目录出现条目 | ✅ | `empty-dir/` 在归档中 |
| 中文/特殊字符名可还原 | ✅ | `中文 文件名.txt` 被 `unzip -l` 与 Python 正确还原；`filename*` 百分号编码正确 |
| 流式、不整包入内存 | ✅ | `ReadableStream` + `highWaterMark:1` + 逐窗读；ZIP 生成器逐 chunk 产出 |
| 反斜杠文件名 | ❌ **P1-1** | 见 P1-1 |
| 7z / Windows 资源管理器还原 | ❓ 无法验证 | 环境无 `7z`、无 Windows；已用 `unzip`/`zipinfo`/Python `zipfile` 三工具交叉验证 UTF-8 名 |

### SPEC 4 浏览器端

| 条目 | 结论 | 证据 |
|---|---|---|
| 4.1 入口 1/2（两个 action 槽位，owner `absolutePath`，kind=zip/file） | ✅ | `client/client.js:1175-1191`；槽位名与官方 `dsh-client-ui-open-in-app/lib/client.js:853-871` 一致 |
| 4.1 入口 3（`sidebarRightTabs.register` + `pane.tab` 槽位） | ✅ | `client/client.js:1137-1151`（`priority:'extension'`、page 类型无 `patterns`）、`:1199-1218`（body key = definition `id`，符合官方 `tab-registry.d.ts` 要求） |
| 4.1 下载页面包屑/列表/逐行下载 | ✅ | `client/client.js:868-986`（`nav[aria-label]` + `aria-current` + 每行按钮）；列表用 `remote.workspaceFiles.list(sessionId, path, signal)`（`:1002`，签名与官方一致） |
| 4.2 URL document-relative | ✅ | `client/client.js:54`（`'/api/workspace.download'.slice(1)`）；测试断言不以 `/` 开头 |
| 4.2 HEAD 预检失败不触发下载 | ✅ | `client/client.js:558-562`；测试断言「不创建也不点击 anchor」（`test/client/controller.test.mjs:126-127`） |
| 4.2 HEAD 失败展示错误体 | ⚠️ P2-1 | HEAD 无 body，只能按状态码兜底 |
| 4.2 2xx → `<a download>`，JS 不缓冲 | ✅ | `client/client.js:571-589`；无 `blob`/`fetch` 整包 |
| 4.2 状态机 / `aria-busy` / 可重试 | ✅ | `idle/downloading/error` + `aria-busy`（`:659`、`:755`）+ Toast/行内 `role=alert` |
| 4.3 locale 命名空间与中英双语 | ✅ | `client/client.js:45`、`:59-130`；测试断言「每个键双语非空」 |
| 4.3 图标按钮 `aria-label` + `title` | ✅ | 工具栏 `:658-660`、行按钮 `:754-756`、刷新 `:917-918`、面包屑 `:903-904` |
| 4.4 客户端 apply 不抛、缺依赖降级 | ✅ | `:1225-1254`；`inject=['slots']` 仅硬门禁 slots，`locale`/`sidebarRightTabs`/`remote` 走 `ctx.get` 可选（`:42`）——**这是本轮最重要的设计正确点**，避免 remote 缺失时三个入口全灭 |

### SPEC 5 验收标准

| # | 验收项 | 结论 | 证据 |
|---|---|---|---|
| 1 | 预览页下载文件、中文名正确 | ✅ | e2e [2][2b][2c] 通过；我另行核对 sha256 与源文件一致 |
| 2 | 文件树头部下载工作区 ZIP、`unzip -t` 通过 | ✅ | e2e [3][3b] 通过；我另行跑 `unzip -t`/`zipinfo`/`zipfile.testzip()` 全通过 |
| 3 | 下载页可开、面包屑、文件行/目录行下载 | ✅ | e2e [8] 断言 boot 图含三个入口；`pane` 单测覆盖面包屑/排序/降级 |
| 4 | 匿名 401、跨站 403、越界目录 403 | ✅ | 真实实例实测：匿名 GET/HEAD 401、`Origin: evil` 403、绝对越界 403 |
| 5 | 超限 413、不 OOM、不静默截断 | ✅（P1-1 是另一类截断） | e2e [5][5b][5c][5d] 通过；条目上限在响应体前判定 |
| 6 | 坏参数/坏路径不崩宿主 | ✅ | 400 全覆盖；e2e [6][7][7b] 通过；实例在全部 413/400 后仍健康（[5d]） |
| 7 | 中英文案与 aria 齐全 | ✅ | 字典键集一致；图标按钮 aria 齐全 |
| 8 | `dump-config` 无告警；真实 profile 刷新生效 | ⚠️ 部分 | `DSH_HOME=.qa/home dsh --profile web --dump-config` 无告警、含插件行 ✅；「真实 profile 安装后刷新生效」属阶段 4，本轮**无法验证** |

---

## 四、安全轴明细

### C1 鉴权与信任边界

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C1.1 无自造鉴权 | ✅ | `lib/` 内 grep 无 cookie/origin/token 校验；只调 `ctx.connection.fetch.register`（`lib/index.js:58`） |
| C1.2 无字符串前缀式围栏绕过 | ✅ | 围栏是 canonical target 的 `contains`；实测 `/ws-evil` → 404（不是 200） |
| C1.3 仅 owner Peer 可达 | ✅ | 真实实例：匿名 GET/HEAD → 401，带 cookie + 跨站 `Origin` → 403（由 Connection 判定） |
| C1.4 sessionId 只用于解析 root，不用于授权 | ✅ | `lib/paths.js:49-68` 只用 sessionId 取 cwd；root 与调用者身份无关 |

### C2 路径与围栏

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C2.1 围栏用 canonical contains | ✅ | `lib/paths.js:155-158` |
| C2.2 围栏在 resolve 之后 | ✅ | `lib/download-route.js:245-248` |
| C2.3 路径穿越 | ✅ | 实测 `..`→403、`/abs/outside`→403、`sub/../escape-dir`→409、`ws/sub/..`→200（解析回 root，正确）、NUL→400 |
| C2.4 软链祖先逃逸 | ✅ | 实测：`escape-dir`（指向工作区外的目录软链）作为目录目标 → 409；作为 `auto` → 409 `kind:symlink`；`./escape-dir/` 同 |
| C2.5 ZIP 内软链条目 | ✅ | 实测归档内无软链、`skipped-symlinks: 2`；预扫描用 `lstat` 逐个判定（`lib/download-route.js:321-327`），不依赖 `listDir` 的「软链报目标类型」语义——这点做对了 |
| C2.6 ZIP 条目名不含绝对路径/`..`/盘符 | ⚠️ **P1-1** | 反斜杠改写可制造 `..` 段与幻影目录 |
| C2.7 单文件与预览同权限 | ✅ | 实测工作区外单文件 → 200（7 字节）；与 SPEC 2.3 明确要求一致。**提示**：这意味着已认证 owner 可下载进程可读的任意文件（含 `~/.dsh/.credentials.yaml`），与预览能力等同，属契约设计而非新提权，但建议 lead 在阶段 4 明确确认这是期望的暴露面 |

### C3 错误与信息泄漏

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C3.1 无堆栈 | ✅ | 实测 400/403/404/409/413 响应体均为单行 JSON，无 `at `/`stack`/`Error:` |
| C3.2 `read-failed` message 安全化 | ✅ | `lib/download-route.js:462-468` 压平控制字符 + 截断 300 字符；仅保留后端 message，不含 stack |
| C3.3 不回显 errno 原文结构 | ✅ | 只取 `error.message`，不序列化 `code`/`syscall` |
| C3.4 未知异常有兜底 | ✅ | `lib/download-route.js:111-113` + `:425-443`；abort 时明确报「请求已中止」 |

### C4 响应头注入

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C4.1 文件名清洗 | ✅ | `lib/paths.js:180-189` 去控制字符与分隔符 |
| C4.2 RFC 5987 编码 | ✅ | `lib/paths.js:228-233` + `:258-265`；实测 14 组注入用例无 CRLF、无残缺 `%` |
| C4.3 用 `Headers` 设置而非裸拼 | ✅ | `new Response(..., { headers })` |
| C4.4 nosniff + no-store | ✅ | `lib/paths.js:272-281`；实测两处头都在 |

### C5 上限 / 内存 / 背压 / abort

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C5.1 单文件超限在响应体前 413 | ✅ | 实测稀疏 512MiB+1 → 413，HEAD 也 413 且 body 0 |
| C5.2 预扫描受 `MAX_ENTRIES` 约束（边收边判） | ✅ | `lib/download-route.js:368-371` 每入一个条目即 `assertScanBudget`，超限立即抛 |
| C5.3 总量超限在响应体前 413 | ✅ | 同上；e2e [5c] 通过 |
| C5.4 读窗口 1 MiB | ✅ | `lib/download-route.js:40`、`:385-395` |
| C5.5 背压 | ✅ | `ReadableStream{highWaterMark:1}` + 生成器逐 chunk 产出（`lib/zip.js:524-545`、`lib/download-route.js:402-417`）；`deflate.write` 返回 false 时等 `drain`（`lib/zip.js:311`） |
| C5.6 abort 传播 | ✅ | `request.signal` 贯穿 `lstat/stat/listDir/readByteRange`；`deflateEntry` 的 `armAbort` 销毁压缩器（`lib/zip.js:274-286`）；`stream.cancel` 调 `iterator.return` |
| C5.7 并发 | ✅ | 无共享可变状态；每请求独立 `entries`/`stats` |
| C5.8 解压侧安全 | ✅ | 归档由外部 `unzip -t`/Python 校验 CRC 通过 |
| C5.9 深目录不爆栈 | ✅ | `visit` 每层 `await`，同步栈不增长；条目数受 20000 上限约束 |
| C5.10 预扫描内存有界 | ✅ | 上限 20000 条目 / 2 GiB；中央目录缓冲 ~2–6 MB |

### C6 客户端安全与可达性

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C6.1 URL 拼接 | ✅ | `URLSearchParams`（`client/client.js:387-399`） |
| C6.2 document-relative | ✅ | `:54`；测试断言不以 `/` 开头 |
| C6.3 无 `dangerouslySetInnerHTML`/`innerHTML`/`eval` | ✅ | grep 无命中；错误信息走 React 文本节点 |
| C6.4 服务端 message 渲染不构成 XSS | ✅ | `failureText` 返回字符串交给 React；`format` 只做 `{name}` 插值 |
| C6.5 aria-label + title | ✅ | 见 Spec 4.3 |
| C6.6 键盘可达 | ✅ | 全部为原生 `<button type="button">` / primitives `Button`，无 `div onClick` |
| C6.7 焦点/语义 | ✅ | `nav[aria-label]`、`aria-current="page"`、`role=alert`/`role=status` |
| C6.8 无 eval/内联脚本 | ✅ | grep 无命中 |
| C6.9 不在 JS 内缓冲下载 | ✅ | 只用 anchor 点击 |
| C6.10 卸载清理 | ✅ | `useEffect` 返回时 `abort()`（`:599-602`）、列表 effect 依赖 `lifetime` 与 `revision`（`:1091-1096`） |

### C7 boot 失败风险

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| C7.1 宿主 apply 不抛 | ✅ | 缺 connection/fs 只 warn（`lib/index.js:47-55`）；`warn()` 自身 try/catch |
| C7.2 客户端 require 白名单 | ✅ | 仅 3 个模块，均在 shell `staticModules` 内 |
| C7.3 `inject` 声明与实际使用分离 | ✅ | `inject=['slots']`；`remote`/`locale`/`sidebarRightTabs` 全走 `ctx.get`——若按任务卡把 `remote` 写进 inject，workspaceFiles 缺失时三个入口会全灭，实现避免了这一点 |
| C7.4 dump-config / boot 图 | ✅ | `--dump-config` 无告警含插件行；e2e [8] boot 图含三个入口；combo URL 200 |
| C7.5 插件失败不影响宿主 | ✅ | 重启后仍加载（e2e [9][9b][9c]）；客户端整体 try/catch |

---

## 五、我实际执行的验证（可复现）

```bash
# 1) 全量单测
node --test 'test/**/*.test.mjs'          # 92 pass / 0 fail（23 条 e2e 需实例，默认 skip）
# 2) 隔离实例 e2e（串行跑，勿与他人并发）
./scripts/qa-e2e.sh                        # 23/23 pass
# 3) 真实实例鉴权与错误码
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:46050/api/workspace.download?sessionId=x&path=."   # 401
curl -s -b cookies -H 'Origin: https://evil.example' ... # 403
# 4) 文件字节保真
sha256sum <源文件> /tmp/dl1.bin               # 一致
# 5) 归档外部校验
unzip -t /tmp/ws.zip && zipinfo -v /tmp/ws.zip
python3 -c "import zipfile;z=zipfile.ZipFile('/tmp/ws.zip');print(z.testzip())"   # None
# 6) HEAD 零内容读取（插桩 readByteRange 计数）
#    见探针：HEAD file → reads=0；HEAD dir zip → reads=0, lists=2
# 7) 围栏与软链（真实临时目录）
#    `..`→403、绝对越界→403、`ws-evil`→404、`escape-dir`→409、`ws/sub/..`→200
# 8) P1-1 复现
#    见 §一 P1-1 的两行 printf + 一次 ZIP 请求
```

---

## 六、复评结论

> 复评基线：`041a2d2`（HEAD = `5f419ec` 宿主修复 + `3caa669` 客户端修复 + SPEC 修订）。
> 复评只验证「该问题是否消除」，不重跑全量三轴；每条给出复评方式与独立证据。

### 6.1 复评汇总

| 编号 | 级别 | 结论 | 复评方式 |
|---|---|---|---|
| **P1-1** ZIP 条目名 | P1 | ✅ **已修复** | 原复现脚本原样重跑 + 超长名/碰撞名探针（§6.2） |
| **P2-3** `size` 未知 | P2 | ✅ 已修复 | 假 fs 无 size → 413；有 size → 200（§6.3） |
| **P2-4** apply 的 `fs` 前置检查 | P2 | ✅ 已修复 | 无 fs 的 ctx → 路由仍注册；请求 → 500（§6.3） |
| **P2-5** 客户端 `__test` | P2 | ✅ 已解决（方案 a） | 导出面 / 注册面 / require 白名单（§6.4） |
| **P2-6** own-property 死代码 | P2 | ✅ 已修复 | 无 `get` 的 ctx → undefined；grep 无残留（§6.3） |
| **P2-8** 路径按段比较 | P2 | ✅ 已解决 | 12 组边界矩阵 + 旧 bundle 反向验证（§6.4） |
| **P2-1** SPEC 2.7/4.2 | P2 | ✅ 已解决（SPEC 修订） | 修订文本与实现一致（§6.5） |
| **P2-2** SPEC 2.2 | P2 | ✅ 已解决（SPEC 修订） | 修订文本与实现一致，**但引入 P2-10**（§6.5） |
| **P2-7** e2e 并发 | P2 | ✅ 已修复（`cd59407`） | 端口占用保护 + `flock`（§6.3） |
| **P2-9** 多余 EOF 读 | P2 | 未处理（可选，不阻断） | — |
| **P2-10** 【新】SPEC 2.2 的 503 分支 | P2 | ✅ 已修复（`cd59407`） | SPEC 2.2 改为 404，与实现一致（§6.5） |

### 6.2 P1-1 复评：已修复

用**与原始发现完全相同**的探针（真实临时目录 + 真实路由代码）重跑：

```
源文件              归档条目名
a\b.txt         -> a_b.txt          （单条目，不再变成 a/b.txt）
x\..\evil.txt  -> x_.._evil.txt    （无 .. 段）
```

原始输出（修复后）：

```
status: 200
bytes: 371
has EOCD: true | EOCD at: 349 | eocdAt+22 === len: true
entry names: ["a_b.txt","ok.txt","x_.._evil.txt"]
CHECK a\b.txt -> single entry a_b.txt: true
CHECK x\..\evil.txt -> x_.._evil.txt, no .. segment: true
CHECK no truncation (EOCD complete): true
```

三项复核全部通过：

1. **`a\b.txt` 是单条目 `a_b.txt`**，不再是 `a/b.txt`（`lib/zip.js` 的 `sanitizeArchiveSegment` 把 `[\\/\u0000-\u001f\u007f]` 替换为 `_`，不再把 `\` 改写成 `/`）。
2. **`x\..\evil.txt` → `x_.._evil.txt`**，条目名中不存在 `..` 段；不再有「200 + 截断」路径。
3. **EOCD 完整**（`eocdAt + 22 === bytes.length`），归档可被 `unzip -t` 解析。

另外独立验证的两条边界（同一缺陷类）：

| 场景 | 结果 | 判定 |
|---|---|---|
| 超长条目名（真实深层目录累计 65618 UTF-8 字节 > 65535） | 路由 **500 read-failed**，响应体 103 字节（是错误体，不是归档） | ✅ 在写响应体前失败 |
| 超长条目名（`createZipStream` 数组形态，66005 字节） | **同步抛 RangeError，零字节** | ✅ 可度量列表在首字节前全量校验 |
| 清洗后碰撞（`a\b.txt` + `a_b.txt` → 都映射 `a_b.txt`） | **500 read-failed**，message 含 `same archive name` | ✅ 正文前拒绝，不产出不可解归档 |
| 清洗规则抽查 | `a\b.txt`→`a_b.txt`、`x\..\evil.txt`→`x_.._evil.txt`、`a\u0000b`→`a_b`、`..`/`.`/空段→TypeError | ✅ |

`test/host/` 66/66 绿（原 60 + 新增 6），全量 `node --test 'test/**/*.test.mjs'` → **100 pass / 0 fail**。

### 6.3 P2-3 / P2-4 / P2-6 复评：已修复

| 编号 | 复评证据 |
|---|---|
| **P2-3** `size` 未知 | 假 fs 的 `stat` 返回 `{type:'file'}` 无 size → 路由 **413 too-large**（含 `limit`）；有 size（10）→ **200**，正常路径未受影响。`lib/download-route.js:226` 改为 `info.size === undefined \|\| info.size > MAX_FILE_BYTES`。 |
| **P2-4** apply 的 `fs` 前置 | 无 `fs` 的 ctx 调 `apply` → **路由仍注册**（`path=/api/workspace.download`、`methods=[GET,HEAD]`）；同 ctx 发请求 → **500 read-failed**「the filesystem service is unavailable」。`inject` 仍为 `['connection']`。 |
| **P2-6** own-property 死代码 | `grep -rn "hasOwnProperty\|ctx\[service" lib/` → **无命中**；`serviceOf({fs:'FS'},'fs')` → **undefined**（回退已删）；`ctx.get` 抛错 → undefined；`null` ctx → undefined。 |

### 6.4 P2-5 / P2-8 复评：已解决

#### P2-5 复评：接受「声明非契约」方案

- 文件头 `client/client.js:24-29` 与 `exports.__test` 的 JSDoc `client/client.js:1282-1287` 均写明：`__test` **不属于插件契约**，shell 只读 `name`/`inject`/`apply`（及插件声明时的 `Config`），产品侧无任何路径观察该导出。
- **「无运行时依赖」经核实成立**：`dsh-cordis-client-runner/lib/client.js:624-628` 只做 `{...plugin}` 展开与 `plugin.apply(...)` 调用；shell 产物 `dsh-web-frontend/dist/assets/index-BXV-oxvX.js` 中 `__test` 出现次数为 **0**。
- **零行为变化**：diff 只含注释 + 新增局部函数 `isWithin` + `breadcrumb` 改写；导出面仍是 `name/inject/apply` + 非契约 `__test`；`node --check client/client.js` 通过；`require` 仍只有 3 个白名单模块；`inject` 仍为 `['slots']`。
- **注册面复验**（假 loader 实测）：4 条槽位 + 1 个 tab 类型 + 1 个 locale 命名空间 = **6 条**，与 owner 声明一致；仅 slots 时仍注册两个 action 入口（降级正确）；无 slots 时 `apply` 不抛。
- **残留（已接受）**：测试仍直接驱动内部纯函数/纯视图，绕过真实注册路径。这是为「不必重新求值 bundle」付出的代价，已在代码写明，且注册路径另有 `createBrowserContext` 用例覆盖，故接受。

#### P2-8 复评：按段比较，且回归测试经证实有效

- 新增 `isWithin(root, path)`（`client/client.js:349-361`）：`path === root`，或 `path` 以 `root + '/'` / `root + '\\'` 开头（`root` 先去尾部分隔符）；`root` 为纯分隔符时退化为「以分隔符开头」——正确处理了 `root='/'` 的退化，比我原报告里的一行修法更严谨。
- `breadcrumb`（`client/client.js:363-386`）改用 `isWithin`，累计段从规范化后的 `base` 起算，尾斜杠不再影响下级拼接。
- **我独立跑的边界矩阵（12 组，全部符合预期）**：`/a/b` vs `/a/bc`→仅 root；`/a/bc/d`→仅 root；`/a/b/` 尾斜杠 root→正常下钻；`/` 根→`['/','/a','/a/b']`；`C:\work` vs `C:\work\a`→下钻；`C:\work` vs `C:\workx`→不下钻；祖先不被当作后代；`current=''`→仅 root；非字符串输入不抛。
- **回归测试确实能抓住旧缺陷**：把 `05ecaa5` 的旧 bundle 载入后跑新用例的断言，`/a/bc` 仍被误判为子目录（旧输出 `[{'b','/a/b'},{'c','/a/b/c'}]`），断言失败 → 新用例是真回归测试，不是摆设。
- 边界说明（非缺陷）：`breadcrumb` 不对 `..` 段做规范化；`C:\` 根拼接出 `C:/a`（混合分隔符）。两者都是**既有行为**，本次未引入，且 Windows 用例已把 `C:\work/a` 写成显式断言。

### 6.5 SPEC 修订与新增 P2-10

- **P2-1（已解决）**：`041a2d2` 把 4.2 改为「HEAD 非 2xx 时按状态码映射」，2.7 补充「HEAD 错误响应无 JSON 错误体」，并写明代价是 409 的两个 `kind` 不再区分。与 `client/client.js` 的 `readFailure` 兜底行为一致 ✓。
- **P2-2（已解决）**：`041a2d2` 把 2.2 改为「会话必须存在（live 或 stored），否则 404；仅当两个存储都未挂载时降级 fallback root 并标记 `sessionsVerified=false`」。与 `lib/paths.js:49-68` 一致 ✓。
- **P2-10（已在 `cd59407` 修复）**：修订曾引入一处新的契约/实现不一致——
  - `SPEC.md:45` 写「若 workspaceRoot 也没有 → **503 read-failed**」；
  - 实测代码返回 **404 session-not-found**（无会话存储 + 无 workspaceRoot 的退化 ctx）；
  - 且 `SPEC.md:45` 的「503 **read-failed**」与 2.6 错误码表冲突：2.6 把 `read-failed` 定为 **500**，全表没有 503。
  - 可达性：真实 profile 同时挂载 `sessions` 与 `sessionPersistence`，**该退化路径不可达**。
  - 采纳了推荐 (a)：`cd59407` 把 2.2 末行改为「→ 404 session-not-found（与 2.6 一致；2.6 无 503 码）」，与实现一致，代码未改 ✅。

---

## 七、最终结论（`6b00ee9` / 产品代码 `cd59407`）

> 评审对象：`6b00ee9`（= `cd59407` 产品代码 + qa 的 e2e 报告入库）。**产品代码 `lib/` `client/` `package.json` `cordis.patch.yml` `SPEC.md` 自 `cd59407` 起未再变化**（`git diff cd59407 6b00ee9 -- lib/ client/ ...` 为空），故 `cd59407` 上的冒烟结论对 HEAD 同样成立。
> 组成：`5f419ec` 宿主修复 + `3caa669` 客户端修复 + `041a2d2` SPEC 修订 + qa 的 `flock`/证据留存改造。
> 复评方式：在我自己的隔离实例（`DSH_HOME=.qa/rv-home`，端口 `46051`，不占用 QA 的 46050）上跑关键冒烟；产品代码全程只读。

### 7.1 结论：**P0 = 0，P1 = 0，可以合入**

| 轴 | 结论 | P0 | P1 | 剩余 P2 |
|---|---|---|---|---|
| Standards | 通过 | 0 | 0 | 2 |
| Spec | 通过 | 0 | 0 | 2 |
| 安全 | 通过 | 0 | **0** | 1 |

### 7.2 最终冒烟结果（全部实测，非推断）

| 用例 | 命令/方式 | 结果 |
|---|---|---|
| 匿名 GET | `curl` 无 cookie | **401** ✅ |
| 匿名 HEAD | `curl -I` 无 cookie | **401** ✅ |
| 跨站 Origin | 带 cookie + `Origin: https://evil.example` | **403** ✅ |
| **P1-1 反斜杠（用例 1）** | 真实文件 `a\b.txt` 的 ZIP | 条目 **`a_b.txt`**，无幻影 `a/b.txt` ✅ |
| **P1-1 `\..\`（用例 2）** | 真实文件 `x\..\evil.txt` 的 ZIP | 条目 **`x_.._evil.txt`**，无 `..` 段 ✅ |
| **P1-1 归档完整性** | `unzip -t` + Python `zipfile.testzip()` | **EOCD 完整、CRC 全 OK、`testzip() is None`** ✅ |
| **HEAD 零读取** | handler 层插桩 `readByteRange` | HEAD 文件 **reads=0**；HEAD 目录 **reads=0, lists=2**（仅元数据）✅ |
| **围栏 3 例** | `..` / 绝对越界目录 / 目录软链 | **403 / 403 / 409** ✅ |
| 围栏正例 | 工作区内子目录 | **200**，size=108 ✅ |
| HEAD 与 GET 同头 | 文件：`content-length: 12`、`content-disposition`、`nosniff`、`no-store`；ZIP：`content-length` 缺省、`skipped-symlinks: 2` | ✅ |
| 文件字节保真 | 中文名文件 sha256 | 源与下载**完全一致** ✅ |
| 实例日志 | `grep -icE "warn\|error"` | **0** ✅ |
| 单测 | `node --test 'test/**/*.test.mjs'` | **100 pass / 0 fail**（host 66 + client 34）✅ |

**未发现后续提交引入任何回归。**

### 7.3 剩余 P2 清单与不修理由

| 编号 | 内容 | 不修理由 |
|---|---|---|
| **P2-7** | `qa-boot.sh`/`qa-e2e.sh` 并发保护 | **已修**（`cd59407` 已含 `flock` + 端口占用方探测 + 只 kill 自己 PID）。剩余价值仅「提交后由 qa 自证」，不阻断。 |
| **P2-9** | ZIP 流式读取对每个文件多一次 EOF 探测读 | 纯低效（每文件多 1 次 syscall），不影响正确性、不影响内存与上限；改动会碰已充分验证的读循环，收益 < 风险，**建议不修**。 |
| **P2-10** | SPEC 2.2 的 503 分支 | **已修**：`cd59407` 把 2.2 末行改为「→ 404 session-not-found（与 2.6 一致；2.6 无 503 码）」，代码无需改动。 |

**结论：0 P0 / 0 P1 / 剩余 3 条 P2 全部为「已修」或「建议不修」，无阻断项。可以合入并进入安装验收。**

### 7.4 评审边界（如实声明未验证项）

- **7z / Windows 资源管理器还原中文名**：环境无 `7z`、无 Windows，**无法验证**；已用 `unzip` + `zipinfo` + Python `zipfile` 三工具交叉验证 UTF-8 bit11 与 CRC。
- **真实 profile（`~/.dsh`）安装后刷新生效**：属阶段 4（lead 的安装验收），本轮**无法验证**；`DSH_HOME=.qa/home dsh --profile web --dump-config` 无告警且含插件行已确认。
