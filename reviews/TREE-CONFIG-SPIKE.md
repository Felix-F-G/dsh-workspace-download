# 调研报告 — `filesTree` 开关为什么没生效（task-9）

> 结论先行：**现状 `config: { filesTree: takeover }` 对客户端完全无效**（客户端 `apply` 拿不到 config，
> boot 图也不带 config），所以 `docs/configuration.md` 描述的 takeover 开关目前是空操作。
> 推荐实现方向：**b' — 宿主半读自己的 config，通过 `webserver/index-inject` 往页面注入一个
> 启动脚本（`window.__DSH_WORKSPACE_DOWNLOAD__ = { filesTree }`），客户端 `apply` 同步读取**。
> 这是官方 `ui-theme` 已经在用的机制（已在本隔离实例上实证），不需要新增依赖、不需要新路由、
> 不引入异步注册窗口。次选 a（`ctx.configForms.get`）可行但代价和风险都更大，见 §5。
> 本文只做调研与方案，**未改任何产品代码**；隔离实例与 profile patch 已恢复原状。

## 1. 现象复核（隔离实例 `/tmp/dsh-wd-qa`，端口 46050）

| 观察 | 结果 |
|---|---|
| 页面 `window["__DSH_BOOT__"]` 的 entries | 71 条，**0 条带 `config`** |
| 我们的 boot entry | `{"id":"dsh-workspace-download","url":"plugins/??dsh-workspace-download/client.js&rev=4199481ba2e9","rev":"4199481ba2e9"}` |
| 全部 entry 的字段集合 | `id, url, rev, immediately?, inject?, external?` —— 构造器 `graphRow()` 只写这些（`dsh-client-modules/lib/index.js:402-410`），**boot 图在设计上从不携带 config** |
| 客户端 runner 的 `apply(ctx, config)` | `dsh-cordis-client-runner/lib/client.js:627` 确实把 config 传给插件；但动态加载走 `loader.create({ name: moduleId })`（同文件 `:564`），**不传 config** → 对 boot 图插件而言 config 恒为 `undefined` |

→ `client/client.js` 里的 `filesTreeMode(config)` 在真实页面永远返回 `safe`。**根因确认。**

## 2. 宿主侧 config 的实际流向（实证）

### 2.1 profile patch 的 config 确实到达宿主 `apply(ctx, config)`

隔离 profile 的 `cordis.patch.yml` 写入 `- id: workspace-download / config: { filesTree: takeover }` 后：

```
$ DSH_HOME=/tmp/dsh-wd-qa/home dsh --profile web --dump-config | grep -A2 'id: workspace-download'
- id: workspace-download
  name: dsh-workspace-download
  config:
    filesTree: takeover
```

Cordis 对没有 `Config` schema 的插件**原样**把 config 传给 `apply`：`resolveConfig(runtime, config)`
在 `!runtime.Config` 时 `return config`（`cordis/lib/index.js:956-958`）。本地用真实 Cordis 验证：

```
plugin without Config schema received config: {"filesTree":"takeover"}
```

（宿主 `lib/index.js` 的 `apply(ctx)` 目前不读 config，所以它拿到也用不上；这是可以一行接上的。）

### 2.2 官方客户端读配置的正路：`ctx.configForms.get(entryId)`

`dsh-settings` 的 `settings.describe` 返回的命名空间，正是按 **Host profile entry id** 索引的：

```
$ curl -s -b <cookie> -H 'content-type: application/json' -X POST \
    http://127.0.0.1:46050/api/settings/describe \
    -d '{"type":"client-request","rpcId":"<uuid>","method":"settings/describe","payload":{"args":{}}}'
# → result.ok=true，value = { writable, hasDocument, namespaces: [...] }
# 共 21 个命名空间：ui-theme / agent-default-model / bash-sandbox / locale / ui-settings / …
# 每个 { ns, schema, value, base, user, revision, applies, autoGenerate, secrets }
```

关键事实（读 `dsh-settings/lib/index.js` 并实测）：

1. `SettingsForms.describe()` 只列出同时满足以下条件的 entry：
   - `entry.fiber?.runtime?.Config` 存在且带 `toJSON`（`schema(entry)`）；
   - entry 处于 ACTIVE（`fiber.state === 2`）；
   - `volatileForm(schema)` 非空 —— 即 schema 里**至少有一个字段标了 `.volatile()`**
     （或整个 schema 标 volatile）。没有 volatile 字段的插件**完全不出现在 describe 里**。
2. `ns = entry.options.id`（**宿主 loader entry id**，不是包名）；
   `value` = 已解析的生效值（默认值 → 组合 base → user 层），`user` = profile patch 的 override，
   `base` = 继承层，`revision` 每次原始配置变化 +1。
3. 客户端 `dsh-client-ui-settings` 的 `ConfigForms` 提供 `ctx.configForms.get(entryId)`：
   - `ConfigFormController` 以 `namespace = entryId` 订阅共享 `SettingsDescribeMirror`；
   - mirror 通过 `remote.settings.describe()` 异步加载（`SettingsDescribeMirror.run`，`ctx.remote.settings.describe()`）；
   - 快照形状：`{ status: 'loading'|'ready'|'unavailable'|'error', value, base, user, revision, writable }`；
   - `get()` 返回 controller 且 `ensure()` 触发加载 —— **首次拿到时通常还是 `loading`，value 要等异步 describe 回来**。
   - 官方 `ui-theme` 就是这么读的：`inject = ["slots","locale","remote","configForms"]`，
     `new ThemeRuntime(ctx, ctx.configForms.get("ui-theme"))`。
4. **我们插件当前不在 describe 里**：宿主半没有 `Config` schema，`schema(entry)` 为 `undefined` → 跳过。
   所以 `ctx.configForms.get('workspace-download')` 现在只会得到 `status: 'unavailable'`。

### 2.3 profile patch → describe → 客户端可读：用 `ui-theme` 实测

在隔离 profile patch 临时写入 `- id: ui-theme / config: { fontSize: 17 }`，重启实例后：

```
# /api/settings/describe 里 ui-theme 一项：
value: {"preference":"system","fontSize":17,"codeFontSize":11,...}
user : {"fontSize":17}
base : {"preference":"system","fontSize":14,...}
revision: 0
```

→ profile patch 的 config 就是 settings 文档的 **user 层**，`value` 是解析后的生效值；
客户端 `ctx.configForms.get('ui-theme')` 的 `value` 即来自这份 describe。

同时，同一份 patch config 也到达宿主 `apply`，并由 `ui-theme` 通过 **`webserver/index-inject`**
注入到页面 HTML（body 内联脚本，`placement: "body"`）：

```
<script>(() => {
  ...
  document.body.style.setProperty("--dsh-content-font-size", "17px")
  ...
})()</script>
```

页面里 `type="module" src="./assets/index-*.js"` 在 `<head>`（defer，解析后执行），而这段注入脚本是
`<body>` 开头的经典内联脚本（解析期立即执行）→ **它先于 shell 模块与所有客户端 bundle 执行**。
`dsh-host-webserver` 的 `collectIndexInjections()` 每次渲染 index 都重新 emit（“Fresh per call”），
所以改 patch → 刷新页面即拿到新值；`renderIndexInjections` 把 body 行插在 `<body>` 后。
注入行是类型化数据（`IndexInjection`，`dsh-host-webserver/lib/types/injections.d.ts`），其中
`{ kind: 'global', name, value }` 正是"给 `globalThis` 赋一个 JSON 值、先于后续 script 行"的行类型：
服务端 `renderRow` 把它渲染成 `<head>` 里的
`<script>globalThis["<name>"] = <JSON></script>`（`<` 转义为 `\u003c`），
经典内联脚本在解析期执行，早于 `<head>` 里 `type="module"`（defer）的 shell 模块；
桌面/worker 形态则由 `UZ` 的 `case "global": globalThis[r.name] = r.value` 执行同一行。
比手写 `<script>` 文本更干净、无需自己转义，也不依赖 `placement: 'body'` 的解析顺序。

### 2.4 其它"看起来能读配置"的路，为什么都不适用

| 路径 | 结论 |
|---|---|
| 客户端 `apply(ctx, config)` / boot 图 | 读不到：boot 图行不含 config（§1），Cordis 给 boot 图插件的 config 是 `undefined` |
| `dsh-cordis-client-runner` 的 `apply(ctx, config)` | 只对**动态加载**的插件有 config 形参，且 `loader.create({ name })` 不传 config（`lib/client.js:564`）；我们是静态 boot 图插件，走不到这条路 |
| `ctx.remote`（settings 之外的 Remote） | `remote.settings.describe` 是官方 settings 域；其它 Remote 命名空间都是各 API 的固定方法，没有"读任意插件配置"的方法 |
| `host.call(method, args)` | 只属于 `dsh-cordis-client-runner`（动态插件 runner）：宿主半 `harness.handle(method, fn)` 注册、客户端 `host.call` 调用；我们是静态 bundle，没有 runner 的 host 半，且它仍是**异步**调用 |
| 客户端 `ctx.configForms.get(entryId)` | 官方正路（方案 a），但需要宿主导出 volatile `Config` schema，见 §2.2 与 §4 |

### 2.5 隔离实例的 entry id

`dsh --dump-config` 显示我们的行是：

```
- id: workspace-download
  name: dsh-workspace-download
```

- **宿主 loader entry id** = `workspace-download`（settings.describe 的 `ns`；profile patch 的 `id` 就是它）；
- **客户端 boot entry id** = `dsh-workspace-download`（包名，boot 图与 `__ModuleLoader__` 的 id）。
两者不同，方案 a 里客户端必须硬编码 `'workspace-download'`，方案 b' 不需要知道 entry id。

## 3. 结论

1. **客户端从 boot 图 / 客户端 `apply(ctx, config)` 永远读不到宿主配置** —— 这不是 bug，是设计
   （boot 图只带模块地址与注入关系；客户端 `config` 参数只对动态加载包有意义，而动态加载也不传）。
2. **官方正路是 `settings` 文档 + `ctx.configForms.get(hostEntryId)`**（方案 a），前置条件是：
   宿主插件导出带 **volatile 字段** 的 `Config` schema（schemastery），使 entry 进入
   `settings.describe`，且 profile patch 的 `config` 成为 user 层。
3. **但方案 a 对我们是"重"的**：需要给宿主半加 `@deepseek-ai/schemastery` 依赖（当前
   `link:` 开发 profile 解析不到：`import('@deepseek-ai/schemastery')` → `ERR_MODULE_NOT_FOUND`；
   正式发布装包才会装依赖）、客户端注入 `configForms` 并处理**异步快照 + 晚注册**。
4. **更轻且同样官方的路是方案 b'**：宿主半读 `apply(ctx, config)` 的原始 config（Cordis 已实测送达），
   用 `webserver/index-inject` 往页面注入 `window.__DSH_WORKSPACE_DOWNLOAD__ = {"filesTree": ...}`
   （与 `ui-theme` 的启动脚本同一机制，已实测在客户端 bundle 之前执行），客户端 `apply` **同步**读取。
   不需要新依赖、不需要新路由、不引入异步注册窗口，正好匹配现有文档「改 patch → 刷新页面生效」的体验。

## 4. 三个方向对比

| | a) `ctx.configForms.get(entryId)` | b) 宿主读 config → 带鉴权只读接口 → 客户端 | c) 客户端 settings 页 / 写入面 |
|---|---|---|---|
| 配置来源 | profile patch（user 层）+ Config 默认值 | 同左（宿主 `apply(ctx, config)` 原始 config） | settings 文档写入（`configForms.set` / `settings/mutate`） |
| 宿主改动 | 导出 volatile `Config` schema；新增 `@deepseek-ai/schemastery` 依赖 | `apply(ctx, config)` 读 `config.filesTree`；`ctx.on('webserver/index-inject', ...)` 注入一行 body 脚本（**或** `connection.fetch.register` 新只读路由） | 同 a 的 Config schema + 新增 settings 行/页 UI + 写入 |
| 客户端改动 | 子 scope 注入 `configForms`（+`remote`）；`get('workspace-download')` + 订阅；**异步**值到达后才注册 files 类型 | `apply` 读 `window.__DSH_WORKSPACE_DOWNLOAD__?.filesTree`，**同步**注册（与现状同序） | 同 a + 新 UI + 动态切换（注册/注销） |
| 注册时序 | 晚于 boot：打开着的 files tab 先渲染官方树，settings 到达后切到我们的树（`tabTypes` 是响应式源，已核实会重渲染；注册顺序保持 seats 先、类型最后） | 与今天完全一致（`apply` 内同步注册），无窗口 | 同 a，且每次切换都要处理注册/注销 |
| 依赖/构建 | 需 `@deepseek-ai/schemastery`（package.json 归 lead；`link:` profile 需额外安装或 profile 依赖） | **零新依赖**（`webserver/index-inject` 是宿主事件，不需要新包） | 同 a |
| 新攻击面 | 无（走已有 settings remote） | 无（只是页面 HTML 里多一行非敏感枚举脚本；不走 HTTP 接口） | 无（走已有 settings 写入） |
| 配置校验 | schemastery 校验 + 非法值拒绝启动该 entry（可能把插件卡死） | 宿主手动校验（只认 `'takeover'`，其余一律 safe），非法值静默回退 safe | schemastery 校验 |
| 用户 UI | Plugins 页自动生成表单（`autoGenerate` 默认 true） | 只能改 profile patch（或后续再加 Config schema 获得表单） | 专门设置页/行 |
| 生效时机 | 改后刷新（若做动态切换可免刷新，但复杂） | 改后刷新页面 | 改后即时（需动态切换） |
| 改动量 | 中（宿主 schema + 客户端异步门禁 + 测试） | **小**（宿主约 15 行 + 客户端约 10 行 + 测试） | 大（a + UI + 写入 + 动态切换） |

**b 的两种载体对比**：lead 描述的「带鉴权的 `/api` 只读接口」也能做（用我们已有的
`ctx.connection.fetch.register` 模式，鉴权由 Connection 负责），但客户端 `apply` 是同步的，
只能异步 fetch 后再注册 → 又回到方案 a 的「晚注册窗口」，还多一条要维护的接口。**boot-inject 更优**：
无路由、无鉴权面、同步、与主题同机制。

## 5. 推荐方案：b'（boot-inject）

### 5.1 宿主半（`lib/index.js`，约 15 行）

```js
export function apply(ctx, config) {
  try {
    // ...现有 route 注册...
    const mode = config?.filesTree === 'takeover' ? 'takeover' : 'safe'
    // 仅在 takeover 时注入；或始终注入 { filesTree: mode }（见 §6 验证标记）
    if (mode === 'takeover') {
      ctx.on('webserver/index-inject', (table) => {
        table.push({
          kind: 'global',
          name: '__DSH_WORKSPACE_DOWNLOAD__',
          value: { filesTree: 'takeover' },
        })
      })
    }
    // 渲染结果（head 内，先于 deferred 的 shell module script）：
    //   <script>globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"takeover"}</script>
  } catch (error) { warn(ctx, ...) }
}
```

- `kind: 'global'` 行由渲染器直接赋值 `globalThis['__DSH_WORKSPACE_DOWNLOAD__'] = { filesTree: 'takeover' }`，
  不拼 script 文本、无 `</script>` 转义问题；值是固定枚举，不含路径/密钥。
- 监听器在 `try/catch` 内注册，`webserver` 不存在时只是永远不 emit，不会抛错。
- `index-inject` 每次渲染 index 都重新收集（`collectIndexInjections()`），改 patch 后刷新页面即生效；
  改 patch 触发 loader 重载宿主插件时监听器随 fiber 重建，不残留旧值。
- 可选：始终注入 `{ filesTree: mode }`（safe 也注入），便于 e2e 断言当前模式；
  建议始终注入（值仍是公开枚举），这样页面 HTML 与客户端状态在两种模式下都可见、可断言。

### 5.2 客户端半（`client/client.js`，约 10 行）

```js
function filesTreeMode(config) {
  const injected = typeof globalThis !== 'undefined'
    ? globalThis.__DSH_WORKSPACE_DOWNLOAD__
    : undefined
  const value = injected !== undefined && injected !== null ? injected.filesTree : undefined
  if (value === 'takeover') return 'takeover'
  // 兼容单测/动态加载路径传入的 config（真实页面里恒为 undefined）
  return config !== undefined && config !== null && config.filesTree === 'takeover' ? 'takeover' : 'safe'
}
```

- 读取点仍在 `apply` 的同步路径里，**不改** `ctx.inject(['sidebarRightTabs','remote','remote.workspaceFiles'])` 子 scope 结构。
- 默认（没有注入脚本 / 不是 takeover）→ `safe`，官方树原样。
- 可暴露只读标记供 e2e 断言：`globalThis.__DSH_WORKSPACE_DOWNLOAD_STATE__ = { filesTree: mode, takeover: registered }`（客户端侧，见 §6）。

### 5.3 测试与验收

1. 单测（`test/client`）：`filesTreeMode` 读注入标记；`apply(ctx, config)` 在 marker 为 takeover 时注册 files 类型/body/title，否则不注册（`bundle.test.mjs` 已有 safe 默认用例，加 marker 变体）。
2. `boot-smoke.mjs`：两种顺序 × 两种模式已覆盖；加断言「takeover 时 in-force files 定义是我们的且 keepMounted」。
3. 隔离实例（e2e）：
   - 不配 config → 页面 HTML 无 takeover 标记（或标记为 safe）→ 客户端 `__DSH_WORKSPACE_DOWNLOAD_STATE__.takeover === false`，boot 图/客户端行为为 safe；
   - 配 `filesTree: takeover` → 重启 → 页面 HTML 含注入脚本 `window.__DSH_WORKSPACE_DOWNLOAD__={"filesTree":"takeover"}`；客户端 `apply` 读到 takeover → 注册 files 类型；用页面内探针（无浏览器可用时用 HTML + boot 图/静态断言，或在 e2e 里对 bundle 行为断言）确认。
   - 说明：本 Pod 无浏览器，e2e 目前是 curl + HTML 断言；若要在真实浏览器里断言，需 QA 在浏览器侧读 `__DSH_WORKSPACE_DOWNLOAD_STATE__`（建议 QA 纳入验收）。

### 5.4 回滚

- 删除 profile patch 的 `config`（或改为 `safe`）→ 刷新页面即回官方树；宿主注入脚本只在 takeover 时输出，safe 时 HTML 与今天一致。
- 宿主 `apply(ctx, config)` 多一个参数，旧配置（无 config）行为不变。

## 6. 如果 lead 更想要方案 a（`configForms`）

可行，要点如下（供对比，不推荐现在做）：

- 宿主 `package.json` 加 `@deepseek-ai/schemastery` 依赖（或由 lead 决定装包方式；`link:` profile 不会替被链接包装依赖，e2e 前需确认可解析），`lib/index.js` 导出：
  `export const Config = z.object({ filesTree: z.union(['safe', 'takeover']).default('safe').volatile() })`；
  宿主 `apply` 不改也能进 describe（volatile 字段经 `entry.fiber.config` 暴露，`value`/`user` 自动投影）。
- 客户端新增**独立**子 scope `ctx.inject(['sidebarRightTabs','remote','remote.workspaceFiles','configForms'], scope => ...)`（不要塞进现有页面子 scope，否则缺 `configForms` 时页面也没了）；`const form = scope.configForms.get('workspace-download')`；`form.subscribe(...)`；`snapshot.value?.filesTree === 'takeover'` 时调用 `registerFilesTree`（保持 seats 先、类型最后）；首次 `snapshot.status` 是 `loading`，到达后再注册（`tabTypes` 响应式，打开着的 files tab 会重渲染；但有一帧官方树 → 我们的树切换）。
- 收益：Plugins 页会自动出现 `filesTree` 表单（`autoGenerate` 默认 true），可免编辑 YAML 切换；改完 settings 即时生效（客户端订阅可处理双向切换，但要处理注销/重注册）。
- 风险：`@deepseek-ai/schemastery` 依赖、异步注册窗口、`ui-settings` 缺失时整块接管能力不可用（安全但功能少）、表单对 union 的渲染需在真实页面确认。

## 7. 决策与实现状态（lead 已批准）

lead 已批准 **b'（boot-inject）**，四项答复与落点：

1. 采用 b'；`lib/index.js` 由 client-dev 本轮特批修改（与客户端同步测）。
2. **始终注入**：`kind: 'global'`、`name: '__DSH_WORKSPACE_DOWNLOAD__'`、`value: { filesTree: 'safe'|'takeover' }`。
3. 客户端暴露只读 `__DSH_WORKSPACE_DOWNLOAD_STATE__ = { filesTree, takeover }`（getter，无 setter）。
4. 验证：HTML 断言（两种模式）+ 客户端单测 + `boot-smoke` 两模式；真实浏览器由 QA 用 `__DSH_WORKSPACE_DOWNLOAD_STATE__` 断言。

实现已落地（`lib/index.js` 的 `filesTreeMode` / `isAcceptedFilesTreeValue` / `BOOT_MARKER_GLOBAL`、`client/client.js` 的 `filesTreeMode` / `publishState`、`docs/configuration.md` 的「配置怎么传到浏览器」），并顺带修复 P2-11（boundary 重试按钮）与 P2-12（隐藏 tab 暂停 watcher）。若未来要「界面里切换」再考虑方案 a/c 叠加（宿主读 config 的方式不变，marker 仍生效；Config schema 只是额外让 entry 进 settings 表单）。

## 8. 复现命令（隔离环境）

```sh
# 1) 观察 boot 图无 config
./scripts/qa-boot.sh start
LAUNCH_URL=$(./scripts/qa-boot.sh url); rm -f /tmp/jar
curl -sS -c /tmp/jar -o /dev/null "$LAUNCH_URL"        # 303 → cookie
curl -sS -b /tmp/jar -L "$LAUNCH_URL" -o /tmp/page.html
# grep __DSH_BOOT__ ... entries 中 workspace-download 只有 id/url/rev

# 2) 观察 settings.describe
curl -sS -b /tmp/jar -H 'content-type: application/json' -X POST \
  http://127.0.0.1:46050/api/settings/describe \
  -d '{"type":"client-request","rpcId":"<uuid>","method":"settings/describe","payload":{"args":{}}}'
# → namespaces 21 个，无 workspace-download；ui-theme 的 value.fontSize=14

# 3) 改 /tmp/dsh-wd-qa/home/profiles/web/cordis.patch.yml 为
#    - id: ui-theme
#      config:
#        fontSize: 17
#    重启后 describe → value.fontSize=17 / user.fontSize=17 / base.fontSize=14；
#    页面 HTML → body 内联脚本 setProperty("--dsh-content-font-size", "17px")

# 4) 观察我们的行
DSH_HOME=/tmp/dsh-wd-qa/home dsh --profile web --dump-config | grep -A3 'id: workspace-download'
```

> 调研期间临时改的 profile patch 已恢复为 `[]`；隔离实例已停止（与调研开始前一致）。
