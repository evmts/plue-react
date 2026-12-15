#!/usr/bin/env bash
# Exercise a committed WhatsABI checkout. Never inject failures in a user's tree.
set -euo pipefail
repo=$(cd "$1" && pwd -P)
shift
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git -C "$repo" archive HEAD | tar -xf - -C "$scratch"
cd "$scratch"
git init -q
git add -f .
nix flake check "$@"
nix build --no-link "$@"
before=$(nix path-info --derivation .#esm "$@")
testfile=src/__tests__/smithers-added.test.ts
echo 'import { it } from "vitest"
it("smithers-added", () => { throw Error("smithers-added") })' > "$testfile"
git add "$testfile"
if nix flake check -L "$@" >"$scratch/failure.log" 2>&1; then
  echo "An added failing test was missed" >&2
  exit 1
fi
grep -q smithers-added failure.log || { tail -40 failure.log >&2; exit 1; }
test "$before" = "$(nix path-info --derivation .#esm "$@")"
echo '// declaration changed' >> PACKAGE.ts
if nix flake check "$@" >"$scratch/stale.log" 2>&1; then
  echo "A stale declaration was accepted" >&2
  exit 1
fi
grep -q 'Smithers declarations changed' stale.log || { tail -40 stale.log >&2; exit 1; }
echo "New tests run, the ESM derivation stays stable, and stale declarations fail"
