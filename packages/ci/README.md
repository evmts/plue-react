# smithers-ci

A fast cache that ever gives you a stale pass is worse than no cache at all.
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
using them with a published package. The replay timings below measure caching alone.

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

## Measured replays

Every benchmark below comes from packed-tarball runs against real repositories
with zero mocked commands ([Benchmarks](docs/about/benchmarks.md)):

| Repository              | Stack                         | Environment                                  | Baseline to Normal                                   |   Speedup | Mismatches |
| ----------------------- | ----------------------------- | -------------------------------------------- | ---------------------------------------------------- | --------: | ---------: |
| `tj/commander.js`       | JavaScript / Jest / ESLint    | 4 vCPU Cloudflare Sandbox (`smthrs-observe`) | 434 s to 250 s (4 commits)                           | **1.74x** |      **0** |
| `smithersai/needlefish` | Zig 0.17.1 (3,180 unit tests) | Shared Linux (`just ci`, 4 commits)          | 128.8 min to 99.8 min (docs commit: 35.1 min to 4 s) | **1.29x** |      **0** |
| `smithersai/vibelang`   | TypeScript / Go               | Linux x86_64 (`smthrs-observe`)              | Native Smithers targets                              |  **1.3x** |      **0** |
| `pallets/click`         | Python / pytest / tox         | Linux x86_64 (`smthrs-observe`)              | Short CI dominated by startup                        | **0.84x** |      **0** |

0 mismatches were observed across all measured replays (in a separate 4-core
Linux native Zig build-graph benchmark on `smithersai/needlefish`, cold suite
time fell from 590 s to 299 s, or 1.97x, with 1.8 s warm leaf runs). Soundness
is backed by 6 Lean 4 specifications (387+ theorems, 0 `sorry`), ~55,685
differential fuzz queries, and 7 independent ship reviews; every doubt leaves a
step whole, falling back to running more work instead of skipping a step with
unverified inputs. When a repository's CI is too short for step reuse to offset
startup cost (as on `pallets/click`), `smithers-ci` prints the slowdown plainly
so you know to keep your current CI.

## Sample output

A clean replay prints the speedup, wall-time bars, commit count, mismatch count,
and per-commit table (shown here for a four-commit `tj/commander.js` replay):

```text
1.74× faster over 4 commits

baseline  ████████████████████████  7m 14s
normal    ██████████████            4m 10s  1.74×

4 commits · 0 mismatches

commit   files  baseline      normal
16f4e45      1  pass 1m 16s   pass 10s
8519088      1  pass 1m 15s   pass 8s
3431f07      1  pass 1m 15s   pass 8s
a5a7dc0      2  pass 3m 27s   pass 3m 44s
```

Pass `--out report.html` to save an HTML report or `--json` for structured
output. When the numbers justify switching, run `bunx smithers-ci@1.0.0-rc.23 apply` to
write `.github/workflows/smithers-ci.yml` and `.smithers/WORKSPACE.smithers`.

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
