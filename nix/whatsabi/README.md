# WhatsABI with Smithers and Nix

This example targets [shazow/whatsabi at 2918184](https://github.com/shazow/whatsabi/tree/2918184f3945ba70bf46f8acbf57c55a55c63ca6).
Use a fresh checkout of that revision. Copy the two `.ts.in` files and `flake.nix.in` to its
root, removing the suffixes. Copy `affected.json.in` into
`.smithers/affected.json`. In `src/__tests__/env.ts`, make `describe_cached`
honor the same switch as `cached_test` so offline tests never need a
filter on suite names. Keep the existing function signature and replace
its body with

```ts
const suite = process.env["SKIP_CACHED"] ? describe.skip : describe
return suite(d, () => fn({ provider, env, withCache }))
```

Add the files to Git so the flake sees them.

```sh
git add PACKAGE.ts WORKSPACE.ts flake.nix src/__tests__/env.ts
git add -f .smithers/affected.json
nix flake lock
nix run .#export
git add -f .smithers/nix.json flake.lock
nix build
nix build .#esm .#cjs .#types
nix flake check
nix develop
```

Maintainers can regenerate the graph with `nix run .#export` even if it
is missing or stale. The first export downloads the pinned Smithers
workspace dependencies and caches the tool. Use
`nix run .#export -- --check` for a read-only comparison.
Rerun the exporter after changing the target declarations or lockfile.
Adding a tracked test, renaming a source or editing its contents needs no
export. The version 2 graph keeps globs live in Nix.

## Check an edit

Enter `nix develop` once. After each edit, run `smithers affected`. It prints
one JSON result and exits with a nonzero status on failure. The first call
builds all three formats and runs every offline test file. Later calls check
what changed since the last successful run in this checkout. An unchanged
checkout returns an empty `selected` list and emits zero files. The pass and
skip counts cover the whole suite, including reused results.

The worker stays warm for two idle minutes. It runs checks only on request.
If you want to rerun automatically on saves, use `smithers affected --watch`.
It checks the contents of source files and project configuration every 200 ms.
Stop it with Ctrl-C. No command reads stdin.

The only test declaration in `PACKAGE.ts` is

```ts
const offline = S.Vitest({
  deps: [deps],
  env: { SKIP_CACHED: "1" }
})
```

`nix flake check` runs the full offline suite. The worker reads the same
target through `"vitest": "//:offline"` in `.smithers/affected.json`.
Both use the existing timeout in `vite.config.ts`. The online provider
workflow leaves `SKIP_CACHED` unset and still runs those suites.

The shell provides `smithers affected` and `smithers nix export` from the
pinned flake. It links the immutable install into a fresh checkout. It
preserves local installs, skips networked setup scripts and leaves
`.env` alone. The full
`@smthrs/cli` also supports the command from this revision. The opt-in
[profile](affected.json.in) lists TypeScript projects, optional package
manifests and the Vitest target label. The existing `smithers affected <verb>`
target selector is independent of this profile.

Use a trusted checkout with locked dependencies, Unix sockets, source files
under `src/`, tests in `src/__tests__/`, root configuration and dedicated
output directories. The adapter rejects symbolic links below the source
directory, TypeScript inputs outside it (except dependencies), and
inherited configs outside the project root. It checks separate declaration
outputs too. After a lockfile change, re-export and re-enter the shell
or refresh your local install with `pnpm install --frozen-lockfile`.
The adapter compares pnpm's installed lock with the checkout. It cancels
a stalled check after two minutes. Set `timeoutMs` in the profile to
override the deadline. Changes
to configuration, installed package metadata or source membership start a
fresh check. A failed run discards the worker. Missing or modified outputs
trigger a rebuild. Clean obsolete generated files after deleting a source.
Avoid concurrent writers to the output directories.

The worker keeps three TypeScript compiler programs in memory. Each owns its
own syntax trees and declaration signatures. TypeScript selects affected
emits. Vitest 0.34.6 runs tests in isolated VM contexts and uses Vite's
runtime module graph to select importing test files. An unknown changed module
selects the full suite. These are file-level tests. A barrel import may
invalidate multiple files. This adapter assumes the example's tsconfigs,
ordinary static imports and no reads of undeclared runtime data. It is
separate from Nix target caching. Use clean builds as the reference.

## Run in a sandbox

For a persistent Docker container named `whatsabi-ci` with Nix flakes enabled
and the edited checkout at `/work`, configure the agent to run this after edits.

```sh
docker exec -w /work whatsabi-ci nix develop -c smithers affected
```

For repeated commands in the same box, save the development shell once
with `nix develop --profile /tmp/whatsabi-shell -c smithers affected`.
Then use `nix develop /tmp/whatsabi-shell -c smithers affected` in the box
to avoid re-evaluating the flake. Refresh the profile after changing pins.

Keep dependencies and generated files inside the container. The edit loop
runs wherever you launch it. For a clean package and offline check in that
container, run `docker exec -w /work whatsabi-ci nix flake check` and
`docker exec -w /work whatsabi-ci nix build`. For the full CLI's
`smithers ci //... --remote <name>`, see
[named remotes, including Cloudflare](../../packages/smithers/build/build-cli/docs/guides/run-ci-on-other-machines.md).

## CLI measurements

[Seven merged PRs](cli-results.jsonl) share the workflow at 2918184. On an
M3 Max with Node 26.5.0, offline build and test time averaged **3,098 ms
clean and 898 ms with the CLI** (3.45×). The five warm calls averaged
358 ms. Two lockfile changes required cold runs. For #234 the process took
342 ms, including startup, and reran only `proxies.test.ts`.

The CLI replay used [Smithers 226ad128](https://github.com/smithersai/smithers/commit/226ad1284f7d8f0587ddd796c48ab572e28d28db)
with the Vitest target and the `describe_cached` change applied to each
checkout. Each used a copy of its frozen install. The clean timings come
from the earlier runs on those revisions with the same tests selected by
name. All seven test inventories and generated outputs matched.

Each CLI measurement times one invocation through process exit. For warm
calls the previous invocation checked the exact first parent. The reference
is the mean of two clean runs per PR in opposite orders. Each run verifies
output paths and content hashes plus test names and outcomes. Timings exclude
installing dependencies, entering the dev shell, priming the worker and the
GitHub Actions provider matrix. The older in-process results below exclude
CLI startup too.

## Replay

Run `./flake.test.sh /path/to/configured-whatsabi` to build the package,
check that a new failing test reaches Nix without changing the ESM
derivation, and verify that editing a declaration requires a new export.
The script uses a disposable archive of the supplied repository's HEAD.

Set `example` to the absolute path of this directory.
Run `./replay.sh /path/to/whatsabi` from this directory with pnpm 11.22.0.
It uses temporary directories and needs the five merges and their first parents.
The replay uses `historical.json` for older commits that predate the helper fix.
The script fails on a lockfile change or deleted path in a pair. Set
`FIRST_ARM=first` to reverse which arm runs first. On macOS sandbox-exec
denies the test and compiler processes network access. On Linux run the
validation processes in an isolated environment. The dependency installation
uses the network. To test failure recovery and file watching, run
`SMITHERS_REPLAY_ROOT="$(pwd -P)" node --test "$example/affected.test.mjs"`
in a disposable copy of the configured checkout. It deliberately breaks files.
For the engine fault checks, copy `engine.mjs` and `inputs.mjs` from
`packages/smithers/bin/affected/` beside `faults.mjs` in that disposable
checkout and run `SMITHERS_REPLAY_ROOT="$(pwd -P)" node faults.mjs`.

[15 paired measurements](results.jsonl) on an Apple M3 Max, Node 26.5.0,
three alternating sweeps, took 2,883 ms clean and 230 ms warm on average
(12.56×, ratio of sums). Each worker starts from the exact first parent.
Warm timing includes content hashing, validation, test selection and emitting
outputs. Clean timing runs three fresh tsc processes, copies the manifests
and runs the full offline Vitest suite in one child process. Every pair
compares all 122 output paths and hashes plus every test name and status.

| Upstream PR | Clean ms | Warm ms | Test files rerun | Files emitted |
|---|---:|---:|---:|---:|
| 234 | 3101 | 187 | 1 | 0 |
| 233 | 2809 | 10 | 0 | 0 |
| 229 | 2829 | 326 | 8 | 8 |
| 225 | 2806 | 293 | 8 | 8 |
| 221 | 2869 | 332 | 10 | 36 |

The measurements exclude checkout, dependency installation, worker startup,
parent warmup, packaging and hosted CI. Parent validation averaged 1,156 ms
after session creation. WhatsABI has no lint command. Neither arm runs
live RPC or cache-backed tests. Both leave ONLINE unset, set SKIP_CACHED=1
and exclude the network-backed detecting-zero-selector suite. The latest
revision runs 83 tests and skips 82. Leave the original online provider
workflow enabled. These results apply only to the offline workload above.
