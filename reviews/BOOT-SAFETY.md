# 浏览器可启动性检查清单（baseline for every client change）

> 事故背景：`2026-12-16` 我们重复声明了官方已声明的槽位，导致 `@deepseek-ai/dsh-client-ui-sidebar-files`
> 激活失败，**用户整页进不去 DSH，需公司 IT 恢复**（详见 `docs/lessons.md`）。
> 本清单是那次事故的**机制化补强**：把「一条注册期异常 = 用户被锁在外面」的所有触发条件列全，
> 并逐条说明我们代码里现在如何避免。
>
> 判定基线：`37ca168`（containing `650a7b9` + `eb0bf73`）。证据全部来自**真实运行时源码**，不是推断。

## 0. 为什么这个清单比普通 code review 更重要

客户端插件在浏览器里激活，失败的影响面与宿主不同：

| | 抛错位置 | 影响 | 用户能否自救 |
|---|---|---|---|
| 宿主半 | `apply` 抛错 | 插件 fiber 失败，**DSH 进程仍在**，其他功能正常 | 能（页面还能开） |
| **客户端半** | `apply` / 注册期抛错 | **整页 `Failed to load plugins`，白屏** | **不能**（连插件管理页都进不去） |

`docs/lessons.md` 记录的实际观测：

```
HARNESS
Failed to load plugins
@deepseek-ai/dsh-client-ui-sidebar-files: failed
web boot: 1 entry did not activate
```

**故障归属会误导**：抛错的是**官方包**（它在 notifyDeclaration 的调用栈里执行），日志报的也是官方包失败——很容易误判成"官方插件坏了"。

---

## 1. 真实槽位运行时的全部抛错点（已验证）

来源：`dsh-web-frontend/dist/assets/index-BXV-oxvX.js` 中的槽位运行时类（`var SI=class{…}`，已原样抽取到探针）。

### 1.1 `registerFactory(options)` —— 工厂注册期

| # | 抛错条件 | 抛错消息 | 触发者 |
|---|---|---|---|
| F1 | 同名工厂重复定义 | `slot factory "X" already has a definition` | 我们 |
| F2 | `children` 里声明的槽位**已被别人声明** | `slot "X" is already declared (by Y)` | **我们（事故）** |
| F3 | `store` 句柄挂在两个不同 scope | `store handle … already mounted under scope …` | 我们 |

### 1.2 `register(options, component)` —— 条目注册期

| # | 抛错条件 | 抛错消息 |
|---|---|---|
| R1 | 槽位**没人声明** | `slot "X" is not declared (a parent entry's children table must declare it)` |
| R2 | `single` 槽同优先级已有条目 | `single slot "X" already has a registration …` |
| R3 | `keyed` 槽缺 `key`，或**同 key 同优先级**已有条目 | `keyed slot "X" requires options.key` / `already has an entry for key "K" …` |
| R4 | `list` 槽缺 `id`，或**同 id 同优先级**已有条目 | `list slot "X" requires options.id` / `already has an entry with id "I" …` |
| R5 | `chain` 槽缺 `select` | `chain slot "X" requires options.select` |
| R6 | `children` 里声明的槽位**已被声明**（与 F2 同规则，条目路径） | `slot "X" is already declared (by Y)` |
| R7 | `store` 跨 scope 重复挂载 | 同 F3 |

### 1.3 声明监听器的特殊危险性（本次事故的放大器）

`notifyDeclaration` **同步**调用该槽位的所有 `declarationListeners`，**没有 try/catch**：

```js
notifyDeclaration(e){for(const t of[...e.declarationListeners])t()}
```

而 `slots.inject(seat, callback)` 的实现就是「订阅该 seat 的声明 → 回调里执行 `register`」。
所以**我们的回调是在声明方（官方包）的调用栈里跑**的：

```
官方包 apply()
  └─ ctx.slots.register({ children: { 'sidebar.right.tab.files.actions': … } })   ← 官方声明 seat
       └─ notifyDeclaration()
            └─ 我们的 inject 回调
                 └─ ctx.slots.register({ name: '…pane.tab', children: { 'sidebar.right.tab.files.actions': … } })
                      └─ throw: slot "…" is already declared                            ← 炸在官方包的栈里
```

**实测**（真实运行时 + 我们的注册序列）：

```
shipped-first / takeover : ✓ shipped ✓ ours        -> 我们的重复声明被官方先声明拦住，我们静默降级
ours-first    / takeover : ✓ ours    ✗ shipped     -> 官方包失败 = 整页挂掉
```

→ 同一个 bug **与加载顺序相关**：一方静默降级、另一方整页白屏。这就是必须**双向顺序**都测的原因。

---

## 2. 我们的每个注册面 × 风险 × 现状

| # | 注册面 | 位置 | 风险 | 现状 | 结论 |
|---|---|---|---|---|---|
| A1 | `sidebar.right.pane.tab`（key `dsh-workspace-download`） | `registerDownloadPage` | R3（同 key 同优先级重复） | key 全局唯一（见 §3） | ✅ |
| A2 | `sidebar.right.pane.tab.title`（key 同上） | 同上 | R3 | 同上 | ✅ |
| A3 | `workspaceDownload` tab 类型（id `dsh-workspace-download`） | `tabDefinition` | 重复 id；kind 与他人冲突 | id/kind 均唯一（§3） | ✅ |
| A4 | `locale.register('workspace-download')` | `apply` | 命名空间被他人占用 → 重复注册抛错 | 唯一（§3），且外层 try/catch | ✅ |
| A5 | `sidebar.right.pane.tab`（key `dsh-workspace-download/files`） | `registerFilesTree` | R3 | key 唯一 | ✅ |
| A6 | `files` tab 类型（id `dsh-workspace-download/files`） | `filesDefinition` | **kind 与官方 `files` 撞** → 但这是**合法的 takeover**（extension 可接管 builtin，`coexists()` 允许） | **仅 `takeover` 模式**，默认关闭 | ⚠️ 受控 |
| A7 | `children` 声明 | — | **F2/R6 事故根源** | **已删除**，改为 `renderSlot` 且 try/catch | ✅ 已修 |
| A8 | `sidebar.right.tab.document.actions` 条目 | `registerDocumentAction` | R4（list id 重复，同优先级） | id `dsh-workspace-download` 唯一 | ✅ |
| A9 | 宿主 `ctx.connection.fetch.register` | `lib/index.js` | 路由 path 已被占用 → 抛错 → 宿主插件 fiber 失败 | **无 try/catch**（见 P1-H1） | ⚠️ 待补 |

---

## 3. 全局唯一性核验（对全部官方 client 包扫描）

| 标识 | 我们的取值 | 官方包里是否有同值 |
|---|---|---|
| tab id | `dsh-workspace-download`、`dsh-workspace-download/files` | 无 ✅ |
| tab kind | `workspaceDownload` | 无（官方 kinds: `plan`, `session-inspector-log`, `subagentchat`, `terminal`, `files`）✅ |
| tab kind | `files` | **有**：`dsh-client-ui-sidebar-files` —— **合法接管**，`coexists(extension, builtin)` 允许；仅 takeover 模式 ❌ 非缺陷 |
| locale 命名空间 | `workspace-download` | 无 ✅ |
| 槽位 key | 上述两个 tab id | 无 ✅ |
| `children` 声明 | **无** | — ✅ |

---

## 4. 现在的防护措施（逐条对应上面的风险）

| 措施 | 防的是 | 位置 |
|---|---|---|
| **不声明别人已声明的槽位**，只 `renderSlot` | F2 / R6（本次事故） | `renderFilesActions()`，且内部 try/catch |
| **`hold()` 包住每次 `ctx.effect` 注册** | 任何注册抛错不逃逸出 `apply` | `hold()` |
| **`whenAvailable()` 包住子作用域注册** | 同上 | `whenAvailable()` |
| **`apply` 整体 try/catch** | 兜底：任何未预期异常只 warn | `apply()` |
| **接管默认关闭**（`config.filesTree: 'takeover'`） | A6：即使接管路径有未发现的抛错，默认组合不受影响 | `filesTreeMode()` |
| **seats 先注册、类型最后注册** | body 注册失败时 kind 不被占住，官方树仍在 | `registerFilesTree()` |
| **双向顺序组合测试** | 顺序相关故障（§1.3） | `test/client/compat.test.mjs` |

---

## 5. 每次改客户端前必须跑的检查（可执行）

```bash
# 1) 契约 + 跨包组合测试（双向加载顺序）
node --test 'test/client/**/*.test.mjs'

# 2) 组合冒烟：真实 slot 运行时 + 真实官方 bundle + 我们的 bundle，两种顺序 × 两种模式
node /tmp/comp/run.mjs shipped-first safe
node /tmp/comp/run.mjs shipped-first takeover
node /tmp/comp/run.mjs ours-first    safe
node /tmp/comp/run.mjs ours-first    takeover
#    （该探针的正式版见 reviews/BOOT-SAFETY.md §6；判据：RESULT: ALL ACTIVATED）

# 3) 声明面扫描：确认没有新增 children 声明 / id / kind / namespace 碰撞
grep -n "children: {" client/client.js          # 期望：无输出
grep -n "slots.register\|tabs.register\|locale.register" client/client.js

# 4) 隔离实例的真实激活（唯一能证明"页面能起来"的证据）
./scripts/qa-e2e.sh
```

**门禁判据**（缺一不可）：
1. `test/client/**` 全绿；
2. 组合冒烟两种顺序 × 两种模式全部 `ALL ACTIVATED`；
3. `client/client.js` 内 `children: {` 零命中；
4. `qa-e2e.sh` 全绿且 boot 日志不含 `did not activate`。

---

## 6. 仍然存在的缺口（如实记录）

| 缺口 | 影响 | 建议 |
|---|---|---|
| **无真实浏览器** | 无法证明「激活成功后页面真的渲染出来」；组合冒烟只到 `apply` 返回 | 装 `playwright`/`puppeteer` 后加一条「打开页面→断言导航栏存在」的冒烟；目前用「隔离实例 boot 日志无失败 + combo bundle 200」近似 |
| **真实 profile 才能复现的装配顺序** | 我们模拟了两种顺序，但 profile 里真实顺序由 bundle patch 决定 | `install-local.sh` 安装后加一步「boot 后立即抓 `did not activate`」并自动回滚 |
| **宿主侧 `apply` 无兜底**（P1-H1） | 路由重复注册 / `ctx.effect` 抛错会让宿主插件 fiber 失败 | 见 §7 |
| **`slots.inject` 回调未兜底**（P1-B1） | 回调在**声明方栈**里执行，抛错会再挂官方包 | 见 §7 |

---

## 7. 两条待修风险（P1）

### P1-B1 `slots.inject` 回调未包 try/catch —— 同类事故的残余通道

`registerSeat()` 里 `slots.inject(name, () => slots.register(options, component))` 的回调体没有 try/catch。
§1.3 已证明该回调运行在**声明方（官方包）的调用栈**里：它抛错 → 官方包激活失败 → 整页挂掉。

今天我们的 key/id 都唯一所以不抛，但这依赖「永远不撞」；任何一次撞（第三方插件占用同名 key、官方改席位 kind、误加 children）都会复现事故。

```js
// 建议
slots.inject(options.name, () => {
  try { return slots.register(options, component) }
  catch (error) { warn(`${label}: ${messageOf(error)}`); return undefined }
})
```

### P1-H1 宿主 `apply` 无 try/catch

`lib/index.js` 的 `apply()` 外层没有兜底。实测：`register` 同步抛错（路由 path 被占用）→ **`apply` 抛出** → 宿主插件 fiber 失败。
影响面小于客户端（DSH 进程仍在、其他功能正常），但违反 AGENTS.md 硬约束 1「启动全有全无」。
建议整体包 try/catch，失败只 warn。

---

## 8. 回归门禁工具（可执行、已验证能抓住事故）

`reviews/tools/boot-smoke.mjs` —— **真实槽位运行时**（从 shell bundle 按锚点自动抽取，不依赖行号）
+ **真实官方 `ui-sidebar-files` bundle** + **我们的 bundle**，装进同一组合，2 种加载顺序 × 2 种 `filesTree` 模式。

```bash
node reviews/tools/boot-smoke.mjs                     # 当前代码：4/4 PASS，exit 0
node reviews/tools/boot-smoke.mjs --bundle <旧 bundle>  # 事故版本：exit 1，精确复现官方包失败
```

实测对照：

| 被测 bundle | 结果 |
|---|---|
| 当前（`37ca168`） | `RESULT: ALL ACTIVATED`，exit 0 |
| 事故版本（`51032aa`） | `FAIL order=ours-first`（两种模式）→ `slot "sidebar.right.tab.files.actions" is already declared` → **官方包失败**，exit 1 |

**建议由 client-dev 收养进 `test/client/`**（我的写作用域只有 `reviews/`，所以放在 `reviews/tools/` 供采纳），
并作为安装前硬门禁：**它比 `compat.test.mjs` 更强**，因为用的是真实运行时类，且覆盖 keyed/list 判重与
「监听器在声明方栈内执行」这两个 stub 测不出来的语义。

