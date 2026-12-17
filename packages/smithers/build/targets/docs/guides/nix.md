---
title: "Nix dev shells"
description: "S.Nix.DevShell makes flake.nix and flake.lock the version authority behind every tool reached through S.Nix.bin."
sidebar:
  order: 3
---

`S.Nix.DevShell({ flake, lock })` makes `flake.nix` and `flake.lock` the
version authority for every tool a target reaches through `S.Nix.bin(name)`.
Both file digests are key material, so bumping a pin in the lock file re-keys
the targets that run out of the shell.

```ts
import { Smithers as S } from "@smthrs/targets"

const nix = S.Nix.DevShell({ flake: S.file("//flake.nix"), lock: S.file("//flake.lock") })
const golangciLint = S.Nix.bin("golangci-lint")
```

Planning resolves a tool with `nix develop --command which <name>`. On a host
with no `nix` on `PATH`, planning records the typed refusal
`host binary "nix" is not present on PATH`. It never reports a successful
no-op, and it never falls back to a host tool of the same name, because a
silent fallback would run a version the declaration never authorized.

## Export native packages and checks

Declare root targets with `S.Pnpm.Install()`, `S.Pnpm.Build({ script, data, outDirs })`
and `S.Pnpm.Pack({ data })`. Include the install target in each script's
data and export it alongside the build targets. Pack writes the tarball to
`pack/`. A plain `S.Shell.Build` or `S.Shell.Test` can use shell text and
declared files, globs and file groups. Unsupported rules and options
(including credentials and network access) stop the export.

For a root project with tests and code under `src/`, declare the offline
check in `PACKAGE.ts`. Vitest discovers its own config and runs in Node.

```ts
import { Smithers as S } from "@smthrs/targets"

const pnpmInstall = S.Pnpm.Install()
const offline = S.Vitest({ env: { SKIP_CACHED: "1" } }).provide(pnpmInstall)
export const Package = S.Package({ targets: { pnpmInstall, offline } })
```

The default inputs include `src/**`, root TypeScript, Vite and Vitest configs,
`package.json` and `pnpm-workspace.yaml`. Declare `tests` and `sources` explicitly
for other layouts. The portable rule requires the root install and standard
Node settings. The example uses a project-defined flag to skip provider
checks. Only put public values in `env`. They appear in the graph and store.
For the affected adapter, reference the exported target with
`"vitest": "//:offline"` alongside `projects` in `.smithers/affected.json`.
Set `affected = true;` on the flake to include the command.

Run `smithers nix export` from the trusted workspace containing
`WORKSPACE.ts` and `PACKAGE.ts`. Commit `.smithers/nix.json` alongside the
flake and lock. With `mkFlake`, `nix run .#export` works even before the
first export. Its first call installs the pinned exporter dependencies
in the user cache. The version 2 graph stores portable glob patterns.
Nix matches `*`, `?` and `**` path segments against tracked paths at
evaluation, so adding a test or editing source needs no export. Rerun
export when declarations, the package manager or the lockfile change. Use
`smithers nix export --check` to detect a stale graph without rewriting it.
Nix reads the graph as JSON during evaluation. It doesn't load TypeScript,
invoke a nested Nix build or consult Smithers' action cache.

```nix
{
  inputs.smithers.url = "github:smithersai/smithers";
  outputs = { smithers, ... }: smithers.lib.mkFlake {
    src = ./.;
    packages.default = "//:whatsabi";
    packages.esm = "//:esm";
    checks.offline = "//:offline";
    devShell = pkgs: [ pkgs.graphviz pkgs.gnumake ];
  };
}
```

Run `nix build`, `nix build .#esm`, `nix flake check` or `nix develop`.
For an existing flake, use `(smithers.lib.mkProject { inherit pkgs src; }).build "//:esm"`.
The flake wrapper accepts `systems`, `nixpkgs`, `shellHook` and a function
`toolchains = pkgs: { node = pkgs.nodejs_26; };`. Keep the build sandbox enabled.
The Nix store is readable by other users. Keep secrets outside tracked source.

### Scope of pnpm support

The initial backend supports a single root importer, lockfile format 9,
public npm tarballs pinned with SHA-512 and exact packageManager pins
`pnpm@11.22.0` or `pnpm@11.25.0`. Other compatible pnpm 11 releases require
a Corepack `+sha512.<hex>` suffix or a matching `toolchains.pnpm`. Keep custom registries, patches, workspace
links and lifecycle scripts requiring network access out of this build.
Nix fetches the verified archives. Smithers seeds pnpm's v11 store by
matching the integrity of each local archive, then performs a frozen offline
install with the original lockfile. The default release-age lookup needs
live registry metadata, so the offline derivation sets the default to zero
when the workspace sets no explicit minimum. Review lockfile changes through
your usual online installation policy before exporting them. Explicit age
requirements can cause the offline install to fail.

See the [WhatsABI example](../../../../../../nix/whatsabi/README.md)
for local builds, a warm TypeScript validation session and historical replay.
