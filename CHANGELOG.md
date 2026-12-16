# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project aims at
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Host download route `GET|HEAD /api/workspace.download` on the shared, authenticated `/api` channel.
- Streamed single-file downloads and streamed directory ZIP archives with a pre-scan for size and entry caps.
- Session-workspace fencing for directory targets; symlinks inside archives are skipped and reported.
- Three browser entry points: workspace file tree header action, document preview toolbar action, and a dedicated **下载** page in the right sidebar with breadcrumbs and per-row downloads.
- Isolated QA harness (`scripts/qa-boot.sh`, `scripts/qa-e2e.sh`) and client-bundle contract tests.
