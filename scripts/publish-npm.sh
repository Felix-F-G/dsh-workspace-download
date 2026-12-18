#!/usr/bin/env bash
# Publish dsh-workspace-download to npm (v1.0.0, docs/publish.md §4).
#
# The token is read from NPM_TOKEN, written to a private temporary npmrc, and removed
# when the script exits. It is never written into the repository or the repo's .npmrc.
# The repository's .npmrc points at the npmmirror registry (for installs); publish
# always goes to registry.npmjs.org explicitly.
#
# Usage:
#   NPM_TOKEN=<automation token> ./scripts/publish-npm.sh [--otp <code>]
#   ./scripts/publish-npm.sh --dry-run          # no token needed, packs only
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

DRY=0
OTP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --otp)
      [ $# -ge 2 ] || { echo "publish-npm: --otp needs a code" >&2; exit 2; }
      OTP="$2"
      shift
      ;;
    *)
      echo "publish-npm: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

VERSION=$(node -p "require('./package.json').version")
NAME=$(node -p "require('./package.json').name")
echo "== preflight (no registry, no credentials)"
node scripts/check-publish-ready.mjs

TMP=$(mktemp -d "${TMPDIR:-/tmp}/dsh-npm-publish.XXXXXX")
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT INT TERM
mkdir -p "$TMP/cache" "$TMP/logs"
export NPM_CONFIG_CACHE="$TMP/cache"
export NPM_CONFIG_LOGS_DIR="$TMP/logs"

if [ "$DRY" -eq 1 ]; then
  : > "$TMP/npmrc"
  echo "== dry run: npm publish --dry-run (${NAME}@${VERSION})"
  npm publish --dry-run --userconfig "$TMP/npmrc" --registry https://registry.npmjs.org/ --access public
  echo "publish-npm: dry run OK (nothing was published)"
  exit 0
fi

if [ -z "${NPM_TOKEN:-}" ]; then
  echo "publish-npm: NPM_TOKEN is required (npm automation token; use --dry-run to pack only)" >&2
  exit 2
fi

printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$TMP/npmrc"
chmod 600 "$TMP/npmrc"

echo "== npm publish ${NAME}@${VERSION} -> https://registry.npmjs.org/"
ARGS=(publish --userconfig "$TMP/npmrc" --registry https://registry.npmjs.org/ --access public)
if [ -n "$OTP" ]; then ARGS+=(--otp "$OTP"); fi
npm "${ARGS[@]}"

echo "== verify the published artifact (judge the artifact, not the message)"
node scripts/check-npm-artifact.mjs --version "$VERSION" --wait 180

echo "publish-npm: done (${NAME}@${VERSION})"
echo "next: refresh npmmirror if it lags: curl -X PUT https://registry.npmmirror.com/${NAME}/sync"
