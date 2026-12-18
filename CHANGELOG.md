# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project aims at
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-18

### Fixed

- The client bundle registered under the old module id after the npm rename, so the DSH
  client-modules loader failed the whole page with `could not load "dsh-workspace-transfer":
  loaded without registering "dsh-workspace-transfer"`. The bundle now registers under the npm
  package name (`window.__ModuleLoader__.load({ id: 'dsh-workspace-transfer' })`); internal
  identifiers (tab id, slot keys, CSS tag, storage keys) keep the `dsh-workspace-download` prefix.
- `scripts/check-publish-ready.mjs` and `test/host/package.test.mjs` now assert
  `__ModuleLoader__ id === package.json name` and `cordis.patch.yml name === package.json name`.
- `scripts/install-local.sh` refuses to finish when the profile `node_modules` carries a stale
  `dsh-workspace-download`/`dsh-workspace-transfer` link, or the manifest lost the dependency
  or bundle entry.

## [1.0.0] - 2026-12-18

First public release: the v0.2.0–v0.9.0 features are the 1.0.0 feature set. Published to npm as
**`dsh-workspace-transfer`** (npm rejects names containing "download" — the GitHub repository
stays `Felix-F-G/dsh-workspace-download`), with the GitHub mirror, GitHub Actions CI and the
awesome-dsh-plugin listing.

### Added

- **Publish metadata** (`docs/publish.md`): `package.json` no longer `private`, declares
  `engines.dsh` (`>=0.2.1-rc.3 <0.4.0-0`), GitHub `repository`/`homepage`/`bugs` and
  `publishConfig` (public, npm's own registry — the repo `.npmrc` points at the mirror for
  installs).
- **Publish tooling**: `scripts/check-publish-ready.mjs` (manifest + `npm pack` preflight),
  `scripts/publish-npm.sh` (token from `NPM_TOKEN` only, temp npmrc, dry-run mode),
  `scripts/check-npm-artifact.mjs` (judges `dist-tags.latest` + the downloadable tarball),
  and `test/host/package.test.mjs` locking the publish manifest.
- `docs/publish.md`: npm release, artifact verification, awesome-dsh-plugin submission
  (entry YAML, CI rules, public-repository requirement).

## [0.9.0] - 2026-12-17

### Added

- **Configurable pre-scan thresholds** (SPEC 2.17): `config.precheckEntries` (default 5000)
  and `config.precheckBytes` (default 1 GiB) set when a large archive asks for
  confirmation; invalid values warn and keep the defaults. The host carries them to the
  browser through the boot marker (HMR, no restart).
- **Default compression config** (SPEC 2.17): `config.compression` (`deflate` default /
  `store`) sets the default ZIP compression; a stored user preference still wins.
- **Download options panel** (SPEC 4.7): the store toggle moved out of the exclude panel
  into its own options panel (sliders button) on the download page and in the taken-over tree;
  the exclude panel now lists exclusions only.
- **Tree parity** (SPEC 4.1/4.7): the taken-over tree sorts like the download page
  (name / size / modified, ascending or descending, folders first), shows modification times
  per row and carries the recent-downloads menu in its header.
- Boot marker now carries `{ filesTree, precheckEntries, precheckBytes, compression }`.

## [0.8.0] - 2026-12-17

### Added

- **Changed-file deliverable e2e** (SPEC 2.16): the isolated e2e instance now covers the
  `source=changed` success path through a QA-only `workspaceChanges` stub
  (`scripts/qa-workspace-changes-stub/`): the v0.6.0 suite disables the real
  `workspace-changes` row and inserts the stub through the isolated profile patch, then
  verifies 200/UTF-8 name/409/404/Range/HEAD and restores `[]`.
- **Config warnings are visible**: the host mirrors config fallback warnings to
  `console.warn` (`[workspace-download] …`) so they reach the host log; the plugin logger
  still receives them.
- **Recent menu polish**: relative labels refresh every 30 s while the menu is open; the
  "refresh failed" note in the page and the tree now carries a retry button.

### Fixed

- **Takeover tree: opening the exclude panel no longer crashes** — `FilesTreeView` read
  `compression` / `onToggleCompression` that the tree body never passed; the whole tree
  fell into the render boundary error block (P1 from the independent review).
- **ZIP byte caps above 4 GiB are clamped before the response** — classic ZIP cannot
  address 32-bit sizes/offsets; the ZIP path (single directory and multi-selection) now
  clamps the effective caps to `0xffffffff` and answers 413 with the clamped `limit`
  instead of failing mid-stream after a 200 (P1 from the independent review). Single-file
  and deliverable downloads keep the configured cap.
- Recent retries honour the recorded compression instead of the current preference; the
  recent list is capped per session on reload (other sessions survive) and malformed
  entries/names are sanitized; failed deliverable records show "Deliverable" instead of
  "0 items"; single-directory records draw the folder icon; malformed deliverable action
  URLs no longer default to seq/index 0.

## [0.7.0] - 2026-12-17

### Changed

- **Recent downloads redesigned** (SPEC 4.5): the header clock now opens the official `Menu`
  primitive in a portal instead of an inline panel. Rows show the file icon, name, DSH
  relative time (`relativeTime` + official `time.*` wording, absolute time on hover) and a
  failure badge; the whole row retries the download (click / Enter / Space). The footer
  carries a single "clear" action that clears the current session's records and closes the
  menu. Records are isolated per session (max 10 each); success and failure rows are kept.
- **Listing cache** (SPEC 4.6): 30 s TTL and a 100-entry cap; a failed refresh keeps the
  last listing on screen with a "refresh failed — showing the last result" note instead of
  blanking the page; ready levels stay visible while refreshing.
- Deliverables/change-review download actions honour the owner's `pending` state.

### Fixed

- The deliverables download button rendered nothing: the shared toolbar button returned null
  when it had no paths, which is always true for a deliverable (it carries coordinates).
  It now returns null only when there is neither a path nor a deliverable target.

## [0.6.0] - 2026-12-17

### Added

- **Configurable byte caps** (SPEC 2.14): `config.maxFileBytes` / `config.maxTotalBytes`
  (integers 1..2^53-1, defaults 512 MiB / 2 GiB; invalid warns and keeps the default).
- **Store compression** (SPEC 2.15): `compression=store` writes ZIP entries uncompressed
  (method 0) — faster for already-compressed files; download page toggle persisted in
  localStorage.
- **Deliverables download** (SPEC 2.16): download actions on presented-file cards and
  changed-file review rows (`kind=deliverable`); paths resolved by the host from session
  coordinates.
- **Recent downloads**: the download page lists the last 10 downloads with retry and clear.

### Changed

- **Faster directory listings**: `kind=list` does one metadata stat per entry (bounded
  concurrency 8, order-preserving) instead of two serial stats; the client shows the last
  listing of a directory immediately and refreshes in place (stale-while-revalidate), and
  the download page stays mounted across tab switches — no more "reading…" flash on
  reopening a directory.

## [0.5.0] - 2026-12-17

### Added

- **Resumable downloads** (SPEC 2.11): single-file responses advertise
  `accept-ranges: bytes` and honour `Range` (`bytes=start-end`, `start-`, `-suffix`)
  with `206 Partial Content` + `content-range`; unsatisfiable ranges answer `416` with
  `range-not-satisfiable`; malformed or multi-range headers are ignored (full 200);
  ZIP and list requests ignore `Range`.
- **Directory details** `kind=list` (SPEC 2.12): JSON listing with `size` and
  `mtimeMs`, workspace-fenced, capped by `maxEntries`.
- **Download page**: size and modification time per row, sort by name / size /
  modified (ascending or descending, directories first); listing prefers the plugin's
  own `kind=list` and falls back to the official workspace-files listing.
- **`maxEntries` config** (SPEC 2.13): `config.maxEntries` (integer 1..65535,
  default 20000) caps ZIP pre-scans and `kind=list`; invalid values warn and keep
  the default.

## [0.4.0] - 2026-12-17

### Added

- **Multi-select batch download**: repeated `path` parameters produce one ZIP
  (`selection.zip`); one checked file downloads as itself, one checked folder as a ZIP.
  Duplicate top-level names are refused, duplicate spellings/overlaps follow the host's
  de-duplication.
- **Filter** in the download page (case-insensitive substring over the current directory,
  client-side) and in the file tree.
- **Exclusion rules**: `node_modules`, `.git`, `__pycache__` excluded by default when
  packing, toggleable and extendable with custom segment names (localStorage); repeated
  `exclude` parameters, `x-workspace-download-excluded` count header.
- **Large-archive pre-check**: HEAD statistics headers (`entries`, `total-bytes`,
  `excluded`, `skipped-symlinks`) on HEAD and GET; a confirmation step before a GET when
  the archive exceeds 5000 entries or 1 GiB.
- **Compatibility matrix** (`scripts/compat-matrix.sh` + `boot-smoke --matrix`): the
  boot smoke runs against DSH 0.3.0-rc.2 and 0.3.0-rc.3 as well as the running image.

### Fixed

- A single checked file no longer forces `kind=zip` (409 `not-directory`); batch buttons
  send `kind=auto`.
- The client duplicate-name pre-check follows the host's POSIX basename rule and no longer
  refuses mixed absolute/relative selections.

## [0.3.0] - 2026-12-17

### Fixed

- `filesTree: takeover` was a no-op: the client boot graph carries no config, so the
  browser half never saw the switch. The host now injects
  `globalThis.__DSH_WORKSPACE_DOWNLOAD__` through `webserver/index-inject` and the
  client reads it; the runtime-only `__DSH_WORKSPACE_DOWNLOAD_STATE__` exposes
  `{ filesTree, takeover }` for verification.
- Takeover tree state: `keepMounted` keeps the tree alive across tab switches (dead
  cache removed); turning auto-refresh off really stops the watch streams; hidden
  tabs pause watching; malformed listing entries are filtered; a render error
  boundary with a retry button keeps a render bug inside our pane; symlink 409 copy
  explains itself.

### Added

- e2e cases [12]-[14]: boot-marker assertions for both configurations, live patch
  switch without a restart, and the whole download+persistence suite re-run under
  takeover.
- Takeover gray-rolled out and validated in the real GUI (default remains `safe`).

## [0.2.0] - 2026-12-16

### Added

- Safe-by-default composition: the shipped workspace file tree is left untouched unless
  `config.filesTree: takeover` opts into the tree takeover (see `docs/configuration.md`).
- Opt-in tree takeover: per-row downloads for files and folders, plus a header button that
  downloads the selected folder (or the workspace root when nothing is selected).
- Cross-package composition test (`test/client/compat.test.mjs`): our bundle and the shipped
  `ui-sidebar-files` bundle must both activate, in either load order.
- Host download route `GET|HEAD /api/workspace.download` on the shared, authenticated `/api` channel.
- Streamed single-file downloads and streamed directory ZIP archives with a pre-scan for size and entry caps.
- Session-workspace fencing for directory targets; symlinks inside archives are skipped and reported.
- Browser entry points: the document preview toolbar action and a dedicated **下载** page in the right sidebar with breadcrumbs and per-row downloads; the workspace file tree header action exists only in takeover mode.
- Isolated QA harness (`scripts/qa-boot.sh`, `scripts/qa-e2e.sh`) and client-bundle contract tests.
