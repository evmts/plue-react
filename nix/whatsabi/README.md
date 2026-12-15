# WhatsABI with Smithers and Nix

This example targets [shazow/whatsabi at 2918184](https://github.com/shazow/whatsabi/tree/2918184f3945ba70bf46f8acbf57c55a55c63ca6).
Use a fresh checkout of that revision. Copy the three `.in` files to its
root, removing the suffixes. The flake replaces its existing dev shell
definition and preserves the interactive install and .env loading.
From a Smithers source checkout with dependencies installed, run

```sh
cli="$PWD/packages/smithers/build/build-cli/src/main.js"
example="$PWD/nix/whatsabi"
cd /path/to/whatsabi
node "$cli" nix export
git add PACKAGE.ts WORKSPACE.ts flake.nix
git add -f .smithers/nix.json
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

## Warm validation

Copy `validate.mjs` into WhatsABI's `.smithers/` directory. After installing
the frozen dependencies, run `node .smithers/validate.mjs --watch`. Press
Enter after an edit. Use a fresh session after a failure, installing packages,
changing the file set, changing configuration or replacing generated outputs.
Use a trusted checkout with stable dependencies. This worker writes the three
build directories directly. Do not run concurrent builds in that checkout.

The worker keeps three TypeScript compiler programs in memory. Each owns its
own syntax trees and declaration signatures. TypeScript selects affected
emits. Vitest 0.34.6 runs tests in isolated VM contexts and uses Vite's
runtime module graph to select importing test files. An unknown changed module
selects the full suite. These are file-level tests. A barrel import may
invalidate multiple files. This adapter assumes the example's tsconfigs,
ordinary static imports and no reads of undeclared runtime data. It is
separate from Nix target caching. Use clean builds as the reference.

## Replay

Run `./replay.sh /path/to/whatsabi` from this directory with pnpm 11.22.0.
It uses temporary directories and needs the five merges and their first parents.
The script fails on a lockfile change or deleted path in a pair. Set
`FIRST_ARM=first` to reverse which arm runs first. On macOS sandbox-exec
denies the test and compiler processes network access. On Linux run the
validation processes in an isolated environment. The dependency installation
uses the network. Run `faults.mjs` only in a disposable copy with the worker
beside it, setting SMITHERS_REPLAY_ROOT to its physical working directory.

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
