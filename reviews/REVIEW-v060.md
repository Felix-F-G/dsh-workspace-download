# v0.6.0 评审（Lead 主评审）

> 评审对象：`5ade9a6`（宿主 `bcaa48a` + 客户端 `e9a978a` + SPEC/docs）。
> 说明：本轮 reviewer 与 QA 子任务中途多次失败，未产出正式评审报告与 v0.6.0 e2e；以下为 lead 依据实测与源码核对的主评审，**v0.6.0 e2e 与复评仍需补**。

## 结论

- **可合入**（无阻断性缺陷）；门禁：host 147/147、client 110/110、boot-smoke 4/4 ALL ACTIVATED、兼容矩阵 0.3.0-rc.2/rc.3 ALL VERSIONS ACTIVATED、e2e 50/50（v0.5.0 套件，v0.6.0 新增用例未写）。
- 两条**待补**（不阻断本周交付）：① v0.6.0 e2e（字节上限配置 / store / deliverable / 性能记录）；② `kind=deliverable` 成功路径的实测（当前仅 host 单测覆盖，隔离实例缺 presented 事件夹具；QA 的 `appendSessionEvent` 草稿因与 v4 多帧格式不兼容而报 `torn JSONL record`，已回退，未并入）。

## 已核对并确认的点

1. `kind=deliverable`（§2.16）：`isPresentedData` / `isPresentedFile` 与官方 `dsh-client-ui-deliverables` 一致（`turn` 安全整数≥1、`callId` 非空、`files` 数组、`path` 非空、`description` 可选）；presented 根用 `readEvent().session.cwd ?? scope.root`、changed 根用 `summary.cwd`；解析后走单文件语义（`lstat` 非普通文件 409、预览权限、`maxFileBytes`、Range）；服务缺失 500；未新增 inject（仅 `connection`）。
2. `compression=store`（§2.15）：`lib/zip.js` 文件条目 method 0、保留 data descriptor 与 UTF-8 标志、CRC/大小精确；任何 kind 都校验值（非法 400），仅 ZIP 响应执行；HEAD 同判定。
3. `maxFileBytes` / `maxTotalBytes`（§2.14）：与 `maxEntries` 独立；413 的 `limit` 为生效值；`maxFileBytes` 仍按完整大小判（Range 请求同样 413）；非法值 warn + 默认。
4. `kind=list` 性能：每条目单次 host stat（回退后端 stat）、有界并发 8、顺序不变、单条目失败隔离；`peekListing`（stale-while-revalidate）只在请求成功后写缓存；`keepMounted` 下载页。
5. 客户端：`compression` 偏好（localStorage 失败降级、仅 ZIP 请求带 `compression=store`、HEAD 与 GET 同 URL）；`recent`（上限 10、成功/失败记录、重试走同款 HEAD+anchor、名称以文本节点渲染——无 `dangerouslySetInnerHTML`）；`DeliverableAction` 从 `actionUrl` 解析坐标、`kind=deliverable`；新增两个 `deliverables.*.actions` 槽位**只注册条目、不声明槽位**（`children: {` 计数为 0），boot-smoke/compat 仍过。

## 待补 / 风险

- [ ] v0.6.0 e2e：`maxFileBytes`/`maxTotalBytes` 配置（含非法回退）、`compression=store`、`kind=deliverable` 错误路径（presented/changed 成功路径需先修 fixture 或改用可兼容的多帧写入方式）。
- [ ] `kind=deliverable` 成功路径真机验证（presented/changed 200 + Range 206）。
- [ ] 复评：`reviewer` 对 `kind=deliverable` 与 store ZIP 的独立复核（本轮未完成）。
- 备注：`ui-deliverables` 未加载时 `registerSeat` 因 `slots.inject` 等待而 park，不影响启动（boot-smoke 已覆盖）。
