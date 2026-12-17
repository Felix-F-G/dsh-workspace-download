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

---

## 八、v1.1 增量评审（文件树接管 + UI 重做，`51032aa`）

> 评审范围：`51032aa`（含 `7393d90` 的 workspaceFiles 子作用域修复、`ab21bc1` 的 e2e 数据根迁移）。
> 评审方式：静态阅读 + **用官方真实注册表代码驱动接管语义** + 单测/e2e 实跑。
> 说明：P1-1 与 P2-1 的修复已提交为 `74a1d88`，本文按「提交版 `74a1d88`」复核并标注原始发现版本 `51032aa`。

### 8.1 结论

| 项 | 结论 |
|---|---|
| 接管语义（shadow / 注销恢复 / 顺序无关） | ✅ **正确**，用官方注册表代码实测 |
| 是否会导致白屏/崩溃 | ✅ 未发现可达的崩溃路径；load 期无副作用，渲染期缺 primitives 才崩（已确认 primitives 全在） |
| `apply` 失败能否退回官方树 | ✅ 能；`74a1d88` 把注册顺序也调成了安全序，并已验证失败路径 |
| UI 规范（`docs/ui-spec.md`） | ✅ 令牌/尺寸/组件/注入方式全部符合，无写死颜色 |
| 树行为对齐官方 | ⚠️ 主体对齐；**状态恢复（滚动/展开）实为死代码**，见 P2-2 |
| e2e 回归 | ✅ 重跑 `pass=24 fail=0`（首跑有 1 条重启用例偶发失败，见 P2-7） |

**P1 一条（已修并复验通过）**；P2 六条（其中两条在提交版存在、已由工作区修复；四条仍建议处理）。

### 8.2 P1（已修复并复验通过）

#### P1-1 接管后官方 guide 入口消失，`workspace.files` 快捷命令失去发现路径

- **状态**：**已修复（`74a1d88`）**，复验通过。
- **提交版问题**：`filesDefinition` 无 `guide` 字段；而注册表 `guide()` 返回的是「**in force 类型的 guide 条目**」，接管后 in force 变成我们 → 官方 `files:workspace@10` 条目消失。
- **证据**（从 `dsh-client-ui-sidebar-right/lib/client.js:4505-4741` **原样抽取**官方 `SidebarRightTabRegistry` 驱动）：

  ```
  builtin only      guide = ["files:workspace@10"]
  after takeover    guide = []          ← 提交版：官方入口消失
  LOST entries: ["workspace"]
  ```

- **影响**：`workspace.files` 是 sidebar-files 注册的快捷命令（官方 `lib/client.js:950`），guide 页的 chip 指向它。接管后 guide 页少一个入口、快捷键发现性丢失；已打开的 files tab 不受影响（dispatch 按 kind 走我们的树）。不是白屏，但是用户可见的功能回退。
- **修复版复验**（`74a1d88`）：

  ```
  builtin only      guide = ["files:workspace@10"]
  after takeover    guide = ["files:workspace@10"]   ← 已保留
  LOST entries: []
  ```

  修复补上了与官方同形的 guide 条目（`id:'workspace'`、`commandId:'workspace.files'`、`order:10`、`icon: primitives.GuideArtworkFiles`）+ 两个 locale 键，并修正了原来那句错误注释（原注释声称「shipped guide entry keeps opening files」，实测不成立）。

### 8.3 P2（提交版存在，工作区已修）

#### P2-1 类型注册早于 body 注册：body 缺失时 pane 显示「不可用」而非回退官方树

- **状态**：**已修复（`74a1d88`）**，复验通过，未引入新问题（见 §8.3.1）。
- **原问题**：`51032aa` 先 `tabs.register(filesDefinition)`，再 `registerSeat(pane.tab, key=FILES_ID)`。
- **为什么危险**：官方 `TabSlot` 的 fallback 是 `tab.unavailable` 提示（`dsh-client-ui-sidebar-right/lib/client.js:1428-1436`），**不是**官方树 body（body 按 in-force 的 definition id 分发）。所以「类型已占住、body 没注册」时用户看到的是「此标签不可用」，官方树不会回来。
- **修复**：`74a1d88` 改成 seats 先注册、类型最后注册，并写明原因。

##### 8.3.1 对「先 body 后类型」的独立验证（lead 点名确认）

1. **顺序确实生效**（真实 apply 路径 + 假 loader 记录调用序）：

   ```
   slot:sidebar.right.pane.tab:dsh-workspace-download/files        ← index 3
   slot:sidebar.right.pane.tab.title:dsh-workspace-download/files  ← index 4
   tab:dsh-workspace-download/files:files                          ← index 6
   BODY before TYPE: true
   ```

2. **失败路径安全**（官方注册表 + 预先被别的 extension 占住 `files`，我们的类型注册必抛）：

   ```
   our type registration threw: true | sidebarRight: tab kind "files" is already registered (extension)
   in force after the failure: other-ext          ← 官方树仍在位，用户仍有文件树
   our seats left orphaned: ["pane.tab:dsh-workspace-download/files", "pane.tab.title:..."]
   ```

   孤儿席位**不会被渲染**：`TabSlot` 的 `entryKey` 是 `definition?.id ?? tab.kind`（in-force 的 id），我们不在位时 key 不匹配 → 无害。

3. **未引入的新风险**：无。类型注册失败时 seats 成为孤儿（无害，随插件卸载一起 dispose）；正常路径下 body/title 先就位、类型最后生效，不存在「占住 kind 但 body 缺失」。

4. **一处无法完全排除的既有窗口（两种顺序都有，非本次引入）**：若真实 `slots.inject` 在席位已声明时**异步**回调，则类型会先于 body 生效一帧，出现短暂「此标签不可用」。我用异步桩实测两种顺序都存在该窗口（`slots.inject` 延迟 10ms 时，类型仍会先注册）。shell 是压缩产物，我未能定位到真实 `slots.inject` 实现确认其同步性；官方插件在 `ctx.effect` 里直接依赖它，**按实现习惯应为同步**，故该窗口实际不可见。结论：新顺序**不会更差**，且严格改善了「body 注册抛错」的场景。

### 8.4 P2（仍建议处理，均不阻断合入）

> 下列 6 条在 `74a1d88` 上仍然存在（P1-1、P2-1 已修，不在本表）。

#### P2-2 树的状态缓存（滚动/展开恢复）实为死代码，且恢复后子目录会永久「加载中」

- **位置**：`client/client.js` `DirectoryTree.dispose()`（`TREE_CACHE.delete(this.tabId)`）、`start()`。
- **实测**（`__test.DirectoryTree` 直连）：

  ```
  1 restored expanded: ["/w","/w/sub"]
    levels after start: ["/w"] | list calls: ["/w"]
    /w/sub level = undefined  <- 渲染为「正在读取…」且再无触发
  2 after dispose, cache for tab-1 = undefined (undefined = reset)
  ```

- **两个问题叠加**：
  1. `dispose()` 删除缓存，而 unmount 就会 dispose（tab 切换默认 `keepMounted=false` 会卸载 body）→ 展开/选中/滚动状态**根本留不下来**，「remount 恢复」这条注释与实际行为相反；
  2. 假如缓存真被保留，`start()` 只 `load(root)`，恢复出来的展开子目录没有任何加载触发 → 永久显示「正在读取…」（latent bug）。
- **建议**：二选一——(a) 缓存只在 tab 关闭（`lifetime` abort）时删除，并在 `start()` 里对 `expanded` 的每个非 root 路径补 `load()+observe()`；(b) 直接去掉 `TREE_CACHE`，改依赖 shell 的 `keepMounted` 保活，避免两套状态。

#### P2-3 关闭自动刷新后 watch 流仍在跑

- **实测**：`setAutoRefresh(false)` 后 `watchers.size = 1`、`watcher aborted = false`，只是 `load()` 被跳过。
- **影响**：用户关掉自动刷新后，服务端仍在推送变更流（每个展开目录一条），属无谓的连接/流量占用。
- **建议**：关闭时 `unobserve` 全部展开目录，开启时重新 `observe`。

#### P2-4 畸形 listing 条目会让渲染抛错（当前不可达，但无错误边界）

- **实测**：`FilesTreeView` 传入 `entries: [null]` → `Cannot read properties of null (reading 'type')`。
- **可达性**：`workspaceFiles.list` 的返回被 zod 校验（`name`/`type` 必填），今天不可达；但 `load()` 只做了 `Array.isArray(entries)`，没有过滤元素。
- **放大因素（⚠️ 此判断已被 §11.3 更正）**：我当时只 grep 了 `dsh-web-frontend` 的 shell bundle，得出「没有产品级 error boundary」——**这是错的**：`@deepseek-ai/dsh-client-ui-renderer`（web profile 内的 `ui-renderer`）为每个 session 作用域条目包了 `SlotErrorBoundary`。真实失败形态是「裸 crash face + 条目被 abdicate」，不是白屏。详见 §11.3。
- **建议**：在 `load()` 收敛时过滤（`entry !== null && typeof entry === 'object' && typeof entry.name === 'string'`），代价一行；这是接管官方 UI 后唯一「我们的 bug 会拖垮整个界面」的放大路径，值得加。

#### P2-5 符号链接行看起来可下载，点下载得到 409

- `workspaceFiles.list` 对符号链接返回**目标类型**（官方类型注释明确：`A symlink reports the type of its destination`），所以软链到文件的行走 `kind=file`、软链到目录的行走 `kind=zip`；宿主 `lstat` 判为 `symlink` → 分别返回 `409 not-regular-file` / `409 not-directory`。
- 行为是安全的（错误可见、不逃逸；目录展开也被宿主限制在工作区内），但**行本身看起来可下载**，点了才报错。
- **建议**：`list` 不提供 symlink 信息，可在行上下载按钮的 `title`/失败文案里点明「符号链接不能直接下载」；或在客户端对下载失败做一次「若是 symlink 则提示」的定向文案。不阻断。

#### P2-6 SPEC 4.1 的「入口 1」已与实现不一致（契约需更新，lead 独占 SPEC.md）

- v1.0 契约写「文件树头部 = `sidebar.right.tab.files.actions` 槽位，owner props `{absolutePath}`，`kind=zip`」。
- v1.1 实现改为**接管 `files` 类型、由树头部自绘下载按钮**（跟随选中目录，而非固定的 `absolutePath`）；该槽位仍被**消费渲染**（`children` 声明 + `renderSlot`），所以其他插件的头部入口（如 open-in-app）不受影响。
- **建议**：SPEC 4.1 改成「文件树头部下载按钮由接管后的 `files` 类型自绘，跟随当前选中目录；`sidebar.right.tab.files.actions` 槽位仍被渲染以承载第三方入口」。用户可见结果不变（头部有下载按钮），只是契约描述过时。

#### P2-7 e2e 重启用例的 token 交换偶发失败（harness 时序，非产品回归）

- 首跑 `pass=23 fail=1`：`[9]` 在 `exchangeLaunchToken` 处 `curl: (56) Recv failure: Connection reset by peer`；重跑 `pass=24 fail=0` 全绿。
- 下载阶段两次都 21/21 全过，`[9b]`/`[9c]` 两次都过 → 后端未受 `51032aa`/`ab21bc1` 影响。
- 根因：`qa-boot.sh:118-138` 只等日志出现 `dsh web: http://127.0.0.1` 就返回，紧接着的 token 交换可能撞上端口/处理器尚未就绪。
- **建议**：`exchangeLaunchToken` 对 `000/56` 做 3–5 次短重试（间隔 300ms），或 start 后加一次 `/` 的 readiness 探测。

### 8.5 接管语义验证（用官方注册表代码，不重写）

从官方 `dsh-client-ui-sidebar-right/lib/client.js:4505-4741` **原样抽取** `SidebarRightTabRegistry`（只补 `effect` ctx 与 `picomatch` 桩）后驱动我们真实的 `filesDefinition`：

| 场景 | 结果 |
|---|---|
| 仅 builtin | `inForce = @deepseek-ai/dsh-client-ui-sidebar-files`，无 shadowed |
| 我们注册 | `inForce = dsh-workspace-download/files`，`shadowed = 官方` ✅ 接管生效 |
| 重复 id | 被拒 ✅ |
| 我们注销 | `inForce` 回到官方 ✅ 官方恢复 |
| 再次注册 | 重新接管 ✅ |
| 全部注销 | kind 释放 ✅ |
| **先我们后官方**（顺序无关） | 我们仍在位、官方作为 shadowed；我们注销后官方恢复 ✅ |
| 同 kind 第二个 extension | 被拒 ✅（注册表只容一个 extension） |

### 8.6 树行为对齐核对（对官方 `ui-sidebar-files`）

| 行为 | 结论 | 依据 |
|---|---|---|
| 按需 list（展开才拉） | ✅ | `toggle()` 才 `load(path)`；`start()` 只拉 root |
| 刷新 | ✅ | `refresh()` 重载所有展开目录；头部按钮 + `bindCommands({refresh})` 双入口 |
| watch 自动刷新 | ✅ | `observe()` 每展开目录一条 `changes` 流，`change` → `load`；`watch-unsupported` 静默降级 |
| 滚动恢复 | ⚠️ **P2-2**（缓存被 dispose 删除，实际不恢复） | 见 P2-2 |
| 空/截断/失败/无工作区状态 | ✅ | `data-files-row` = `loading`/`empty`/`truncated`/`failed`；`no-workspace` 状态块；失败行带 `role=alert` + 重试 |
| `fileAddressFor` | ✅ | 与官方同逻辑（会话相对地址、根路径归一）；实测空格/`#`/`?`/中文/会话 id 均正确百分号编码 |
| 点文件在预览打开 | ✅ | `tab.actions.openResource(fileAddressFor(...))`，地址格式 `dsh-resource://file/session/<sid>/<path>` |
| 行级下载参数 | ✅ | 目录 `kind=zip`、文件 `kind=file`（`TreeRow`、`DownloadPaneRow` 一致） |
| 选中态与头部文案切换 | ✅ | 选目录后 `tree.downloadSelected`，未选 `tree.downloadWorkspace`；`aria-selected` + `interactive-bg-active` 背景 |
| `aria-expanded`/`aria-selected`/`aria-busy` | ✅ | 目录行 `aria-expanded`+`aria-selected`；下载按钮 `aria-busy`；状态 `aria-pressed` |
| 第三方头部入口保留 | ✅ | body 声明 `children: { 'sidebar.right.tab.files.actions': {kind:'list', scope:'session'} }` 并 `renderSlot` |
| 组件属性契约 | ✅ | `PathLabel{path,className,data-files-path}`、`Tooltip{label,side,delayMs}`、`FileTypeIcon{kind,size}` 均与官方调用一致（逐条对照官方源码） |

### 8.7 UI 规范符合度（`docs/ui-spec.md`）

| 检查项 | 结论 | 证据 |
|---|---|---|
| 无写死颜色 / 字体族 | ✅ | `grep -E '#[0-9a-f]{3,8}|rgba?\(|hsla?\(|font-family'` 无命中；全部 `var(--dsw-*)` 令牌 |
| 头部 38px / padding / 分隔线 | ✅ | `.dshwd-header` 与官方 CSS 逐值一致 |
| 行 5px 10px / 圆角 / hover / 选中 | ✅ | `.dshwd-row`、`:hover`、`[aria-selected=true]` |
| 每层缩进 18px | ✅ | `.dshwd-level .dshwd-level{padding-left:18px}` |
| 工具按钮 28×28 / 图标 15px | ✅ | `.dshwd-tool`、`.dshwd-tool svg` |
| 状态行 12px / 弱化色 | ✅ | `.dshwd-note`、`.dshwd-error` |
| 文件名省略号 | ✅ | `.dshwd-name` |
| 组件用官方原语 | ✅ | `PathLabel`/`FileTypeIcon`/`Button`/`Tooltip`/`classifyFileType`/`fileSizeText` 均来自 primitives，无手写替代 |
| CSS 注入方式 | ✅ | `style[data-plugin-css="dsh-workspace-download/ui.css"]` + `data-plugin` 去重（`injectStyles`） |
| 类名前缀 | ✅ | 全部 `dshwd-`，不与官方 hash 类名冲突 |
| 中英双语键集 | ✅ | 48 / 48 完全对齐，无空值；新增 `tree.*` 14 键全被引用 |

### 8.8 白屏 / 崩溃风险面

| 风险 | 结论 | 证据 |
|---|---|---|
| 缺 primitives 导致渲染崩 | ✅ 不成立 | 所用 14 个 primitives **全部**存在于 shell 的 primitives 模块导出（逐个在 `dsh-web-frontend` bundle 中确认）；且 `primitives.X` 都是渲染期解引用，factory 期不解引用 → 即使缺失也不会在加载期炸 |
| factory 加载期抛错 | ✅ 不成立 | `loadBundle({primitives:{}})`（空 primitives）仍能返回 `{name,inject,apply}`，`filesDefinition` 可调用 |
| 无工作区 / 无 tab / 无 `useSessions` | ✅ 安全 | 三种降级都渲染 `no-workspace` 状态块，不抛 |
| listing 元素畸形 | ✅ 已修（§11） | 控制器/页面/排序三处过滤 `sanitizeEntries`；另有 `RenderBoundary` 兜底 |
| `remote.workspaceFiles` 缺失 | ✅ 安全 | 作用域 inject 未满足 → 整块不注册，**官方树保留**（不会接管后无法渲染） |
| `apply` 内注册抛错 | ✅ 安全（修复版） | `whenAvailable` 的 `run` 有 try/catch；修复版顺序保证 body 失败时官方树仍在 |
| 渲染期抛错 | ✅ 有产品级兜底（§11.3 更正） | `dsh-client-ui-renderer` 的 `SlotErrorBoundary` 包住每个 session 条目；我们另加 `RenderBoundary` 是纵深防御 |

### 8.9 e2e 回归（`./scripts/qa-e2e.sh`，数据根已迁到 `/tmp/dsh-wd-qa`）

> 下列两跑在 `51032aa` 上执行（`74a1d88` 只改 `client/client.js` 与 `test/client/`，不碰宿主；随后在 `74a1d88` 上复跑一次确认新 bundle 仍被正常服务，结果见 §8.9.1）。

| 跑次 | 结果 | 说明 |
|---|---|---|
| 第 1 次 | `pass=23 fail=1 cases=25` | `[9]` 重启后 `exchangeLaunchToken`：`curl (56) Recv failure: Connection reset by peer` |
| 第 2 次 | **`pass=24 fail=0 cases=24`** | 全绿 |

- 下载阶段两次均 **21/21**；`[9b]`/`[9c]` 两次均过 → **后端未受 `51032aa`/`ab21bc1` 影响**。
- 失败属 P2-7 的重启时序竞态；`docs/e2e-report.latest.md` 是脚本镜像产物，我跑完已 `git checkout` 恢复，工作区无残留。
- 单测：`node --test 'test/client/**'` → **54/54**；`test/host/**` → **66/66**；全量 → **120 pass / 0 fail**（e2e 默认 skip）。

#### 8.9.1 `74a1d88` 上的复跑（新 bundle）

```
e2e: PASS (pass=25 fail=0 cases=25)
```

- 25 条全绿，含 QA 新增的 `[8b] the v1.1 takeover bundle is served and registers the files extension`（实测 combo 200、944/… 字节、`files` kind 标记在位）。
- `74a1d88` 只改 `client/client.js` 与 `test/client/`，宿主未变；下载阶段照旧全绿，说明**新 bundle 在真实实例上仍被正常服务、无回归**。
- 首跑那条重启竞态本次未复现（QA 正在把 token 交换改成短重试）；`docs/e2e-report.latest.md` 是脚本镜像产物，我跑完已 `git checkout` 恢复，工作区未留我的改动。

---

## 九、事故复盘评审：整页无法进入（`Failed to load plugins`）

> 事故：装上 v1.1 接管文件树的版本后，**用户整页进不去 DSH**（`Failed to load plugins` →
> `@deepseek-ai/dsh-client-ui-sidebar-files: failed`），需公司 IT 恢复。约 1.5 小时不可用。
> 修复：`650a7b9`（删掉重复声明）+ `eb0bf73`（接管默认关闭）。评审基线 `37ca168`。
>
> **这是评审的失职，不只是实现的 bug。** 我在 §8 评审接管时用官方注册表验证了「tab 类型 shadow/恢复」，
> 却没有验证**槽位声明面**（`children`）；而 `test/client/compat.test.mjs` 当时也不存在。
> 我的 v1.1 评审结论是「可以合入」，这个判断是错的。

### 9.1 根因（已用真实运行时源码确认，非推断）

我们从 shell bundle（`dsh-web-frontend/dist/assets/index-BXV-oxvX.js`）**原样抽取**槽位运行时类
（锚点：`is not declared (a parent entry's children table must declare it)`，brace-match 取类体）后验证：

```js
// 槽位运行时的 register()：children 是"声明"，重复声明直接抛
if (e.children) for (const h of Object.keys(e.children)) {
  const p = this.records.get(h)
  if (p?.spec) throw new Error(`slot "${h}" is already declared (by ${p.declaredBy ?? "an unknown entry"})`)
}
```

我们树体注册里写了 `children: { 'sidebar.right.tab.files.actions': … }`，而
`@deepseek-ai/dsh-client-ui-sidebar-files` 自己已经声明了该 seat → 第二个声明方抛错。

**真正的放大器**（这是最容易误判的地方）：`notifyDeclaration` **同步**调用所有声明监听器、**没有 try/catch**：

```js
notifyDeclaration(e){for(const t of[...e.declarationListeners])t()}
```

`ctx.slots.inject(seat, cb)` 就是「订阅 seat 声明 → 回调里 register」。所以**我们的注册回调是在官方包的调用栈里执行的**：

```
官方包 apply()
  └─ slots.register({ children: { 'sidebar.right.tab.files.actions': … } })
       └─ notifyDeclaration()
            └─ 我们的 inject 回调 → slots.register({ children: { 同一个 seat } })
                 └─ throw  ← 炸在官方包的栈里，官方包激活失败，整页白屏
```

这解释了为什么「我们自己的 try/catch 没能兜住」——异常根本不在我们的栈上。也解释了日志为什么报**官方包** failed。

### 9.2 关键发现：这个故障**与加载顺序相关**（单顺序测试抓不住）

用真实运行时 + 真实官方 bundle + 我们的 bundle 做组合冒烟，拿**事故版本**（`51032aa`）跑：

| 顺序 | 结果 |
|---|---|
| `shipped-first`（官方先声明 seat） | 我们的重复声明被官方先声明拦住 → **我们静默降级**，官方活着 → 看起来"没事" |
| `ours-first`（我们先声明 seat） | 官方后注册 → **官方包抛错 → 整页挂掉** |

```
PASS  order=shipped-first filesTree=safe      (buggy bundle 也能过！)
FAIL  order=ours-first    filesTree=safe      shipped ui-sidebar-files: slot "sidebar.right.tab.files.actions" is already declared (by an entry in "sidebar.right.pane.tab")
      ^ the SHIPPED package failed: this is the outage shape (whole page would not boot)
```

**这就是为什么 QA 全绿、单包测试全绿，却在用户机器上炸**：只测了一种顺序（或只测自己一个包）。

### 9.3 我对「同类问题」的排查结论（lead 任务 1）

扫描了 `lib/` + `client/` 的全部**声明面**，并对照 `/opt/clawmanager-dsh/node_modules/@deepseek-ai` 下**所有**带 `lib/client.js` 的官方包：

| 声明面 | 我们的取值 | 是否撞官方 | 结论 |
|---|---|---|---|
| **`children` 槽位声明** | **无**（`grep -c "children: {"` = 0） | — | ✅ 事故后已清除，**这是唯一一类能一次抛错挂整页的声明** |
| tab 类型 id | `dsh-workspace-download`、`dsh-workspace-download/files` | 无 | ✅ 唯一 |
| tab 类型 kind | `workspaceDownload` | 无（官方 kinds：`plan`、`session-inspector-log`、`subagentchat`、`terminal`、`files`） | ✅ 唯一 |
| tab 类型 kind | `files` | **撞** `dsh-client-ui-sidebar-files` | ⚠️ **合法接管**：`coexists()` 允许 extension 覆盖 builtin；**仅 takeover 模式**，默认关闭 |
| locale 命名空间 | `workspace-download` | 无 | ✅ 唯一 |
| 槽位 key（`pane.tab` / `.title`） | 上述两个 tab id | 无 | ✅ 唯一（keyed 槽按 key+priority 判重，priority 均为 0） |
| list 槽条目 id（`document.actions`） | `dsh-workspace-download` | 无 | ✅ 唯一（官方该席位用 `open-in-app`） |
| 宿主路由 path | `/api/workspace.download` | 无 | ✅ 唯一 |

**结论：客户端侧已无「重复声明」类风险。** 剩下两类风险已定位并给出建议（见 9.4）。

### 9.4 仍存在的两条整页级/宿主级风险（P1）

#### P1-B1 `slots.inject` 回调未包 try/catch：同类事故的**残余通道**

- **位置**：`client/client.js` 的 `registerSeat()` —
  `slots.inject(options.name, () => slots.register(options, component))`，回调体**没有 try/catch**。
- **为什么仍然危险**：§9.1 已证明该回调在**声明方的栈里**执行。今天我们的 key/id 都唯一所以不抛；
  但任何未来变化（另一个插件用了同名 key、官方改了席位 kind、我们误加 `children`）都会让**官方包**再挂一次。
- **实测**（真实运行时）：把「注册一个已声明 seat 的 children」放进监听器 → 声明方 `register()` 抛错，
  而不是我们。反过来我们的重复 key 抛错也只影响我们自己（`single/keyed/list` 的判重都在**变更状态之前**，
  失败的 register 不污染运行时，实测 `entries before/after = 1/1`）。
- **建议修法**（两行）：

  ```js
  slots.inject(options.name, () => {
    try { return slots.register(options, component) }
    catch (error) { warn(`${label}: ${messageOf(error)}`); return undefined }
  })
  ```

  这样即使注册失败，异常也只落在我们自己的栈里，官方包不受影响。

#### P1-H1 宿主 `apply` 无 try/catch：路由重复注册会让宿主插件 fiber 失败

- **位置**：`lib/index.js` 的 `apply()` —— `ctx.effect(() => fetchRegistry.register({...}))` 外层没有 try/catch。
- **实测**（假 ctx）：`register` 同步抛错（如路由 path 已被别的插件占用）→ **`apply` 抛出** → 宿主插件 fiber 失败。
- **影响面**：与客户端不同，宿主侧失败**不会**让页面白屏（DSH 进程仍在，其他功能正常），但它会让「下载能力静默消失」，
  且如果 loader 把宿主半失败也当作组合失败，风险会升级。按 AGENTS.md 硬约束 1（启动全有全无）这属于不合规。
- **建议修法**：`apply` 整体包一层 try/catch（与客户端一致），失败只 warn；`ctx.effect` 的 disposer 抛错在卸载路径另算。

### 9.5 修复验证（我独立复跑，非引用 owner 结论）

| 项 | 结果 |
|---|---|
| `node --test 'test/client/**'` | **57/57 绿**（含 `compat.test.mjs` 2 条） |
| `client/client.js` 中 `children: {` 声明 | **0 命中** |
| 组合冒烟（真实运行时 × 真实官方 bundle，2 顺序 × 2 模式） | **4/4 PASS，`RESULT: ALL ACTIVATED`** |
| 同一冒烟跑事故版本 `51032aa` | **FAIL**（`ours-first` 两模式均复现官方包失败）→ 冒烟**确实能抓住该事故** |
| `takeover` 默认值 | **`safe`**（`apply(ctx, config)`，`config.filesTree === 'takeover'` 才开） |
| e2e（隔离实例，`./scripts/qa-e2e.sh`） | **24/24 PASS** |
| 启动日志 `did not activate` / `failed` | **0 命中** |

### 9.6 结论与建议

**可以合入（默认 `safe`）。** 理由：
1. 事故根因（重复声明官方槽位）已消除，且用**真实运行时**验证过；
2. 替换官方 UI 的能力**默认关闭**，即使 takeover 路径还有未发现的问题，默认组合不受影响；
3. 回归门禁已从「单包测试」升级为「跨包组合 + 双向顺序」，且该门禁**在事故版本上是红的**。

**新增交付物**：
- `reviews/BOOT-SAFETY.md` —— 浏览器可启动性检查清单（真实运行时全部抛错点、我们的注册面 × 风险、唯一性核验、加固措施、每次改客户端的可执行门禁）。
- `test/client/boot-smoke.mjs` —— 组合冒烟工具，用**真实槽位运行时**驱动**真实官方 bundle** + 我们的 bundle，2 顺序 × 2 模式；**在事故版本上 exit 1，当前代码 exit 0**。

**关于是否重新开放 `takeover` 的建议：不建议在下一轮安装验收里默认开。** 若要开，必须先满足：
1. P1-B1（inject 回调兜底）修完；
2. `test/client/boot-smoke.mjs` 的检查并入 `test/client/`（由 client-dev 收养，作为 CI 门禁）；
3. 在**真实 profile** 上安装后立刻抓一次 boot 日志（`did not activate` 零命中）并保留回滚点。

### 9.7 评审流程本身的教训（我的责任）

| 我做错的 | 以后怎么做 |
|---|---|
| 只验证了「tab 类型 shadow/恢复」，把**槽位声明面**当成低风险跳过 | 任何 `slots.register` 的 `children` 字段都按 P0 对待：先问「这个 seat 谁声明过」，再 grep 官方包 |
| 用单包测试的绿灯推断「组合可用」 | 组合类改动必须跑**跨包 + 双向顺序**；单包绿不算证据 |
| 没把「客户端注册期抛错 = 用户无法自救」当成定级因素 | 客户端注册面问题一律按 P0 定级（影响面是整页，不是功能） |
| 评审结论写了「可以合入」但没写清「哪些路径没验证」 | 结论必须带**验证边界**：没验证的必须列出来，不能靠推断补 |

---

## 十、P1 修复复评（`5a5702c`）与最终建议

> 范围：lead 提交的 `5a5702c`（P1-B1 客户端 inject 回调兜底、P1-H1 宿主 `apply` 兜底、门禁收养进 `test/client/boot-smoke.mjs`）。
> 方式：只读复核 + 独立探针实测（不复用 owner 的结论）。

### 10.1 结论

**两条 P1 均已修复，兜底位置正确且覆盖完整。可以收官。**

| 项 | 结论 |
|---|---|
| P1-B1 客户端 `slots.inject` 回调兜底 | ✅ **已修复**，4 条抛错路径全覆盖（§10.2） |
| P1-H1 宿主 `apply` 兜底 | ✅ **已修复**，主路径覆盖；**残留 1 条边界，P2**（§10.3） |
| 门禁未失效 | ✅ 当前 exit 0 / 事故版本 exit 1 / **新代码+人为重复声明仍 exit 1**（§10.4） |
| 单测 | host **66/66**、client **57/57**、全量 **123 pass / 0 fail** |

### 10.2 P1-B1 复核：兜底位置正确，覆盖 4 条路径

**位置复核**（`client/client.js` 的 `registerSeat`）：`guarded()` 把 `slots.register` 包进 try/catch，
并且**同时**用在 `slots.inject(name, guarded)` 与「无 inject 时直接调用」两条分支上。

**为什么位置是对的**：我先确认了 `ctx.effect` / `slots.inject` 的执行时序，才判断 try/catch 是否真能覆盖：

- Cordis `effect()` 的 `_execute()` 是**同步**调用 `runner.execute.call(this)`，抛出后 `throw reason` 直接透传（`@deepseek-ai/cordis/lib/index.js:1135-1170, 1250-1259`）→ 所以 `hold()` 外层的 try/catch 能接住；
- 槽位运行时的 `notifyDeclaration` **同步**调用监听器且无 try/catch → 我们在 `guarded()` 内抛错**不会**再炸到声明方。

**四条路径实测**（每条都是「抛错源 → 会不会逃逸出 `apply`」）：

| 路径 | 场景 | 结果 |
|---|---|---|
| A | `slots.inject` 同步跑回调，`register` 抛错（**事故形态**） | ✅ 不逃逸，warn 后降级 |
| B | 无 `slots.inject`，`register` 直接抛错 | ✅ 不逃逸 |
| C | `slots.inject` **本身**抛错 | ✅ 不逃逸（被 `hold()` 外层兜住） |
| D | `ctx.effect` 在 setup 期抛错 | ✅ 不逃逸 |

```
✓ survived  A: inject runs callback, register throws
✓ survived  B: no slots.inject (register called directly)
✓ survived  C: slots.inject itself throws
✓ survived  D: ctx.effect throws during setup
```

代码里那段注释也准确写明了机制（回调跑在声明方栈里、声明方无 try/catch、boot 全有全无），对后来者有防误删价值。

### 10.3 P1-H1 复核：主路径已覆盖，残留一条边界（P2）

**已覆盖**（实测）：

| 场景 | 结果 |
|---|---|
| `register` 同步抛错（路由 path 被占，**原始 P1 场景**） | ✅ `apply` 存活 + warn |
| `register` 返回 disposer（正常路径） | ✅ 无 warn |
| `register` 抛非 Error（`throw 'string'`） | ✅ 存活，`errorText` 正常降级 |
| `ctx.effect` 在 setup 期抛错 | ✅ 存活 |

```
✓ survived: register throws sync (occupied path) | warn: the download route could not be registered: route /api/workspace.download is already registered
✓ survived: register returns disposer
✓ survived: register throws non-Error | warn: ...: string failure
✓ survived: ctx.effect throws
```

`errorText()` 也符合硬约束 6：只取 `message`、压平控制字符、截断 300、**不含堆栈**。

**残留边界（P2-H2，非阻断）**：`lib/index.js:53` 的 `const fetchRegistry = connection?.fetch` **在 try 之外**。
若读取 `connection.fetch` 本身抛错（Cordis 服务属性经 proxy trap 读取，未声明/未激活时就会抛），`apply` 仍会逃逸：

```
✗ APPLY THREW: fetch is a throwing getter -> cannot get property "fetch" without inject
✗ APPLY THREW: connection is a throwing proxy -> proxy trap exploded
```

- **可达性**：低。`connection` 已在 `inject` 里声明，正常情况下该属性读不到会直接 park 插件而不是抛；只有「服务存在但属性 getter 失效」这种异常态才会命中。
- **定级**：P2。影响面是宿主插件 fiber 失败（DSH 进程仍在、页面不受影响），不是本次事故那类整页故障。
- **建议修法**（一行，把两行都挪进 try）：把 `const fetchRegistry = connection?.fetch` 与随后的判空一起放进 `try { … }`，`catch` 里 warn 即可。**不阻断收官。**

### 10.4 门禁复核：没有因新兜底而失效

这一条是我最担心的：**新加的 try/catch 会不会把「重复声明」也吞掉，导致门禁永远是绿的？** 实测结论是**不会**。

| 被测对象 | 门禁结果 | 说明 |
|---|---|---|
| 当前代码 `5a5702c` | **exit 0，4/4 PASS** | 正常 |
| 事故版本 `51032aa` | **exit 1**，`ours-first` 两模式均 FAIL | 精确复现「官方包失败」 |
| **新代码 + 人为加回重复声明** | **exit 1**，`ours-first / takeover` FAIL | **门禁没被兜底弄哑** ✅ |

第三种是关键：它证明兜底只保护「**我们自己**抛错」，而「**我们先声明、导致官方包抛错**」这个真正的故障源头依然会让门禁变红。
换句话说，`guarded()` 让事故从「整页挂」降级为「我们静默降级」，而门禁仍然拒绝这种状态。

**收养版与我的原版等价**：`diff test/client/boot-smoke.mjs test/client/boot-smoke.mjs` 只有 9 行差异，**全部是注释**（路径与说明）；锚点抽取（`is not declared …` + brace-match）保留，不依赖硬编码行号，shell 重建后仍能定位。

### 10.5 「takeover 是否可以重新开放」——最终建议

**同意 lead 的倾向，并把条件说实**：

1. **现在：默认 `safe` 合入、收官。** 不需要等 takeover。
   - 事故根因已消除并用真实运行时验证；
   - 默认组合不接管官方 UI，即使 takeover 路径还有未发现问题也不影响；
   - 门禁已并入 `test/client/` 且写进 AGENTS.md 硬约束 2。
2. **takeover 单独评估的准入条件**（三条全满足再谈开）：
   - **QA 的 task-7 落地**：三条 preflight 接进 `qa-e2e.sh`，「启动日志零激活失败」成为 e2e 断言——这是唯一能验证**真实浏览器装配后的激活结果**的自动化手段；
   - **P2-H2 修掉**（一行），保证宿主侧不再有逃逸路径；
   - **真实 profile 首次开启时**：装完立即抓 boot 日志（`did not activate` 零命中）**并且**回滚点不在 e2e 会清理的目录（见 `docs/lessons.md` 第 4 条）。
3. 建议 takeover 的开启做成**灰度**：先在 lead 自己的 profile 上开一轮、确认稳定后再写进默认 patch；不要和安装验收绑在一起做一次性切换。

### 10.6 剩余事项汇总（均非阻断）

| 编号 | 内容 | 级别 | 建议 |
|---|---|---|---|
| P2-H2 | `connection?.fetch` 读取在 try 之外 | P2 | 一行挪进 try |
| §8.4 P2-2 | 树状态缓存（滚动/展开）实为死代码，恢复后子目录永久「加载中」 | P2 | takeover 模式下才有意义，随 takeover 评估一起处理 |
| §8.4 P2-3 / P2-4 / P2-5 / P2-6 | autoRefresh 关闭后 watch 仍跑 / 畸形 listing 无 error boundary / 软链行看起来可下载 / SPEC 4.1 描述过时 | P2 | 记录在案，不阻断 |

---

## 十一、增量评审：P2-2/3/4/5 修复与灰度开放 takeover

> 评审对象：`eb4b595`（client-dev 的 P2-2/3/4/5 修复）+ `3bff7be`（`filesTree` 开关可达性调研）。
> 方式：只读复核 + 独立探针（不复用 owner 结论）+ 门禁负向自检 + 隔离实例实测。
> 结论：**代码侧可以灰度开放 takeover；但灰度前必须先把 `filesTree` 开关真正接到客户端**（§11.7 前置 0 / §11.7.1）。

### 11.1 结论

| 项 | 结论 |
|---|---|
| P2-2 keepMounted 方案 | ✅ 成立；官方语义核实为「**首次可见后保活，隐藏时 `hidden`+`inert`**」 |
| P2-3 watch 生命周期 | ✅ 关闭即 abort、关闭期不新开、重开重新 observe 且无重复流 |
| P2-4 error boundary + sanitize | ✅ 成立；**并且更正了我此前一条错误判断**（官方有产品级 boundary） |
| P2-5 符号链接文案 | ✅ 已改，中英双语 |
| 门禁负向自检 | ✅ 两条都独立复现为红色 |
| P2-H2（§10 遗留） | ✅ 已顺手修掉 |
| `filesTree` 开关可达性 | ✅ **已修复（`ab3f697`，boot marker）并复验通过**（§11.7.2 ①–⑥、⑧；⑦ e2e 两种配置断言待 QA 补，等效手工验证已过） |
| **是否放行灰度** | **放行**（§11.7.3）；按 §11.7 步骤走，并提醒 QA 尽快补 ⑦ 的 e2e 断言 |

**没有新的 P0/P1。** 三件需要你注意的事：①一条**评审事实更正**（§11.3）：我此前说「shell 没有产品级 error boundary」是错的；②`filesTree` 开关曾**到不了客户端**（已独立复核），`ab3f697` 改用 boot marker 修复并复验通过（§11.7.2）；③**⑦ e2e 两种配置的断言仍待 QA 补**（`test/e2e` 里没有 marker/filesTree 断言；等效手工验证已通过）——灰度可以开，但这项自动化要尽快补上。

### 11.2 P2-2：keepMounted 的真实语义（读源码，不是读注释）

**官方注册表**（`dsh-client-ui-sidebar-right/lib/client.js:1371`）：

```js
const retained = seat === "sidebar.right.pane.tab" && definition?.keepMounted === true;
useLayoutEffect(() => retained ? retainTab(tab.id, signal) : void 0, [...])
```

`retainTab`（`:1779-1796`）按 `tabId` 计数并挂在 `tab.signal` 上，`tab.signal` 结束时释放。而**真正的保活逻辑**在 dockkit 的 tab host（shell bundle `index-BXV-oxvX.js` 的 `_Z` 函数）：

```js
const _ = p && y && (g || e.expanded)          // 当前是否可见
const w = h?.(i) ?? false                       // keepMounted
const [k, S] = useState(_); _ && !k && S(true)  // 一旦可见过就记住（"once mounted, stays mounted"）
...
children: [ k && (w || p && y) ? t.renderTab(i) : null, ... ]
... section 属性: hidden: !y, aria-hidden: !_ || undefined, O.inert = !_
```

**语义结论（三点，都与注释一致）**：
1. **首次可见后才保活**（`_ && !k` 才置 `k`）——不会预先挂载从未打开的 tab；
2. **隐藏时保留 DOM**：不是卸载，而是 `hidden` + `aria-hidden` + `inert` + 失焦（还把焦点从隐藏区 blur 掉）；
3. 官方 `files` 类型没有 `keepMounted`，所以**这是我们自己开的开关**，语义由官方 dockkit 实现（不是我们自造）。

**「切 tab 再切回状态保留」成立**：body 不卸载 → `DirectoryTree` 实例存活 → `expanded`/`selected`/`autoRefresh`/`scrollTop` 都在实例上；`body.scrollTop` 由 effect 恢复（`client.js` 的 `if (body.scrollTop !== tree.scrollTop) body.scrollTop = tree.scrollTop`）。`TREE_CACHE`/`treeCacheFor` 已删除，**只有一份状态**——这消掉了我 §8.4 P2-2 指出的「死缓存 + 恢复后子目录永久加载中」两个问题。

**多会话/后台影响（我特意查的）**：`SidebarSessionViews.prune()` 的保留条件是 `sessionId === selected || hasRetainedTabs`，而 `hasRetainedTabs = tabs.size > 0`（由 `retainTab` 填充）。所以**带 keepMounted tab 的后台会话不会被 prune**——即「非选中会话里开着 files tab」会让那个会话视图（DOM + store + 订阅）一直留着。这是官方既有行为（官方 `pane.tab` 用 `keepMounted` 的 tab 都一样），不是我们新引入的机制；但**我们让 files tab（最常驻的 tab）进入这个集合**，后台会话的内存足迹会略增。可接受，记录在案。

**一条值得知道的残余**：`keepMounted` 只保活「挂载过」的 body。用户关掉 files tab 再打开 → 新 `tab.signal` → 新 body → 状态重置。这符合「关 tab 即丢状态」的直觉，不是缺陷。

### 11.3 P2-4：RenderBoundary 复核——以及对我此前判断的更正

**先更正**：我在 §8.4 P2-4 和 §8.8 写「shell 没有产品级 error boundary，渲染期抛错会卸载整棵 React 树 → 白屏」。**这是错的。** 我当时只 grep 了 `dsh-web-frontend` 的 shell bundle，没有查 `dsh-client-ui-renderer`。实际上：

- `dsh-client-ui-renderer`（web profile 里就是 `ui-renderer` 行，已核实 `--dump-config`）为**每个 session 作用域条目**包了 `SlotErrorBoundary`（`lib/client.js:631-645`，用于 `StrictSessionEntry` `:1095`）：
  - `getDerivedStateFromError` → `{ failed: true }`（`SlotAssemblyError` 会 rethrow，这是故意的：装配错误要大声失败）
  - `componentDidCatch` → `console.error` + `reportEntryError(..., { abdicate: true })` → **该条目被 abdicate**，outlet 重新渲染到该 cell 的下一个幸存者
  - `render()` → `<Anchor data-slot-error={slotKey} />`：**一个空锚点**（crash face）
- 所以真实后果不是「白屏」，而是：**crash face（空 div）+ 我们的条目被 abdicate（该 kind 若还有 shadowed 的官方类型，会回退到官方）**。

**因此 RenderBoundary 的价值定位要改**：它**不是**「阻止白屏的最后防线」（官方已有），而是**纵深防御**：
- 官方兜底的 crash face 是空的（`data-slot-error` 锚点），用户看到的是**空白**且条目被 abdicate；
- 我们的 `RenderBoundary` 给出**可读的 fallback**（`role="alert"` + 「界面渲染失败，请刷新页面或切换标签页后重试。」），**并且不 abdicate**（条目留在原位，用户刷新/切 tab 即可恢复）。

**逐条回答 lead 的 4 个问题**：

| # | 问题 | 结论 | 证据 |
|---|---|---|---|
| ① | boundary 自己渲染失败时会不会二次抛错 | **不会二次抛同一个错**：`getDerivedStateFromError` 只返回 `{failed:true}`（不 throw、不解构 error），`render()` 在 failed 时只 `return this.props.fallback`（不再触碰 children）。fallback 本身是纯静态 JSX（`RenderErrorBlock` 只读 `props.t`），实测可正常渲染出 `role="alert"` 块与文案。**唯一残余**：若 fallback 自身抛错（`props.t` 被改成抛错函数），异常会冒到官方 `SlotErrorBoundary` 被它接住（不白屏）——不会回到 React 根 | 探针：`render()` 前=CHILDREN、后=FALLBACK；fallback 渲染出 zh/en 文案；`componentDidCatch` 只 `warn(message)` 无堆栈 |
| ② | fallback 的 `role=alert` 与文案可读 | ✅ | 实测渲染 `RenderErrorBlock`：`role="alert"` 存在；zh「界面渲染失败，请刷新页面或切换标签页后重试。」/ en「This view failed to render. Refresh the page or switch tabs and try again.」；`componentDidCatch` 的 warn 用 `messageOf(error)`——**只取 message，无堆栈**，符合硬约束 6 |
| ③ | fake loader 无真实 React 会不会炸 | ✅ 不会 | bundle 里 `const ReactComponent = typeof react.Component === 'function' ? react.Component : class Component {...}` 做了回退；我用**不含 `Component` 的 react 桩**加载 bundle：factory 正常返回、`RenderBoundary` 可实例化、`render()`/`componentDidCatch` 都正常 |
| ④ | 是否能阻止异常冒到 React 根 | **不是唯一防线**（官方已有 `SlotErrorBoundary`）；它阻止的是「冒到官方 boundary → 条目被 abdicate + 空 crash face」。**它自己抛错时**异常会被官方 boundary 接住，仍不会冒到根 | 上面 ①③ + 本节开头的 renderer 源码 |

**RenderBoundary 同时包住了两个 body**（`FilesTreeBodyGuarded` / `DownloadPaneGuarded`，注册时替换了原组件）——实测注册的组件是 Guarded 包装，`type === RenderBoundary`，fallback 是 `RenderErrorBlock`。title 组件（`FilesTitle` / `DownloadTabTitle`）**没有**包——但 title 节点在官方 `TabSlot` 的 `titlesFor` 里也同样受 `SlotErrorBoundary` 保护，风险等价于官方自己的 `FilesTitle`（官方也没包），不构成新风险。**不算问题。**

**另外**：`sanitizeEntries` 现在在**控制器、下载页容器、排序函数**三处都过滤了（`isListingEntry` = 非 null 对象 + 字符串 name）。我实测 `entries:[null]` 渲染不再抛（从前 `Cannot read properties of null (reading 'type')`）。这条比 boundary 更根本——它把畸形数据挡在视图之外。

### 11.4 P2-3：watch 生命周期（实测）

用 `__test.DirectoryTree` 直连跑（watch 脸记录每次开流与 signal）：

```
after start: open streams = 1 (root)
after expand sub: open streams = 2
--- turn autoRefresh OFF ---
watches map size = 0 | every stream aborted = true    (/w:aborted, /w/sub:aborted)
expand while OFF -> new streams = 0                    ✓（关闭期开目录不开流）
--- turn autoRefresh back ON ---
re-observe: new streams = 3 (paths = /w, /w/sub, /w/sub2)
reload once: list calls added = 3
duplicate streams for same path? []                    ✓（无重复开流）
--- toggle ON again (idempotent) ---
no new streams = true
after dispose: all streams aborted = true
```

- `setAutoRefresh(false)` → 遍历 `watches` 全部 `unobserve`（abort）✓
- 关闭期间 `toggle()` 展开目录 → `load()` 但**不** `observe()` ✓
- 重新打开 → 对每个 `expanded` 目录 `observe()` 一次 + `refresh()` 一次 ✓，无重复 ✓
- 幂等：重复设同一个值不重开流 ✓（代码里 `if (next === this.autoRefresh) { emit(); return }`）
- `dispose()` 收尾 ✓

**附带一处行为变更值得知道**：`setAutoRefresh(true)` 会重载所有展开目录（因为关闭期间可能错过变更）——这是一次 `load()`，界面上会短暂显示「加载中」。可接受，符合注释。

### 11.5 P2-5 与 P2-H2

- **P2-5**：三条 409 文案都补了「符号链接等特殊文件不能直接下载」，中英双语对齐（`zh`/`en` 各 4 条新文案，locale 键集仍 48/48 对齐）。
- **P2-H2 已修**：`lib/index.js` 的 `apply` 现在**整体**包进 try（含 `serviceOf(ctx,'connection')` 与 `connection?.fetch` 读取）。我重跑 §10.3 的探针：
  ```
  ✓ survived: fetch is a throwing getter   [warn] cannot get property "fetch" without inject
  ✓ survived: connection is a throwing proxy [warn] proxy trap exploded
  ```
  §10.3 记的那条残留边界消除了。

### 11.6 门禁复核与负向自检（任务 4）

**正向**：`node test/client/boot-smoke.mjs` → **4/4 PASS，`RESULT: ALL ACTIVATED`**（两顺序 × 两模式，且新断言检查了 in-force files definition 的 `keepMounted`）。

**负向自检（我独立做的，两条都红）**：

| 变体 | 门禁结果 | 命中点 |
|---|---|---|
| 去掉 `keepMounted: true` | **exit 1** | `FAIL order=shipped-first filesTree=takeover  files definition: {"id":"dsh-workspace-download/files"} (expected our takeover with keepMounted)` + `ours-first` 同 |
| 加回 `children: { 'sidebar.right.tab.files.actions': … }` | **exit 1** | `FAIL order=ours-first filesTree=takeover  shipped ui-sidebar-files: slot "…" is already declared … ^ the SHIPPED package failed` |

- 两者都在**正确的位置**变红（takeover 模式 / `ours-first` 顺序），说明门禁**既没被 keepMounted 的新断言搞坏，也没被 guard 吞掉**。
- `keepMounted` 那条尤其值得留：它证明「我们接管的文件类型**必须**带 keepMounted」这个约束现在有自动化兜底——去掉就红。

**测试基线**（我独立跑）：client **63/63**、host **66/66**、boot-smoke 4/4；e2e 报告 `pass=26 fail=0`（QA 在跑，我未重复跑）。

### 11.7 灰度开放 takeover：步骤与回滚检查清单

**放行结论：可以灰度。** 建议按下面的步骤，**不要**直接写进默认 patch。

> ⚠️ **2026-12-16 追加更正：`filesTree` 开关目前到不了客户端，下面的「改一行」在修复落地前是空操作。**
> 依据 `reviews/TREE-CONFIG-SPIKE.md`（client-dev 调研），我独立复核了三条事实：
> 1. **boot 图不带 config**：`dsh-client-modules/lib/index.js:402-410` 的 `graphRow()` 只写
>    `id/url/rev/inject?/immediately?/external?`；我在隔离实例实测页面 `__DSH_BOOT__` 的
>    **71 条 entry、0 条带 `config`**，我们那条只有 `id/url/rev`。
> 2. **客户端 `apply(ctx, config)` 拿不到**：`dsh-cordis-client-runner/lib/client.js:627` 的
>    `apply(ctx, config)` 只对**动态加载**的包有意义，而动态加载走 `loader.create({ name })`（`:564`）
>    也不传 config；boot 图插件走的是模块系统，不经过这条。
> 3. **官方 settings 路也不通**：`dsh-settings/lib/index.js:122` 的 `volatileForm(schema)` 要求
>    **至少一个 `.volatile()` 字段**，我们宿主没有 `Config` schema → 实测 `/api/settings/describe`
>    的 21 个命名空间里**没有 `workspace-download`**（`ui-theme` 在），`ctx.configForms.get` 只会
>    得到 `unavailable`。
>
> → **修复方案（b'）已实现（`ab3f697`）并复验通过（§11.7.2）**：宿主 `apply(ctx, config)` 读到值后用 `webserver/index-inject`
> 注入 `globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = { filesTree: ... }`（`ui-theme` 同机制），客户端 `apply` 同步读取。
> 灰度步骤 3 的「改一行」现在**真的生效**（前提：按 §11.7 前置 0 确认 marker 到达客户端）。

#### 灰度步骤（由 lead 在真实 profile 执行）

0. **前置条件（新增，缺一不可）：确认 `filesTree` 开关真正到达客户端**
   - 开启后，页面里 `__DSH_WORKSPACE_DOWNLOAD_STATE__`（客户端只读标记）必须是 `{ filesTree: 'takeover', takeover: true }`；
     或最简单地，**看右侧栏文件树是不是变成了我们的样式**（PathLabel + 刷新/自动刷新/下载按钮）。
   - 如果「改了 patch、刷新后文件树还是官方的」→ 不是灰度失败，而是**开关没到达客户端**（b' 未实现/未生效）——
     先查 `TREE-CONFIG-SPIKE.md` 与宿主注入，**不要**误判为「takeover 有问题」。
   - 命令行取证（无需浏览器，页面 HTML 里就能看）：
     ```sh
     curl -s -b <cookie> "$BASE/" -o /tmp/page.html
     grep -o '__DSH_WORKSPACE_DOWNLOAD__[^<]*' /tmp/page.html   # 修复后：应出现 {"filesTree":"takeover"}
     grep -o '__DSH_WORKSPACE_DOWNLOAD_STATE__[^<]*' /tmp/page.html   # 客户端标记（若注入在 boot 后则看 bundle/浏览器）
     ```
     （修复落地前这两条都 grep 不到——那正是「开关没生效」的信号，**不要**据此判 takeover 故障。）
1. **前置（缺一不可）**
   - `node --test 'test/client/**/*.test.mjs'` → 63/63；
   - `node test/client/boot-smoke.mjs` → `RESULT: ALL ACTIVATED`；
   - `./scripts/install-local.sh status` 显示当前 profile 已装本插件，且**最近一份备份存在**（`.backups/<stamp>/` 里有 `cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`）。
2. **备份（开启前强制）**
   - 手动 `cp` 一份 `~/.dsh/profiles/web/cordis.patch.yml` 到仓库 `.backups/<date>-pretakeover/`（脚本已有备份机制，但**不要只依赖自动备份里的 patch**，它可能和你即将改的内容同名覆盖）。
3. **改一行开启**
   ```yaml
   # ~/.dsh/profiles/web/cordis.patch.yml
   - id: workspace-download
     config:
       filesTree: takeover
   ```
   保存后 HMR 会重载插件行；**刷新浏览器页面**后生效。
4. **开启后立刻抓的证据**（按顺序，任一条不对就停）
   | # | 抓什么 | 期望 |
   |---|---|---|
   | 0 | **开关是否到达客户端**：`__DSH_WORKSPACE_DOWNLOAD_STATE__.filesTree`（或文件树是否变成我们的样式） | **`takeover`**；若仍是 `safe`/官方树 → 开关没生效（见前置 0），**先别往下判** |
   | 1 | 页面能否加载（不是 `Failed to load plugins`） | 能 |
   | 2 | `~/.dsh/logs/` 或启动日志 grep `did not activate` / `workspace-download` 的 error 行 | **0 命中** |
   | 3 | 右侧栏文件树是否显示（点 guide 页「工作区文件」） | 显示我们树的样式（PathLabel + 刷新/自动刷新/下载） |
   | 4 | 展开两层目录、点一个文件 | 展开正常、文件在预览打开 |
   | 5 | 点目录行选中 → 头部按钮文案 | 变成「下载选中文件夹（ZIP）」 |
   | 6 | 头部下载按钮 → 下载 ZIP | 200 且能被 `unzip -t` 通过 |
   | 7 | 切到别的 tab 再切回 | 展开/选中/滚动位置还在（keepMounted 生效） |
   | 8 | 关掉自动刷新 → 改一个文件 → 再打开自动刷新 | 关闭期间树不自动刷新；打开后刷新一次 |
   | 9 | `./scripts/install-local.sh status` | 组合仍含 workspace-download |
5. **观察窗口**：至少用一天，期间若出现「页面白屏 / 文件树空白 / 树不可用」，按下面的回滚走。

#### 失败时怎么回退（**不依赖 GUI**）

> 关键：`Failed to load plugins` 发生时**页面什么都点不了**，所以回滚必须是**命令行**的。

> 注：在 b' 修复落地前，`filesTree` 开关是空操作 → **「回滚」不需要做任何事**（官方树本来就没被替换）。
> 修复落地后，回滚按下面走。

```bash
# 1) 最快：把它改回 safe（或删掉 config 行）
#    编辑 ~/.dsh/profiles/web/cordis.patch.yml：
#      - id: workspace-download
#        config: { filesTree: safe }     # 或整段删掉
#    保存即可——文件系统改动不依赖页面，HMR 重新读取后刷新页面即可恢复
# 2) 如果页面仍起不来：用脚本回滚到最近一份备份
./scripts/install-local.sh rollback
# 3) 还不行：从手动备份恢复 patch
cp .backups/<date>-pretakeover/cordis.patch.yml ~/.dsh/profiles/web/cordis.patch.yml
# 4) 终极：从真实 profile 卸载本插件
#    见 scripts/install-local.sh status 的提示；或 pnpm remove dsh-workspace-download
#    然后重启 dsh web
# 5) 每一步之后验证
grep -c 'did not activate' <启动日志>   # 期望 0
curl -s -o /dev/null -w '%{http_code}\n' <实例地址>/api/workspace.download   # 401（未认证）
```

#### 回滚检查清单（打印出来照着做）

- [ ] 改 `cordis.patch.yml` 的 `filesTree` 回 `safe` 后**刷新页面**，确认 `Failed to load plugins` 消失
- [ ] `grep 'did not activate' <启动日志>` → 0
- [ ] `./scripts/install-local.sh rollback` 可用（备份目录存在且含 `cordis.patch.yml`）
- [ ] 确认备份目录在 **仓库 `.backups/`**（**不在** `/tmp/dsh-wd-qa`——e2e 每次会清掉它）
- [ ] 回滚后文件树回到官方样式（不是我们的样式）
- [ ] 回滚后「下载」页与预览工具栏按钮仍在（safe 模式也有这两个入口）
- [ ] 记录时间线与现象，按 `docs/lessons.md` 的事故复盘要求补一条（若失败影响 DSH 可用性）

#### 灰度期间不要同时做的事

- 不要同时切换其它 profile 配置或升级插件版本——一次只改一个变量，否则回滚时无法归因；
- 不要把灰度结论直接写进默认 patch / `docs/configuration.md` 的推荐值（保持默认 `safe`），等观察窗口过后再定。

### 11.7.1 `filesTree` 开关可达性 —— 复验计划（待 client-dev 实现 b' 后执行）

> 这是灰度能否开始的**硬前提**。开关到不了客户端 → 灰度是空转，且会误判成「takeover 没效果」。

**复验清单（实现提交后我来跑）**：

| # | 检查 | 期望 |
|---|---|---|
| 1 | **宿主读 config**：`lib/index.js` 的 `apply(ctx, config)` 读 `config.filesTree`，非法值静默回退 `safe` | 代码 + 单测 |
| 2 | **注入行**：开启 takeover 后页面 HTML 出现 `globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"takeover"}`（safe 时也注入 `{"filesTree":"safe"}` 便于断言） | curl 页面 HTML grep |
| 3 | **注入早于客户端 bundle**：注入是 `kind:'global'`（head 经典内联脚本），早于 deferred 的 shell module | 页面 HTML 顺序 |
| 4 | **客户端读标记**：`filesTreeMode` 优先读 `globalThis.__DSH_WORKSPACE_DOWNLOAD__`，仍兼容 `apply(ctx, config)`（单测/动态路径） | 单测 |
| 5 | **客户端标记**：`__DSH_WORKSPACE_DOWNLOAD_STATE__ = { filesTree, takeover }` 可被 e2e/浏览器断言 | 页面/浏览器 |
| 6 | **boot-smoke**：takeover 标记下 in-force files 定义是我们的且 `keepMounted`；两种顺序 × 两种模式仍 ALL ACTIVATED | `node test/client/boot-smoke.mjs` |
| 7 | **e2e**：不配 config → 页面无 takeover 标记 / 客户端状态 safe；配 `filesTree: takeover` → 页面含注入脚本、客户端注册 files 类型 | `./scripts/qa-e2e.sh` |
| 8 | **回归**：safe 默认下页面 HTML 与今天一致（注入 safe 值也无害） | 对比 |

**判据**：以上 8 条全过 → 灰度的前置条件成立，按 §11.7 步骤走；任一不过 → 不开灰度。

**不引入的新风险**（实现时注意）：`kind:'global'` 行是 JSON 值赋值，不拼 script 文本 → 无 `</script>` 转义问题；值是固定枚举（`safe`/`takeover`），不含路径/密钥；监听器在 try/catch 内注册，`webserver` 不存在时只是不 emit，不抛错。

### 11.7.2 复验结果（`ab3f697`，2026-12-16）

> 复验对象：`ab3f697`（`filesTree` 走 boot marker 送达客户端；boundary 重试按钮；隐藏 tab 暂停 watcher）。
> 方式：只读 + 独立探针 + 我在 `.qa/rv-home` 的隔离实例（端口 46051，**未占 QA 的 46050**）实测。
> **结论：①–⑥、⑧ 全部通过；⑦ e2e 两种配置的自动化断言尚未落地（QA 待补），等效手工验证已通过。灰度放行（见 §11.7.3）。**

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| ① | **宿主读 config**（`safe|takeover`，非法/缺省 → safe + warn） | ✅ 通过 | 探针：`filesTreeMode({filesTree:'takeover'})→takeover`；`safe`/缺省/`{}`→safe；`'TAKEOVER'`/`'evil'`/`1`/`null`→**safe 且 accepted=false**；`apply(ctx,{filesTree:'bogus'})` 的 warn 为「the filesTree config value is not one of safe|takeover; using safe」。`connection` 缺失时 marker 监听器**仍注册**（独立 try/catch，不依赖 connection）；`ctx.on` 抛错时 `apply` 存活且路由仍注册；`webserver` 永不 emit 也不报错 |
| ② | **注入行出现在页面 HTML** | ✅ 通过（隔离实例实测） | takeover patch 下页面 HTML：`globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"takeover"}`；safe（空 patch）下：`… = {"filesTree":"safe"}`。值始终注入、固定枚举 |
| ③ | **注入早于客户端 bundle** | ✅ 通过 | 注入在 `<head>` 内（`i_inj=36751`）、`type="module"` 之前（`i_mod=37238`）→ 经典内联脚本解析期执行，早于 deferred 的 shell module 与客户端 bundle。注：注入晚于 `__DSH_BOOT__` 全局，但 marker 只需早于**客户端 bundle 执行**即可（`__DSH_BOOT__` 只是图数据，不执行 bundle） |
| ④ | **客户端优先读 marker**（无 marker 才回退 config） | ✅ 通过 | 探针 7 组：`marker=takeover` + 无 config → takeover；`marker=safe` + config=takeover → **safe**（marker 压过 config）；`marker=takeover` + config=safe → takeover；无 marker + config=takeover → takeover（单测/动态路径回退）；无 marker + 无 config → safe |
| ⑤ | **STATE 暴露** | ✅ 通过 | `__DSH_WORKSPACE_DOWNLOAD_STATE__` 是**只读 getter**（`has set:false`）；改快照不影响内部；赋值抛 `Cannot set property … which has only a getter`；取值 `{filesTree:'takeover',takeover:true}`（safe 时 `takeover:false`）；`takeover` 仅当 `tabs.get('files')?.id === FILES_ID` 真注册时为 true |
| ⑥ | **boot-smoke 两顺序 × 两模式** | ✅ 通过 | `node test/client/boot-smoke.mjs` → 4/4 `ALL ACTIVATED`；且**已改为经 boot marker 传 takeover**（无 config 实参）+ 断言 STATE。负向自检仍红：去 `keepMounted` → exit 1（2 条 FAIL）；加回 `children` 声明 → exit 1（`shipped ui-sidebar-files: slot "…" is already declared`） |
| ⑦ | **e2e 两种配置** | ⚠️ **待补（QA 进行中）** | 复验时 `grep -rn "__DSH_WORKSPACE_DOWNLOAD__|filesTree" test/e2e/` 无命中（与 lead 说的一致）→ 记待补，未改 `test/e2e`。**等效手工验证已通过**：takeover patch 下隔离实例页面 HTML 含 marker、`did not activate` = 0、页面 200；safe 下含 `{"filesTree":"safe"}`。e2e 现有 [10]/[11b] 已断言启动日志零激活失败、preflight 已含 boot-smoke。**复验期间 QA 已开始写 `test/e2e/files-tree-marker.e2e.test.mjs`（case [12]，覆盖 takeover/safe 两种 patch + 热切换不重启）**——完成后需跑一次确认通过 |
| ⑧ | **safe 默认无回归** | ✅ 通过 | 空 patch 启动：HTML 注入 `{"filesTree":"safe"}`、`did not activate` = 0、页面 200；boot-smoke safe 两顺序 PASS；client 72/72、host 72/72 |

**门禁负向自检（改 marker 后仍能变红）**：见 ⑥ 行——`boot-smoke` 的 marker 化改动没有削弱门禁。

### 11.7.3 灰度放行结论

**放行灰度（有 1 条待补自动化）。**

- **可以开始灰度**：①–⑥、⑧ 全过；⑦ 的等效手工验证（我做的）已通过——takeover patch 下页面 HTML 有 marker、启动日志零激活失败、页面 200。灰度步骤按 §11.7（含前置 0：先看 `__DSH_WORKSPACE_DOWNLOAD_STATE__` 或文件树样式，确认开关到达）。
- **⑦ 必须补上**（QA 的写作用域，**进行中**）：e2e 加「takeover 配置下页面 HTML 含 `__DSH_WORKSPACE_DOWNLOAD__ = {"filesTree":"takeover"}`」的断言，作为「开关可达性」的回归门禁。QA 已开始写 `test/e2e/files-tree-marker.e2e.test.mjs`（case [12]：两种 patch + 热切换不重启）；合入并跑通后请通知我复跑一次。
- **灰度期间判读提醒**：如果改 patch 后**文件树仍是官方样式**，先查页面 HTML 有没有 marker（`grep '__DSH_WORKSPACE_DOWNLOAD__'`），没有就是开关没到达，**不要判成 takeover 故障**（§11.7 前置 0）。
- **回滚**：b' 落地后开关是真的了——回滚按 §11.7 走（改回 `safe` 或删 config → 刷新；不行 `install-local.sh rollback`）。

### 11.8 本轮剩余 P2（均不阻断灰度，建议排期）

| 编号 | 内容 | 级别 | 建议 |
|---|---|---|---|
| **P2-11** | `RenderBoundary` 没有重置路径：`state.failed` 一旦为 true 就一直是 fallback；而 `keepMounted` 下**切 tab 不会重新挂载** boundary → fallback 文案里「切换标签页后重试」**不成立**（只有刷新页面才恢复） | P2 | 二选一：(a) fallback 加「重试」按钮，点击 `setState({failed:false})` 重新渲染（推荐，体验最好）；(b) 把文案改成「刷新页面后重试」；(c) 在 `tab.visible` 由 false 变 true 时重置 boundary |
| **P2-12** | `keepMounted` 让隐藏的 files tab 继续保活：watcher 仍开着（每个展开目录一条 `changes` 流），`change` 到来时即使隐藏也会 `load()`；另外带 keepMounted tab 的后台会话视图不会被 `SidebarSessionViews.prune` 回收 | P2 | 在 `FilesTreeBody` 读 `useTabInfo().tab.visible`，`visible === false` 时暂停 watcher（`unobserve` 全部）、变可见时恢复；或至少接受「隐藏仍刷新」并记录在文档里。灰度期间观察内存/连接数即可 |
| **P2-13**（观测项） | `RenderBoundary` 只包 body，title（`FilesTitle`/`DownloadTabTitle`）没包；但官方 `TabSlot` 的 title 也受 `SlotErrorBoundary` 保护，且官方 `FilesTitle` 同样没包 → **与官方风险等价，不算缺陷** | — | 无需改；若将来 title 变复杂再考虑包 |

**结论不变**：P2-11 建议在灰度期间顺手改掉文案（一行），P2-12 作为观察项；两者都不阻断灰度。

---

## 十二、v0.4.0 增量评审（多选 / exclude / HEAD 统计 / 客户端预检）

> 评审对象：`95478b5`（多选宿主）、`ca97534`（多选客户端）、`e1e58a0`（重复名拦截）、`92449af`（exclude + HEAD 统计）、`88819bf`（过滤/排除/预检确认）、`aefd4f0`/`e94a581`（SPEC §2.8–2.10）→ HEAD `88819bf`。
> 方式：读 SPEC + 读实现 + 独立探针（真实临时目录 / 虚拟 fs / 真实宿主 handler），不复用 owner 结论。
> 门禁基线：host **108/108**、client **94/94**、boot-smoke **ALL ACTIVATED**（4/4）。

### 12.1 结论

| 项 | 结论 |
|---|---|
| 多选宿主（§2.8） | ✅ 与 SPEC 一致（顶层名/碰撞/去重/重叠/围栏/上限汇总/fail-fast 逐项实测） |
| exclude（§2.9） | ✅ 一致（lstat 前匹配、计数、排除优先于符号链接、非法值 400、不可用于绕过上限/围栏） |
| HEAD 统计头（§2.10） | ✅ 一致（与 GET 同头、零读取、413 无统计头、单文件无统计头、口径正确） |
| 客户端过滤/排除/确认 | ✅ 行为正确（确认才 GET、取消不发、localStorage 降级、错误文案） |
| 重复名客户端预检 | ⚠️ 存在两类误拒（见 P2-1），原文案是「best-effort 提示，宿主权威」，不算阻断 |
| **新注册面** | ✅ **无新增**（`children` 声明 0、tab 类型仍是既有 2 个、locale 仍是 1 个命名空间）；boot-smoke 仍有效 |
| **P0 / P1** | **1 条 P1**（P1-1，**已在 `5e32a74` 修复并复评通过**，见 §12.10），**无 P0** |

### 12.2 P1（需修）

#### P1-1 树/下载页勾选**恰好 1 个文件**时，批量按钮发 `kind=zip` + 单 `path` → 宿主 409

> **状态：已修复（`5e32a74`）并复评通过**，见 §12.10。以下保留原始问题描述。

- **位置**：`client/client.js:1939`（下载页 `downloadSelected`：`paths: checked, kind: 'zip'`）与 `client/client.js:2732`（树头部 `checkedCount > 0` 分支：`paths: checked, kind: 'zip'`）。
- **复现**：
  1. 在树或下载页**只勾一个普通文件**（例如 `a.txt`）→ 头部按钮变成「下载选中（1）项」；
  2. 点击 → 发出的 URL 是 `api/workspace.download?sessionId=s&path=<a.txt>&kind=zip`（`paths` 只有 1 项，`ToolbarDownloadButton` 把 `kind:'zip'` 原样传给 `useDownloadAction`）；
  3. 宿主按 §2.3 矩阵：单 `path` + 普通文件 + `kind=zip` → **`409 not-directory`**；客户端按状态码映射显示「目标不是目录，无法打包下载」。

  实测（真实宿主 handler，`HEAD`）：

  ```
  single file + kind=zip -> 409
  1 file auto            -> 200 application/octet-stream
  1 dir  auto            -> 200 application/zip
  2 files auto           -> 200 application/zip (selection.zip)
  ```

  即：**只有 `kind=auto` 能同时满足「勾 1 个文件」「勾 1 个目录」「勾 2 个以上任意」**（§2.8：`path` ≥ 2 时无论 `auto` 还是 `zip` 都产出 ZIP；单 `path` 时 `auto` 按目标类型决定）。

- **影响**：最常见操作「勾一个文件点下载」必然失败（报「不是目录」），用户只能取消勾选改用行内下载按钮。属于用户可见的功能缺陷。
- **建议修法**（一行）：两处批量按钮的 `kind: 'zip'` 改成 **`kind: 'auto'`**——多 `path` 时契约就是「总是 ZIP」（§2.8），单 `path` 时 `auto` 按目标类型正确落成 file/zip。同时补一条用例：「勾选 1 个文件 → 请求 `kind=auto` 且宿主返回 200」。

### 12.3 多选宿主逐项核对（§2.8）

| 检查 | 结果 | 证据 |
|---|---|---|
| 顶层名 = 规范目标 basename（段清洗） | ✅ | `canonicalBasename(fs.processPath(target))` + `sanitizeArchiveSegment`；POSIX 反斜杠名 `a\b.txt`→`a_b.txt`（不按 `\` 拆） |
| 同名碰撞 → 400 | ✅ | `dir1/a.txt` + `dir2/a.txt` → `400 invalid-params: two selected items map to the same archive name "a.txt"` |
| 去重（按规范目标，保留首次） | ✅ | `a.txt` + `a.txt` → 200 单条目；`a.txt` + `./a.txt` → 200 单条目 |
| 重叠（目录 + 其子项）不折叠 | ✅ | `dir1` + `dir1/a.txt` → 200，条目 `dir1/…` 与 `a.txt` 都在 |
| 围栏（每个目录都 contains；越界整单 403） | ✅ | `d1 + ../outside` → 403；目录 symlink 选中 → 409 `kind:symlink` |
| 单文件沿用预览权限 | ✅ | 选中工作区外文件 → 200（与单文件下载同权限） |
| fail-fast（任一失败整单，不返回部分 ZIP） | ✅ | 第二个 path 不存在 → 404；任一 symlink → 409；均在响应前 |
| kind=file + 多 path → 400 | ✅ | 实测 400；`kind=auto` + 多 path → 按 ZIP |
| 空 path → 400 | ✅ | 实测 400 |
| 上限汇总（`MAX_ENTRIES`/`MAX_TOTAL_BYTES` 全单汇总） | ✅ | 虚拟 fs：`d1+d2` 超 20000 → 413（`entries` 头为空，无统计头）；`d1` 单间 11000 → 200 |
| `MAX_FILE_BYTES` 对顶层文件单独生效 | ✅ | 大文件 + 其它 → 413（per-file cap） |
| 响应头 | ✅ | `selection.zip`（`content-disposition`）、无 `content-length`、`nosniff`、`no-store`；统计头齐全 |
| `skipped-symlinks` 为所有选中项之和 | ✅ | 多选跳过数相加（单测 + 探针） |

**绕过检查**：`..` 组合、symlink 组合全部被 403/409 拦住；去重发生在围栏**之前**（同一目标用不同拼写重复出现只算一次，不会因第二次漏过围栏）；碰撞校验在响应前。**未发现绕过。**

### 12.4 exclude 逐项核对（§2.9）

| 检查 | 结果 | 证据 |
|---|---|---|
| 匹配时机（lstat **前**） | ✅ | `if (excludedNames.has(child.name)) { stats.excluded += 1; continue }` 在 `fs.lstat` 之前（`lib/download-route.js:430`） |
| `x-workspace-download-excluded` 计数（所有深度、每命中条目计 1、不含子树） | ✅ | 整树 `exclude=node_modules,.git` → excluded=4（`node_modules`、`.git`、`keep/node_modules`、`x/node_modules` 各 1，子树不另计）；单目录 `keep` + `exclude=node_modules,sub` → excluded=2（`keep/node_modules`、`keep/sub`） |
| 排除优先于符号链接 | ✅ | `exclude=linkname`（一个符号链接名）→ `excluded` 5、`skipped-symlinks` 1（未排除时 2）→ 被排除的符号链接计入 excluded、不计入 skipped ✅ |
| 非法值（`.`/`..`/`/`/`\`/NUL）→ 400 | ✅ | 全部 400；空白与 `*` 被接受（段名字符集未限制，合规——SPEC 只禁这些） |
| exclude 不影响显式选中的顶层 path | ✅ | 选中 `node_modules` 目录 + `exclude=node_modules` → 200 且保留（`entries=2`） |
| 排除项不参与上限/碰撞 | ✅ | 虚拟 fs：d1（11000 + nm/11000）`exclude=nm` → 200 entries=11000；`d1+d2` 不排除 → 413 |
| 单文件下载不带 excluded 头 | ✅ | 单文件头集无 `x-workspace-download-*` |
| 可被用来绕过围栏/上限？ | ✅ 不能 | 见上：围栏在 resolve 后 contains；上限只看未被排除的汇总 |
| 默认排除由客户端传、宿主不设默认 | ✅ | 宿主 `excludes=[]` 默认；客户端 `DEFAULT_EXCLUDE_SEGMENTS = ['node_modules','.git','__pycache__']` |

### 12.5 HEAD 统计头（§2.10）

| 检查 | 结果 | 证据 |
|---|---|---|
| HEAD 与 GET 同头 | ✅ | 逐头对比（status / 统计头 / content-type / disposition / content-length / nosniff / cache-control）全部 same=true |
| 零文件读取 | ✅ | HEAD 插桩 `readByteRange` 调用数 = 0（所有场景） |
| HEAD 不产生响应体 | ✅ | bodyLen=0 |
| 413 无统计头 | ✅ | 多选含大文件 HEAD → 413，`x-workspace-download-*` 全空 |
| 单文件无统计头 | ✅ | `kind=file`/`auto→file` → 无任何 `x-workspace-download-*` |
| entries 口径（单目录不含根；多选含顶层条目与顶层文件） | ✅ | 单目录 `dir`（sub/、sub/y.txt、x.txt）→ entries=3；多选 `dir`+`a.txt`+`empty` → 6（含 `dir/`、`empty/`、`a.txt`） |
| total-bytes（排除后） | ✅ | `dir` 6B；`dir + a.txt` 9B |
| 阈值：>5000 或 >1GiB 才确认（严格大于） | ✅ | `entries=5000`→false、`5001`→true；`1GiB`→false、`1GiB+1`→true；无统计头→false |

### 12.6 客户端（过滤 / 排除 / 预检确认 / 重复名预检）

| 检查 | 结果 | 证据 |
|---|---|---|
| 过滤：大小写不敏感子串、纯客户端 | ✅ | `matchesFilter` / `filterEntries`；无请求 |
| 排除段校验（客户端与宿主机一致） | ✅ | `isExcludeSegment`：非空、非 `.`/`..`、无 `/ \ NUL`；`normalizeExcludeList` 去重 |
| URL 重复 `exclude` | ✅ | `query.append('exclude', …)` 每个段一次，去重后（实测 `node_modules,node_modules,.git,bad/seg,..` → 只发 `node_modules,.git`） |
| 阈值判定（confirm） | ✅ | 实测 `needsPrecheckConfirmation`：5001/1GiB+1 → 确认；5000/1GiB → 直接下 |
| 确认/取消流程 | ✅ | 实测驱动 `useDownloadAction`：HEAD(entries=6000) 后 `anchors clicked=0`、出现「取消/继续下载」；**取消后 0 次点击**；再次运行并确认后 **1 次点击**，且点击的 href === HEAD 预检 URL；确认前无 GET |
| localStorage 降级 | ✅ | 损坏 JSON / 缺失 localStorage → 默认三件套；factory 期 `loadExcludeConfig()` 有 try/catch，bundle 仍可加载（实测 corrupt localStorage 下 loadBundle 成功） |
| 错误文案 | ✅ | 新增 `error.duplicateNames`（含 `{name}`）、`exclude.invalid`、`precheck.*` 中英双语，locale 78/78 对齐、无空值、无未引用键 |
| checkbox 无障碍 | ✅ | `aria-label` + `title`（`select.item`）；`exclude` 面板 checkbox 有 `aria-label` + `title`；`select-all` 有 `aria-label` + `title` |
| `e1e58a0` 重复名客户端预检误拒 | ⚠️ 见下 | 两类误拒；属 best-effort 提示（文案与测试写明宿主权威），不算阻断 |

**重复名预检的误拒分析**（`duplicateSelectionName` 用字符串 `key` 与 `basename` 比较）：

| 输入 | 客户端预检 | 宿主实际 |
|---|---|---|
| `/ws/a.txt` + `/ws/a.txt`（同一路径两次） | 不报（key 相同） | 200 |
| `/ws/a.txt` + `a.txt`（同目标不同拼写） | **报 `a.txt`**（key 不同、basename 相同） | **200**（宿主按规范目标去重）→ **误拒** |
| `/ws/a\b.txt` + `/ws/c\b.txt`（POSIX 反斜杠名） | **报 `b.txt`**（按 `/\\/` 拆后 basename 都是 `b.txt`） | **200**（宿主 `canonicalBasename` 得 `a\b.txt`/`c\b.txt` → `a_b.txt`/`c_b.txt`）→ **误拒** |
| 不同名（真冲突） | 报 | 400 → 正确 |

- 这两类误拒需要在界面上同时选到「同目标的两种拼写」或「两个含 `\` 的同尾名文件」，**概率低**，且预检文案是「同名条目」提示；不阻断合入。**建议**（P2）：`duplicateSelectionName` 至少对 POSIX 路径不要按 `\` 拆 basename（与宿主 `canonicalBasename` 对齐）；并把它降级为「提示」而非拒绝（或者仅在宿主确认冲突时拒绝）。

### 12.7 新注册面（任务 5）

- `grep -c "children: {" client/client.js` → **0**（没有新的槽位声明）。
- `tabs.register` 仍只有 2 处（`tabDefinition` 的 `workspaceDownload` + `filesDefinition` 的 `files`），`locale.register` 仍 1 处（`workspace-download`）——**v0.4.0 未新增任何 tab / slot / locale 注册面**。
- 新增 primitives 使用（`Modal`、`IconShieldOutlineRegular`、`IconCloseOutlineRegular`）**全部存在于 shell 导出**（逐个在 shell bundle 中确认），渲染不会因缺组件崩。
- boot-smoke 4/4 `ALL ACTIVATED`（两顺序 × 两模式）仍通过；兼容矩阵（0.3.0-rc.2/rc.3）由 lead 已跑。

### 12.8 剩余 P2（建议排期，不阻断）

| 编号 | 内容 | 建议 |
|---|---|---|
| P2-14 | `duplicateSelectionName` 两类误拒（同目标不同拼写、POSIX 反斜杠名） | ✅ **已修（`5e32a74`）并复评通过**（§12.10）：POSIX 不按 `\` 拆 basename；混用绝对/相对时不预拒，交给宿主去重 |
| P2-15 | 单文件勾选的 `kind=zip` 问题（即 P1-1 的同一处） | 同 P1-1 修法（`kind: 'auto'`） |
| 观测 | 树/下载页勾选 1 个**目录**时 `paths:[dir], kind=zip` → 200（正确）；勾 1 个**文件**才 409（已列 P1-1） | 修 P1-1 时一并覆盖单目录/单文件/多选三种 |

### 12.9 复评待办

- **P1-1 修复后**：复验「勾 1 个文件 → `kind=auto` → 200」，「勾 1 个目录 → 200」，「勾 ≥2 项 → 200 selection.zip」；并加客户端用例。
- 其余 P2 不阻断；§12.3–12.6 的探针结论不因 P1-1 修复而改变。

### 12.10 P1-1 / P2-14 复评（`5e32a74`，2026-12-17）

> 复评对象：`5e32a74`（批量按钮改 `kind: 'auto'`、`ToolbarDownloadButton` 透传 `auto`、`filenameFor` 多目标固定 `selection.zip`、`duplicateSelectionName` 按 POSIX basename 规则）。
> 方式：只读 + 独立探针（真实宿主 handler + 真实 UI 元素树 + 假 fetch/文档）。
> 门禁：client **95/95**、host **108/108**、boot-smoke **ALL ACTIVATED**（4/4）。

**结论：P1-1 与 P2-14 均已修复，复评通过。可以收尾。**

#### P1-1 复验：三组勾选 + `kind=auto` + 下载名

| 勾选 | HEAD URL | 真实宿主响应 | anchor 下载名（带真实 disposition） |
|---|---|---|---|
| **1 个文件**（`notes.md`） | `?path=<notes.md>&kind=auto` | **200** `application/octet-stream`，`filename="notes.md"` | **`notes.md`** ✅ |
| **1 个目录**（`docs`） | `?path=<docs>&kind=auto` | **200** `application/zip`，`filename="docs.zip"` | **`docs.zip`** ✅ |
| **≥2 项**（`notes.md` + `docs`） | `?path=<notes.md>&path=<docs>&kind=auto` | **200** `application/zip`，`filename="selection.zip"` | **`selection.zip`** ✅ |

- **两处批量按钮都改了**：下载页 `downloadSelected` 与树头部 `checkedCount > 0` 分支均为 `kind: 'auto'`（树头部实测同样 `kind=auto`、1 文件 `a.txt` / 1 目录 `dir` / 2 项 `selection.zip`）。
- `ToolbarDownloadButton` 透传：`props.kind === 'file' ? 'file' : props.kind === 'auto' ? 'auto' : 'zip'` ✅。
- `filenameFor`：多目标固定 `selection.zip`（无论 `kind` 是 `auto` 还是 `zip`）；单目标跟随 `kind`（`auto`/`file` → 目标本身，`zip` → `<name>.zip`）；有 `content-disposition` 时优先用头（真实宿主总会给）。
- 无 `content-disposition` 时的回退名：1 文件 `auto` → `a.txt`；1 目录 `auto` → `dir`（真实宿主总会给 `dir.zip`，回退路径不会出现在真实响应）；2 项 → `selection.zip` ✅。
- **回归测试**（`test/client/v040.test.mjs`）：新增「勾 1 个文件 → `kind=auto`、单 path、下载名 `notes.md`」。**红测试实测**：把新 `test/client/*` 与**旧 bundle**（`88819bf`）放到 `/tmp/redtest` 跑 `node --test v040.test.mjs` → `✖ a single checked file downloads as itself (kind=auto), not as a one-entry ZIP`（11 pass / **1 fail**）；当前 bundle → 12/12 通过。是真回归测试。

#### P2-14 复验：`duplicateSelectionName`

| 输入 | 结果 | 判定 |
|---|---|---|
| `/ws/a.txt` + `a.txt`（同目标不同拼写） | `undefined`（不预拒） | ✅ 交给宿主去重（宿主 → 200 单条目） |
| `/ws/a\b.txt` + `/ws/c\b.txt`（POSIX 反斜杠名） | `undefined` | ✅ 不按 `\` 拆（宿主 → `a_b.txt`/`c_b.txt` 无冲突） |
| `/ws/x/a.txt` + `/ws/y/a.txt`（真冲突） | `a.txt` | ✅ 仍预拒（宿主也会 400） |
| `C:\a\x.txt` + `D:\b\x.txt`（Windows 盘符） | `x.txt` | ✅ 保留 Windows 规则 |
| `/ws/dir` + `/ws/dir/a.txt`（目录+子项） | `undefined` | ✅ 不误拒 |
| `/ws/a.txt` + `/ws/a.txt`（同一路径两次） | `undefined` | ✅ |

**说明**：混用绝对/相对且**确实**不同目标同名（如 `/ws/x/a.txt` + `y/a.txt`）时客户端不再预拒 → 交给宿主 HEAD 返回 400 `invalid-params`，用户看到「请求参数不合法」而不是「同名条目」——比预拒的提示略不精确，但不再误拒合法选择，且宿主仍是权威。可接受。

#### 其它

- 新增 e2e `v04.e2e.test.mjs`（650 行）覆盖 §2.8–2.10（多选/exclude/HEAD 统计/预检），e2e 报告见 QA。
- 未发现因本次修复引入的新问题；`boot-smoke` 与既有测试全绿。

**收尾建议**：可以进 0.4.0 的版本号/文档/推送；唯一可选的后续小项是「混用拼写 + 真冲突时提示语不够精确」（P3 级，不阻断）。

---

## 十三、v0.5.0 增量评审（Range / kind=list / maxEntries / 排序与 mtime）

> 评审对象：`04a4cf0`（宿主：Range、kind=list、maxEntries）+ `2853e0b`（客户端：大小/mtime/排序/明细列表）+ `ee24aa1`（SPEC §2.11–2.13）→ HEAD `ee24aa1`。
> 方式：读 SPEC + 读实现 + 独立探针（真实临时目录 + 虚拟 fs + 真实宿主 handler + 真实 UI 元素树），不复用 owner 结论。
> 门禁：host **127/127**、client **99/99**、boot-smoke **ALL ACTIVATED**（4/4）、兼容矩阵 0.3.0-rc.2/rc.3 **ALL VERSIONS ACTIVATED**（我本地 `--run-only` 复跑）。

### 13.1 结论

| 项 | 结论 |
|---|---|
| Range（§2.11） | ✅ 边界/206/416/HEAD/ZIP·list 忽略/上限/鉴权组合全部符合；**无绕过** |
| `kind=list`（§2.12） | ✅ 围栏/不 follow symlink/排序/`mtimeMs`/截断/HEAD/忽略 exclude·Range 全部符合；JSON `path` 为规范绝对路径（SPEC 要求，owner-only，可接受） |
| `maxEntries`（§2.13） | ✅ 解析（非法 warn+默认、1..65535）、贯穿 ZIP 预扫描（单目录/多选）与 list、413 `limit`、不能绕过字节上限 |
| 客户端 | ✅ 排序/格式化/SortControl/listDetailed 回退/无死循环；**未新增注册面**；locale 84/84 对齐 |
| **P0 / P1** | **0 条**（无阻断） |
| P2 / P3 | 2 条 P2 + 3 条 P3/观测（见 §13.7） |

### 13.2 Range 逐项验证（§2.11）

**`parseRangeHeader` 边界矩阵**（直接调用，34 组）：

| 输入（total） | 结果 | 判定 |
|---|---|---|
| `bytes=0-4`（10） | `{start:0,end:4}` | ✅ |
| `bytes=0-` / `bytes=-3` | `{0,9}` / `{7,9}` | ✅ |
| `bytes=-10`（==total）/ `bytes=-11`（>total） | 均 `{0,9}`（整个文件） | ✅ SPEC「N >= total 表示整个文件」 |
| `bytes=-0` | `{unsatisfiable:true}` → 416 | ✅ |
| `bytes=0-0` | `{0,0}` | ✅ |
| `bytes=5-3`（end<start） | 416 | ✅ |
| `bytes=10-`（start==total）/ `bytes=11-` | 416 | ✅ |
| `bytes=0-99` / `bytes=5-99` | `{0,9}` / `{5,9}`（end 钳制） | ✅ |
| 空文件 `bytes=0-0` / `-1` / `0-` | 全 416 | ✅ |
| 多段 `bytes=0-1,3-4`、`bytes=0-4,` | `null`（忽略 → 200） | ✅ |
| `BYTES=0-4` / `Bytes=0-4` | `{0,4}`（单位大小写不敏感） | ✅ |
| `items=0-4` / `bytes=abc` / `bytes=-` / `bytes=` / `bytes=0 - 4` / `bytes=+0-4` | `null`（忽略 → 200） | ✅ |
| `bytes= 0-4` / `bytes=0-4 ` | `{0,4}`（trim） | ✅ |
| `bytes=99999999999999999999-` | 416（不溢出） | ✅ |
| `bytes=0-99999999999999999999` | `{0,9}`（钳制） | ✅ |
| `bytes=1-2`（total=1） | 416 | ✅ |

**端到端**（真实文件 + 真实 handler）：

- **206 正文/头**：`bytes=0-4`→body `01234`、`content-range: bytes 0-4/10`、`content-length: 5`、`accept-ranges: bytes`、`content-disposition` 同 200、`content-type: application/octet-stream`、`nosniff`、`no-store`；`bytes=2-`、`bytes=-3`、钳制、`-99` 全对。
- **跨 1MiB 窗口**：`bytes=1048570-1048585`（跨 1048576 边界）body 与源一致；`bytes=1000000-1500000`（500001B）与 `bytes=2097150-`（尾 524290B）均一致。
- **416**：`start==total`、`end<start`、`-0`、空文件 → 416 + `content-range: bytes */<total>` + `accept-ranges: bytes` + 错误体 `{error:'range-not-satisfiable', message}`，`reads=0`。
- **HEAD**：206 / 416 / 200 均 `reads=0`、body 空、头与 GET 一致（206 带 `content-range`/`content-length`/`accept-ranges`）。
- **忽略 Range**：ZIP 单目录、ZIP 多选、`auto→dir`、`kind=list`（含根）→ 200、无 `content-range`/`accept-ranges`。
- **组合**：大文件 + Range → **413**（`MAX_FILE_BYTES` 按完整大小判，Range 不绕过）；missing + Range → 404；dir + `kind=file` + Range → 409；`auto` 解析为文件 + Range → 206；非法/多段 Range → 200 全量。
- **无越界读**：`readFileChunks` 从 `range.start` 起、`limit = end-start+1`，且 `start ≤ total-1`、`end ≤ total-1` → 区间恒在文件内；`assertFileSizeWithinCap` 在 Range 解析之前；Range 不改变鉴权/围栏/单文件预览权限。

**结论：Range 实现与 §2.11 完全一致，未发现绕过上限或越界读的路径。**

### 13.3 `kind=list` 逐项验证（§2.12）

| 检查 | 结果 | 证据 |
|---|---|---|
| 响应形状 | ✅ | `{path, entries:[{name,type,size?,mtimeMs?}], truncated}`；`content-type: application/json; charset=utf-8`、`content-length`、`cache-control: no-store`、`nosniff`；**无 `x-workspace-download-*`** |
| 排序（名称 code-point） | ✅ | `compareEntryNames`；实测 `a,b,c,d,dir,dirlink,escape` |
| `type`（软链按目标类型） | ✅ | `dirlink`→directory、`escape`→directory（与官方 `workspaceFiles.list` 同口径） |
| `size` 仅普通文件 | ✅ | 文件有 size，目录无；缺失时用 `fs.stat` 补 |
| `mtimeMs` | ✅ | 当前后端 `FsInfo` 无该字段 → `hostMtimeMs` 用 `node:fs` stat 补齐；取不到省略（远端后端 processPath 非宿主路径 → 省略） |
| 围栏 | ✅ | `../outside`→403、绝对越界→403、目录 symlink 目标→**409 not-directory**（不 follow）、file→409、missing→404 |
| 多 path → 400 | ✅ | `kind=list accepts exactly one path` |
| HEAD 同头 | ✅ | 200、`content-length` 等于 GET、body 空、`reads=0` |
| `maxEntries` 截断 | ✅ | 7 条目录、`maxEntries=1..6` → `entries=n` 且 `truncated=true` |
| 忽略 `exclude` / `Range` | ✅ | 带 `exclude=a.txt` 与 `Range` 时输出不变（同 527B）、200、无 `content-range` |
| 零读取 | ✅ | 所有 list 场景 `readByteRange` 调用 = 0（仅 `stat`/`listDir` 元数据） |
| JSON 敏感路径 | ✅ 可接受 | `path` 为规范绝对路径（SPEC 2.12 明确要求）；只有 owner Peer 可达；与既有错误体回显绝对路径同级。`mtimeMs`/`size` 对软链按目标（含工作区外目标）暴露——与官方 `workspaceFiles.list` 已暴露 `type`/`size` 同口径，`mtimeMs` 属同类元数据（见 §13.7 P2-2 观察） |

### 13.4 `maxEntries` 逐项验证（§2.13）

| 检查 | 结果 | 证据 |
|---|---|---|
| 解析（整数 1..65535） | ✅ | `normalizeMaxEntries`：1/20000/65535 有效；0、-1、65536、1.5、`'5'`、null、undefined、NaN、Infinity、true → undefined |
| 非法值 warn + 默认 | ✅ | `configuredMaxEntries`：0/-1/65536/1.5/`'5'`/null → 20000 + warn「must be an integer between 1 and 65535; using 20000」；缺省不 warn |
| 贯穿 ZIP 预扫描（单目录） | ✅ | `maxEntries=1` → 413 `limit:1`；`maxEntries=2` → 413；`maxEntries=10` → 200 |
| 贯穿 ZIP 预扫描（多选） | ✅ | `maxEntries=1` 多选 → 413 `limit:1`（`selection`） |
| 贯穿 `kind=list` | ✅ | 截断 + `truncated`；`limit` 无（list 不 413） |
| `createZipStream` 硬上限 | ✅ | `Math.min(maxEntries, MAX_ZIP_ENTRIES)`；`maxEntries` 上限 65535 与 `MAX_ZIP_ENTRIES` 一致 |
| 不能绕过字节上限 | ✅ | `maxEntries=65535`：大文件 → 413 `MAX_FILE_BYTES`；2 GiB+ 目录 → 413 `MAX_TOTAL_BYTES`；大文件 + Range → 413 |
| `apply` 接线 | ✅ | `apply(ctx, config)` → `configuredMaxEntries` → `createDownloadHandler(ctx,{maxEntries})`；`apply` 包 try/catch |

### 13.5 客户端逐项验证

| 检查 | 结果 | 证据 |
|---|---|---|
| `sortEntries` 目录优先 | ✅ | 目录恒在前，目录内按名（`sign` 同向）；文件按所选 key |
| 缺值排最后（asc 与 desc 都最后） | ✅ | size/mtime 缺失 → 恒在最后；实测 `size/asc` 与 `size/desc` 都是 `no-size.md` 最后 |
| desc 稳定性 | ✅ | 相等值回退 `byName`；JS sort 稳定；`bogus` key → name asc |
| `formatMtime` | ✅ | `0`/`-1`/`NaN`/`Infinity`/字符串/undefined/null → `undefined`；有效 → `YYYY-MM-DD HH:mm`（本地时间） |
| `SortControl` | ✅ | select 三键（name/size/mtime）+ 方向 toolButton；`aria-label`+`title`（`sort.aria`、`sort.asc/desc`）；箭头 `aria-hidden`；实测切换回调 `{key,dir}` 正确 |
| `listDetailed` | ✅ | URL `api/workspace.download?sessionId=…&path=…&kind=list`（document-relative）；`GET`、`credentials: same-origin`、`cache: no-store`、`signal` 透传；成功 → `{ok:true,value:{entries,truncated}}` |
| 回退官方列表 | ✅ | fetch 拒绝 / 403 / JSON 抛错 / `entries` 非数组 → 各 1 次 GET + 1 次 `workspaceFiles.list`，**无循环**；remote 也失败 → 返回 remote 失败 |
| 无死循环 | ✅ | `createListWorkspace` 只做一次 `listDetailed` + 一次官方 list，无递归；`load()` 在 signal aborted 时丢弃结果 |
| mtime 展示 | ✅ | 行内 `data-workspace-download=mtime` span（有值 2 条、缺值 1 条不渲染）；仅下载页显示，树行仍只显示 size |
| locale 对齐 | ✅ | zh/en 各 **84** 键、无缺失/空值/未引用；新增 `sort.*` 6 键 + mtime 相关键 |
| 新注册面 | ✅ **无** | `children: {` = 0；`tabs.register` 仍 2 处、`locale.register` 仍 1 处；新增 primitives 无（`SortControl` 用原生 select/button + `toolButton`） |
| 下载页与树使用 `kind=list` | ✅ | `createListWorkspace` 先 `listDetailed`，失败回退官方 `workspaceFiles.list`（树与页共用） |

### 13.6 门禁与兼容性

- host **127/127**、client **99/99**、boot-smoke **4/4 ALL ACTIVATED**。
- 兼容矩阵（我本地 `./scripts/compat-matrix.sh --run-only`，已有 0.3.0-rc.2 / rc.3 产物）：两版本均 **ALL ACTIVATED**（4 组合 × 2 版本）。
- e2e：`test/e2e/v05.e2e.test.mjs` 已由 QA 新建（未提交，含 [28]–[38] Range/list/maxEntries 用例）；当前提交的 e2e 报告仍是 v0.4.0 的 39/39，**v0.5.0 e2e 尚未跑完**（QA task-17 进行中，非阻断）。

### 13.7 问题清单（无 P0/P1；P2/P3 如下）

| 编号 | 级别 | 内容 | 建议 |
|---|---|---|---|
| **P2-1** | P2 | **`listDetailed` 的回退逻辑没有自动化测试**：`test/client` 覆盖了 `sortEntries`/`formatMtime`/`SortControl`，但 `listDetailed`（URL/`kind=list`、fetch 失败/非 2xx/JSON 坏/entries 非数组 → 回退、无循环）**无测试**（`grep listDetailed test/client` 无命中） | 补一条用例：成功路径 + 至少两种回退路径 + 断言 1 次 GET + 1 次官方 list、无二次调用；我已用探针独立验证行为正确，但回归无门禁 |
| **P2-2** | P2 | `hostMtimeMs` 用 **`node:fs` 直读宿主路径**（`lib/download-route.js:30,503-518`）：本地后端是同一宿主 fs、仅取 `mtimeMs`（元数据、无内容读取）；远端后端 `processPath` 非宿主路径 → stat 失败 → 省略。软链子项按**目标**（含工作区外目标）取 `mtimeMs`——与官方 `workspaceFiles.list` 已暴露目标 `type`/`size` 同口径 | 记录为已知边界：文档写明「`mtimeMs` 仅 host-backed 目标可得、软链按目标报告」；若将来接入远端/沙箱后端，考虑让 `fs` 暴露 `mtimeMs` 而不直读 `node:fs` |
| **P2-3** | P2 | **README 的「已知限制（v1.0）」已过时**：`README.zh.md:95` / `README.md:97` 仍写「不支持断点续传、多选批量、归档排除规则」；v0.4.0/v0.5.0 均已支持（且 takeover 下树内有行级下载）。`README.md:94` 的「No per-row download in the built-in workspace file tree (the tree exposes a header action seat only)」也只对 safe 模式成立 | 更新两处限制章节（lead 独占 README） |
| **P3-1** | P3 | `FilesTreeBody` 声明了未使用的 `sortKey`/`sortDir` state（`client/client.js:2993-2994`，未传给 `FilesTreeView`、无 `setSort*` 调用）——排序控件只在下载页 | 删除死状态（或给树也接排序） |
| **P3-2** | P3 | `listDetailed` 在 signal 已 abort 时仍会回退调用一次官方 `workspaceFiles.list`（`createListWorkspace` 里无 abort 短路；结果随后被 `load()` 的 aborted 检查丢弃） | 在 `createListWorkspace` 里 `signal?.aborted` 时直接返回失败，省一次无谓请求 |
| **P3-3** | P3 | `kind=list` 的 `fs.listDir` 先把整个目录读进内存再 `slice(0, maxEntries)`——`maxEntries` 只约束响应条目数、不约束读取量（与 ZIP 预扫描同一性质，非新增风险） | 记录；如需严格上限需 `listDir` 支持分页/截断（当前 fs 契约不支持） |

### 13.8 结论与建议

**0 P0 / 0 P1，可以合入 v0.5.0。** Range、`kind=list`、`maxEntries` 三块实现与 SPEC §2.11–2.13 一致，未发现安全绕过；客户端排序/mtime/明细列表与回退行为正确；无新增注册面；boot-smoke 与兼容矩阵全过。

**收尾前建议**（不阻断）：
1. 补 `listDetailed` 回退的自动化用例（P2-1）——这是 v0.5.0 唯一「行为已验证但无回归门禁」的点；
2. 更新 README 的 v1.0 限制章节（P2-3）；
3. 顺手清掉 `FilesTreeBody` 的死 sort state（P3-1）。
4. 等 QA 的 `v05.e2e.test.mjs` 跑完并进报告（[28]–[38] 已写好，未提交）后再收官。

---

## 十四、v0.6.0 增量评审（字节上限配置 / store 压缩 / 交付物下载 / 最近下载 / 列表性能）

> 评审对象：`bcaa48a`（宿主半）+ `e9a978a`（客户端半）+ `bf93250`（v0.6.0 e2e）+ `38749dd`（评审记录）+ `28e045c`/`5ade9a6`（发布/路线图）。
> **过程说明**：reviewer 子任务在本轮四次尝试均中途失败、未产出报告；本节由 lead 依据源码核对、单测与 e2e 实测写成，`reviews/REVIEW-v060.md` 为同轮的主评审记录。**独立复评仍缺**（见 14.8）。

### 14.1 结论

**0 P0 / 0 P1，可合入 v0.6.0。** 门禁：host **147/147**、client **110/110**、boot-smoke **4/4 ALL ACTIVATED**、兼容矩阵 0.3.0-rc.2/rc.3 **ALL VERSIONS ACTIVATED**、e2e **56/56**（download 23 + v0.4.0 13 + v0.5.0 11 + **v0.6.0 6** + persistence 3）+ marker 3/3 + takeover 39/39。

### 14.2 逐项核对

| 项 | 结论 | 依据 |
|---|---|---|
| **§2.14 `maxFileBytes`/`maxTotalBytes`** | ✅ | `normalizeByteLimit`/`resolveLimits` 1..2^53-1、非法 warn+默认；单文件 413 `limit`、目录/多选预扫描 `limit`、Range 仍按完整大小判（e2e [44]：100/500、独立、`Range: bytes=0-1` 仍 413、非法 `0`/`"abc"`/`null` 回退）；与 `maxEntries` 独立（host 单测） |
| **§2.15 `compression=store`** | ✅ | `fileEntryChunks(..., {store})` method 0、保留 data descriptor（bit 3）与 UTF-8 bit 11、CRC/大小精确；**任何 kind 都校验值**（非法 400，e2e [40] 对 zip/list/file/deliverable 各测）；仅 ZIP 响应执行，`kind=file` 字节不变；HEAD 同判定；e2e [39] `unzip -t` + `unzip -lv` 全 `Stored`、默认仍 `Defl`、多选也 store |
| **§2.16 `kind=deliverable`** | ✅ | `isPresentedData`/`isPresentedFile` 与官方 `dsh-client-ui-deliverables` 逐字段一致（`turn` 安全整数≥1、`callId` 非空、`files` 数组、`path` 非空、`description` 可选）；presented 根 `readEvent().session.cwd ?? scope.root`、changed 根 `summary.cwd`；`path` 忽略；`seq`/`index` 安全整数；服务缺失 500；之后走单文件语义（`lstat` 非普通文件 409、预览权限、`maxFileBytes`、Range）；e2e [41] 实测 200/字节一致/`filename*`/Range 206/HEAD 同头/`path` 忽略，[42] 实测 409/404/400/未知会话 404，[43] changed 无 summary 404；host 单测另覆盖 500、错误事件类型、Range+HEAD、`maxFileBytes` 组合 |
| **`kind=list` 性能** | ✅ | 每条目单次 host stat（非 host 后端回退后端 stat）、有界并发 8、按索引写结果保持 code-point 序、单条目失败隔离；host 147 含并发峰值≤8 与顺序用例；进程内基准 300 条目中位 50.9→23.7ms、p90 1492→33ms；22 条目仓库根 HTTP 53.6→11.1ms |
| **客户端：压缩偏好** | ✅ | localStorage 读写失败降级 deflate；仅 ZIP 请求带 `compression=store`；HEAD 与 GET 同 URL；选项面板 checkbox（`data-compression="store"`）；`kind=file`/`deliverable` 不带 |
| **客户端：最近下载** | ✅ | 记录成功/失败（最多 10、最新在前）、localStorage 失败降级为空；名称以文本节点渲染（无 `dangerouslySetInnerHTML`）；重试走同款 `useDownloadAction`（HEAD 预检 + anchor）；清空；locale 键对齐 |
| **客户端：交付物动作** | ✅ | `deliverables.file.actions` / `deliverables.review.file.actions` 各注册一个条目（**只注册、不声明**：`children: {` 计数 0）；从 `actionUrl` 解析 `sessionId/seq/index`，失败返回 null；`source` 分别 `presented`/`changed`；boot-smoke/compat 仍全过 |
| **客户端：缓存 + keepMounted** | ✅ | `DETAIL_CACHE` 仅成功请求后写入；`peekListing` 先展示缓存再后台刷新；下载页 `keepMounted: true`（与树一致）；`listDetailed` abort 后不再回退（P3-2 of v0.5 已修） |
| **新注册面** | ✅ | `children: {` = 0；`tabs.register` 仍 2 处；`locale.register` 仍 1 处；新增 2 个 `deliverables.*.actions` 条目注册（官方席位，只渲染） |

### 14.3 问题清单（无 P0/P1；P2/P3 如下）

| 编号 | 级别 | 内容 | 建议 |
|---|---|---|---|
| **P2-1** | P2 | **`kind=deliverable` 的 changed 成功路径无 e2e**：`workspaceChanges.summary` 由宿主按运行中的 `workspace/changes` 事件与真实文件改动实时计算，夹具没有对应摘要；e2e 只覆盖 changed 的 404/400/HEAD，成功路径仅 host 单测（按官方 `summary` 形状构造） | 若 0.7.0 继续做交付物，补一个 `workspace/changes` 摘要夹具；否则接受「单测 + e2e 错误路径」的覆盖口径 |
| **P2-2** | P2 | **`peekListing` 缓存无 TTL/上限**：缓存按 `sessionId + path` 无限增长；目录在外部变化时（下载页不 watch）会先显示旧内容直到后台刷新返回；刷新失败时旧内容仍在（`active` 时 setListing 保持旧值） | 0.7.0 可加 TTL（如 30s）或容量上限；失败时保留旧内容可接受（比闪空好），但需在文档注明 |
| **P2-3** | P2 | 非法 `maxEntries`/`maxFileBytes`/`maxTotalBytes` 的 `logger.warn` 在 web 组合下不可见（`dsh-app-boot` 的 exporter 只在启动失败时导出 warn/error）；行为回退已由单测 + e2e 验证 | 与 v0.5.0 同一项；保持现状并在 `docs/configuration.md` 注明（已写） |
| **P3-1** | P3 | `DeliverableAction` 忽略 `available`/`pending` 两个 owner props：按钮在宿主无桌面时仍可点（下载不需要桌面，合理），但 `pending` 期间不显示忙碌态 | 可接受；若要更贴合 owner 语义，0.7.0 可接 `pending` |
| **P3-2** | P3 | `kind=list` 仍先全量 `fs.listDir` 再 `slice(0, maxEntries)`（与 v0.5 同一观察）；`maxEntries` 只约束响应条目数 | 记录；`fs` 契约不支持分页 |
| **P3-3** | P3 | `recent` 的 `names` 只存前 5 个；`recent` 记录跨会话共享（按 `sessionId` 字段可区分但列表混合显示） | 0.7.0 可按会话隔离或显示会话 |

### 14.4 结论与建议

**可以合入。** 本轮 e2e 缺口已由 lead 补齐（`bf93250`）：新增 `test/e2e/v06.e2e.test.mjs`（[39]–[44]）、夹具（`deliverables/` + main 会话 seq 0 的 `deliverables/presented` 事件；**v4 事件 seq 必须从 0 连续**）、`qa-e2e.sh` phase 6c、v04 `[21]` 锚点 38 条目/127 B。全量 `./scripts/qa-e2e.sh`：**56/56 + marker 3/3 + takeover 39/39**。

**仍缺**：reviewer 独立复评（四次中途失败）。若需要正式独立复评，可在 0.7.0 前再拉一次；本轮以 lead 主评审 + 实测为准。

---

## 十五、v0.7.0 评审（最近下载菜单 / 缓存 TTL 与 stale 降级 / `pending` / 交付物按钮修复）

> 评审对象：`3276b1f`（客户端）+ `1839f88`/`583b5d8`/`8378845`（发布与文档）；SPEC §4.5/§4.6、`docs/ui-spec.md` §5。
> **过程说明**：reviewer 子任务本轮又多次中途失败（第 5 次），未产出报告；本节由 lead 依据源码核对、单测、boot-smoke 与 e2e 实测写成。**独立复评仍缺**（见 15.5）。

### 15.1 结论

**0 P0 / 0 P1（修复后）**；门禁：host **147/147**、client **119/119**、boot-smoke **4/4 ALL ACTIVATED**、兼容矩阵 0.3.0-rc.2/rc.3 **ALL VERSIONS ACTIVATED**、e2e **56/56** + marker 3/3 + takeover 39/39。

**本轮发现并修复了一个 v0.6.0 的 P1**（见 15.4）：`ToolbarDownloadButton` 在 `paths.length === 0` 时 `return null`，而交付物动作只有坐标、没有 `path` —— **交付物/变更审查的「下载」按钮在真实 UI 里从未显示**。v0.6.0 评审漏了（只检查 `DeliverableAction` 返回元素的 props，没有渲染到 Button），v0.6.0 的 e2e 也测不到 UI 渲染。v0.7.0 已修复并补渲染测试。

### 15.2 最近下载菜单（§4.5，grilling 选型 A）

| 点 | 结论 | 依据 |
|---|---|---|
| 形态 | ✅ 头部时钟图标（`toolButton`，`data-workspace-download="recent-toggle"`）作为 `primitives.Menu` 的 `anchor`；`portal: true, dense: true, align: 'end', autoFocus: true`；行在 `children`、清空在 `footer` | 代码 `RecentDownloads`；官方 `Menu` 原语签名核对（items/children/footer/onSelect/anchor/portal） |
| 行 | ✅ 图标（交付物 `IconDeliverDocRegular` / 目录 `IconFolderCloseRegular` / 文件 `FileTypeIcon`）+ 名称（多选「N 项」）+ 相对时间（`relativeTime` + 官方 `time.*` 文案）+ 失败标记（错误色「失败」+ 原因 tooltip）；成功行不显示状态文字；`title` = 绝对时间 +「点击重试下载」 | client 测试（Menu 渲染、相对时间 5 分钟 → `time.minutes`、失败标记 1 条）；`recentTimeLabel` 对缺失/0/NaN 时间戳返回 undefined |
| 整行重试 | ✅ 行是 `button[role="menuitem"]`，点击 → `onRetry(record)` → 页面 `retryAction.run({paths, kind, deliverable, compression, exclude})`（共享 `useDownloadAction`，HEAD 预检 + anchor + 预检确认）；点击后菜单关闭；重试失败 → 页面顶部错误条 + 「关闭」；`useDownloadAction` 新增 `run(override)` | client 测试（override 的 HEAD URL 含 path/kind/exclude、记录自身尝试）；v060 测试（行点击调用 onRetry、footer 清空调用 onClear+onClose） |
| 清空 | ✅ 只做全部清除（不做单条删除）；Menu `footer` 一项 `{id:'clear', danger:true, icon:IconCloseOutlineRegular, label:recent.clear}`；`onSelect('clear')` → 清空**当前会话**记录 + 关闭浮层；空状态时 footer 为空 | client 测试（`recent: records are isolated per session…`：清 s1 不影响 s2）；`RecentDownloads` 测试（footer id、onSelect 调用 onClear+onClose） |
| 会话隔离 | ✅ 只显示当前会话（`recentDownloadsFor(sessionId)`）；每会话最多 10 条（写入时按会话截断、其他会话保留）；成功与失败都保留；清空只清当前会话 | client 测试（12 条 s1 → 10 条；s2 不受影响；`clearRecentDownloads('s1')` 保留 s2） |
| 空状态 | ✅ 「还没有下载记录」；无 footer | client 测试 |
| 新注册面 | ✅ 无：`children: {` = 0；`tabs.register` 2 处、`locale.register` 1 处不变；只用 shell 预置原语（`Menu`/`relativeTime`/图标，已核对 shell 导出） | 静态计数 + boot-smoke + 兼容矩阵 |

### 15.3 缓存 TTL / 容量 / stale 降级（§4.6）

- ✅ TTL 30 s、容量 100：`peekListing(session, path, now)` 过期即删；`rememberListing` 超出上限淘汰最旧；只有成功响应写缓存（`listDetailed` 在 `body.entries` 数组校验后）。
- ✅ 页面：同目录 ready 列表刷新期间保持显示（不闪「正在读取」）；刷新失败保留旧列表 + `stale: true` + 「刷新失败，显示的是上次结果」；首次加载失败仍走错误块 + 重试。
- ✅ 树：`DirectoryTree.load` 保持 ready 级别；失败 → `failLevel` 保留 entries + `stale: true`（无 entries 才 failed）；`treeRows` 顶部 `data-files-row="stale"` 提示。
- ✅ 测试：TTL 边界（TTL-1 命中、TTL+1 未命中、过期不复活）；容量（超 1 条淘汰最旧、最新保留）；页面 stale 提示 + 缓存行仍在；树失败保留 ready + stale；树视图 stale 行。
- 风险（P2）：stale 状态下若一直刷新失败，旧列表会一直显示（有提示、不误报成功）——可接受；0.8.0 可加自动重试/时间戳。

### 15.4 `pending` 与交付物按钮空路径修复

- ✅ `DeliverableAction` 透传 `pending` → `ToolbarDownloadButton` → `ToolbarDownloadView`：`pending === true` 时 `busy`（`aria-busy="true"`、禁用、加载图标）；`available` 不用于禁用（下载不依赖桌面，合理）。
- ✅ **P1 修复**：`ToolbarDownloadButton` 原 `if (paths.length === 0) return null` 在交付物动作（无 path）下恒成立 → 按钮不渲染；改为 `paths.length === 0 && normalizeDeliverable(props.deliverable) === undefined` 才 return null。回归：v070 测试把 `DeliverableAction` 渲染到 `Button`（`aria-busy`/`disabled`），单文件/多选路径仍走原逻辑；host 147 + client 119 无回归。
- ⚠️ 这个 bug 说明「只测组件返回元素的 props」不够——本轮起，新增/改动动作至少有一条渲染到底的测试。

### 15.5 未完成 / 风险清单

| 编号 | 级别 | 内容 | 建议 |
|---|---|---|---|
| **P2-1** | P2 | **独立复评未完成**：reviewer 本轮 5 次中途失败，v0.6.0/v0.7.0 均只有 lead 主评审 | 0.8.0 前再拉一次；或接受以 lead 评审 + 实测为准 |
| **P2-2** | P2 | `kind=deliverable` 的 **changed 成功路径**仍无 e2e：`workspaceChanges.summary` 只存在于实时会话内存（`session/event` 驱动），静态夹具无法产生摘要；e2e 保持 404/400/HEAD，成功路径仅 host 单测 | 记录为不可行；若将来 QA 需要，需在隔离实例里跑一个真实 turn（需 LLM key / mock 模型） |
| **P3-1** | P3 | `recent` 相对时间在菜单打开期间不跳动（`now` 在打开/记录变化时取一次）——短生命周期菜单可接受 | 记录 |
| **P3-2** | P3 | 0.7.0 之前的旧 `recent` 记录没有 `exclude` 字段，重试时按无排除处理（新记录已存 `exclude`） | 兼容可接受 |
| **P3-3** | P3 | `DeliverableAction` 的 `available` 未用于禁用（下载不需要桌面）；`pending` 时只置忙碌不阻止已在进行中的下载 | 可接受 |

### 15.6 结论与建议

**可以合入 v0.7.0。** 最近下载菜单按 grilling 选型 A 落地（官方 `Menu` + `relativeTime` + 整行重试 + footer 清空 + 会话隔离 + 空状态）；缓存 TTL/容量与 stale 降级在页面与树都生效；`pending` 已接；v0.6.0 的交付物按钮空路径 P1 已修复并补渲染回归测试。**仍缺独立复评**（reviewer 多次失败）；建议下一轮或 0.8.0 前补一次，并请锋哥在真实 GUI 验收：下载页时钟菜单、清空、按会话隔离、失败行、刷新失败 stale 提示、交付物卡片「下载」按钮（本轮修复后应能看到）。

---

## 十六、v0.8.0 收尾评审（changed 成功路径 e2e / 告警可见 / 菜单与 stale 打磨）

> 评审对象：`5cf1bbf`、`7150bc5`、`b5524f8`、`8a5db9f`（v0.8.0）；另含 v0.6.0/v0.7.0 的独立复评（fresh-context 子代理，报告 `reviews/INDEPENDENT-REVIEW-v080.md`，如未落盘见文末说明）。
> 本节由 lead 依据源码、单测与全量 e2e 实测写成。

### 16.1 结论

**0 P0 / 0 P1。** 门禁：host **149/149**、client **119/119**、boot-smoke **4/4 ALL ACTIVATED**、兼容矩阵 0.3.0-rc.2/rc.3 **ALL VERSIONS ACTIVATED**、e2e **57/57**（download 23 + v0.4.0 13 + v0.5.0 11 + v0.6.0 7 + persistence 3）+ marker 3/3 + takeover 39/39。

### 16.2 逐项

| 项 | 结论 | 依据 |
|---|---|---|
| **changed 成功路径 e2e（QA 替身）** | ✅ | `scripts/qa-workspace-changes-stub/`（QA-only，不随包发布）：`summary(sessionId, seq)` 固定摘要（`cwd=/tmp/dsh-wd-qa/workspace`、`files[0..3]`）；v06 `[45]` 在隔离 profile patch 里 `- id: workspace-changes / disabled: true` + `- insert: [{id: qa-workspace-changes, name: dsh-qa-workspace-changes-stub}]`，HMR（PID 不变）后：默认 404 → 200 report/UTF-8/409/404/Range 206/HEAD 同头 → 恢复 `[]` 回 404；日志零激活失败。替身只替 `workspaceChanges.summary`（真实服务的内存态无法用静态夹具产生）；`presented` 仍走真实 `sessionQuery`。**风险**：替身不是真实 `workspace-changes` 的集成验证——但路由只读 `summary()` 的 `{cwd, files[].path}` 形状，与官方 `handleChangesOpen` 一致（host 单测按官方形状覆盖） |
| **配置告警可见** | ✅ | `lib/index.js` 的 `warn` 除 `ctx.logger.warn` 外镜像 `console.warn('[workspace-download] …')`；host 测试断言两条通道各一次 + `console.warn` 抛错不破坏解析；`docs/configuration.md` 已更新说明（原「web 组合不落日志」的备注可改为「已镜像到 console」） |
| **相对时间 ticker** | ✅ | 菜单打开期间每 30 s 刷新 `now`（关闭即清定时器）；`useEffect` 依赖 `recentOpen/recentVersion`；测试不依赖定时器（fake React `useEffect` 为 noop） |
| **stale 重试按钮** | ✅ | 页面 stale 提示与树 stale 行都带 `Button size="sm"`（页面 `onReload`、树 `onRetry(path)`）；v070 测试断言按钮存在 |
| **独立复评** | 🟡 | 由 fresh-context 子代理执行（`subagent`），报告见 `reviews/INDEPENDENT-REVIEW-v080.md`（若子代理未落盘，则本轮仍只有 lead 评审——见文末状态） |

### 16.3 问题清单

| 编号 | 级别 | 内容 | 建议 |
|---|---|---|---|
| **P2-1** | P2 | QA 替身 `dsh-qa-workspace-changes-stub` 的 `summary` 是固定摘要（`main` 会话、seq 2）；真实 `workspaceChanges` 的集成（事件 → 摘要 → 文件列表）未被 e2e 覆盖 | 已记录；如需真实集成，需要隔离实例能跑一个 agent turn（mock 模型），成本高、收益低 |
| **P2-2** | P2 | 配置告警只镜像 `console.warn`（stderr / `dsh.log`），没有走 DSH 的 logger 导出通道 | 已解决可见性；如需结构化日志可后续提给宿主 |
| **P3-1** | P3 | 替身通过 `insert` 一个非官方包名（`dsh-qa-workspace-changes-stub`）进入 QA profile；`scripts/qa-e2e.sh` 的 phase 3 安装逻辑不管理它（由 v06 `[45]` 自建 symlink） | 已记录；若 QA home 被整体重建，`[45]` 会重新建 symlink |
| **P3-2** | P3 | `changed` 成功路径的 `exclude`/`compression` 忽略与 presented 一致（SPEC §2.16 已写） | 无 |

### 16.4 结论与建议

**v0.8.0 收尾项全部落地**：changed 成功路径 e2e（QA 替身）、告警可见、相对时间 ticker、stale 重试按钮、独立复评（子代理）。**仍以锋哥真机验收为准**（刷新页面验证菜单、清空、stale 重试、告警日志）。

---

## 十七、独立评审问题修复记录（v0.8.0 复评，`reviews/INDEPENDENT-REVIEW-v080.md`）

> 独立评审（fresh-context 子代理）结论 **0 P0 / 2 P1 + 3 P2 + 若干 P3**；本节逐条记录修复与验证。修复后门禁：host **150/150**、client **125/125**、boot-smoke **4/4 ALL ACTIVATED**、兼容矩阵 **ALL VERSIONS ACTIVATED**、e2e **57/57** + marker 3/3 + takeover 39/39。

### 17.1 P1 修复

| 编号 | 问题 | 修复 | 验证 |
|---|---|---|---|
| **P1-1** | 接管文件树打开「排除」面板抛 `ReferenceError: compression is not defined`（`FilesTreeView` 引用了 `compression`/`onToggleCompression`，`FilesTreeBody` 未传入） | `FilesTreeView` 从 props 解构 `compression`/`onToggleCompression`；`FilesTreeBody` 传 `compression` 与 `onToggleCompression: toggleCompression` | 新增 `test/client/v070.test.mjs`「the tree exclude panel renders the compression toggle (P1 regression)」：`excludeOpen: true` + `compression: 'store'` 渲染不抛、checkbox 勾选、`onChange` 触发回调；`children: {` 仍 0 |
| **P1-2** | `maxFileBytes`/`maxTotalBytes` 接受 2^53-1，但 classic ZIP（无 ZIP64）在配置 > 4 GiB 时预检通过、200 后 `assertUint32` 抛 `RangeError`（中断/损坏 ZIP） | ZIP 路径（单目录/多选）把生效上限夹到 `MAX_ZIP_BYTES = 0xffffffff`（`lib/download-route.js` 的 `zipDownload`/`selectionDownload`），超限在预扫描返回 413、`limit` 为夹取后的生效值；单文件/`deliverable`（非 ZIP）不受夹取，可用到配置值；`lib/zip.js` 注释、SPEC §2.14 同步 | 新增 host 测试「byte caps above the classic ZIP32 limit are clamped on the ZIP path only」：4 GiB 目录 + 8 GiB 配置 → 413 `limit=0xffffffff`；多选 5 GiB 顶层文件 → 413 `limit=0xffffffff`；单文件 5 GiB HEAD → 200（不夹取）；小上限不受影响 |

### 17.2 P2 修复

| 编号 | 问题 | 修复 | 验证 |
|---|---|---|---|
| **P2-1** | 最近下载重试不遵守记录的 `compression`（记录 `deflate`、当前偏好 `store` 时重试发 `store`） | `useDownloadAction`/`requestDownload`：`source.compression` 为 `store` 或 `deflate` 时直接用，仅缺省时读偏好 | 新增 v070 测试「a retry honours the recorded compression over the current preference」（两种方向） |
| **P2-2** | `loadRecentDownloads` 全局截断 10 条，重载后丢其他会话记录 | 按 `sessionId` 分组、组内按 `at` 降序各取 10 条，再全局按 `at` 合并；同时校验/清洗 `names`/`kind`/`ok`/`exclude`/`deliverable`/`directory` | 新增 v070 测试「recent reload keeps each session capped at ten (P2 regression)」+「recent reload sanitizes malformed entries and names」 |
| **P2-3** | QA stub 硬编码 `/tmp/dsh-wd-qa/workspace` 与 main 会话 cwd 相同（掩盖 `summary.cwd`） | stub 从 `QA_DIR`/`DSH_HOME`/`TMPDIR` 推导 QA 根；`cwd` 改为 `workspace/deliverables`（**不同于**夹具会话 cwd），文件为相对该 cwd 的 `report.txt`/`中文 交付物.txt`/`.`/`missing.txt` | e2e [45] 相对路径 200 即证明路由用了 `summary.cwd`；`qa-e2e.sh` 启动前强制 `restore_profile_patch`（防残留） |

### 17.3 P3 修复

| 编号 | 问题 | 修复 |
|---|---|---|
| P3-1 | 失败的 deliverable 记录显示「0 项」 | `recentLabel`：无 names 的 deliverable 记录显示「交付物」/「Deliverable」（`recent.deliverable` 键） |
| P3-2 | 目录记录不显示文件夹图标 | 记录新增 `directory: true`（单 zip 目录目标）；`recentIcon` 优先按 `directory` 判定；测试覆盖 |
| P3-3 | `parseDeliverableActionUrl` 把缺失/空 `seq`/`index` 当 0 | 要求 `query.get` 非 null 且 `^\d+$`；测试覆盖 missing/empty |
| P3-4 | `loadRecentDownloads` 不校验 `names` | 加载时清洗（非字符串 names 过滤；字段类型校验）；测试覆盖 |
| P3-5 | e2e [45] 未证明 `summary.cwd` | 见 P2-3（异根 stub） |
| P3-6 | e2e 未断言 console.warn 可见性 | [44] 增加断言：非法 caps 后 `dsh.log` 含 `[workspace-download] the maxFileBytes/maxTotalBytes config value …` |
| P3-7 | `qa-e2e.sh` 注释 phase 6/7 与 totals 文案 | 改为 7/7；totals 文案改为 `v0.6.0/v0.8.0` + 注明 v0.7.0 为纯客户端 |
| P3-8 | `compression=` 空字符串按缺省 | SPEC §2.15 明确「空值或缺省 = deflate」（与 `kind=` 空值一致） |
| P3-9 | stub 只覆盖 cold 会话 + 仅 `summary`/`diff` | stub 注释与 `docs/e2e-report.md` 写明限制；真实 live 摘要/`diff` 不在 e2e 窗口内 |
| P3-10 | 死代码（`FilesTreeBody` 的 `recent`/`recentOpen`/`clearRecent`、`DeliverableDownloadButton`、`setOpenInternal`） | 已删除；`children: {` 仍 0；boot-smoke/compat 仍过 |
| P3-11 | stub patch 崩溃残留 | `qa-e2e.sh` phase 4 启动前 `restore_profile_patch`；测试 `restorePatch` + `process.on('exit')` + trap 仍在 |

### 17.4 结论

独立评审的 2 个 P1 与 3 个 P2 全部修复并补回归测试；P3 逐条处理/记录。**修复后无已知 P0/P1**。独立评审未独立重跑完整 e2e（只核对报告）；本轮修复后由 lead 重跑全量 e2e（57/57）。建议锋哥真机验收时重点看：**接管树打开「排除」面板**（原 P1 崩溃点）与**配置 > 4 GiB 的 ZIP 请求应 413 而非中断**。

---

## 十八、v0.9.0 评审（配置下发 / 选项面板 / 树内排序·mtime·最近下载）与独立复评修复

> 评审对象：`8bce7fa`（功能）、`8d3b80a`/`9b55468`/`f1a541b`/`28fee13`（文档）；独立复评见 `reviews/INDEPENDENT-REVIEW-v090.md`（fresh-context 子代理）。
> 独立复评结论：**0 P0 / 0 P1**，1 个 P2（客户端 `apply` 重入覆盖用户压缩偏好）+ 若干 P3；本节记录修复与最终门禁。

### 18.1 结论

**0 P0 / 0 P1（修复后）。** 门禁：host **153/153**、client **138/138**、boot-smoke **4/4 ALL ACTIVATED**、兼容矩阵 0.3.0-rc.2/rc.3 **ALL VERSIONS ACTIVATED**、e2e **58/58** + marker 3/3 + takeover 39/39。

### 18.2 独立复评问题修复

| 编号 | 级别 | 问题 | 修复 | 验证 |
|---|---|---|---|---|
| **P2-1** | P2 | 客户端 `apply` 重入时用 marker 的 `compression` 默认覆盖用户已切换并写入 localStorage 的偏好 | `apply` 里改为每次重新 `readStoredString(COMPRESSION_STORAGE_KEY)`，仅无合法本地偏好时才应用配置默认 | 新增 v090 测试「a user compression toggle survives an apply re-entry (P2 regression)」（apply → 用户切 deflate → 再 apply 仍 deflate） |
| P3-1 | P3 | 文档版本/结构陈旧（roadmap v0.9.0 验收状态、acceptance v0.6/v0.8 文案、ui-spec 章节号 6/7 重复与 §5.1/5.2、configuration marker 形状与 ZIP32 夹取、SPEC §4.7 顺序） | 全部修正：roadmap 标「v0.9.0 待验收」+ 下一步候选更新；acceptance v0.6 改「下载选项」面板、v0.8 示例改 `maxEntries: 0`；ui-spec 新章节改 8/9/10 并更新 §5.1/5.2；configuration 更新 marker 形状 + 夹取说明；SPEC 把 §4.7 移到 §4.6 之后并修正 §2.5/标题/非目标 | 逐项 grep 核对 |
| P3-2 | P3 | e2e 报告生成文本仍写旧 marker 形状、Case coverage 缺 [39]–[46] | `qa-e2e.sh` 报告文本改用新 marker 形状（含默认设置/仅 filesTree 说明）；Case coverage 补 39–46 行；warn 可见性备注更新为 v0.8.0 镜像 + 断言 | 报告生成逻辑核对 |
| P3-3 | P3 | 测试缺口：config 回退分支、apply 重入、树 `FilesTreeBody` 接线、树 `options-toggle`；v0.9.0 测试放在 v070；v070 P1 回归标题陈旧 | 新增 v090 测试：`clientSettingsFrom` config 回退、apply 重入、树 options-toggle/options panel、`FilesTreeBody` 渲染（options-toggle/sort-select/最近 Menu anchor）、页面 recent 在 header；v0.9.0 设置测试移入 v090；v070 P1 回归测试改名 | client 138/138 |
| P3-4 | P3 | 陈旧注释（`lib/index.js` 顶部/apply JSDoc/COMPRESSION_MODES §2.15、`client` DEFAULT_COMPRESSION §2.15、harness/files-tree-marker 注释、v09 未断言 patch 内容） | 全部修正；v09 [46] 增加恢复后 `cordis.patch.yml` 内容为 `[]` 断言 | 复跑 [46] 通过 |
| P3-6 | P3 | 下载页「最近下载」时钟不在 header（v0.7.0 起，树在 header） | 把 `recentPanel` 移进下载页 `header` children（与树一致，符合 SPEC §4.5「头部时钟图标」）；新增 v090 测试「the download page recent menu sits inside the page header」 | client 138/138 |
| P3-7 | P3 | 旧宿主上 `IconSlidersTwoOutlineRegular` 是否可用未验证 | `optionsToggleIcon()` 做防御回退：`IconSlidersTwoOutlineRegular ?? IconSettingsOutlineRegular ?? IconRefreshOutlineRegular`（最后一个自 v0.2.0 起就用，旧宿主必有） | 代码核对；compat-matrix 仍 ALL ACTIVATED |

### 18.3 结论与建议

独立复评的 P2 与全部 P3 已处理；**无已知 P0/P1**。v0.9.0 待锋哥真机验收，重点：① 下载页/树「下载选项」面板（压缩开关，排除面板不再含压缩）；② 接管树排序（名称/大小/修改时间、升降序）与行内修改时间；③ 树头部时钟「最近下载」菜单；④ `precheckEntries`/`precheckBytes` 调小后确认阈值变化；⑤ `config.compression: store` 默认不压缩；⑥ 下载页时钟现在位于头部（与树一致）。
