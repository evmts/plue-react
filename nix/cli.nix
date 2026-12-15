# Run the pinned source exporter only when a maintainer requests it. Normal
# flake evaluation, builds and affected checks need no Smithers npm install.
{ pkgs, node }:
let
  source = ../.;
  manager = import ./pnpm.nix { inherit pkgs node; version = "11.25.0"; registry = {}; };
  export = pkgs.writeShellScriptBin "smithers-export" ''
    set -eu
    export PATH="${node}/bin:${manager.pnpm}/bin:${pkgs.coreutils}/bin:$PATH"
    cache="''${XDG_CACHE_HOME:-$HOME/.cache}/smithers/export"
    tool="$cache/${builtins.baseNameOf source}-${node.version}"
    if [[ ! -f "$tool/.ready" ]]; then
      mkdir -p "$cache"
      tmp="$(mktemp -d "$cache/.install.XXXXXXXX")"
      trap 'rm -rf "$tmp"' EXIT
      cp -R --no-preserve=mode ${source}/. "$tmp/"
      (cd "$tmp" && pnpm --filter-prod '@smthrs/build-cli...' install --frozen-lockfile --ignore-scripts) >&2
      touch "$tmp/.ready"
      mv -T "$tmp" "$tool" || test -f "$tool/.ready"
    fi
    exec node "$tool/packages/smithers/build/build-cli/src/main.js" nix export "$@"
  '';
  cli = pkgs.writeShellScriptBin "smithers" ''
    if [[ "$1" == nix && "$2" == export ]]; then
      shift 2
      exec ${export}/bin/smithers-export "$@"
    fi
    if [[ "$1" != affected || "$#" -gt 2 || ( "$#" -eq 2 && "$2" != --watch ) || ! -f .smithers/affected.json ]]; then
      echo "This shell provides smithers affected [--watch] and smithers nix export [--check]." >&2
      exit 2
    fi
    exec ${node}/bin/node ${../packages/smithers/bin}/smithers.mjs "$@"
  '';
in { inherit cli export; }
