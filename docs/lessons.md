# 事故复盘（lessons）

按时间倒序。每条写清：**现象 → 根因 → 以后怎么做**。影响 DSH 可用性的问题必须补一条能复现的自动化测试。

---

## 2026-12-16 · 重复声明官方槽位，导致整个 DSH 页面无法进入（用户被锁在外面，找 IT 恢复）

**现象**

装上接管文件树的版本后，浏览器打开 DSH 停在引导页：

```
HARNESS
Failed to load plugins
@deepseek-ai/dsh-client-ui-sidebar-files
web boot: 1 entry did not activate
@deepseek-ai/dsh-client-ui-sidebar-files: failed
```

宿主进程是活的、`/api/*` 也正常，但**浏览器端整页起不来**，用户无法进入 DSH，只能找公司 IT 处理。

**根因**

接管文件树的树体注册里写了：

```js
ctx.slots.register({
  name: 'sidebar.right.pane.tab',
  key: 'dsh-workspace-download/files',
  children: { 'sidebar.right.tab.files.actions': { kind: 'list', scope: 'session' } }, // ← 这行
}, FilesTreeBody)
```

`children` 在槽位框架里是**声明**，而 `@deepseek-ai/dsh-client-ui-sidebar-files` 自己已经声明了
`sidebar.right.tab.files.actions`。槽位运行时的 `registerFactory` 对重复声明直接抛：

```
slot "sidebar.right.tab.files.actions" is already declared (by dsh-workspace-download/files)
```

**客户端启动是全有全无的**：任何一条注册期异常 → 该包激活失败 → 整页停在 `Failed to load plugins`。

注意故障归属：抛错的是**官方包**（它注册在后），日志里报的也是官方包 failed，所以很容易误判成"官方插件坏了"或"变量名冲突"。

**以后怎么做**

1. **槽位只渲染，不声明**：要用官方席位就 `renderSlot('…')`；`children` 只用于声明**自己独占的新槽位**。
2. **跨包组合测试是安装前的硬门禁**：`test/client/compat.test.mjs` 把官方 bundle 与我们的 bundle 装进同一个组合、双向加载顺序各跑一遍，全部激活成功才算过。这条测试在修复前是红的（把旧代码放回即复现 `slot "…" is already declared`）。
3. **替换官方 UI 的能力默认关闭**：接管文件树做成 `config.filesTree: 'takeover'` 显式开关（`docs/configuration.md`），默认 `safe`。理由不是保守，而是**用户无法从坏掉的页面里自救**——页面起不来时连"禁用插件"都点不到。
4. **在真实 profile 上验证前先想清楚回退路径**：卸载要走 `dsh plugin remove`（或 `scripts/install-local.sh rollback`），且回滚点必须放在**不会被 e2e 清理**的位置（本项目曾把回滚点放进 QA 数据根，被 e2e 覆盖掉，差点失去回退能力）。
5. **无浏览器环境不等于可以跳过客户端验证**：本 Pod 没有浏览器，所以"能自动验证的"必须都自动化（组合激活、bundle 服务、注册面断言），剩下的"只能人眼看"的部分要提前告知用户风险，不要默认它没问题。

**代价记录**：用户被锁在 DSH 外约 1.5 小时，需要公司 IT 介入恢复。

---

## 2026-12-18：改名后页面 `Failed to load plugins`（bundle 注册 id ≠ 包名）与第二次「插件消失」

**现象**
1. npm 包改名 `dsh-workspace-download → dsh-workspace-transfer` 后首次刷新：整页 `Failed to load plugins`，`could not load "dsh-workspace-transfer": … already executed without registering "dsh-workspace-transfer"; plugins/??dsh-workspace-transfer/client.js…: loaded without registering "dsh-workspace-transfer" via __ModuleLoader__.load`。
2. 修复后再次刷新：页面正常了，但**下载页/树内入口/最近下载全没了**——右侧栏回到 DSH 默认状态。

**根因**
1. **bundle 的 `__ModuleLoader__.load({ id })` 必须是 npm 包名**：Host 按 profile 依赖名建 client boot graph 条目；client-modules 在 batch 执行后检查 `factories.has(id)`，不匹配就整页失败（boot 全有全无）。改名时只改了 `package.json` 与 `cordis.patch.yml` 的行名，漏了 `client/client.js` 的注册 id。
2. **改名后 profile 的 `node_modules` 里残留旧包名符号链接**（pnpm `remove`/`add` 没删）：旧 bundle 和新 bundle 被塞进同一个 batch，旧 bundle 先注册了旧 id → 新 bundle 报 `already executed without registering`，失败面更大。
3. **第二次「插件消失」**：真实 profile 的 `package.json` 在 05:56:28 被写入（IT 恢复 DSH 时把插件依赖从 `dependencies` 与 `dsh.profile.bundles` 里移除；无 `.plugin-manager` 操作记录），06:43 宿主重启后组合里已没有插件行 → 页面正常但无插件 UI。**同时 `cordis.patch.yml` 里的 `- id: workspace-download / config: { filesTree: takeover }` 覆盖行也没了**（只剩注释）→ 即使装回依赖，`filesTree` 回到默认 `safe`，工作区树是官方原版（无行内下载/排序/最近下载），用户看到的「工作区文件」不是最终功能。恢复方式：从备份（`.backups/20261218-025526/cordis.patch.yml` 或 profile 的 `cordis.patch.yml.bak-*`）取回这 3 行，或手工写回 `- id: workspace-download / config: / filesTree: takeover`。**IT 恢复 DSH 会把 profile 里属于插件的配置一起抹掉 → 装回依赖后必须核对 `cordis.patch.yml` 的覆盖行和 `--dump-config` 的 `filesTree: takeover`。**

**以后怎么做（硬规则）**

1. **改包名时的 checklist（一条不能少）**：`package.json name`、`cordis.patch.yml` 行 `name`、`client/client.js` 的 `__ModuleLoader__.load id`、`scripts/check-publish-ready.mjs` 的期望名、`test/host/package.test.mjs`、profile `node_modules` 里旧名链接。注册 id 已加入**发布自检 + 单元测试**（`test/host/package.test.mjs` 断言 `load id === pkg.name`、`cordis.patch.yml name === pkg.name`；`check-publish-ready.mjs` 同断言，CI 会跑）。
2. **改 profile 的 `node_modules` 后必查**：`ls -la <profile>/node_modules | grep workspace` 只应有**一个**链接（当前包名）；`install-local.sh` 已加「旧名残留链接 → exit 1」「manifest 缺 dependency/bundles → exit 1」两条守卫。
3. **区分「宿主活着」与「插件在」**：用户可见的入口（下载页、树内按钮、最近下载）才是验收标准；`/` 回答 401 只说明宿主进程活着。`--dump-config` 里有没有 `id: workspace-download` 才是插件在组合里的证据。
4. **改名的迁移是一次 profile 状态变更**：先备份（`.backups/<stamp>-npm-rename`），再 `remove` 旧名 + `add link:` 新名；随后**清理旧名链接**并**重载页面验证**。IT 若为此「恢复 DSH」把依赖删了，重新 `install-local.sh install` 即可（先备份，`rollback` 可回）。
5. **门禁盲区要补**：`boot-smoke` 的假 loader 只断言「load 被调用一次」，不校验 id 与包名一致——真实页面因此挂而门禁全绿。已在 `check-publish-ready.mjs` 与 `package.test.mjs` 补上；后续任何与 Host 名字耦合的约定（slot key、row id、package 名）都要有一条断言。
