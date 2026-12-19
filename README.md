# dsh-workspace-download

[![ci](https://github.com/Felix-F-G/dsh-workspace-download/actions/workflows/ci.yml/badge.svg)](https://github.com/Felix-F-G/dsh-workspace-download/actions/workflows/ci.yml)

English | [中文](README.zh.md)

Download workspace files and folders from the DeepSeek Harness Web sidebar. Single files stream straight to the browser; directories are packed into a streamed ZIP on the host. No build step, no runtime dependencies.

## What it adds

| Where | What |
|---|---|
| Document preview toolbar | **下载** — downloads the file currently open in the preview |
| Right sidebar → **下载** page | Breadcrumb + directory list with a per-row download: files download as-is, folders as ZIP — this is how you download any folder. Includes a filter box, multi-select with a batch download, and exclusion rules |
| Anywhere (tree or page) | Tick several files/folders → **下载选中** packs them into one ZIP (`selection.zip`); one checked file downloads as itself |
| Workspace file tree (opt-in) | With `filesTree: takeover`, the tree itself gains a per-row download and a header button that downloads the selected folder |

The **下载** page opens from the sidebar guide (the `+` control on the right sidebar's tab strip).

### v0.4.0 conveniences

- **Multi-select batch download**: check files and/or folders (tree rows and download-page rows) and download them as one ZIP. Duplicate top-level names are refused with a readable message; overlaps and duplicate spellings follow the host's de-duplication.
- **Filter**: type in the filter box to narrow the current directory (case-insensitive, client-side, no request).
- **Exclusion rules**: `node_modules`, `.git`, `__pycache__` are excluded by default when packing (toggle them or add your own segment names; stored in `localStorage`).
- **Large-archive confirmation**: when a folder would produce more than 5000 entries or more than 1 GiB, the download asks for confirmation first (based on the HEAD pre-scan statistics headers).
- **Resumable downloads**: single-file downloads advertise `accept-ranges: bytes` and honour `Range` requests, so an interrupted download can resume (the browser does this itself).
- **Size, modified time and sorting**: the download page shows each file's size and modification time and can sort by name / size / modified (ascending or descending, folders first).
- **`maxEntries` config**: `config.maxEntries` (integer 1..65535, default 20000) caps ZIP pre-scans and directory listings; `config.maxFileBytes` / `config.maxTotalBytes` (v0.6.0) override the 512 MiB / 2 GiB defaults (the ZIP path clamps the effective cap to the classic ZIP32 limit of 4 GiB / `0xffffffff`; single-file downloads keep the configured cap).
- **Deliverables download**: download actions on presented-file cards and changed-file review rows.
- **Recent downloads** (v0.7.0): the clock in the download page and in the taken-over tree header opens a native menu of the current session's last 10 downloads — click a row to download again, "clear" in the footer; relative times; failures marked with their reason.
- **Download options** (v0.9.0): a separate options panel (sliders button) carries the store (no compression) toggle; `config.compression` sets the default (`deflate` / `store`); `config.precheckEntries` / `config.precheckBytes` set the large-archive confirmation thresholds (defaults 5000 / 1 GiB).
- **Tree parity** (v0.9.0): the taken-over tree sorts like the download page (name / size / modified), shows modification times per row and carries the recent-downloads menu.
- **Faster listings**: one metadata stat per entry with bounded concurrency, plus a 30 s client listing cache (stale-while-revalidate) so reopening a directory shows results immediately; a failed refresh keeps the last listing with a note and a retry button.

### Two modes

The plugin ships **safe by default**: the shipped workspace file tree is left untouched, so a
browser-side problem can never keep you out of the UI. The tree takeover — which replaces the shipped
`files` tab type with one that adds row-level downloads — is opt-in:

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: workspace-download
  config:
    filesTree: takeover
```

See [docs/configuration.md](docs/configuration.md) for why the default is safe and how to switch back.

## Install

> The GitHub repository is named **dsh-workspace-download**; the npm package is **dsh-workspace-transfer** (npm rejects names containing "download");
> the Gitee remote path is `dsh-file-download`.
> Requires DSH `>=0.2.1-rc.3 <0.4.0-0` (`engines.dsh`); verified on 0.2.1-rc.3 and 0.3.0-rc.2/rc.3.

```sh
# from npm (published as dsh-workspace-transfer)
dsh plugin --profile web add dsh-workspace-transfer

# from a local checkout
dsh plugin --profile web add link:/absolute/path/to/dsh-workspace-download

# from a git host (GitHub / Gitee)
dsh plugin --profile web add git+https://github.com/Felix-F-G/dsh-workspace-download.git
dsh plugin --profile web add git+https://gitee.com/felix-f-g/dsh-file-download.git
```

Then refresh the Web page. The host row loads through HMR; no restart is needed on a normal Web profile. Removing it:

```sh
dsh plugin --profile web remove dsh-workspace-transfer
```

The package ships without a build step on purpose: `client/client.js` is a hand-written DSH client bundle, so installation never runs a build script.

## Security

- **Authentication is the host's, not the plugin's.** The download route is an exact Fetch route on the shared `/api` channel (`ctx.connection.fetch.register`), so Connection applies its browser-cookie authentication, Host/Origin trust checks and owner-Peer admission. Anonymous requests get `401`, cross-site requests `403`.
- **Folders must stay inside the Session workspace.** A directory target outside the session's workspace root is refused with `403`. Single files follow preview authority, exactly like opening them in the preview tab.
- **No symlink escape.** Symlinks met inside a ZIP walk are skipped and counted in the `x-workspace-download-skipped-symlinks` response header.
- **Bounded.** 512 MiB per file, 2 GiB and 20000 entries per archive; over the limit answers `413` instead of truncating.
- **Streamed.** Neither a file nor an archive is buffered whole in memory or in the page.

## Route contract

```
GET|HEAD /api/workspace.download?sessionId=<id>&path=<path>&kind=auto|file|zip
```

See [SPEC.md](SPEC.md) for the frozen contract: parameters, status codes, error codes, response headers and the ZIP rules.

## Compatibility

Verified against DeepSeek Harness `0.2.1-rc.3` (Web profile). The client half requires the right sidebar packages (`@deepseek-ai/dsh-client-ui-sidebar-right`, `-files`, `-documentpreview`) that a shipped Web profile already mounts.

## Development

```sh
node --test 'test/**/*.test.mjs'     # unit and client-contract tests
./scripts/qa-boot.sh start           # isolated host on 127.0.0.1:46050 (DSH_HOME=.qa/home)
./scripts/qa-e2e.sh                  # end-to-end suite against that instance
```

The isolated instance never touches the real `~/.dsh` profile. On this container `pnpm` needs `--store-dir` because its default store lives outside the writable workspace.

## Limitations (v0.9.0)

- Per-row download, tree sorting/modified times and the tree's recent-downloads menu require `filesTree: takeover` (default `safe` leaves the shipped tree untouched; use the **下载** page or the tree header's whole-workspace download instead).
- Resume is honoured for single files; directory ZIPs are always streamed whole and ignore `Range`.
- The ZIP writer is classic ZIP (no ZIP64): the ZIP path clamps the effective size caps to 4 GiB (`0xffffffff`); `maxEntries` / `maxFileBytes` / `maxTotalBytes` are configurable (single-file downloads are not clamped).
- No "pack only, no download" mode, no npm/market publication yet (private Gitee repository), GitHub mirror pending, no CI.

## License

MIT

## Maintenance

Release, rollback, troubleshooting and the package-rename checklist: [docs/maintenance.md](docs/maintenance.md). Configuration: [docs/configuration.md](docs/configuration.md). Incidents and hard rules: [docs/lessons.md](docs/lessons.md).
