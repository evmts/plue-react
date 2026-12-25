---
title: "Installation"
description: "Install @smthrs/flows and a platform package from npm, the Node and effect requirements, the import forms, the platform package each runtime needs, and when to depend on individual engine packages instead."
sidebar:
  order: 1
---

## Install the package

```bash
npm install @smthrs/platform-node@1.0.0-rc.29 @smthrs/flows@1.0.0-rc.29 effect@4.1.1
```

`@smthrs/flows` is the engine and imports no platform code. A program that runs
flows also installs the host for its runtime, `@smthrs/platform-node` on Node.

npm 11 ends the install with an `install-scripts` warning naming `esbuild`.
Leaving it unapproved is safe: npm installs esbuild's platform binary as an
ordinary dependency, and `SandboxedFlow` bundles without the script.

With pnpm 11, approve `esbuild`'s install script after adding the packages:

```bash
pnpm add @smthrs/platform-node@1.0.0-rc.29 @smthrs/flows@1.0.0-rc.29 effect@4.1.1
pnpm approve-builds esbuild
```

pnpm 11 holds versions published within 24 hours behind `minimumReleaseAge`.
An exact version records an exception under `minimumReleaseAgeExclude` in
`pnpm-workspace.yaml` when needed.
pnpm 11 also exits with `ERR_PNPM_IGNORED_BUILDS` until you allow or deny
`esbuild`'s install script; `approve-builds` records the choice in
`pnpm-workspace.yaml`.

`@smthrs/flows` installs the twenty engine packages it re-exports.
[`@smthrs/platform-node`](../platform-node/docs/api.md) installs `@smthrs/flows`,
the Node SQLite driver `@effect/sql-sqlite-node`, and `esbuild`, which
`SandboxedFlow` uses to bundle a guest entry module. `effect` is a peer
dependency. Install it yourself, and name `@smthrs/flows` too, because your
program imports both directly and pnpm links only the packages a project
declares.

## Requirements

- Node.js 22.19.0 or later, which also runs a `.ts` file directly, with no build
  step. Durable execution is tested on Node.js 22.19+ and Bun 1.4+; `engines`
  requires Node `>=22.19.0`.
- [jj](https://jj-vcs.github.io/jj/latest/install-and-setup/) 0.39.0 or later
  on `PATH`, or `SMITHERS_JJ_PATH` naming the binary, for the steps that use
  it: a compensable step, which the engine snapshots before each attempt; a
  time-travel fork, which adds a jj workspace for the child run; a rewind that
  restores files, because it crosses a compensable step or sets `wholeRepo`;
  and an action that calls `Jj`. A rewind over sealed steps alone needs no jj.
  A compensable step's workspace must also be a jj repository (`jj git init`).
  Every `NodeRuntime` and `BunRuntime` host starts without jj. The first step
  that needs jj runs `jj --version` and fails with `No jj on PATH` when there
  is none. On macOS, `brew install jj`; the linked page covers Linux and
  Windows.
- [`effect`](https://effect.website) matching `^4.1.1`, as a peer dependency
  (tested on `4.1.1`). This is an Effect library throughout: a flow's payload
  and result are Effect schemas, an action's implementation is an `Effect`, and
  a host is a `Layer`. Install one `effect` in the consuming project so the
  service tags and schemas this package exports are the same classes your
  project constructs.

The package ships as ESM and CommonJS with TypeScript declarations.

## Import forms

The root entry point is the barrel. Authoring names are flat and infrastructure
packages are namespaces:

```ts
import { Action, Engine, Flow, Interpreter, Journal, Kernel } from "@smthrs/flows"
```

The runtime core, `Runtime`, consumes injected services. Import the Node
runtime and sandbox composition from the platform package's root:

```ts
import { NodeRuntime, SandboxedFlow } from "@smthrs/platform-node"
```

Import the Bun runtime from `@smthrs/platform-bun`.

Two subpath forms are blocked in the export map and are not public:
`@smthrs/flows/internal/*` and `@smthrs/flows/*/index`.
`@smthrs/flows/package.json` is exported.

## Platform packages

The root entry point imports no platform, for the same reason `effect`'s own
index does not re-export `@effect/platform-node`: one import must not resolve
`node:child_process`, ZenFS, and Bun at once. A platform is reached through its
own package:

| Runtime           | Runtime export                         | Platform package                                                    |
| ----------------- | -------------------------------------- | ------------------------------------------------------------------- |
| Node.js           | `NodeRuntime`                          | [`@smthrs/platform-node`](../platform-node/docs/api.md)             |
| Bun               | `BunRuntime`                           | [`@smthrs/platform-bun`](../platform-bun/docs/api.md)               |
| Browser tab       | `BrowserRuntime`, `BrowserEngine`      | [`@smthrs/platform-browser`](../platform-browser/docs/api.md)       |
| Cloudflare Worker | `CloudflareRuntime`, `ExecutionObject` | [`@smthrs/platform-cloudflare`](../platform-cloudflare/docs/api.md) |

`@smthrs/platform-node` supplies the Node host, containment, process reaping,
and the liveness probe. It carries its own copy of
`@effect/platform-node` and installs the SQLite driver `@effect/sql-sqlite-node`,
so a Node program adds no `@effect/*` package of its own. The
[Bun](#bun-durable-execution) section has the Bun line.

Test doubles are reached through their own packages:
`@smthrs/testing/TestHost`, `@smthrs/database/node/NodeDatabase`,
`@smthrs/journal/test/TestJournal`.

## Bundling for a browser is not durable execution

The root entry point bundles for a browser and for a Cloudflare Worker, and so
does every package root it re-exports. What bundles is the engine with no host:
you can declare flows, read a plan, and decode a journal event anywhere.

Durable execution is a different claim: it needs a host, a SQL store, and the
platform package that binds them. Durable execution is tested on Node.js 22.19+
and Bun 1.4+; `engines` requires Node `>=22.19.0`. The browser and Cloudflare
hosts carry their own evidence in their packages. The native compositions live
in the platform packages precisely so importing the root never opens
`node:sqlite`.

## When to depend on individual packages instead

The barrel is a convenience, not a seam. A library published to other consumers
usually wants the narrower dependency: depend on
[`@smthrs/flow`](../flow/docs/api.md) alone to declare flows and actions, or on
[`@smthrs/engine`](../engine/docs/api.md) and
[`@smthrs/engine-store`](../engine-store/docs/api.md) to execute them. Reach for
`@smthrs/flows` in the program that composes the whole engine, which is where
one dependency saves you twenty.

Install an individual package the same way, for example
`npm install @smthrs/flow@1.0.0-rc.29 effect@4.1.1`.

## Use PostgreSQL

SQLite is the default. To keep the durable stores in PostgreSQL instead,
install the optional adapter:

```bash
npm install @effect/sql-pg@4.1.1
```

Then set `SMITHERS_POSTGRES_URL` to a `postgres://` connection string, or pass
one as the `filename` of `NodeRuntime.layerHost` from `@smthrs/platform-node`.
`SMITHERS_BACKEND=sqlite` keeps a filename on SQLite even when `SMITHERS_POSTGRES_URL` is set.
[SQLite and PostgreSQL](../database/docs/concepts/sqlite-only.md) covers the
schema each store gets and the role permissions the adapter needs.

## Next step

Stand a durable runtime up and run a flow on it in the
[Quickstart](./quickstart.md).

## Bun durable execution

```bash
bun add @smthrs/flows@1.0.0-rc.29 @smthrs/platform-bun@1.0.0-rc.29 effect@4.1.1
```

`@smthrs/platform-bun` carries its own copy of the Effect Bun and Node platform
adapters, and the Bun database opens `bun:sqlite` itself, so a Bun program adds
no `@effect/*` package of its own.

Then import `BunRuntime` from `@smthrs/platform-bun`. Its `layerHost`, `layer`,
`make` and `storage` compositions share the engine with Node's `NodeRuntime`. See
[runtime portability](./concepts/runtime-portability.md).
