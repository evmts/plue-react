# smithers-ci

Smithers CI supports TypeScript projects only.
Compare recent commits with and without caching. Use a trusted checkout on
Linux with working bubblewrap and the tools your project needs. Replay can
run install scripts, download dependencies and execute tests from your history.

```sh
bunx smithers-ci@1.0.0-rc.23 --commits 10
```

Keep the version pin. If npm’s `latest` tag points to `0.0.0`, that bootstrap
package has no executable.

For a full run, fetch at least 11 first-parent commits. Smithers uses the
oldest of those 11 for warmup and measures the next ten.

Replay runs the supported jobs from GitHub Actions, Makefiles, Justfiles
or `package.json` in temporary copies. Check the measured jobs, failures,
skips and mismatches before comparing times. A short check can take longer to
record than to repeat. A mismatch with the baseline returns exit code `1`.

Both `setup` and `apply` can write CI files. Review the generated workflow
and `.smithers/ci/NOT-REPRODUCED.txt` if present. Keep the original checks
required until you have compared coverage and outcomes.

**Before enabling caching**, review environment reads on each step.
Smithers detects static JavaScript and TypeScript accesses such as
`process.env.GITHUB_SHA`. Dynamic lookups and native tools can otherwise
reuse a stale result. [Declare their inputs](docs/concepts/github-actions.md#declare-environment-inputs)
with `SMITHERS_CI_ENV_INPUTS` in the source workflow or `inheritEnv` in
a native target. This guidance applies to the current source revision.

## Find likely failures first

In a trusted Smithers workspace, `smithers-ci check --shadow` prioritizes likely failures
and records which checks the local model would have skipped. **All required checks still
run or need a valid cache hit.** After collecting history, use `smithers-ci predict train`
to fit a model and `smithers-ci predict evaluate` to review simulated misses and costs.
To see which checks and test files a commit might affect, run
`smithers-ci predict impact --commit HEAD --json`. The preview follows declared build
inputs and static imports. Compare its recommendations with your own CI history
using the [paired replay guide](docs/predictive-ci.md).

The commands above describe this source revision. Check the installed CLI's help before
using them with a published package. The benchmarks below describe specific development setups.

## Platform requirements

- **Linux x86_64 or aarch64, kernel 5.19+ recommended.** Use working
  bubblewrap for isolation. Linux can record reads with `smthrs-observe`
  or `strace`. Check the [recorder and its costs](docs/about/benchmarks.md#recording-overhead-smthrs-observe)
  on your runner.
- **macOS and Windows:** Use a Linux VM with working bubblewrap for the
  [published replay](docs/getting-started/quickstart.md). The source tree also
  supports macOS checks, but kernel read recording is Linux-only.
- **Node.js 26.4.0 or later recommended** (and Bun if running via `bunx`, or use
  `npx smithers-ci@1.0.0-rc.23 --commits 10`).
- **Untrusted repositories:** Local replay never starts a sandbox for you.
  Use the explicit Cloudflare Container workflow in
  [A repository you do not trust](docs/about/untrusted.md).

## Measuring a TypeScript project

On WhatsABI, a clean TypeScript build and offline Vitest run averaged 2,883 ms.
With a worker warmed on each change’s parent, the same checks averaged 230 ms.
This experiment excludes startup, warmup and online tests. The published
replay command measures your existing workflow separately.

[Compare the measurements and their limits](docs/about/benchmarks.md).

## Building the launchers

The regular package build bundles the Node CLI. An installed copy loads the
commands it needs and can reuse Node’s compile cache. Set
`SMITHERS_CI_DISABLE_BUNDLE=1` to run the individual JavaScript modules.

For a runner that starts many short processes, you can also build standalone
Bun bytecode packages. From a prepared Smithers workspace with the native
helpers built, run the following on the target host.

```sh
pnpm --dir packages/ci run build:native
pnpm --dir packages/smithers run build:native
```

The builds smoke-test the executables. On Linux x64 with glibc, pack them
separately with `npm pack ./packages/ci/out/native-binaries/ci-linux-x64`
and `npm pack ./packages/smithers/out/tui-binaries/tui-linux-x64`.
Install the matching version beside the CLI or point `SMITHERS_CI_NATIVE_BIN`
and `SMITHERS_TUI_BIN` at the installed executables outside the checkout.

Only `smithers-ci inventory` uses the native CI executable. Other CI commands
continue to run on Node. Set `SMITHERS_CI_NATIVE=0` to disable native CI
dispatch. The TUI can also run with Bun or Node 26.4 and later.

## Documentation

| Guide                                               | What it covers                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [Quickstart](docs/getting-started/quickstart.md)    | First run, platform prerequisites, exit codes, and `smithers-ci apply`.             |
| [Benchmarks](docs/about/benchmarks.md)              | Measured repository replays, `smthrs-observe` overhead, and soundness verification. |
| [How it works](docs/concepts/how-it-works.md)       | Inventory, generated targets, replay isolation, and reports.                        |
| [Normal mode and fast mode](docs/concepts/modes.md) | Exact content caching vs. predictive test selection.                                |
| [Command reference](docs/reference/cli.md)          | Adoption commands, predictive options, and exit codes.                              |
| [Untrusted repositories](docs/about/untrusted.md)   | Replaying untrusted code inside a Cloudflare Sandbox.                               |
| [Internal contracts](docs/internal/contracts.md)    | Module contract schemas and maintainer change history.                              |

## Library integration

CI uses the [Smithers build interfaces](../smithers/build/build-cli/README.md)
and [target analysis and execution records](../smithers/build/targets/README.md).
Workers load the build command adapter once and isolate each replay request.
CI adds retries, predicted skips and verdicts. A cancelled target has no
passing attempt. Older receipts may omit the zero cancellation count.

Local worktrees use the [Node workspace service](../smithers/flows/platform-node/README.md)
with explicit trust in the checkout. Existing names and paths still work.
Replay chooses when to stop a stalled command using CPU and output progress.
