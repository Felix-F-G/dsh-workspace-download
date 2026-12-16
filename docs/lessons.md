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
