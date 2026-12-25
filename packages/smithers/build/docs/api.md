---
title: "API reference"
description: "The three modules @smthrs/build exports: the Install flow and its actions, the PackageManager layer seam, and the Runtime seam that holds a host to the declared interpreter."
---

`@smthrs/build` exports three namespaces from its root:

```ts
import { Install, PackageManager, Runtime } from "@smthrs/build"
```

Each is also a subpath, so `@smthrs/build/Install` imports the same module. The
`internal/` subpath is not exported.

The three answer three questions: which interpreter the host runs, which package
manager does the work, and what the work is made of.

## Install

`Install.Install` is the flow. Its payload names the manager, its success value
is a link manifest, and its error channel is `PackageManagerError`:

```ts
import * as Install from "@smthrs/build/Install"

const flow = Install.Install // Flow<"smithers-build/install", { manager }, LinkManifest, PackageManagerError>
```

The body is pure. It records nodes and executes nothing, in one round, and the
manager is a plan-time value rather than a measured one, which is what lets the
body select exactly one fetch action statically.

### Actions

| Export      | Action id                           | What it does                                                                                                                                                                                  |
| ----------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Measure`   | `smithers-build/install/measure`    | Records the lockfile digest, the credential-free `.npmrc` digest, and each manager's configuration digests.                                                                                   |
| `FetchPnpm` | `smithers-build/install/fetch/pnpm` | Populates `.flows/store/pnpm` from `pnpm-lock.yaml`, staging pnpm's virtual store and metadata beneath `.flows/store/pnpm/fetch/node_modules` without modifying the project's `node_modules`. |
| `FetchBun`  | `smithers-build/install/fetch/bun`  | Populates `.flows/store/bun` from `bun.lock` with a frozen install in a staging copy under `.flows/store/bun/fetch`.                                                                          |
| `Link`      | `smithers-build/install/link`       | Reconciles `node_modules` from the populated store.                                                                                                                                           |

Every action uses an `expected` filesystem boundary, and none is admitted to a
cross-run engine cache. A package-manager child process cannot freeze its
lockfile and `.npmrc` across its own opens, and a linked tree is a graph of links
into a host-local store, so restoring one from another machine would produce a
tree pointing at nothing. `link` therefore always runs.

### Values and layers

| Export                                                     | What it is                                                                                                                                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Content`                                                  | The schema of what an install is keyed on: lockfile and `.npmrc` digests, pnpm's hook and workspace digests, and Bun's optional `bunfig` and `patches`.                                                           |
| `LinkManifest`                                             | The schema of the flow's success value.                                                                                                                                                                           |
| `payloadFields`                                            | The payload fields, `{ manager }`; `manager` is `"pnpm"` or `"bun"`.                                                                                                                                              |
| `executeMeasure`, `executeFetch`, `executeLink`            | The Effect implementations behind the three actions.                                                                                                                                                              |
| `MeasureLive`, `FetchPnpmLive`, `FetchBunLive`, `LinkLive` | One layer per action.                                                                                                                                                                                             |
| `layer`                                                    | All four merged, which is what an executor provides.                                                                                                                                                              |
| `Requires`                                                 | Type union of the Measure, FetchPnpm, FetchBun and Link action implementation requirements.                                                                                                                       |
| `InstallFlow`                                              | Type `Flow.Flow<"smithers-build/install", Schema.Struct<typeof payloadFields>, typeof LinkManifest, typeof PackageManager.PackageManagerError, Requires>`, the declaration made executable by the install layers. |

## PackageManager

`PackageManager.Service` is the two-verb contract every manager implements:
`fetch` populates the store, `link` materializes `node_modules`. `verify`
measures the host manager and fails when it does not satisfy the declared
`requirement`; both verbs call it first. Each live service instance lazily
memoizes its version probe and the validated `.npmrc` environment selection,
including failures. Every `verify` compares that measurement with the declaration.
Rebuild the layer to measure changes to the executable or project configuration.

On Windows the default resolves the first `pnpm.cmd` on the supplied environment's
`PATH` to adjacent `node_modules/pnpm/bin/pnpm.cjs`, then runs that file with the
runtime service's executable. No shell is used. An unresolved shim fails with
`environment_mismatch`; a native `executable` override supports other layouts.

`linkedTreeManifest` reports store identity, the root package manifest, and manager
metadata. It is not an installed-tree freshness or integrity proof.

```ts
import * as PackageManager from "@smthrs/build/PackageManager"

const layer = PackageManager.layerPnpm({
  projectRoot: "/abs/path/to/workspace",
  requirement: "11.21.0"
})
```

| Export                                                                                                                                                    | What it is                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PackageManager`                                                                                                                                          | The service tag, `smithers-build/PackageManager`.                                                                                                                                                            |
| `RegularFileOpen`                                                                                                                                         | Optional service; `open(path)` refuses all but a regular file and never waits on a FIFO. Without it reads use `FileSystem` and warn once. Node: `NodeHost.openRegularFile`.                                  |
| `Service`                                                                                                                                                 | The contract: `name`, `projectRoot`, `storeDirectory`, `lockfileName`, `platformSensitive`, `requirement`, `version`, `verify`, `fetch`, `link`, `linkManifest`.                                             |
| `Options`                                                                                                                                                 | Layer options: `projectRoot`, `requirement`, and optional `environment`, `timeoutMs`, `executable`, `storeDirectory`, `credentialHosts`.                                                                     |
| `makePnpm`, `layerPnpm`                                                                                                                                   | The live pnpm implementation.                                                                                                                                                                                |
| `makeBun`, `layerBun`                                                                                                                                     | The live Bun implementation: a frozen install in a staging copy inside the store, then an offline link.                                                                                                      |
| `minimumBunVersion`                                                                                                                                       | `"1.4.1"`, the first Bun with `bun install --offline`; an older host fails `verify` with `environment_mismatch`.                                                                                             |
| `bunfigName`                                                                                                                                              | `"bunfig.toml"`, Bun's project configuration file.                                                                                                                                                           |
| `bunfigDigest`                                                                                                                                            | `(projectRoot: string) => Effect<Digest \| null, PackageManagerError, FileSystem.FileSystem \| EffectDigest.Digest>`; hashes `bunfig.toml`, refusing a setting the install cannot run under.                 |
| `bunPatchDigests`                                                                                                                                         | `(projectRoot: string) => Effect<ReadonlyArray<{ path, digest }>, PackageManagerError, FileSystem.FileSystem \| EffectDigest.Digest>`; hashes each patch file `bun.lock` names, in path order.               |
| `StoreManifestInput`                                                                                                                                      | Type of the store manifest inputs: manager, managerVersion, nullable platform, lockfileDigest, nullable npmrcDigest, and each manager's optional configuration digests.                                      |
| `makeNoop`, `layerNoop`                                                                                                                                   | A service that satisfies the tag without touching a host, for tests.                                                                                                                                         |
| `PackageManagerError`, `ErrorCode`                                                                                                                        | The tagged error and its code union.                                                                                                                                                                         |
| `Name`                                                                                                                                                    | The manager union, `"pnpm"` or `"bun"`.                                                                                                                                                                      |
| `storeRoot`                                                                                                                                               | `".flows/store"`, the fixed store parent.                                                                                                                                                                    |
| `maximumNpmrcBytes`, `maximumLockfileBytes`, `maximumPackageJsonBytes`, `maximumVersionOutputBytes`, `defaultCommandTimeoutMs`, `maximumCommandTimeoutMs` | The bounds every read, version probe, and child process is held to.                                                                                                                                          |
| `maximumBunfigBytes`, `maximumEnvFileBytes`                                                                                                               | The bounds on `bunfig.toml` and on each `.env` file the Bun link scans.                                                                                                                                      |
| `Diagnostic`                                                                                                                                              | Schema/type alias of `Runtime.Diagnostic`, a bounded serializable host-failure description.                                                                                                                  |
| `Digest`                                                                                                                                                  | SHA-256 content digest schema/type.                                                                                                                                                                          |
| `StoreManifest`                                                                                                                                           | Schema/type: manager name, exact managerVersion, nullable platform and digest; describes fetch inputs, never package bytes.                                                                                  |
| `pnpmfileNames`                                                                                                                                           | Readonly default hook order: `.pnpmfile.mjs`, `.pnpmfile.cjs`; only the first present is selected.                                                                                                           |
| `pnpmfileOf`                                                                                                                                              | `(projectRoot: string) => Effect<(typeof pnpmfileNames)[number] \| null, PackageManagerError, FileSystem.FileSystem>`; locates the first supported hook.                                                     |
| `defaultCredentialHosts`                                                                                                                                  | Readonly registry-host allowlist, default `["registry.npmjs.org"]`, used when `Options.credentialHosts` is absent.                                                                                           |
| `storeManifestText`                                                                                                                                       | `(input: StoreManifestInput) => string`; canonical versioned tuple text: v1 with no manager configuration, v2 with pnpm's pnpmfileDigest or workspaceDigest, v3 with Bun's bunfigDigest or patches.          |
| `storeManifest`                                                                                                                                           | Same input as storeManifestText; returns `Effect<StoreManifest, never, Crypto>`, hashing that canonical text.                                                                                                |
| `linkedTreeManifest`                                                                                                                                      | `({ storeDigest, packageJsonDigest, managerEvidence }: digest fields) => Effect<Digest, never, Crypto>`; hashes metadata identity, not installed bytes.                                                      |
| `npmrcDigest`                                                                                                                                             | `(projectRoot: string) => Effect<Digest \| null, PackageManagerError, FileSystem.FileSystem \| EffectDigest.Digest>`; hashes the complete project .npmrc, refusing literal credentials. No file yields null. |
| `lockfileDigest`                                                                                                                                          | `(projectRoot: string, lockfileName: string) => Effect<Digest, PackageManagerError, FileSystem.FileSystem \| EffectDigest.Digest>`; bounded lockfile read and digest.                                        |
| `packageJsonDigest`                                                                                                                                       | `(projectRoot: string) => Effect<Digest, PackageManagerError, FileSystem.FileSystem \| EffectDigest.Digest>`; bounded root package.json read and digest.                                                     |

Bun has no fetch-only command. `layerBun` fetches by running a frozen install
in a staging copy inside the store and links with `bun install --offline`; the
[install concept](concepts/install.md#bun) lists what it pins and refuses.

## Runtime

`Runtime.Service` is the interpreter seam. It reports the declared
`requirement`, the host `platform` it was built for, the measured `version`, and
`verify`, which fails when the host does not satisfy the declaration. Each live
service instance lazily memoizes the interpreter version probe, including failures.
Every `verify` compares that measurement with the declaration; rebuild the layer
to measure a changed interpreter.

Within one Linux package graph execution, the CLI can reuse a successful
`node --version` check for the same requirement. It resolves the search path
again and checks that the selected file is still the running Node executable
via `/proc/self/exe`. A wrapper, a different interpreter, an ambiguous path
or missing procfs takes the normal probe. Failures are never shared across
targets. Package manager checks and target execution remain independent.

```ts
import * as Runtime from "@smthrs/build/Runtime"

const layer = Runtime.layerNode({
  requirement: ">=22.19.0",
  platform: { os: "linux", arch: "x64", libc: "glibc" },
  environment: process.env
})
```

| Export                                                   | What it is                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `Runtime`                                                | The service tag, `smithers-build/Runtime`.                                                                               |
| `Service`, `Options`                                     | The contract and its layer options.                                                                                      |
| `layerNode`, `layerBun`, `layerNoop`, `make`, `makeNoop` | Implementations.                                                                                                         |
| `satisfies`                                              | The comparator a declared requirement is checked with.                                                                   |
| `RuntimeError`, `ErrorCode`                              | The tagged error and its code union.                                                                                     |
| `Platform`, `Name`                                       | The host facts schema, and the runtime union `"node"` or `"bun"`.                                                        |
| `probeTimeoutMs`, `maximumVersionOutputBytes`            | The default probe deadline and maximum stdout bytes.                                                                     |
| `Diagnostic`                                             | Schema/type for bounded serializable host-failure diagnostics shared with PackageManager.                                |
| `lookupEnvironmentNames`                                 | Readonly `["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR"]`; the only environment names forwarded to a runtime version probe. |

`Options.environment` supplies the host environment. A version probe receives
only `PATH`, `PATHEXT`, `SYSTEMROOT`, and `WINDIR` from that record. When omitted,
the live service selects those names from `globalThis.process?.env` at
construction, or uses an empty environment on hosts without `process`.
Other ambient variables are never forwarded. Windows lookup is case-insensitive.

`Options.probeTimeoutMs` sets the version-probe deadline in milliseconds. It
must be an integer from 1 to 30,000 and defaults to `probeTimeoutMs` (30,000).
A deadline failure reports `code: "probe_failed"` and `did not finish within`.

`satisfies` accepts an exact version or one comparator (`=`, `>=`, `>`, `<=`,
`<`). It rejects compound ranges, unions, whitespace-separated terms, and
malformed suffixes as `unsupported_requirement`.
An exact stable pin rejects prereleases. An exact prerelease pin accepts only
the same numeric version and prerelease identity; build metadata is ignored.
For ordering comparators against a release bound, the measured prerelease and
build suffixes are ignored: `>=1.3.0` accepts `1.3.0-canary.2`. When the bound
names a prerelease, semver precedence breaks a tie on the release version:
`>=1.0.0-rc.2` rejects `1.0.0-rc.1` and accepts `1.0.0`.

## Related packages

The declarations these services are configured from live in
[`@smthrs/targets`](https://github.com/smithersai/smithers/tree/main/packages/smithers/build/targets), and the executor that provides the layers
lives in [`@smthrs/build-cli`](https://github.com/smithersai/smithers/tree/main/packages/smithers/build/build-cli). For the flow model itself, see
[`@smthrs/flow`](/api/flow); for the command line everything sits under, see
[`@smthrs/cli`](/api/cli).
