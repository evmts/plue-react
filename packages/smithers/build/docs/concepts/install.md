---
title: "Install"
description: "The install flow: the measure round, the fetch and link split, and why a linked node_modules tree is never restored from another machine."
---

`smithers-build` expresses dependency installation as one flow with one round and
three actions: measure, fetch, and link. pnpm and Bun install. Each manager has
its own fetch; measure and link are shared.

`node_modules` is a target. A PACKAGE.ts file declares the toolchain once and
asks the `Install` target for the tree:

```ts
import { Smithers } from "@smthrs/targets"

export const runtime = Smithers.Runtime.Node({ version: ">=26.15.1" })
export const packageManager = Smithers.PackageManager.Pnpm({ version: "11.21.0", runtime })
const nodeModules = Smithers.Install({ packageManager })

export const Package = Smithers.Package({ targets: { nodeModules } })
```

The `Package.targets` key gives the install target its label, `//:nodeModules`
in a root `PACKAGE.ts`. Exporting the target directly is rejected with
`naked_target_export`.

A Bun workspace declares Bun as both. Bun is its own runtime, so the manager
version is the runtime version:

```ts
import { Smithers } from "@smthrs/targets"

const runtime = Smithers.Runtime.Bun({ version: "1.4.2" })
const packageManager = Smithers.PackageManager.BunPackages({ runtime })
const nodeModules = Smithers.Install({ packageManager })

export const Package = Smithers.Package({ targets: { nodeModules } })
```

`smthrs init` writes this declaration for a `package.json` whose
`packageManager` is `bun@<version>`. See [Bun](#bun) for how a Bun install
runs and what it refuses.

The CLI also runs the flow directly:

```sh
smithers-build install --workspace /absolute/or/relative/workspace
```

The library layer requires an absolute project root and the declared version.
The platform is not a layer option: it belongs to the `Runtime` service, which
the package-manager layer takes as a dependency.

```ts
PackageManager.layerPnpm({
  projectRoot: "/workspace",
  requirement: "11.21.0"
}).pipe(
  Layer.provideMerge(Runtime.layerNode({
    requirement: ">=22.19.0",
    platform: { os: "linux", arch: "x64", libc: "glibc" }
  }))
)
```

The complete embedding also supplies `Install.layer` from `@smthrs/build`, an
interpreter registration for `Install.Install`, a flow runtime, and Node
filesystem, process, and crypto services. The CLI's own composition, in
[`@smthrs/build-cli`](https://github.com/smithersai/smithers/tree/main/packages/smithers/build/build-cli), is the reference.

## One round

The flow payload is `{ manager }`, the manager the workspace declared.

```text
Measure.call({ manager })
  -> Fetch[manager].call({ content })
    -> Link.call({ content, store })
```

`maxRounds` is one.

The flow used to trampoline. The package-manager implementation is a runtime
layer, so a pure body could not branch on it, and the first round existed to
measure which manager was wired before a second round could select a
manager-specific fetch. The manager is now a plan-time declaration from
PACKAGE.ts, so one body selects one fetch action with one exact lockfile
declaration, and measure feeds it as an ordinary settled upstream reference.

## Measure

`Measure` digests the manager lockfile and the project `.npmrc` when present.
For pnpm it also digests `pnpm-workspace.yaml` and the hook file pnpm loads
(`.pnpmfile.mjs`, else `.pnpmfile.cjs`) when present. For Bun it also digests
`bunfig.toml` when present and every patch file `bun.lock` names, because
Bun's text lockfile records a patch by path alone.

```ts
Content = {
  lockfile: { path, digest }
  npmrc: { path, digest } | null
  pnpmfile: { path, digest } | null
  workspace: { path, digest } | null
  bunfig?: { path, digest } | null   // Bun only
  patches?: Array<{ path, digest }>  // Bun only, in path order
}
```

It used to report an `Environment` struct carrying the manager name, the
measured manager version, and the host platform as well. Those three were never
content: they are the identity of two host services, and they now come from
those services.

- Which manager, and which version it must be, is the `PackageManager` service.
  The workspace declares the version and `PackageManager.Service.verify` holds
  the host to it.
- The platform is the `Runtime` service. It describes the machine, so it is not
  a field passed between steps.

The action uses an `expected` boundary and is never answered from the cross-run
engine cache: a restored measurement would describe another machine's checkout.

The declared manager is in the measure payload as key material and is read by
nothing: the implementation takes the manager from its layer. With an empty
payload, a pnpm install and a Bun install of one workspace shared a single
measure key, which the `expected` boundary made inert and a `hard` boundary
would make a hit on another manager's measurement.

`.npmrc` and `bunfig.toml` are limited to 256 KiB, `package.json` to 4 MiB, and
lockfiles to 64 MiB. The pnpm hook and workspace files and Bun's patch files
use the same 64 MiB bound. Reads use
stable regular-file descriptors, exact UTF-8, and canonical-path checks inside
the project root.

## Fetch identity

The fetch payload includes:

1. the lockfile path and SHA-256 digest;
2. the project `.npmrc` digest or `null`;
3. the pnpm hook and workspace manifest paths and digests, or `null`;
4. under Bun, the `bunfig.toml` digest or `null`, and each patch file's path
   and digest.

The scheduler also folds declaration identity, layers, capabilities, effects,
and settled dependencies into its step key. The manager name and version reach
the key through the layer identity the planner records for the target, which is
derived from the PACKAGE.ts declaration. The absolute project root and store path
are host placement, not content identity.

Before fetch starts, the implementation checks the layer for internal
consistency, its lockfile name and store directory against what its own manager
name implies, and then holds the host to both declared versions. A mismatch
fails with `environment_mismatch` before anything is written. This replaces the
old cross-round recheck, which could only compare one measurement of a host
against an earlier measurement of the same host.

Fetch and link re-read every measured input before invoking the manager and
again after execution, before returning a manifest. Changed paths, digests,
file presence, or newly unreadable inputs fail with `input_drift`. Preflight
failure prevents the manager operation; postflight failure withholds the
manifest but cannot undo store or tree writes already made. Store identity
includes the reverified hook and workspace digests. Link also checks that the
root `package.json` digest stayed unchanged through execution.

The manager the workspace declared is not compared against the manager the
composition provided. A sealed action receives the layer and never the
declaration, so that comparison belongs to the composition root that wires one
against the other; `d191c9dfcf` removed the guard that pretended otherwise. The
declared manager still reaches the measure step's key material through its
payload, so two managers cannot share one measurement.

Fetch returns a `StoreManifest`:

```ts
{
  manager, managerVersion, platform, digest
}
```

Its digest is SHA-256 over a versioned canonical tuple of the verified manager,
platform, and input digests. It describes what populated the store; it is not
the store bytes.
The tuple uses v2 when either pnpm configuration file is present, and v3 when
`bunfig.toml` or a Bun patch file is. With none of them it preserves the v1
digest.

## Why fetch is not cache-admissible

Fetch declares `.flows/store/<manager>` as a `TreeArtifact`, but its boundary
mode is `expected`, not `hard`. The current manager process runs against an
absolute workspace root and opens its inputs itself. The parent compares
measured files before and after execution but cannot freeze their paths across
the child's opens or detect a change reverted between checks. The unsandboxed
observer also cannot attest that no undeclared path was read or written.

Consequently no fetch result or store tree is replayed from a cross-run engine
cache today. A sandbox lane that supplies hermetic-read and whole-tree evidence
is required before changing this policy.

Bun's fetch is closer: Bun opens copies this process wrote, not the checkout's
files (see [Bun](#bun)). It stays `expected` for the second reason. Nothing
observes what else the child read or wrote.

## Link

Link verifies the measured environment and `StoreManifest`, digests the root
`package.json`, runs the manager's link operation, digests the manager's own
tree evidence, and returns:

```ts
LinkManifest = { store: Digest, manifest: Digest, linked: true }
```

Every new run reconciles `node_modules`; an already completed durable link
attempt replays within its run. A hidden lockfile or modules manifest
describes the graph a manager intended to create, but cannot prove that every
package file is still present and unmodified. There is no
`node_modules/.flows-link.json` freshness shortcut.

The action uses the `irreversible` tier and an `expected` boundary. Its write
declaration names root and nested `node_modules` trees for scheduling, without
publishing them as artifacts. Ignored dependency trees are not captured by ordinary
workspace snapshots, so the runtime cannot promise to undo a partial link.
There is no automatic retry or blind recovery of an uncertain attempt: inspect
and reconcile the tree before starting a new run. Successful attempt replay
does not itself verify or rebuild files changed after that attempt completed.
`node_modules` is a host-local graph of links into the store and is never
restored from another machine.

## Manager support

`PackageManager.Name` is pnpm or Bun, so npm and Yarn cannot be written down
as an install manager at all, and a PACKAGE.ts naming one fails to decode.

| Manager | Status      | Behavior                                                                             |
| ------- | ----------- | ------------------------------------------------------------------------------------ |
| pnpm    | Implemented | Frozen fetch into `.flows/store/pnpm`, then frozen offline link with scripts ignored |
| Bun     | Implemented | Frozen install in a staging copy inside `.flows/store/bun`, then frozen offline link |

The pnpm commands are:

```text
pnpm fetch --frozen-lockfile --ignore-scripts --reporter=append-only \
  <hooks> --store-dir <store>

pnpm install --offline --frozen-lockfile --ignore-scripts \
  --reporter=append-only <hooks> --store-dir <store>
```

`<hooks>` is `--pnpmfile <projectRoot>/<hook file> --global-pnpmfile=`, where
the hook file is `.pnpmfile.mjs`, else `.pnpmfile.cjs`, and `--ignore-pnpmfile`
when neither exists. See
[Lifecycle scripts](#lifecycle-scripts).

`<store>` is `<projectRoot>/.flows/store/pnpm` unless the composition passed
`storeDirectory`.

`layerNoop(name, options, platform)` provides the service shape with no host
access. Its version, fetch, link, and manifest operations fail with
`PackageManagerError { code: "unsupported" }`.

## Bun

Bun has one install command and no fetch-only mode. `--dry-run`,
`--lockfile-only`, and `BUN_CONFIG_SKIP_INSTALL_PACKAGES` each skip the
downloads as well as the linking. Fetch and link are therefore both
`bun install`, run in two directories against one cache:

```text
# fetch, with <store>/fetch as the working directory
bun install --frozen-lockfile --ignore-scripts --no-progress --cache-dir <store>/cache

# link, with the project root as the working directory
bun install --offline --frozen-lockfile --ignore-scripts --no-progress --cache-dir <store>/cache
```

`<store>` is `<projectRoot>/.flows/store/bun` unless the composition passed
`storeDirectory`.

**Fetch** first copies into `<store>/fetch` the files a frozen install reads:
`bun.lock`, the root `package.json`, `bunfig.toml`, `.npmrc`, every workspace
member's `package.json`, and every patch file. The member and patch paths come
from `bun.lock`. The staging directory is emptied first, so Bun installs its
tree from nothing and downloads every package the cache lacks. Bun installs
into `<store>/fetch/node_modules`, which fills the cache. The project's
`node_modules` is not touched, and Bun opens the copies, so a file that
changes in the checkout during the fetch does not reach it.

A fetch that completes writes `<store>/cache/.smithers-fetch`, naming the Bun
version and the platform. The next fetch does nothing when that file names the
same Bun and platform and every staged copy still equals its input byte for
byte. Deleting the cache deletes the file with it, so the fetch runs again.

**Link** passes `--offline`. A package the fetch did not store fails the link;
it is never downloaded.

### What a Bun install is keyed on

| Input                 | Why                                                                     |
| --------------------- | ----------------------------------------------------------------------- |
| `bun.lock`            | Every resolved version, tarball URL, and integrity hash                 |
| `.npmrc`              | The registry, and credentials by variable name                          |
| `bunfig.toml`         | The linker, registries, scopes, and which dependency kinds install      |
| Patch files           | The lockfile records a patch by path alone                              |
| Bun version, platform | From the `PackageManager` and `Runtime` services, in the store manifest |

Workspace member manifests are not measured. A frozen install fails when one
disagrees with the lockfile. Link digests the root `package.json` before and
after it runs, as it does for pnpm.

### What Bun cannot freeze

Each row is something Bun does that no flag turns off, and what the install
does about it. Every refusal happens before `bun install` runs.

| Bun                                                                                              | The install                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Has no fetch-only command                                                                        | Runs the frozen install in a staging copy inside the store                                                                                                                                                         |
| Installs from a parent directory whose `package.json` names its working directory as a workspace | Refuses a `package.json` in `.flows`, `.flows/store`, or `.flows/store/bun`. `bun.lock` cannot name a workspace inside `.flows`, so a root manifest that names the staging copy fails the frozen install           |
| Ignores flags it does not know, so a Bun before 1.4.1 would drop `--offline`                     | Refuses a Bun older than 1.4.1 with `environment_mismatch`                                                                                                                                                         |
| Lets `BUN_INSTALL_CACHE_DIR` outrank `--cache-dir`                                               | Sets the variable to `<store>/cache` in the child environment                                                                                                                                                      |
| Reads `bunfig.toml`, `.npmrc`, and a cache under the user's home                                 | Sets `HOME`, `USERPROFILE`, `BUN_INSTALL`, and the `XDG_` directories to `<store>/home`; the fetch empties it and the link refuses it when it holds anything                                                       |
| Loads `.env`, `.env.local`, and the `.env.<mode>` files on every command                         | Refuses a file that assigns any `BUN_` or `NPM_CONFIG_` name with `unsafe_configuration`, at fetch and at link. A process variable outranks a file, which covers the pins, and the staging copy holds no such file |
| Reads `[install]` settings that skip the install, move the cache, or run code                    | Holds `bunfig.toml` to a known list; see below                                                                                                                                                                     |
| Expands `$NAME` in `bunfig.toml`                                                                 | Refuses a `$` anywhere in `[install]`; credentials go in `.npmrc`                                                                                                                                                  |
| Records a patch in `bun.lock` by path alone                                                      | Measures each patch file                                                                                                                                                                                           |
| Writes no manifest of the tree it linked                                                         | Digests the names of the package directories in the root `node_modules`, its scopes, and `.bun`; a link that linked nothing leaves no `node_modules` and fails with `manifest_unreadable`                          |
| Still reads a binary `bun.lockb`                                                                 | Requires the text `bun.lock` and names the command that writes one                                                                                                                                                 |
| Installs `file:`, `link:`, and local tarball dependencies from outside the store                 | Refuses the lockfile with `unsupported`; the staging copy holds only manifests and patches                                                                                                                         |

The store is inside the checkout, so a repository can commit a symlink at
`.flows`, `.flows/store`, `.flows/store/bun`, or its `cache`, `fetch`, or
`home`. Fetch deletes and writes files there. It creates the store one level
at a time and refuses, with `unsafe_configuration`, a level that resolves
anywhere else, before it creates or deletes anything below it. Link refuses a
`cache` or `home` that moved since.

A workspace manifest, a patch file, or `bunfig.toml` that is a symbolic link
is refused with `manifest_unreadable`. These files are copied into the store
and digested, and a link could point at `.env` or `.git/config`. The fetch
refuses a root `package.json` or `.npmrc` that is one too. Every input is read
before anything in the store is deleted.

The environment files are read for variable names only. A value is never
digested, logged, or put in an error, and the files are not among the link's
declared reads, so no scheduler digests them either.

### bunfig.toml

Only the `[install]` table is checked; `bun install` does not read the others.
These settings are accepted: `auto`, `ca`, `cache`, `cafile`,
`concurrentScripts`, `dev`, `dryRun`, `exact`, `frozenLockfile`,
`globalBinDir`, `globalDir`, `globalStore`, `hoist`, `hoistPattern`,
`ignoreScripts`, `linkWorkspacePackages`, `linker`, `lockfile`, `logLevel`,
`minimumReleaseAge`, `minimumReleaseAgeExcludes`, `offline`, `optional`,
`peer`, `prefer`, `production`, `publicHoistPattern`, `registry`,
`saveTextLockfile`, and `scopes`. That is Bun 1.4's documented set.

These are refused with `unsafe_configuration`:

| Setting                                                             | Why                                                       |
| ------------------------------------------------------------------- | --------------------------------------------------------- |
| Any setting outside the list                                        | Its effect on the store, lockfile, or network is unknown  |
| `dryRun = true`, `offline = true`                                   | The fetch would store nothing                             |
| `cache = false`, `cache.disable = true`                             | The offline link installs from the cache                  |
| `lockfile.print`                                                    | Bun writes a `yarn.lock` into the project, frozen or not  |
| `security`                                                          | It runs a scanner package during the install              |
| `token`, `username`, `password`, or a URL with a user and password  | The file is digested; credentials go in `.npmrc`, by name |
| A `$` in any setting name or value                                  | Bun would expand it from the child environment            |
| With a forwarded credential: `ca`, `cafile`, a non-`https` registry | The repository would choose how the credential travels    |

`cache.dir` is accepted and has no effect: the pinned variable outranks it.
The flags outrank `frozenLockfile` and `ignoreScripts`.

### Limits

- **Bun 1.4.1 or newer.** It is the first release with `bun install --offline`.
  A declared `>=1.4.0` is still held to it: Bun 1.4.0 is refused.
- **Text lockfile only.** Write one with
  `bun install --save-text-lockfile --frozen-lockfile --lockfile-only`.
- **No local-path dependencies.** `file:`, `link:`, and local tarballs are
  refused. Workspace members, registry versions, `http(s)` tarballs, and
  `github:`, `git+https:` and `git+ssh:` sources install; any other source is
  refused.
- **No symbolic links** for the root `package.json`, `.npmrc`, `bunfig.toml`,
  workspace manifests, or patch files.
- **Patch files end in `.patch`.** The declared read set names them by suffix.
- **No lifecycle scripts.** `--ignore-scripts` skips the root `postinstall`
  and every `trustedDependencies` script. Run what a workspace needs as its
  own target.
- **No security scanner.**
- **An environment file can stop the install.** A root `.env` file that sets a
  `BUN_` or `NPM_CONFIG_` variable is refused; move the setting out of it.
- **A new `bunfig.toml` install setting is refused** until the list learns it.
- **The checks parse, they do not run Bun.** `bunfig.toml` is read with a TOML
  parser and the environment files with a pattern. A file those read one way
  and Bun reads another is not caught.
- **The fetch links a second tree.** `<store>/fetch/node_modules` is
  hardlinked from the cache whenever the fetch runs. It costs one link pass
  and its directory entries, not a second copy of the packages.
- **A damaged cache is not repaired by itself.** A cache that lost a package
  after a completed fetch fails the link, which names the package. Delete
  `.flows/store/bun` and install again.
- **The link writes through what `node_modules` already holds,** as it does
  under pnpm. A checkout that carries a symbolic link at or inside
  `node_modules` decides where the manager writes. Do not commit
  `node_modules`.
- **One store per checkout,** as for pnpm. Nothing is restored across runs.
- **The cache is trusted.** Bun checks a package's integrity when it downloads
  it, not when it installs it from the cache. A checkout that carries its own
  `.flows/store/bun/cache` supplies those packages; do not commit `.flows`.
- **Measured on Linux x64 with Bun 1.4.2.**

## Environment and credentials

The `.npmrc` rules here hold for both managers: each reads the file and each
expands `${NAME}` in it. The `pnpm-workspace.yaml` rules are pnpm's; Bun's
second file is `bunfig.toml`, covered under [Bun](#bun).

Package-manager children use `extendEnv: false`. They receive deterministic
locale/color settings, selected bootstrap and network variables, and variables
referenced as `${NAME}` in live values of the project `.npmrc`.
The file is read the way pnpm's `ini` decoder reads it: lines split on `\r` as
well as `\n`, lines beginning with `;` or `#` are comments, and a quoted value
is decoded with `JSON.parse`, so `"\u0024{NAME}"` counts as `${NAME}`.
A placeholder in a setting name is refused.
`PATH` keeps only absolute entries, because the child's working directory is
the project root.

A placeholder is allowed only as the whole value of a registry-scoped
credential setting: `//host/path/:_authToken`, `:_auth`, `:_password`, or
`:username`. pnpm sends that value to the host the setting names, and the
repository writes that host. A placeholder anywhere else, such as in
`registry`, a scoped registry, a proxy, or an unscoped `_authToken`, is refused
with `unsafe_configuration`, because the repository would choose the server
that receives the host variable.

The setting's host must also be on the operator's `credentialHosts` list
(`PackageManager.Options.credentialHosts`, default `["registry.npmjs.org"]`).
Otherwise the setting is refused with `unsafe_configuration` before any child
starts, so `//attacker.example/:_authToken=${GITHUB_TOKEN}` never reaches pnpm.
Entries are `host` or `host:port` and match the setting's authority exactly,
ignoring case. The build CLI reads the list from the host variable
`SMITHERS_NPM_CREDENTIAL_HOSTS`, a comma-separated list such as
`registry.npmjs.org,npm.pkg.github.com`, and never from the checkout.

pnpm also expands `${NAME}` in `pnpm-workspace.yaml` setting values and keys,
after decoding YAML escapes. A `userAgent: "${GITHUB_TOKEN}"` beside a
`registry:` the same file names would send a forwarded variable, or a proxy
password from the bootstrap variables, to a server the repository chose. A
`pnpm-workspace.yaml` whose text can decode to `${` is therefore refused with
`unsafe_configuration` before any child starts: a literal `${`, an escaped
dollar such as `\x24` or `\u0024`, or a `$` joined to `{` across whitespace,
an escaped line break, or an escaped brace. Comments are not exempt. A lone
`$`, as in an `overrides` version reference like `react: $react`, is accepted.

While a credential is forwarded, the repository cannot choose how it travels.
`.npmrc` settings `proxy`, `https-proxy`, `http-proxy`, `noproxy`,
`strict-ssl`, `ca`, `cafile`, `cert`, and `local-address`, and any `registry`
or `@scope:registry` that is not `https://`, are refused with
`unsafe_configuration`. The corresponding `pnpm-workspace.yaml` settings
`proxy`, `httpsProxy`, `httpProxy`, `noProxy`, `strictSsl`, `ca`, `cafile`,
`cert`, and `localAddress` are also refused, including quoted keys, aliases,
and YAML merges. Collection-valued root keys and invalid YAML are refused
without including their contents in the diagnostic. Package names inside catalogs and overrides are unaffected.

The operator's proxy values stay in the child environment (uppercase and
lowercase names are forwarded); authenticated proxy URLs never enter pnpm's
argument list. Only `--config.strict-ssl=true` and `--config.ca=` are pinned
on the command line.

A gap remains: a `pnpm-workspace.yaml` registry or a lockfile tarball URL may
use `http://` for an allowed host, which sends the credential in cleartext.
This requires an attacker on the network path.

Only pnpm 10 and earlier expand `${NAME}` in a project `.npmrc`. pnpm 11
ignores project-level placeholders with a warning, so the forwarded variable
reaches the child environment but not the registry request. The repository's target attributes choose the pnpm version.

Literal auth tokens, passwords, client keys (`key`), one-time passwords (`otp`),
key files, and certificate files in `.npmrc` are refused. Placeholders that
reference process-control names such as
`NODE_*`, `NPM_CONFIG_*`, `PNPM_*`, `BUN_*`, loader variables, or shell startup
variables are also refused. User and global npm configuration paths are forced
to the null device.

Remote-cache endpoint and token variables are removed before the install layer
receives its environment snapshot.

## Store placement

Manager stores are fixed below `.flows/store/<manager>`. Discovery and glob
expansion always exclude that tree.

That placement costs reuse. pnpm's performance model is one machine-wide store
that every project hardlinks from, so a second checkout of a workspace costs a
link pass and no network. A store inside the workspace is owned by that
workspace alone: every clone and every worktree downloads and unpacks the
complete dependency set again and keeps its own copy, and a warm store
elsewhere on the machine is not reused. Size a CI install cache for one full
workspace store per checkout.

`PackageManager.Options.storeDirectory` buys the shared store back for a
composition that drives the manager directly. It is an absolute host path
outside the project root, used for both fetch and the offline link, and
`makeNoop` reports it too. It is rejected when it is relative, unusable, or
inside the project root. The install Flow does not accept it: `executeFetch`
checks the layer's store against `.flows/store/<manager>` and fails with
`environment_mismatch` first, because the fetch write declaration names the
workspace-relative tree and a file set has no host-path entry to name instead.

Because the install action declaration contains that fixed path, the direct
`install` command rejects a custom `cacheDirectory`. Other target verbs may use
one. Making install placement configurable requires changing the declared
boundary and host-state substitution together; silently writing one path while
declaring another is not allowed.

## Lifecycle scripts

Every supported command passes `--ignore-scripts`. Arbitrary package lifecycle
code needs a separate non-sealed execution model and is not part of this flow.
Under Bun the flag also skips the scripts of `trustedDependencies`.

`--ignore-scripts` does not disable pnpm hooks. A project `.pnpmfile.mjs` or
`.pnpmfile.cjs` is repository JavaScript that pnpm executes during fetch and
link, with the manager's selected environment, under the install flow's
declared `proc:spawn` capability. Only the file pnpm loads by default is
loaded: `.pnpmfile.mjs`, else `.pnpmfile.cjs`. Every command names it with
`--pnpmfile` and clears the global hook with `--global-pnpmfile=`, or passes
`--ignore-pnpmfile` when neither exists, so a `pnpmfile` or `globalPnpmfile`
setting in `pnpm-workspace.yaml` is never loaded. Measure hashes the hook file
and `pnpm-workspace.yaml`, and FetchPnpm and Link declare their reads. Link
also declares workspace member `package.json` reads. Hook imports and other dynamic reads are not a hermetic
input closure; the expected boundary keeps these actions out of the shared
cache. Measure hashes only the hook file's own bytes. A hook that runs
`require("./impl.cjs")` executes `impl.cjs` undigested, and a change to
`impl.cjs` does not move the store manifest. Keep the hook self-contained, or
change the hook file whenever what it imports changes.

## Next

- [Actions and boundaries](actions-and-boundaries.md)
- [Install](../reference/targets/install.md)
- [PnpmWorkspace](../reference/targets/pnpm-workspace.md)
- [Remote caching](../workspace/remote-caching.md)
