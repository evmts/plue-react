#!/usr/bin/env bash
# The check scripts validate the version, proof axioms and reference tables.
# Use the installed compiler locally. A clean Ubuntu runner gets a verified archive.
set -euo pipefail
version=4.32.0
if ! command -v lean >/dev/null && [[ -z "${LEAN:-}" ]]; then
  if [[ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]]; then
    echo "Install Lean $version to run the proof gate." >&2
    exit 1
  fi
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  archive="lean-$version-linux.tar.zst"
  curl --fail --location --silent --show-error --retry 3 \
    "https://github.com/leanprover/lean4/releases/download/v$version/$archive" -o "$tmp/$archive"
  (cd "$tmp" && echo "fca846f3588724a38ad19ee40292c67cb7438d7555903372e3308eef795ba516  $archive" | sha256sum -c -)
  tar --zstd -xf "$tmp/$archive" -C "$tmp"
  export PATH="$tmp/lean-$version-linux/bin:$PATH"
fi
pnpm run verify:lean
