---
title: "Dprint"
description: "Checks formatting with dprint check, or rewrites it with dprint fmt."
---

Checks formatting with `dprint check`, or rewrites it with `dprint fmt`.

```ts
import { Smithers } from "@smthrs/targets"
import { packageManager } from "../../PACKAGE.ts"

const fmt = Smithers.Dprint({
  packageManager,
  sources: [Smithers.glob("src/**/*.ts"), Smithers.glob("test/**/*.ts")],
  config: Smithers.file("dprint.json"),
  fix: false,
  cwd: "packages/greeter"
})

export const Package = Smithers.Package({
  targets: { fmt }
})
```

## Attributes

| Name             | Type                            | Default  | Description                                                                                                     |
| ---------------- | ------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `packageManager` | `PackageManager.PackageManager` | optional | The declared package manager the tool runs through; its name and version are key material.                      |
| `sources`        | `Array<Input.Declared>`         | required | Declared key material only. dprint discovers what to format from its configuration, not from these declarations. |
| `config`         | `Input.File`                    | required | The dprint configuration file, passed as `--config`. It decides which files are formatted.                      |
| `fix`            | `boolean`                       | required | `false` runs `dprint check`; `true` runs `dprint fmt` and rewrites files.                                        |
| `plugins`        | `Array<Dprint.Plugin>`          | planned  | The plugins `config` pins, as `{ url, sha256 }`; the planner fills them in. Leave it out.                        |
| `cwd`            | `string`                        | `"."`    | Workspace-relative directory the tool runs in.                                                                  |

## Command

The argv is `PackageManager.exec` of the declared package manager. With the
pnpm declaration:

```text
pnpm exec dprint <check|fmt> --config <config.path> --plugins <cache>/dprint-plugins/<sha256>.wasm ...
```

`--plugins` names each plugin the configuration pins, as the file the build
verified; see [Plugins](#plugins). Unlike [EsLint](es-lint.md), no source
paths reach the argv. `sources` contributes nothing to the command line; it
exists so that a formatting verdict depends on the digests of the files it
covers.

## Inputs

Collected from the attrs: every declaration in `sources`, plus `config`.

## Channels

| Channel | Type             |
| ------- | ---------------- |
| Success | `Exec.Result`    |
| Error   | `Exec.ExecError` |

## Status

|           |                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------- |
| Kinds     | `lint`                                                                                          |
| Cacheable | With `fix: false`, after a confined run proves its reads; its pinned plugins are in the key; see [Caching](../../workspace/caching.md#results-reused-with-evidence) |
| Executes  | Yes, through `ExecLive`                                                                         |

## Plugins

A `dprint.json` pins each remote plugin as `<url>@<sha256>`. dprint would
download a plugin the first time a check runs on a host, which a confined run
cannot do: it has no network. So dprint never fetches one here:

1. The planner reads the pins from `config` into `plugins`. They are key
   material, and they are the same on every host.
2. Before the check runs, Smithers fetches each pinned `.wasm` itself, over
   https and through the egress proxy the environment names, and keeps it at
   `<cache>/dprint-plugins/<sha256>.wasm` only when its sha256 matches the pin.
   A kept file is checked against its pin again before each run, and fetched
   again when it does not match.
3. dprint loads those files with `--plugins`. A confined run sees each file
   read-only and opens no connection. For checks with pinned plugins, Smithers
   sets `DPRINT_CACHE_DIR` to `<cache>/tmp/tools/dprint` so packages using the
   same build cache can reuse compiled plugins. Each package keeps its own
   configuration, source files and check result. Fix mode and checks without
   pinned plugins use the tool's default cache location.

A host with no network runs a check once the plugin files are kept. A
configuration that extends another, one that is not plain JSON, and a plugin
that is not a remote `.wasm` pinned by its checksum leave `plugins` unset:
dprint then fetches its plugins itself, so the check needs the network, and
its result is never reused. The plan says why in `uncachedBecause`.

## Notes

The configuration decides the file set, so a package whose `dprint.json`
includes `**/*.md` formats its documentation as well as its sources. That is
the repository default, which means an unformatted docs page fails the
package's `lint` script, not the documentation site's build.

Declare in `sources` every file the configuration covers. A file dprint
formats but no declaration names is invisible to the key, so a change to it
would reuse an earlier verdict.

`buildAndCheckPackage` emits this as the `fmt` target over `src/**/*.ts` and
`test/**/*.ts` with `fix: false`, so the graph checks formatting and never
rewrites it. Run the rewrite yourself with the package's own tooling, or
declare a second target with `fix: true`.

## See also

- [EsLint](es-lint.md), the lint target, also reused after a confined run
- [BiomeCheck](biome-check.md), which formats and lints in one tool
- [buildAndCheckPackage](standard-package.md), which emits a `Dprint` `fmt` target
