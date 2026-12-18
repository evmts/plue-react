---
title: "TypeScript tools"
description: "Choose the Smithers target for your compiler, tests, package manager or CI workflow."
---

Declare checks in `PACKAGE.ts` and shared tools in `.smithers/WORKSPACE.ts`.
The examples use `import { Smithers as S } from "@smthrs/targets"`.
For a configured project, [run affected checks](../getting-started/affected.md)
to see what an edit changes.

> **Preview**
>
> The `.provide()` examples require a build of [Smithers main](https://github.com/smithersai/smithers/tree/main) with target layers. Version `1.0.0-rc.23` predates this API.

## Build and test

### TypeScript

Use `S.Typecheck` with your source globs and `tsconfig` for a type check.
Use `S.TsBuild` for compiled output and `S.DtsBuild` for declarations.

### Vitest

Use `S.Vitest` to select test files. Add `S.VitestCoverage` for coverage
thresholds or `S.VitestWatch` to watch the suite locally.

```ts
const pnpmInstall = S.Pnpm.Install()
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  units: "file"
}).provide(pnpmInstall)

export const Package = S.Package({ targets: { pnpmInstall, test } })
```

Targets are Effect layers. Call `.provide()` on the check that needs the
install. Share the same install across checks to run it once. For multiple
prerequisites use `.provide(first, second)` or chain the calls.
For several checks use `S.Target.mergeAll({ test, lint }).provide(pnpmInstall)`
and spread the result into the package's `targets` map.

### Vite

If your tests use your Vite configuration, pass `config: S.file("vite.config.ts")`
to `S.Vitest`. Smithers can follow the module graph to select tests.
[Try the WhatsABI example](../getting-started/affected.md#try-it-with-pnpm).

### VibeLang

Use the `tsc` tool in `S.TsBuild` to compile both `.ts` and `.vibe` entries
with VibeLang. Include both extensions in the source globs.

### Rspack

Pass your configuration to `S.Bundler.Rspack`. Call `.resolve` with the
entries and source files, then pass that graph to `.build` with the output
directories. See the [bundling example](https://smithers.sh/docs/reference/api/cheat-sheet/#shell-tools-node-and-bundling).

### tsup

Set `tool: { name: "tsup", external: ["react"] }` on `S.TsBuild` to bundle
your code and leave React out. Use an empty list to bundle without exclusions. For declarations,
use `tool: { name: "tsup" }` on a separate `S.DtsBuild` target.

## Check source and packages

### ESLint

Use `S.EsLint` with the source globs and your flat configuration.
Set `fix: false` for a read-only check and `maxWarnings` for the warning limit.

### Biome

Use `S.BiomeCheck` with your sources and Biome configuration.
It runs the code and formatting checks without rewriting the files.

### dprint

Use `S.Dprint` with the files to format and the dprint configuration.
Keep formatting separate from tests so a formatting rule change only affects
checks that use it.

### Knip

Set `tool: "knip"` on `S.DepsLint` and include your package manifest and
sources. List any dependencies that Knip should ignore explicitly.

### depcheck

For an existing depcheck setup, use `S.DepsLint` with `tool: "depcheck"`.
Declare the package manifest and sources used to find missing and unused dependencies.

### publint

Use `S.PackageLint` to check package exports. Include the built files
in `artifacts` and call `.provide(build)` so the check sees the output.

### Are the types wrong?

Set `pack: true` and `attw: true` on `S.PackageLint` to check the type
declarations consumers receive in the packed tarball. Run it after the
build and declaration targets.

### sort-package-json

Use `S.SortPackageJson` to check the order of keys in your manifests.
Pass the package manager, the manifest files and `check: true` for a check
that leaves the files unchanged.

### TypeDoc

Point `S.TypedocDocs` at your TypeDoc configuration and include the input
sources. Make the documentation build depend on generated files it reads.

## Runtimes and packages

### Node.js

Use `S.Runtime.Node` to declare a version or read it from a manifest.
Use `S.NodeTest` for a test program whose exit code determines the result.

### Bun

Declare `S.Runtime.Bun` for the runtime and `S.PackageManager.BunPackages`
for package commands in `.smithers/WORKSPACE.ts`. Pass the runtime to the
package manager, and use `S.Bun.Install()`, `S.Bun.Build`, `S.Bun.Test`, and
`S.Bun.Pack` in `.smithers/PACKAGE.ts`.

### pnpm

Use `S.Pnpm.Install()` as a dependency of checks that need installed packages.
See [the pnpm setup](../getting-started/affected.md#try-it-with-pnpm)
to try incremental checks in a supported workspace.

### npm

Use `S.Npm.Pack` to inspect the package a consumer would install.
Declare publication separately with `S.NpmPublish`. It defaults to `dryRun: true`.

### Yarn

Declare `S.PackageManager.Yarn` with your manifest, `yarn.lock` and Yarn
version. See [workspace declarations](https://smithers.sh/docs/reference/api/cheat-sheet/#workspace-declarations).

### mise

Pass your tool configuration to `S.Mise` and use `S.Mise.bin` to refer
to an executable that mise manages.

## Nix

Declare the flake and lockfile once with
`const files = { flake: S.file("//flake.nix"), lock: S.file("//flake.lock") }`.
Use `S.Nix.DevShell` in your workspace with `toolchains: [S.Nix.DevShell(files)]`.

For a CI job that runs in `nix develop .#ci`, select the shell with
`S.Nix.Environment` by declaring `const environment = S.Nix.Environment({ ...files, attr: "ci" })`.
Pass that environment to `S.CiToolchain.Nix` in the job's toolchain requirements
with `S.CiToolchain.Needs({ nix: S.CiToolchain.Nix({ environment }) })`.

## CI and releases

### GitHub Actions

Use `S.Github.Workflow` to describe a workflow and `S.Github.CiGen` to
generate it. Keep existing required checks enabled while you compare
the results. See [workflow generation](https://smithers.sh/docs/reference/api/cheat-sheet/#ci-toolchains-and-workflow-generation).

### Docker

Use `S.Docker.Serve` for a container that needs to be ready before the
tests start. Declare the image, ports and readiness check in the
[Docker target](https://smithers.sh/docs/reference/api/targets/#smithersdocker).

### Changesets

Use `S.Changesets.Version` with your configuration, changesets, manifests
and changelogs. The lint command checks for version drift. The run
command applies the version changes.

### JSR

Declare the configuration and sources with `S.JsrPublish`. Pin the CLI
version and keep `dryRun: true` to check what would be published.

## Code review

### Claude Code

Set `engine: "claude"` on `S.LlmLint` to run Claude Code against the
changed files. Declare the base revision with `S.gitDiff("origin/main")`
and limit the review to the files in `include`. The CLI receives the
matching files and any additional context you specify.

### Codex

Set `engine: "codex"` on `S.LlmLint` to review a diff with the Codex CLI.
Choose a model, write a rubric and set `failOn` to the lowest severity
that should fail the check. The CLI receives the selected files and context.
