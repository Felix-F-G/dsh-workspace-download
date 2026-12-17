# v0.6.0 评审（Lead 主评审）

> 评审对象：`5ade9a6`（宿主 `bcaa48a` + 客户端 `e9a978a` + SPEC/docs）。
> 说明：reviewer 子任务本轮多次中途失败（未产出正式评审）；v0.6.0 e2e 由 lead 亲自补齐（`bf93250`）。以下为 lead 依据实测与源码核对的主评审。

## 结论

- **可合入**（无阻断性缺陷）；门禁：host 147/147、client 110/110、boot-smoke 4/4 ALL ACTIVATED、兼容矩阵 0.3.0-rc.2/rc.3 ALL VERSIONS ACTIVATED、**e2e 56/56 + marker 3/3 + takeover 39/39**（`bf93250`）。
- 已补：① v0.6.0 e2e（`test/e2e/v06.e2e.test.mjs` [39]–[44]：store ZIP、非法 compression、presented deliverable 下载/Range/HEAD/UTF-8 名、坐标 400/404/409、changed 无 summary 404、`maxFileBytes`/`maxTotalBytes` 配置 HMR/独立/非法回退）；② `kind=deliverable` presented 成功路径实测（夹具在 main 会话 seq 0 追加 `deliverables/presented` 事件；**v4 事件 seq 必须从 0 连续**，QA 草稿 seq=1 才会报 `torn JSONL record`）。
- 仍未覆盖：`kind=deliverable` 的 **changed 成功路径**（`workspaceChanges.summary` 由宿主按运行中的 `workspace/changes` 事件与真实文件改动实时计算，夹具没有对应摘要；仅 e2e 404/400/HEAD + 宿主单测覆盖）。

## 已核对并确认的点

1. `kind=deliverable`（§2.16）：`isPresentedData` / `isPresentedFile` 与官方 `dsh-client-ui-deliverables` 一致（`turn` 安全整数≥1、`callId` 非空、`files` 数组、`path` 非空、`description` 可选）；presented 根用 `readEvent().session.cwd ?? scope.root`、changed 根用 `summary.cwd`；解析后走单文件语义（`lstat` 非普通文件 409、预览权限、`maxFileBytes`、Range）；服务缺失 500；未新增 inject（仅 `connection`）。
2. `compression=store`（§2.15）：`lib/zip.js` 文件条目 method 0、保留 data descriptor 与 UTF-8 标志、CRC/大小精确；任何 kind 都校验值（非法 400），仅 ZIP 响应执行；HEAD 同判定。
3. `maxFileBytes` / `maxTotalBytes`（§2.14）：与 `maxEntries` 独立；413 的 `limit` 为生效值；`maxFileBytes` 仍按完整大小判（Range 请求同样 413）；非法值 warn + 默认。
4. `kind=list` 性能：每条目单次 host stat（回退后端 stat）、有界并发 8、顺序不变、单条目失败隔离；`peekListing`（stale-while-revalidate）只在请求成功后写缓存；`keepMounted` 下载页。
5. 客户端：`compression` 偏好（localStorage 失败降级、仅 ZIP 请求带 `compression=store`、HEAD 与 GET 同 URL）；`recent`（上限 10、成功/失败记录、重试走同款 HEAD+anchor、名称以文本节点渲染——无 `dangerouslySetInnerHTML`）；`DeliverableAction` 从 `actionUrl` 解析坐标、`kind=deliverable`；新增两个 `deliverables.*.actions` 槽位**只注册条目、不声明槽位**（`children: {` 计数为 0），boot-smoke/compat 仍过。

## 待补 / 风险

- [x] v0.6.0 e2e（`bf93250`）：`maxFileBytes`/`maxTotalBytes` 配置、`compression=store`、`kind=deliverable` presented 成功路径 + 错误路径；56/56 全绿。
- [ ] `kind=deliverable` changed 成功路径 e2e（需 `workspace/changes` 摘要夹具；当前宿主单测覆盖）。
- [ ] 复评：`reviewer` 对 `kind=deliverable` 与 store ZIP 的独立复核（本轮多次失败，未完成；结论以 lead 主评审为准）。
- 备注：`ui-deliverables` 未加载时 `registerSeat` 因 `slots.inject` 等待而 park，不影响启动（boot-smoke 已覆盖）。
