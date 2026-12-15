#!/usr/bin/env bash
# Run against a full shazow/whatsabi clone with the locked pnpm on PATH.
set -euo pipefail
repo=$(cd "${1:-.}" && pwd -P)
here=$(cd "$(dirname "$0")" && pwd -P)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
export SMITHERS_REPLAY_ROOT="$(pwd -P)"
mkdir .smithers
# Historical revisions predate the describe_cached fix and the Nix export.
cp "$here/historical.json" .smithers/affected.json
cp "$here/../../packages/smithers/bin/affected/"{engine,inputs}.mjs "$here/replay.mjs" .
order=${FIRST_ARM:-second}
for sha in $(git -C "$repo" log --first-parent --merges -5 --format=%H 2918184f3945ba70bf46f8acbf57c55a55c63ca6); do
  git -C "$repo" diff --exit-code "$sha^1" "$sha" -- package.json pnpm-lock.yaml pnpm-workspace.yaml
  rm -rf "$scratch/src"
  git -C "$repo" archive "$sha^1" | tar -xf -
  # Replaying an archive only overlays files. Refuse a pair with a path
  # deletion and avoid carrying the previous revision's sources forward.
  git -C "$repo" diff --no-renames --diff-filter=D --exit-code "$sha^1" "$sha"
  pnpm install --frozen-lockfile --ignore-scripts >&2
  # No provider credentials or inherited test switches. Deny network on macOS.
  sandbox=()
  if [[ "$(uname)" == Darwin ]]; then
    sandbox=(sandbox-exec -p '(version 1)(allow default)(deny network*)')
  fi
  env -i HOME="$PWD" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" SKIP_CACHED=1 \
    SMITHERS_REPLAY_ROOT="$SMITHERS_REPLAY_ROOT" "${sandbox[@]}" node replay.mjs "$repo" "$sha" "$order"
  if [[ "$order" == first ]]; then order=second; else order=first; fi
done
