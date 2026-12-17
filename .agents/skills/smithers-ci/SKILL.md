---
name: smithers-ci
description: Set up incremental Smithers CI in a trusted TypeScript workspace using pnpm or Bun, optimize Bun CI, inspect the build plan and run affected tests after an edit. Use when the user wants Smithers CI setup or a configuration-only comparison with Turbo.
---

# Set up Smithers CI

Smithers CI supports TypeScript projects only. For setup, use the project’s package manager. When the prompt names it,
go straight to its command. Otherwise check the root lockfile. Never run
setup during a read-only benchmark. Never bypass failed setup by editing generated files
or switching package managers. Report the blocker and stop.

## pnpm setup

For a trusted pnpm checkout, run this one command at the repository root
using the project's Node and pnpm versions. Report the summary and stop.
The preview recognizes WhatsABI, Effect and T3 Code by their manifests and
test settings. It adds a pinned `scripts.smithers` entry and configuration to
`package.json` (a global `smthrs` install does not include these preview
commands). It leaves the lockfile and workflows untouched.

```sh
XDG_CACHE_HOME="$PWD/node_modules/.cache" PNPM_HOME="$PWD/node_modules/.cache/smithers-pnpm" pnpm --package=https://codeload.github.com/smithersai/smithers/tar.gz/d2a65ce682cc2f0161bc7980d71cc5d937dba63f dlx smithers init --write --pin=d2a65ce682cc2f0161bc7980d71cc5d937dba63f
```

For checks after setup, run `pnpm install --frozen-lockfile`. In a temporary
Bash or zsh session for this project, define `smthrs() { pnpm run smithers "$@"; }` once, then run
`smthrs affected`. WhatsABI rebuilds ESM, CommonJS and declarations
and reruns offline Vitest cases since the last successful check. Keep the
online provider matrix uncached in CI. Effect traces changed declarations to
core and isolated Vitest files. It runs concurrent cases serially inside
each worker. You can test your first edit before committing setup.
Keep Vitest’s timeout unless the caller explicitly chooses a deadline.
For Effect comparisons, pass the same timeout to both commands.
T3 Code runs the Web unit project. Both compare local
edits against HEAD, including staged and untracked files. Use
`--base REV --dry-run` to inspect a committed change or
`smthrs check` to run the entire configured test project.
Keep other CI jobs required. Never present a project result as full CI.

## Bun setup

Start in the trusted workspace root. For onboarding, start in a disposable
copy before running setup. The CLI checks bun.lock and existing configuration.
Use Bun 1.4.1+ and a POSIX shell. The CLI reads workspaces, checks supported workflow fingerprints,
validates the plan, pins the preview without lifecycle scripts and ignores
its local cache. Keep the temp and cache paths together, including inside a
coding sandbox. No flow, extra agents, remote runner or web research is
needed for this step. A read-only benchmark request never authorizes setup.

```sh
mkdir -p .smithers-cache/tmp && pkg=@smthrs/bun-workspace@https://codeload.github.com/smithersai/smithers/tar.gz/4819a5226f69f92c7ccf17dff128a5fb05ac6f0b && TMPDIR="$PWD/.smithers-cache/tmp" BUN_INSTALL_CACHE_DIR="$PWD/.smithers-cache/bun" bunx --package="$pkg" smithers-bun init --write --pin="$pkg"
```

The only setup outputs are
`smithers.bun.json`, `package.json`, `bun.lock` and `.gitignore`. Keep existing
scripts and workflows working. Never copy an example by hand or patch the
generated files to make a trial pass. If the config already exists, inspect
it instead of overwriting it. On failure report the failing command and
reason. Do not bypass dependency integrity checks.

A named example covers the jobs the CLI lists. A generic draft covers build
and lint. For a custom migration, compare the draft to the current workflows
before switching. When delegation is authorized, use inexpensive readers such
as Luna or Haiku in parallel. Have one check build outputs and prerequisites
and one check test globs, commands and credential names only. One writer owns
the config and validation. Suggest performance changes outside Smithers
separately. Never change product code, compiler settings or tests during setup.

## Optimize Bun onboarding

For onboarding or faster CI, continue after setup. For configuration only,
report the summary and stop before project execution. A read-only benchmark
never authorizes setup. Preserve existing scripts, Turbo and required jobs.

1. Use an isolated disposable copy of the trusted revision without secrets.
   Review the setup diff and commit it locally in the copy. Run
   `bun install --frozen-lockfile` with the project's toolchain. Compare the
   configured scope with existing CI. Generic drafts cover build and lint.
2. Run `bun run smithers-bun optimize --jobs=4`. For a configured suite,
   include a representative test, implementation and shared dependency in
   that invocation. Pick clean tracked files whose consumers you can verify.
   For the matching TinyCloud SDK use this command in the disposable copy.

   ```sh
   bun run smithers-bun optimize --jobs=4 --test-edit=packages/web-sdk/tests/browserGrantVerification.test.ts --source-edit=packages/web-sdk/src/adapters/BrowserWasmBindings.ts --shared-edit=packages/share-envelope/src/index.ts
   ```

3. Inspect `.smithers-cache/profile-optimization.json`. Compare fresh,
   preparation, forced-check control and warm wall times where available.
   Identify the slowest work delaying completion, why it ran, and what
   overlapped. Inspect hits, restores and reruns including compatibility
   scans, export validation and test startup. Investigate missed consumers,
   inconclusive probes and any difference in results before recommending reuse.
   On the SDK, confirm the Node floor and export checks ran in the control
   and hit in the warm run. Investigate warm runs above 2 seconds or test
   edits above 5 seconds. These are investigation thresholds for this SDK.
   Record the runner, repeat noisy timings and explain any remaining delay.
   Inspect each edit's builds and test counts separately. For the SDK,
   check why Web lint reruns on a test edit and whether Web bundling and
   the example app dominate a source edit. Compare compiler settings with
   the ordinary run before proposing a change. Keep observing slow edits
   even if the unchanged warm run meets its goal.
4. Address the largest remaining delay first. Verify all file, tool,
   environment and dependency inputs before reusing a deterministic offline
   result. In the copy, change a real input and compare incremental and
   forced results. Confirm direct and transitive consumers rerun. Restore
   the input and check recovery. Keep external checks live. Overlap independent work only after verifying the
   dependencies. Never weaken a check or edit product code to win a timing.
5. Repeat the comparison after each safe configuration change. Keep only
   repeatable wins. Stop when no material safe improvement remains. Report
   before and after wall times, remaining costs, selected and skipped tests,
   deliberate failure and recovery, unverified jobs and blockers. Incomplete
   reports, mismatches or missing failure detection block activation.
   Keep incremental CI opt-in on trusted workers.

## Run Bun checks when requested

Install with `bun install --frozen-lockfile`. Use `bun run smithers-bun check`
for build and lint. With a configured test suite, run
`bun run smithers-bun affected` after edits. Add `--dry-run --explain` to
inspect test selection. Run `bun run smithers-bun ci` for all configured
checks. Reserve `ci --incremental` for trusted warm workers after comparing
fresh test results. Keep browser, secret-dependent and release jobs intact.
