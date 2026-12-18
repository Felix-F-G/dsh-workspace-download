# e2e report — dsh-workspace-download

- generated: 2026-12-18T03:14:26Z
- DSH_HOME: `/tmp/dsh-wd-qa/home`
- base URL: `http://127.0.0.1:46050` (isolated instance, real profile untouched)
- node: `v24.21.0`
- command: `./scripts/qa-e2e.sh`
- fixture manifest: `/tmp/dsh-wd-qa/fixtures.json` (sessions main=session-qa-main-0001 limits=session-qa-limits-0001, MAX_ENTRIES fixture=true)
- full log: `/tmp/dsh-wd-qa/e2e.log`; downloaded artifacts: `/tmp/dsh-wd-qa/e2e-artifacts/`
- single-owner lock: `/tmp/dsh-wd-qa-port-46050.e2e.lock` (a concurrent run exits instead of producing a misleading FAIL; the instance keeps no inherited lock fd)
- MAX_ENTRIES case this run: executed (20001-entry fixture present)
- totals (safe config: download + v0.4.0 + v0.5.0 + v0.6.0/v0.8.0 + v0.9.0 + persistence suites; v0.7.0 is client-only, covered by client contract tests): pass=58 fail=0 skipped=0 cases=58
- filesTree marker suite ([12][13][14]): pass=3 fail=0
- takeover re-run of the existing suites (download + v0.4.0 + persistence under filesTree=takeover): pass=39 fail=0 cases=39

| phase | result | detail |
|---|---|---|
| preflight gates | PASS | host/client units + real-runtime boot smoke all activated |
| fixtures | PASS | sessions + workspaces ready |
| profile | PASS | plugin already composed |
| boot | PASS | instance up on http://127.0.0.1:46050 |
| auth cookie | PASS | HTTP 303 with set-cookie |
| download suite | PASS | all cases green |
| v0.4.0 suite | PASS | multi-select + exclude + pre-scan headers green |
| v0.5.0 suite | PASS | Range + kind=list + maxEntries config green |
| v0.6.0 suite | PASS | store compression + byte caps + deliverable green |
| v0.9.0 suite | PASS | precheck thresholds + compression config green |
| persistence suite | PASS | plugin reloads after restart |
| filesTree marker | PASS | safe/takeover/safe markers verified; patch restored to [] |
| takeover re-run | PASS | download + v0.4.0 + persistence suites green under filesTree=takeover |

## 回归门禁（preflight，无实例阶段）

| gate | result | output |
|---|---|---|
| host units (node --test test/host) | PASS | ℹ tests 157 ℹ pass 157 ℹ fail 0 ℹ skipped 0 |
| client units (node --test test/client) | PASS | ℹ tests 138 ℹ pass 138 ℹ fail 0 ℹ skipped 0 |
| real-runtime boot smoke (test/client/boot-smoke.mjs) | PASS | ALL ACTIVATED |
- 完整 preflight 输出：`/tmp/dsh-wd-qa/preflight/`（host.out / client.out / boot-smoke.out）。

boot-smoke 真实运行时矩阵（2 加载顺序 × 2 filesTree 模式）：

```text
PASS  order=shipped-first filesTree=safe      kinds[files=@deepseek-ai/dsh-client-ui-sidebar-files, workspaceDownload=dsh-workspace-download]
PASS  order=shipped-first filesTree=takeover  kinds[files=dsh-workspace-download/files, workspaceDownload=dsh-workspace-download]
PASS  order=ours-first    filesTree=safe      kinds[workspaceDownload=dsh-workspace-download, files=@deepseek-ai/dsh-client-ui-sidebar-files]
PASS  order=ours-first    filesTree=takeover  kinds[workspaceDownload=dsh-workspace-download, files=dsh-workspace-download/files]
```
- boot-smoke 要求最后输出 `ALL ACTIVATED`；只测一种加载顺序会漏掉事故（shipped-first 通过、ours-first 挂掉）。
- 启动日志：实例首次启动/重启后 `did not activate` 计数 0 / 0，`Failed to load plugins` 0 / 0 次（e2e [10]、[11b] 断言）。

## v0.4.0 实测（多选 / exclude / 预检头）

- **多选（§2.8）**：重复 `path` 产出一个 ZIP，文件名 `selection.zip`，无 `content-length`；顶层目录优先按名排序、再顶层文件按名排序；`kind=auto` 与 `kind=zip` 等价；`kind=file`+多 path → 400；按规范目标去重（相对/绝对/尾斜杠同一目标只出现一次），目录与其子项的重叠选择不折叠；越界目录 403、缺失 404、符号链接成员 409（`kind: symlink`）、同名碰撞 400，任一失败整单失败不返回部分 ZIP；选中的工作区外文件按预览权限保留，选中目录仍围栏。
- **exclude（§2.9）**：精确段名匹配，整棵子树不进入归档、不计入上限；`x-workspace-download-excluded` 统计所有深度命中条目数（每个命中计 1，不含子树内部）；被排除的符号链接计入 excluded 而非 skipped-symlinks；`subnode_modules` 不匹配 `node_modules`；显式选中的顶层 path（即使名字等于 exclude）保留；非法值（`.`/`..`/含 `/`、`\`、NUL、空）→ 400；未传 exclude 行为不变（excluded=0）。
- **预检头（§2.10）**：HEAD 与 GET 同头（`entries`/`total-bytes`/`skipped-symlinks`/`excluded`），数值与 fixture 模型一致，带默认 exclude 后变小；单文件不带任何 `x-workspace-download-*` 头；413 无统计头；多选统计含顶层条目与顶层文件。
- **HEAD 零读取**：`unreadable/` 目录里有一个 mode 000 的文件——HEAD 仍 200 且统计正确（entries=2、total-bytes=24），同一路径 GET 读不出内容、归档不完整（curl 传输中断）。
- **排除后上限豁免**：同一个 `oversize/` 目录无 exclude 时 413、排除三个 1GiB 文件后 200（空归档、excluded=3）；limits 根（含 20001 条目的 `many/`）排除 oversize/huge/unreadable 后仍 413（limit=20000），再排除 `many` 后 200（空归档、excluded=4）。

## v0.5.0 实测（Range / kind=list / maxEntries）

- **Range（§2.11）**：单文件 `bytes=0-3`、`2-`、`-3`、`0-999`（end 钳制）、`BYTES=0-3`（单位大小写）、`-100`（suffix ≥ total = 整个文件）、`5-5` 全部 206，`content-range: bytes s-e/total`、`content-length`、`accept-ranges: bytes`、字节与源文件一致；普通 200 也带 `accept-ranges: bytes`。
- **416**：`start>=total`、`end<start`、`bytes=-0`、空文件上的任何合法 Range → 416 + `content-range: bytes */total` + `accept-ranges: bytes` + `range-not-satisfiable` JSON；HEAD 同头无 body。
- **忽略 Range**：语法非法（`bytes=abc`、`items=0-3`、`bytes=`、`bytes=--`）与多段（`bytes=0-3,5-6`）→ 200 完整文件；目录 ZIP / 多选 ZIP 带 Range → 200 完整归档（`unzip -t` 通过）。
- **约束不变**：>512MiB 文件带 Range 仍 413（limit=512MiB）；匿名 Range 401；工作区外单文件按预览权限 206；HEAD 带 Range 返回 206/416/200 同头无 body。
- **kind=list（§2.12）**：JSON `{path, entries, truncated}`，`path` 为规范绝对路径；条目按名称 code-point 序（`B.txt` < `Z.txt` < `a.txt` < `中文.txt`）；`size` 仅 `type=file`（符号链接按目标类型：指向文件的报 file+目标大小、指向目录的报 directory、断链报 other 且省略 mtimeMs）；`known.txt` 的 `mtimeMs` 精确等于 fixture 钉住的 1700000000000；`cache-control: no-store` + `nosniff` + `content-length`，无任何 `x-workspace-download-*` 头。
- **list 围栏/错误**：越界目录 403 `outside-workspace`、不存在 404、文件/符号链接 409 `not-directory`、多 path（含重复）400 `invalid-params`；HEAD 同判定无 body 且与 GET 同 `content-type`/`content-length`。
- **list 忽略 exclude / Range**：带 exclude 与不带返回完全相同的 JSON（`node_modules` 等照常列出）；带 Range 仍 200 完整 JSON。
- **maxEntries（§2.13）**：隔离 profile patch 写 `maxEntries: 5` → HMR 实时生效（**不重启**，PID 不变）：`kind=list` 截断为 5 且 `truncated: true`、ZIP 超 5 条目 413 且 `limit: 5`（单目录/多选/HEAD 一致）；`maxEntries: 1` → `limit: 1`；`maxEntries: 11` → 12 个子项的列表截断为 11，但 10 条目的 v5 ZIP 仍 200（列表按直接子项、ZIP 按归档条目，两个口径都受同一配置约束）；被 exclude 的 6 个条目不计数（剩 3 条目 → 200）。
- **与 filesTree 并存**：同一条 config 写 `filesTree: takeover` + `maxEntries: 5` → 页面 boot marker 带 filesTree=takeover 与默认设置（precheckEntries 5000 / precheckBytes 1073741824 / compression deflate）且列表截断 5，两者同一次 HMR 生效；恢复 `[]` 后 marker 回 safe、列表回 12 条。
- **非法 maxEntries**（0、70000、`"abc"`、null、-1、3.5）：均回退默认上限——列表恢复 12 条不截断、10 条目的 v5 ZIP 200、无需重启；恢复 `[]`。
- **日志 warn 的可见性**：v0.8.0 起宿主把配置回退告警镜像到 `console.warn`（`[workspace-download] …`），进入宿主日志；v0.9.0 的 [44]/[46] 断言了告警行出现在 `dsh.log`。

## filesTree 开关实测（boot marker）

- 默认 patch `[]` → 页面 HTML：`globalThis["__DSH_WORKSPACE_DOWNLOAD__"] = {"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"}`（由宿主 `webserver/index-inject` 注入；v0.9.0 起 marker 同时携带预检阈值与默认压缩）。
- takeover（隔离 profile 的 `cordis.patch.yml` 写 `- id: workspace-download / config: { filesTree: takeover }`）→ 页面 HTML 的 marker 中 `filesTree` 为 `takeover`（其余字段同默认）。
- 切换方式：**改 patch 后不需要重启实例**。实测同一进程（PID 不变）下 HMR 重载插件行，刷新页面后 marker 从 safe 变为 takeover；首帧可能仍是旧值，需等 HMR 完成（本套件轮询等待，耗时见下方 evidence）。
- `__DSH_WORKSPACE_DOWNLOAD_STATE__` 是客户端 bundle 执行后设置的**运行时全局**，HTML 里 grep 不到（断言确认 HTML 不含它）；HTML 只能验宿主注入的 boot marker。bundle 文本含 STATE 标记已断言。
- 跑完 patch 恢复为 `[]` 并再次断言页面回到 safe 默认 marker；`qa-e2e.sh` 的 EXIT trap 也会兜底恢复。
- takeover 只影响客户端注册：takeover 下重跑既有 download + v0.4.0 + persistence 套件，宿主路由/围栏/鉴权/重启断言保持全绿（见 totals 的 takeover 行）。

## Case coverage

| # | case | test file |
|---|---|---|
| 1 | anonymous 401, cross-site 403 | `download.e2e.test.mjs` |
| 2 | file download: sha256, content-disposition, Chinese filename | `download.e2e.test.mjs` |
| 3 | ZIP: unzip -t, entry set, UTF-8 names, empty dir, symlink skip | `download.e2e.test.mjs` |
| 3d | whole workspace root ZIP (the real GUI case) must be 200, not 413 | `download.e2e.test.mjs` |
| 4 | workspace fence 403; single file follows preview permission | `download.e2e.test.mjs` |
| 5 | limits 413 (file bytes / entries / total bytes) without a crash | `download.e2e.test.mjs` |
| 6 | invalid parameters 400 | `download.e2e.test.mjs` |
| 7 | unknown session 404, missing target 404 | `download.e2e.test.mjs` |
| 8 | boot graph has the plugin + combo bundle has 3 entry points | `download.e2e.test.mjs` |
| 8b | v1.1 file-tree takeover bundle served + files-kind registration | `download.e2e.test.mjs` |
| 9 | HEAD parity (GET headers, no body) | `download.e2e.test.mjs` |
| 10 | startup log has zero activation failures (initial boot) | `download.e2e.test.mjs` |
| 11 | instance restart: plugin reloads, boot log clean, composed row present | `persistence.e2e.test.mjs` |
| 12 | default config: HTML boot marker safe + defaults + bundle STATE + clean boot log | `files-tree-marker.e2e.test.mjs` |
| 13 | takeover via live patch edit (no restart): marker flips, host route/fence/auth unchanged | `files-tree-marker.e2e.test.mjs` |
| 14 | explicit safe + restored `[]`: page back to safe marker; patch left as `[]` | `files-tree-marker.e2e.test.mjs` |
| 15 | multi-select mixed file+dir+empty: one ZIP, `selection.zip`, unzip -t, entry set/order, stats | `v04.e2e.test.mjs` |
| 16 | kind=auto == kind=zip for multi; kind=file + multi -> 400; empty path -> 400 | `v04.e2e.test.mjs` |
| 17 | dedupe by canonical target (same path / absolute / trailing slash); overlap not folded | `v04.e2e.test.mjs` |
| 18 | multi failures fail whole request: 403 outside / 404 missing / 409 symlink / 400 name collision; HEAD same | `v04.e2e.test.mjs` |
| 19 | selected file outside workspace allowed (preview permission); selected dir outside -> 403 | `v04.e2e.test.mjs` |
| 20 | exclude on one dir: subtree dropped, exact-name matching, excluded symlink counted as excluded, header counts | `v04.e2e.test.mjs` |
| 21 | default excludes on whole workspace shrink entries/bytes; no exclude = unchanged | `v04.e2e.test.mjs` |
| 22 | exclude applies to every selected directory in a multi-selection | `v04.e2e.test.mjs` |
| 23 | explicitly selected top-level path survives its own exclude name | `v04.e2e.test.mjs` |
| 24 | invalid exclude (`.`/`..`/`/`/`\`/NUL/empty) -> 400; valid exclude on single file ignored, no stats headers | `v04.e2e.test.mjs` |
| 25 | pre-scan headers on HEAD+GET (entries/total-bytes/skipped/excluded), shrink under exclude, absent on file/413 | `v04.e2e.test.mjs` |
| 26 | HEAD zero-read: unreadable file still yields HEAD statistics; GET cannot complete an archive | `v04.e2e.test.mjs` |
| 27 | excluded entries exempt from caps: 413 -> 200 once the oversized children/subtree are excluded; multi 413 limits | `v04.e2e.test.mjs` |
| 28 | Range 206 forms: 0-3 / 2- / -3 / clamp / BYTES / suffix / single byte; bytes + headers match | `v05.e2e.test.mjs` |
| 29 | Range 416: start>=total, end<start, -0, empty file; content-range bytes */total + range-not-satisfiable; HEAD mirrors | `v05.e2e.test.mjs` |
| 30 | ignored Range: malformed / multi-range -> 200 full; ZIP + multi-selection ZIP ignore Range | `v05.e2e.test.mjs` |
| 31 | HEAD + Range: 206/416/200 same headers, no body | `v05.e2e.test.mjs` |
| 32 | Range + constraints: huge file 413, anonymous 401, outside preview file 206 | `v05.e2e.test.mjs` |
| 33 | kind=list: JSON shape, code-point order, symlink target types, size only files, pinned mtimeMs, no x-workspace headers | `v05.e2e.test.mjs` |
| 34 | kind=list fence/errors: 403/404/409/400 on GET+HEAD; HEAD JSON headers no body | `v05.e2e.test.mjs` |
| 35 | kind=list ignores exclude and Range | `v05.e2e.test.mjs` |
| 36 | maxEntries config (live HMR, no restart): list truncation, ZIP 413 limit, excluded not counted, 1/11 boundaries | `v05.e2e.test.mjs` |
| 37 | maxEntries + filesTree:takeover coexist in one config row; [] restores both | `v05.e2e.test.mjs` |
| 38 | invalid maxEntries (0/70000/abc/null/-1/3.5) fall back to the default cap; [] restored | `v05.e2e.test.mjs` |
| 39 | compression=store: method-0 entries, unzip -t/-lv Stored, default still Defl, multi store, HEAD parity, kind=file unchanged | `v06.e2e.test.mjs` |
| 40 | invalid compression -> 400 for zip/list/file/deliverable | `v06.e2e.test.mjs` |
| 41 | kind=deliverable presented: 200/bytes/filename*/Range 206/HEAD parity/path ignored | `v06.e2e.test.mjs` |
| 42 | kind=deliverable coordinates: 409 directory, 404 missing/index/seq, 400 bad coordinates | `v06.e2e.test.mjs` |
| 43 | kind=deliverable changed without a summary: 404 + HEAD 404 + bad seq 400 | `v06.e2e.test.mjs` |
| 44 | maxFileBytes/maxTotalBytes live HMR (100/500, independent, Range still 413, invalid fallback, log warnings) | `v06.e2e.test.mjs` |
| 45 | kind=deliverable changed via QA workspaceChanges stub (distinct cwd): 200/UTF-8/409/404/Range/HEAD, [] restored | `v06.e2e.test.mjs` |
| 46 | precheckEntries/precheckBytes/compression reach the boot marker (HMR), invalid fallback + log warnings, [] restored | `v09.e2e.test.mjs` |

## Evidence (captured from this run)

```text
[evidence] session fixture adopted by dsh headless --session-id session-qa-main-0001 (cwd=/tmp/dsh-wd-qa/workspace)
[evidence] session fixture adopted by dsh headless --session-id session-qa-limits-0001 (cwd=/tmp/dsh-wd-qa/workspace-limits)
[evidence] session fixture adopted by dsh headless --session-id session-qa-root-0001 (cwd=<repo>)
[evidence] zip whole workspace: unzip -t ok, entries=52, skipped-symlinks=6, filename*=UTF-8''workspace.zip
[evidence] whole workspace root ZIP: 200, entries=1588, bytes=4669239, skipped-symlinks=3, filename*=UTF-8''DSH-Plugin.zip
[evidence] 413 sparse file: body={"error":"too-large","message":"\"/tmp/dsh-wd-qa/workspace-limits/huge-sparse.bin\" exceeds the 536870912 byte download limit","limit":536870912}
[evidence] startup log: did-not-activate=0, failed-to-load-plugins=0, lines=2
[evidence] boot graph entry: {"id":"dsh-workspace-transfer","url":"plugins/??dsh-workspace-transfer/client.js&rev=3f884652ab26","rev":"3f884652ab26"}
[evidence] combo bundle anonymous GET: HTTP 200 (static asset, same as DSH built-in plugins; /api/* stays cookie-gated)
[evidence] v1.1 takeover: combo plugins/??dsh-workspace-transfer/client.js&rev=3f884652ab26 200, 217802 bytes, files-kind marker present
[evidence] multi-selection: 7 entries, 15 bytes, unzip -t ok, selection.zip
[evidence] exclude: tree plain 21 entries/104B -> exclude=node_modules 15/66B (excluded=3) -> defaults 9/34B (excluded=6, skipped=2)
[evidence] exclude on workspace root: default excludes -> entries=38, bytes=127, excluded=7; plain -> entries=52, excluded=0
[evidence] HEAD zero-read: unreadable/ HEAD 200 entries=2 bytes=24; GET curl exit=18 (read refused), archive invalid as expected
[evidence] exclude cap exemption: oversize 413 -> excluded-all 200 (empty, excluded=3); limits root with the 20001-entry many subtree excluded -> 200 (empty, excluded=4; [5b] pins many alone = 413 limit=20000)
[evidence] Range 206: 7 forms on hello.txt (12B) -> content-range/content-length/bytes match; 200 advertises accept-ranges: bytes
[evidence] Range 416: 4 refusals + empty-file forms (content-range bytes */total, range-not-satisfiable); HEAD mirrors
[evidence] Range ignored: 6 malformed/multi-range headers + ZIP + multi-selection ZIP all answer 200 with full bodies
[evidence] HEAD + Range: 206/416/200 headers match GET, zero body
[evidence] Range constraints: huge file + Range -> 413 (limit 512MiB); anon -> 401; outside preview file -> 206
[evidence] kind=list: v5 -> 12 entries in code-point order, known.txt mtimeMs=1700000000000, symlink types + sizes match, tree -> 10 entries
[evidence] kind=list errors: 403/404/409/400 on GET and HEAD; HEAD repeats the JSON headers with no body
[evidence] kind=list ignores exclude and Range: identical full JSON for both, node_modules still listed
[evidence] maxEntries=5 via live HMR (pid unchanged): list truncated to 5, tree ZIP 413 limit=5, v5 ZIP 413 limit=5, multi 413 limit=5, 6 excluded -> 3 entries 200; maxEntries=1 -> limit=1; maxEntries=11 -> list truncated/10-entry ZIP 200; restored []
[evidence] filesTree=takeover + maxEntries=5 coexist: boot marker carries filesTree=takeover and list capped at 5 from one config row; [] restores both
[evidence] invalid maxEntries (0, 70000, abc, null, -1, 3.5): each falls back to the default cap (12-entry list not truncated, 10-entry v5 ZIP 200); no restart; [] restored
[evidence] compression=store: v5 ZIP 1098B stored, unzip -lv all Stored; deflate default has Defl; multi-selection stored; HEAD same headers; kind=file unchanged
[evidence] compression=gzip on kind=zip: 400 invalid-params
[evidence] compression=gzip on kind=list: 400 invalid-params
[evidence] compression=gzip on kind=file: 400 invalid-params
[evidence] compression=gzip on kind=deliverable: 400 invalid-params
[evidence] kind=deliverable presented: report.txt 12B, UTF-8 name, Range 206, HEAD parity, path ignored
[evidence] deliverable bad coordinates (missing source): 400 invalid-params
[evidence] deliverable bad coordinates (bad source): 400 invalid-params
[evidence] deliverable bad coordinates (missing seq): 400 invalid-params
[evidence] deliverable bad coordinates (missing index): 400 invalid-params
[evidence] deliverable bad coordinates (non-numeric seq): 400 invalid-params
[evidence] deliverable bad coordinates (negative index): 400 invalid-params
[evidence] deliverable bad coordinates (fractional index): 400 invalid-params
[evidence] kind=deliverable changed: no summary -> 404 not-found; bad seq -> 400; HEAD 404
[evidence] maxFileBytes/maxTotalBytes: limits 100/500 via HMR (pid unchanged); independent; Range still 413; invalid values fall back to 512MiB/2GiB; [] restored
[evidence] kind=deliverable changed (QA workspaceChanges stub, cwd=workspace/deliverables != session cwd): 200 report/UTF-8, dir 409, missing 404, Range 206, HEAD parity; [] restored
[evidence] precheckEntries/precheckBytes/compression: marker carries configured 100/2048/store; invalid values fall back to 5000/1073741824/deflate with log warnings; [] restored
[evidence] post-restart boot log: did-not-activate=0, failed-to-load-plugins=0, lines=2
[evidence] filesTree=safe: HTML marker {"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"} (waited 423ms), bundle 217802 bytes with STATE marker, boot log clean
[evidence] filesTree=takeover: HTML marker {"filesTree":"takeover","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"} after 14182ms live HMR edit (pid 107805 unchanged, no restart), bundle still served with STATE marker, host route/fence/auth unchanged
[evidence] patch restored: explicit safe -> {"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"} (2368ms), default [] -> {"filesTree":"safe","precheckEntries":5000,"precheckBytes":1073741824,"compression":"deflate"} (84ms), boot log clean
[evidence] zip whole workspace: unzip -t ok, entries=52, skipped-symlinks=6, filename*=UTF-8''workspace.zip
[evidence] whole workspace root ZIP: 200, entries=1588, bytes=4669239, skipped-symlinks=3, filename*=UTF-8''DSH-Plugin.zip
[evidence] 413 sparse file: body={"error":"too-large","message":"\"/tmp/dsh-wd-qa/workspace-limits/huge-sparse.bin\" exceeds the 536870912 byte download limit","limit":536870912}
[evidence] startup log: did-not-activate=0, failed-to-load-plugins=0, lines=2
[evidence] boot graph entry: {"id":"dsh-workspace-transfer","url":"plugins/??dsh-workspace-transfer/client.js&rev=3f884652ab26","rev":"3f884652ab26"}
[evidence] combo bundle anonymous GET: HTTP 200 (static asset, same as DSH built-in plugins; /api/* stays cookie-gated)
[evidence] v1.1 takeover: combo plugins/??dsh-workspace-transfer/client.js&rev=3f884652ab26 200, 217802 bytes, files-kind marker present
[evidence] multi-selection: 7 entries, 15 bytes, unzip -t ok, selection.zip
[evidence] exclude: tree plain 21 entries/104B -> exclude=node_modules 15/66B (excluded=3) -> defaults 9/34B (excluded=6, skipped=2)
[evidence] exclude on workspace root: default excludes -> entries=38, bytes=127, excluded=7; plain -> entries=52, excluded=0
[evidence] HEAD zero-read: unreadable/ HEAD 200 entries=2 bytes=24; GET curl exit=18 (read refused), archive invalid as expected
[evidence] exclude cap exemption: oversize 413 -> excluded-all 200 (empty, excluded=3); limits root with the 20001-entry many subtree excluded -> 200 (empty, excluded=4; [5b] pins many alone = 413 limit=20000)
[evidence] post-restart boot log: did-not-activate=0, failed-to-load-plugins=0, lines=2
```

## Fixture and environment notes

- **Session fixtures** (verified, see evidence): the on-disk format is v4, one concatenated-zstd header frame per session at `\$DSH_HOME/sessions/<projectKey>/<encoded-id>/session.v4.jsonl.zstd`. `scripts/qa-fixtures.mjs` writes that header (`{"type":"session","version":4,...,"cwd":...}`) and proves adoption with `dsh headless --session-id <id>` (an unknown id errors instead). The route resolves these cold sessions through `ctx.sessionPersistence.stat()`, exactly the SPEC §2.2 fallback. Three sessions: `main` (fixture tree), `limits` (sparse/entry caps) and `root` (cwd = repository, the real "download the whole workspace" case).
- **v0.5.0 fixtures**: `workspace/v5` holds code-point ordering names (`B.txt`, `Z.txt`, `a.txt`, `alpha.txt`, `中文.txt`), `empty.txt` (Range on 0 bytes is 416), a symlink to a file, a symlink to a directory, a broken symlink (listing type `other`), `known.txt` with mtime pinned to 1700000000000, and `dir-a/`+`dir-b/` for list-vs-ZIP cap counts.
- **v0.4.0 fixtures**: `workspace/tree` carries `node_modules` (two depths), `.git` (two depths), `__pycache__`, `subnode_modules/keep.txt` and a symlink named `node_modules`; `workspace/v4` is the multi-select tree (files, nested dirs, empty dir, duplicate basenames, a file named `nested`); `workspace-limits/unreadable/secret.bin` is mode 000 for the HEAD zero-read proof.
- **MAX_ENTRIES (20001 files)**: opt-in via `QA_E2E_MANY=1 ./scripts/qa-e2e.sh`; this filesystem needs minutes to create 20001 files (sandboxed overlay), so the default run skips only that one case and still covers the 413 file-bytes and total-bytes paths.
- **Combo bundle is not cookie-gated**: `/plugins/??<id>/client.js` answers 200 anonymously, identical to DSH built-in plugins; `/api/*` stays cookie-gated (401 anonymous, 403 cross-site).
- Real profile (`~/.dsh`) and the real GUI (`127.0.0.1:46043`) are never touched; every phase uses `DSH_HOME=/tmp/dsh-wd-qa/home` (outside the repo) and port 46050.
- **QA root outside the repository**: `/tmp/dsh-wd-qa`. Fixtures include 20001 files and multi-GiB sparse files; keeping them under the repo used to push a real "download the whole workspace" request into 413. The isolated profile is bootstrapped with `dsh plugin add link:<repo>` (store `/tmp/dsh-wd-qa/pnpm-store`).
- **Boot readiness is probed, not inferred**: `qa-boot.sh start` waits until `GET <launch url>` really answers 303 (60s budget, 0.25s interval); the log line only supplies the token URL. `exchangeLaunchToken` additionally retries connection-level failures (curl 7/35/56), so a listener that is still binding cannot surface as a spurious red.
- **No browser in this environment**: the UI itself is covered by the client contract tests (`test/client/`) plus this suite proving the bundle is served, the boot graph registers it, and every API the UI calls answers per SPEC; interactive click-through remains a manual check on a real GUI.

## Failures

none

## Reproduce

```bash
./scripts/qa-e2e.sh                      # full suite
./scripts/qa-boot.sh start                # manual instance
curl -i "$(./scripts/qa-boot.sh url)"      # 303 + set-cookie
```
