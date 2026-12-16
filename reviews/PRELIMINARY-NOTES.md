# 预备笔记（非最终结论）— reviewer

> 实现未完成期间随手记录的观察。**最终以 `reviews/REVIEW.md` 为准**，每条在此复验后再定级。
> 记录时间：实现进行中（`lib/zip.js` 已落盘，`lib/paths.js` / `lib/download-route.js` / 客户端半尚未出现）。

## Z-1 `lib/zip.js:462` EOCD 条目数守卫触发过晚

- **现状**：`entryCount > 0xffff` 的 `RangeError` 在**所有条目数据都已流式写出之后**才检查（`zipChunks` 末尾，`yield* emit(endOfCentralDirectory(...))` 之前）。
- **实测**：`node /tmp/probe-late.mjs`（65536 个目录条目）→ `threw after chunks= 131072 bytes already emitted= 5876020`。即 5.87 MB 响应体已发出后才抛错。
- **后果**：HTTP 状态早已是 200，客户端收到**被截断的 ZIP**；错误只能表现为连接中断，不是 SPEC 2.6 的 `read-failed` 500。
- **可达性**：SPEC 2.5 的 `MAX_ENTRIES = 20000` 在路由层先拦，正常路径下**不可达**。只有路由层漏判（例如只数文件不数目录条目、或符号链接条目计数不一致）才会命中。
- **定级倾向**：P2（防御性守卫位置），但**前提是**路由层预扫描确实按「ZIP 条目数（文件+目录）」计 20000。若路由层只数文件，则升 P1。
- **建议修法**：把计数检查移到 `zipChunks` 循环内（每写一个条目就判一次，超限立即 `throw`），并让路由层在预扫描阶段就按同一口径（文件+目录）判 20000，保证「超限在发送响应体之前 413」。

## Z-2 中央目录在内存中累积（`lib/zip.js:349`）

- `const central = []` 按条目数累积 central record（每条 ~100–300 B）。
- **评估**：20000 条上限下约 2–6 MB，有界且可接受，**不算缺陷**。记录在此以免复评时误报。
- 若将来提高 `MAX_ENTRIES`，需改为两遍写或临时缓冲；当前不阻塞。

## Z-3 流中途失败的语义（非缺陷，需在报告说明）

- 文件读到一半失败（`read-failed` 场景）时，`createZipStream` 的 `pull` 会 reject → `ReadableStream` error → 连接中断。此时响应头已发 200，**无法**改成 500。
- 与官方 `dsh-session-log-export/lib/index.js:461-465` 的处理一致（`controller.error(...)`，fail-loud 不静默截断）。属于 HTTP 流式固有限制，**不是缺陷**；但报告应写明「大目录中途失败 = 客户端看到截断 ZIP」，让 QA 知道如何断言。

## 待复验清单（实现完成后必须逐条确认）

- [ ] 路由层 `MAX_ENTRIES` 的计数口径 = ZIP 条目数（文件 + 目录），与 Z-1 对齐
- [ ] `zipChunks` 的 `normalizeEntryName` 抛 `TypeError` 时，路由层是否已开始发送响应体
- [ ] `createZipStream` 的 `highWaterMark: 1` 是否真能对慢消费者施加背压（官方用 64 KiB + 字节计量；此处按 chunk 数计 1，单 chunk 最大 = 1 MiB 读窗口，可接受但需确认路由层不额外缓存）
