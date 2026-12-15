# WhatsABI with Smithers and Nix

This example targets [shazow/whatsabi at 2918184](https://github.com/shazow/whatsabi/tree/2918184f3945ba70bf46f8acbf57c55a55c63ca6).
Use a fresh checkout of that revision. Copy the two `.ts.in` files and `flake.nix.in` to its
root, removing the suffixes. The flake replaces its existing dev shell
definition and preserves the interactive install and .env loading.
From a Smithers source checkout with dependencies installed, run

```sh
cli="$PWD/packages/smithers/build/build-cli/src/main.js"
example="$PWD/nix/whatsabi"
cd /path/to/whatsabi
node "$cli" nix export
cp "$example/affected.json.in" .smithers/affected.json
git add PACKAGE.ts WORKSPACE.ts flake.nix
git add -f .smithers/nix.json .smithers/affected.json
nix flake lock
nix build
nix build .#esm .#cjs .#types
nix flake check
nix develop
```

The source CLI supplies its own matching `@smthrs/targets`. With the pinned
pnpm executable on PATH, run `node "$cli" build //:whatsabi`,
`node "$cli" test //:offline` or `node "$cli" nix export --check`.
A package manager shim that downloads pnpm on every invocation cannot run
inside a network-denied action. Use the development shell's pinned pnpm.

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

The shell pins the affected command from the Smithers flake. The full
`@smthrs/cli` also supports the command from this revision. The opt-in
[profile](affected.json.in) lists TypeScript projects, optional package
manifests and a Vitest name filter. The existing `smithers affected <verb>`
target selector is independent of this profile.

Use a trusted checkout with locked dependencies, Unix sockets, source files
under `src/`, tests in `src/__tests__/`, root configuration and dedicated
output directories. Keep the pnpm lockfile and installed modules marker
in place. The adapter rejects symbolic links below the source directory,
TypeScript inputs outside it (except dependencies), and inherited configs
outside the project root. It checks separate declaration outputs too.
Reinstall dependencies after a lockfile change. Changes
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

Keep dependencies and generated files inside the container. The edit loop
runs wherever you launch it. For a clean package and offline check in that
container, run `docker exec -w /work whatsabi-ci nix flake check` and
`docker exec -w /work whatsabi-ci nix build`. For the full CLI's
`smithers ci //... --remote <name>`, see
[named remotes, including Cloudflare](../../packages/smithers/build/build-cli/docs/guides/run-ci-on-other-machines.md).

## CLI measurements

[Seven merged PRs](cli-results.jsonl) share the workflow at 2918184. On an
M3 Max with Node 26.5.0, offline build and test time averaged **3,098 ms
clean and 792 ms with the CLI** (3.91×). The five warm calls averaged
311 ms. Two lockfile changes required cold runs. For #234 the process took
266 ms, including startup, and reran only `proxies.test.ts`.

Each CLI measurement times one invocation through process exit. For warm
calls the previous invocation checked the exact first parent. The reference
is the mean of two clean runs per PR in opposite orders. Each run verifies
output paths and content hashes plus test names and outcomes. Timings exclude
installing dependencies, entering the dev shell, priming the worker and the
GitHub Actions provider matrix. The older in-process results below exclude
CLI startup too.

## Replay

Run `./replay.sh /path/to/whatsabi` from this directory with pnpm 11.22.0.
It uses temporary directories and needs the five merges and their first parents.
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
