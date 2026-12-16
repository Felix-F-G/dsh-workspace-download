# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project aims at
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
