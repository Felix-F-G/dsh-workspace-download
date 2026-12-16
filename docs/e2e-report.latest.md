# e2e report — dsh-workspace-download

- generated: 2026-12-16T11:16:29Z
- DSH_HOME: `/tmp/dsh-wd-qa/home`
- base URL: `http://127.0.0.1:46050` (isolated instance, real profile untouched)
- node: `v24.21.0`
- command: `./scripts/qa-e2e.sh`
- fixture manifest: `/tmp/dsh-wd-qa/fixtures.json` (sessions main=session-qa-main-0001 limits=session-qa-limits-0001, MAX_ENTRIES fixture=true)
- full log: `/tmp/dsh-wd-qa/e2e.log`; downloaded artifacts: `/tmp/dsh-wd-qa/e2e-artifacts/`
- single-owner lock: `/tmp/dsh-wd-qa-port-46050.e2e.lock` (a concurrent run exits instead of producing a misleading FAIL; the instance keeps no inherited lock fd)
- MAX_ENTRIES case this run: executed (20001-entry fixture present)
- totals: pass=26 fail=0 skipped=0 cases=26

| phase | result | detail |
|---|---|---|
| preflight gates | PASS | host/client units + real-runtime boot smoke all activated |
| fixtures | PASS | sessions + workspaces ready |
| profile | PASS | plugin already composed |
| boot | PASS | instance up on http://127.0.0.1:46050 |
| auth cookie | PASS | HTTP 303 with set-cookie |
| download suite | PASS | all cases green |
| persistence suite | PASS | plugin reloads after restart |

## 回归门禁（preflight，无实例阶段）

| gate | result | output |
|---|---|---|
| host units (node --test test/host) | PASS | ℹ tests 66 ℹ pass 66 ℹ fail 0 ℹ skipped 0 |
| client units (node --test test/client) | PASS | ℹ tests 63 ℹ pass 63 ℹ fail 0 ℹ skipped 0 |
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

## Evidence (captured from this run)

```text
[evidence] session fixture adopted by dsh headless --session-id session-qa-main-0001 (cwd=/tmp/dsh-wd-qa/workspace)
[evidence] session fixture adopted by dsh headless --session-id session-qa-limits-0001 (cwd=/tmp/dsh-wd-qa/workspace-limits)
[evidence] session fixture adopted by dsh headless --session-id session-qa-root-0001 (cwd=<repo>)
[evidence] zip whole workspace: unzip -t ok, entries=8, skipped-symlinks=2, filename*=UTF-8''workspace.zip
[evidence] whole workspace root ZIP: 200, entries=864, bytes=1353275, skipped-symlinks=1, filename*=UTF-8''DSH-Plugin.zip
[evidence] 413 sparse file: body={"error":"too-large","message":"\"/tmp/dsh-wd-qa/workspace-limits/huge-sparse.bin\" exceeds the 536870912 byte download limit","limit":536870912}
[evidence] startup log: did-not-activate=0, failed-to-load-plugins=0, lines=2
[evidence] boot graph entry: {"id":"dsh-workspace-download","url":"plugins/??dsh-workspace-download/client.js&rev=4199481ba2e9","rev":"4199481ba2e9"}
[evidence] combo bundle anonymous GET: HTTP 200 (static asset, same as DSH built-in plugins; /api/* stays cookie-gated)
[evidence] v1.1 takeover: combo plugins/??dsh-workspace-download/client.js&rev=4199481ba2e9 200, 102132 bytes, files-kind marker present
[evidence] post-restart boot log: did-not-activate=0, failed-to-load-plugins=0, lines=2
```

## Fixture and environment notes

- **Session fixtures** (verified, see evidence): the on-disk format is v4, one concatenated-zstd header frame per session at `\$DSH_HOME/sessions/<projectKey>/<encoded-id>/session.v4.jsonl.zstd`. `scripts/qa-fixtures.mjs` writes that header (`{"type":"session","version":4,...,"cwd":...}`) and proves adoption with `dsh headless --session-id <id>` (an unknown id errors instead). The route resolves these cold sessions through `ctx.sessionPersistence.stat()`, exactly the SPEC §2.2 fallback. Three sessions: `main` (fixture tree), `limits` (sparse/entry caps) and `root` (cwd = repository, the real "download the whole workspace" case).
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
