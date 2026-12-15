---
title: "Configuration"
description: "Where the cache directory comes from, what lives inside it, the confinement policy, and why the directory is never key material."
---

A workspace declares where the CLI keeps its cache and target scratch files, and
the confinement its tool-running targets execute under. Both live in the
workspace declaration.

```ts
// .smithers/WORKSPACE.ts
import { Smithers as S } from "@smthrs/targets"

const packageJson = S.file("//package.json")

export const runtime = S.Runtime.Node({ version: ">=22.19.0" })
export const packageManager = S.PackageManager.Pnpm({ version: "11.21.0", runtime })
export const environment = S.Nix.Environment({ flake: S.file("//flake.nix") })

export const Workspace = S.Workspace("demo", {
  repository: "git+https://example.invalid/demo.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime,
  packageManager,
  nodeModules: S.Npm.NodeModules({ packageJson }),
  sandboxes: S.Sandboxes({ default: S.Sandbox.Bubblewrap() })
})
```

`sandboxes` names the confinement mechanisms available to targets. `default` is
the one a target uses when it asks for confinement without naming another:
`S.Sandbox.Bubblewrap()` on Linux, `S.Sandbox.Docker({ image })` where the
platform's own mechanism is not wanted, and `S.Sandbox.None()` to turn
build-target confinement off. See
[Hermeticity](../concepts/actions-and-boundaries.md#hermeticity).

`remotes` names the machines `smthrs ci --remote <name>` splits a run across.
Each entry is `S.Remote.Command({ machines, workdir, setup?, cli? })`: one argv
prefix per machine (`["ssh", "ci-1"]`, `["docker", "exec", "-i", "ci"]`, or `[]`
for this machine), an absolute directory on each machine, the shell commands
that prepare the shipped tree, and the words that start the CLI there:

```ts
remotes: S.Remotes({
  boxes: S.Remote.Command({
    machines: [["ssh", "ci-1"], ["ssh", "ci-2"]],
    workdir: "/var/tmp/smthrs-ci",
    setup: ["pnpm install --frozen-lockfile"]
  })
})
```

`S.Remote.Http({ url, token, machines, limits?, workdir, setup?, cli? })`
reaches machines an HTTP service starts on demand, such as a Worker holding
Cloudflare containers. The pool size is `machines`. Only the coordinator
reads the `S.Secret` in `token`.

With the two machines above, run
`smthrs ci //... --remote boxes --workers 2 --jobs 4`. The coordinator
assigns another batch as each machine finishes. Each machine runs up to
four targets at once. A test runner can use additional threads within a
target. Omit `--workers` for a fixed split. The requested worker count
must fit the configured pool.

See
[Run CI on other machines](../../build-cli/docs/guides/run-ci-on-other-machines.md).
A module flow on the `smthrs` host reaches the same entries by name through
`Remotes` from `@smthrs/sandbox`, once its capabilities name `remote:acquire:<name>`; see
[Reach a declared remote from a flow](../../../flows/sandbox/docs/guides/reach-a-declared-remote.md).

Bubblewrap cannot expose host loopback without exposing the whole host network,
so Linux refuses `{ network: "loopback" }`; use `{ network: true }` only as an
explicit full-network opt-in. Targets that declare `services` must declare one
of those network postures themselves.

`S.Workspace` validates its options and performs no I/O, so evaluating the
module stays pure. For the full option list and every refusal, see
[the workspace reference](../reference/config.md).

## Precedence

Every command settles the cache directory before it reads or writes anything.

1. The `--cache-dir` flag.
2. The `cache` declaration in `WORKSPACE.ts`.
3. `.flows`.

The flag may name any directory; a declaration may only name one inside the
workspace, or ask for `outside: true`.

- A workspace-relative flag or declared directory is validated the same way: an
  absolute path, a `..` segment, or an empty value fails the command.
- A flag that is an absolute path, or a relative path that starts with `..`, names
  a directory outside the workspace. A relative path is read from the workspace
  root, not the current directory.
- `S.Cache({ directory, outside: true })` asks the machine to place the
  directory under its user cache directory, at
  `<user cache directory>/smithers/<name>-<hash>/<directory>`. See
  [the workspace reference](../reference/config.md#keep-the-cache-outside-the-checkout).

```bash
smithers-build build //... --cache-dir .smithers-build-cache
smithers-build build //... --cache-dir "$RUNNER_TEMP/smithers"
smithers-build build //... --cache-dir ../state
```

An outside directory keeps the checkout exactly as git left it: a step that runs
`git status --porcelain --ignored`, `git clean -ndx`, or `ls -A` sees no
`.flows`. That is the reason to choose one on a CI runner or in a replay of
another repository's CI. The command creates it with its parents. A directory
that holds the workspace, such as `--cache-dir ..`, is refused, because clearing
the cache must never reach the checkout.

`smithers-build cache status` prints the resolved directory as an absolute path.
`smithers-build cache clear --yes` removes its result entries; to remove all of
its state, delete the directory.

Add an inside directory to your `.gitignore`. It holds replayable state that no
commit should carry.

## What lives in the cache directory

| Path                                      | Written by                                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `<cacheDirectory>/cache/<xx>/<key>.json`  | The result cache, one JSON file per stored target result                         |
| `<cacheDirectory>/cas/<digest>`           | The content store for captured outputs                                           |
| `<cacheDirectory>/plan`                   | Plan state, such as file digests and installed-tree measurements                 |
| `<cacheDirectory>/knip-<fingerprint>.mjs` | `DepsLint`, when its ignore lists are non-empty and the tool is knip             |
| `<cacheDirectory>/sandbox/<run>`          | A confined run's private temporary directory and home; removed when the run ends |

Everything in the table, and every other file a run keeps in the cache
directory, follows the directory when it is outside the workspace. Files inside
it keep every check they have inside the workspace: the `cache` and `cas`
children must not be links that leave the directory. A confined run can write
its private temporary directory and home under an outside directory, and cannot
write the rest of it.

Package-manager stores are not controlled by this setting. They stay at
`.flows/store/<manager>` because fetch declares those fixed paths as
`TreeArtifact` boundaries. The `install` verb requires the default `.flows`
configuration; build, test, lint, docs, run, query, graph, and CI accept a
custom directory.

## Why the directory is not key material

The resolved cache directory is host state. It names where one machine keeps
replayable files, and two checkouts that configured it differently must still
agree on every content key.

Three mechanisms keep it out.

- **Discovery** drops the directory and the fixed `.flows/store` subtree from
  both the git listing and the fallback walk, even when the workspace does not
  ignore them.
- **Glob expansion** receives the resolved directory explicitly and refuses to
  descend into it. A `file()` declaration that resolves inside it expands to an
  empty file list.
- **Tool execution** never receives the real path in an action payload.
  `DepsLint` emits the constant token `{smthrs:cache-directory}` at plan time,
  and the exec layer substitutes the validated host directory into the argv and
  into each declared `env` value immediately before spawn. A target can set
  `env: { ZIG_LOCAL_CACHE_DIR: "{smthrs:cache-directory}/tools/zig/local" }`;
  the key holds the token, so two machines with different directories share
  one key.

A directory outside the workspace never matches a workspace path, so discovery
and glob expansion skip nothing for it.

## Next

- [Caching](caching.md)
- [Workspace reference](../reference/config.md)
- [Workspace structure](structure.md)
