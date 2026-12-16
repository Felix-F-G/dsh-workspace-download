# dsh-workspace-download

English | [中文](README.zh.md)

Download workspace files and folders from the DeepSeek Harness Web sidebar. Single files stream straight to the browser; directories are packed into a streamed ZIP on the host. No build step, no runtime dependencies.

## What it adds

| Where | What |
|---|---|
| Document preview toolbar | **下载** — downloads the file currently open in the preview |
| Right sidebar → **下载** page | Breadcrumb + directory list with a per-row download: files download as-is, folders as ZIP — this is how you download any folder |
| Workspace file tree (opt-in) | With `filesTree: takeover`, the tree itself gains a per-row download and a header button that downloads the selected folder |

The **下载** page opens from the sidebar guide (the `+` control on the right sidebar's tab strip).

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

> The repository is `dsh-file-download`; the npm package is `dsh-workspace-download`.
> Both names are correct — install the **package**, clone the **repository**.

```sh
# from a local checkout
dsh plugin --profile web add link:/absolute/path/to/dsh-workspace-download

# from a git host (Gitee)
dsh plugin --profile web add git+https://gitee.com/<user>/dsh-workspace-download.git
```

Then refresh the Web page. The host row loads through HMR; no restart is needed on a normal Web profile. Removing it:

```sh
dsh plugin --profile web remove dsh-workspace-download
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

## Limitations (v1.0)

- No per-row download in the built-in workspace file tree (the tree exposes a header action seat only); use the **下载** page for any subfolder.
- No resume, no multi-select, no archive filtering rules.

## License

MIT
