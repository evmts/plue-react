# smithers-ci

Smithers CI supports TypeScript projects only.
Measure how much syscall-verified step caching speeds up your existing GitHub
Actions, Makefile, Justfile, or `package.json` CI before changing a single file.

```sh
bunx smithers-ci@1.0.0-rc.23 --commits 5
```

`smithers-ci` reads your existing CI definitions, replays recent commits in an
isolated copy of your repository (once as your CI runs today, once with
content-keyed step reuse), and prints wall time, speedup, and mismatch counts.
If cached replay disagrees with baseline CI on even one commit, it exits `1`
and hides the speedup. Your working tree, `.gitignore`, and workflows stay
untouched until you run `bunx smithers-ci@1.0.0-rc.23 apply`.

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

- **Linux x86_64 or aarch64, kernel 5.19+ (recommended):** `smthrs-observe`
  tracks 104 Linux 7.0 file and network syscalls at the kernel boundary
  (`seccomp` `USER_NOTIF`, `1.02x` to `1.16x` miss overhead, returning `ENOSYS`
  on `io_uring_setup`) inside a bubblewrap namespace ("a job is a machine"). In
  Docker, pass `--cap-add SYS_PTRACE`. On older Linux kernels, install `strace`
  as a fallback.
- **macOS and Windows:** Use a Linux VM with working bubblewrap for the
  [published replay](docs/getting-started/quickstart.md). The source tree also
  supports macOS checks, but kernel read recording is Linux-only.
- **Node.js 26.4.0 or later recommended** (and Bun if running via `bunx`, or use
  `npx smithers-ci@1.0.0-rc.23`).
- **Untrusted repositories:** replay untrusted code inside an isolated
  Cloudflare Sandbox instead of your local machine. See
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
