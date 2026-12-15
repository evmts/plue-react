---
title: "TsBuild"
description: "Builds a JavaScript distribution for a TypeScript package with tsc -p or tsup."
---

Builds a JavaScript distribution for a TypeScript package with `vibelang -p`
(the `tsc` tool), `tsup`, or a package-owned build program.

```ts
import { Smithers } from "@smthrs/targets"
import { packageManager } from "../../PACKAGE.ts"

const lib = Smithers.TsBuild({
  packageManager,
  srcs: [Smithers.glob("src/**/*.ts")],
  entries: [Smithers.file("src/index.ts")],
  deps: [],
  tsconfig: Smithers.file("tsconfig.json"),
  tool: { name: "tsc" },
  format: "esm",
  outDir: "dist",
  cwd: "packages/greeter"
})

export const Package = Smithers.Package({
  targets: { lib }
})
```

## Attributes

| Name             | Type                            | Default  | Description                                                                                                                                                                     |
| ---------------- | ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packageManager` | `PackageManager.PackageManager` | optional | The declared package manager the tool runs through; filled from `WORKSPACE.ts` when omitted.                                                                                    |
| `srcs`           | `Array<Input.Declared>`         | required | Source declarations. Digested as key material.                                                                                                                                  |
| `entries`        | `Array<Input.File>`             | required | Entry point declarations. Passed to `tsup`; key material only for `tsc` and `program`.                                                                                          |
| `deps`            | `Array<Target.Target>`          | required | Dependency targets.                                                                                                                                                             |
| `declarationDeps` | `Array<Target.Target>`          | optional | Compiler producer targets (`DtsBuild` or `tsc` `TsBuild`) keyed by their closed declaration unit when both sides honor a verified declaration boundary. Refused for `tsup` and `program`. |
| `tsconfig`        | `Input.File`                    | required | The tsconfig the build uses.                                                                                                                                                    |
| `tool`            | `TsBuild.Tool`                  | required | Which builder to run: `{ name: "tsc" }`, `{ name: "tsup", external }`, or `{ name: "program", entry }`.                                                                         |
| `format`          | `"esm" \| "cjs" \| "dual"`      | required | Output module format. Passed to `tsup`; key material only for `tsc` and `program`. `{ name: "tsc" }` refuses `"dual"`; use `tsup` or `{ name: "program", entry }` for dual emit. |
| `outDir`          | `string`                        | required | Output directory, relative to `cwd`. Also the captured output path.                                                                                                             |
| `cache`           | `false`                         | none     | `false` never reuses the result and runs the build as the workspace declares.                                                                                                   |
| `cwd`             | `string`                        | `"."`    | Workspace-relative directory the tool runs in.                                                                                                                                  |

The `tsup` variant's `external` lists the packages left unbundled, forwarded
as `--external`. The `tsc` variant invokes `vibelang` (TypeScript 7's compiler,
which takes `tsc`'s flags and also compiles `.vibe` sources) and carries no
flags: the tsconfig owns every emit option. The `program` variant runs the
package's own build script under the declared runtime.

## Command

The argv is `PackageManager.exec` of the declared package manager (or the
declared runtime for `program`). For `tsc`, the tsconfig owns every emit option.
With the pnpm declaration:

```text
pnpm exec vibelang -p <tsconfig.path>
```

For `tsup`, the attributes map to flags:

```text
pnpm exec tsup <entries...> --format <esm|cjs|esm,cjs> --out-dir <outDir> [--external <name>]...
```

For `program`:

```text
node <entry.path>
```

`format: "dual"` becomes `esm,cjs` under `tsup`.

## Inputs

Collected from the attrs: every declaration in `srcs`, plus `tsconfig`.

## Outputs

Success is `Outputs`:

```ts
{
  outputs: Array<{ path: string; fileCount: number; contentDigest: string }>
}
```

The plan ends with the shared output-capture step, which digests `outDir` after
the build. Capture is sequenced directly behind the producing step, so the
engine settles the build first. `outDir` is a required output: a build that exits
zero without creating it fails the target.

## Channels

| Channel | Type             |
| ------- | ---------------- |
| Success | `Outputs`        |
| Error   | `Exec.ExecError` |

## Status

|           |                                                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| Kinds     | `build`                                                                                                                     |
| Cacheable | After a confined run proves its reads, with its outputs; see [Caching](../../workspace/caching.md#results-reused-with-evidence) |
| Executes  | Yes, through `ExecLive`                                                                                                     |

## See also

- [DtsBuild](dts-build.md) for declaration-only emit
- [Typecheck](typecheck.md) for checking without emit
- [ToolBuild](tool-build.md) for other toolchains
- [buildAndCheckPackage](standard-package.md), which emits a `TsBuild` `lib` target
