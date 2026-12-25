# smithers-build CLI

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

**Documentation:** https://smithers.sh/docs/reference/api/build-cli/

`smithers-build` executes target graphs. A verb selects a set of targets by
label or pattern, the CLI plans them, consults a content-addressed cache, and
runs whatever is missing. Targets declare inputs, outputs, and permissions;
they never contain per-command scripts.

Run the resolver under Node. It loads TypeScript 7 as `typescript-7`.
Bun projects can keep a workspace override for `typescript` at 5.x. The
override still applies to the project's builds and type checks.

```sh
smithers-build install --workspace /path/to/smithers
smithers-build ci //packages/...
smithers-build test //packages/smithers/flows/flow:test
smithers-build lint //packages/smithers/flows/flow:lint
smithers-build query 'deps(//packages/smithers/flows/flow:lib)'
smithers-build graph //packages/... --mermaid
smithers-build //packages/smithers/flows/flow:lint          # the bare-label form
```

Verbs execute by default. `--plan` prints the inert plan instead, `--no-cache`
bypasses cache reads, and `--jobs` bounds concurrency. `install` runs the
install Flow under the declared package manager.

The CLI loads `.smithers/WORKSPACE.ts` (or a root `WORKSPACE.ts`) and every
`PACKAGE.ts` in the tree. The workspace declaration names the shared services:
runtimes, package managers, toolchains, sandbox mechanisms, and caching. Each
package exports exactly one `S.Package({ targets })`, selected through
Bazel-style labels.

Install it with `pnpm add -D @smthrs/build-cli@next @smthrs/targets@next`;
prereleases publish to npm under the `next` dist-tag.

Agent edit application and write-set rollback require trusted, coordinated
workspace writers throughout capture, apply, commit, and rollback. Filesystem checks
are path-based, not descriptor-anchored isolation against concurrent path
replacement. Candidate publication replaces the file inode, preserves ordinary
permission bits (`0777`), and clears setuid, setgid, and sticky bits. Rollback
restores recorded permissions with the original bytes without modifying existing
hard-link aliases. Clean tracked bytes are restored from the Git index.

## Documentation

The API reference is at https://smithers.sh/docs/reference/api/build-cli/;
the full documentation lives in
[`docs/`](./docs/README.md):

- [Installation](./docs/installation.md) and
  [Quickstart](./docs/quickstart.md).
- [Declaration loading](./docs/concepts/declaration-loading.md): shared runtime
  dependencies, conflict diagnostics, module formats, and evaluation lifetime.
- [Commands](./docs/cli.md): every command, argument, option, exit code, and
  environment variable.
- Concepts: [the invocation pipeline](./docs/concepts/invocation.md),
  [workspace discovery](./docs/concepts/discovery.md),
  [output and renderers](./docs/concepts/output.md),
  [caching](./docs/concepts/caching.md), and
  [target execution](./docs/concepts/execution.md).
- [Rule contracts and ownership](./docs/concepts/rule-contracts.md): the
  declaration boundary, shared execution services, and staged family extraction.
- Guides: [selecting targets](./docs/guides/select-targets.md),
  [inspecting a workspace](./docs/guides/inspect-a-workspace.md),
  [remote caching](./docs/guides/share-a-remote-cache.md),
  [running CI on other machines](./docs/guides/run-ci-on-other-machines.md), and
  [embedding the CLI](./docs/guides/embed-the-cli.md).
- [Troubleshooting](./docs/troubleshooting.md) and the
  [API reference](./docs/api.md).

The API reference is derived from the JSDoc on the exported declarations in
`src/`; the package's lint configuration requires a description, a
`@category`, and a `@since` on each one.

## Testing

Run `pnpm install` at the workspace root first; the catalog test loads all workspace declarations.

Run `pnpm run check`, `pnpm run test --run`, and `pnpm run coverage --run`
under a supported Node version. The suite uses four Vitest workers on Linux
when Node reports at least four available CPUs. Elsewhere it uses two.
The Smithers `test` target stops scheduling tests after the first failure.
Tests already running can finish. To see all failures, run `pnpm run test --run`
directly in this package. Append `--fsModuleCache` to reuse transforms between
runs. Passing still requires the full suite and 100% statement, branch,
function and line coverage.

When a subprocess exceeds the live log limit, Smithers keeps the beginning
and end of its output. Between them, look for `slowest omitted test files`.
Each output stream lists up to five distinct Vitest files that took at least
one second in the omitted lines. Repeats use the longest observed duration.
These times can overlap across workers. The summary is a diagnostic only and
does not affect test results or captured output.

If the V8 coverage table was truncated, look for `omitted coverage gaps`.
Each stream shows up to five distinct file labels and uncovered line ranges
from redacted rows, such as `check.ts:499`. An ellipsis means the reporter
clipped the label or line range. Use the captured output for the full table.

For a truncated Vitest failure, look for `first omitted test frame` and
`failed test files in omitted output`. For each failing file already listed on
that stream, the observer shows its first matching location, such as
`test/example.test.ts:42:7`. The list holds at most 32 relative paths
per stream within a 1,500-character budget.
Open that line and column at the tested commit to start investigating.
The hint omits test titles, assertion messages and absolute paths.

When a confined attempt fails and the fallback passes, look for
`first discarded test frame` in the cache diagnostic. Open that location
at the tested revision to investigate why the result could not be stored.
The fallback still determines the verdict. The portable receipt retains only
the hash of the first failed test path, without the line or column.

When the recorder build needs to download Zig, it tries the pinned archive
up to three times on transient network errors or HTTP 408, 502, 503 and 504.
A checksum mismatch rejects the archive immediately, before extraction.
The next build can reuse the verified installation.

Execution tests start real child CLIs and create temporary
repositories outside this checkout, so cold process startup is part of their
wall-clock cost. Linux execution fixtures also require `bubblewrap` on PATH.
Install the pinned Rust toolchain for native executable fixtures.

Go execution coverage requires a launcher that selects Go `1.26` or later and
an installed launcher older than Go `1.26` for SDK selection coverage. Set
`SMITHERS_TEST_OLDER_GO` to the older launcher's executable when it is not on
`PATH` or in the default Go `1.24.6` toolchain cache. On a host without them the
cases that need them are skipped, and each skipped case's name says what the
host lacks. With `CI=true` (GitHub's runners), which installs Go, a missing Go
fails those cases instead. `SMITHERS_TEST_SKIP_GO=1` skips them anywhere.

Subprocess boundary tests run real executables and wait for observed startup
before cancellation. Executor faults use invocation-local `ExecutionServices`;
artifact publication faults use the scoped `TreeIo` adapter, including directory
fsync. These boundary suites never replace modules or change the process platform. Go SDK
planning accepts `Context.platform` to select the executable name for a host;
omitting it uses the running process platform.

The Git fixtures require a working `git` executable. Tests that intentionally
remove other tools from PATH retain only that executable; a forwarding wrapper
that needs other PATH entries is not sufficient. If a local operator policy
permits real Git in temporary test repositories, select that test environment
for the Vitest process without changing the policy or using Git on this checkout.

For macOS cgo verification, put the selected Xcode toolchain's actual `bin`
directory ahead of `/usr/bin` on the test process's PATH and set `SDKROOT` to
the selected SDK. Resolve them with `xcrun --find cc` and `xcrun --show-sdk-path`
before running the suite. Apple's `/usr/bin/cc` launcher tries to cache tool
discovery in the per-user global temp directory; confinement denies those
`xcrun_db` writes and can make every compilation repeat expensive Xcode lookup.
Using the real compiler preserves the sandbox and the existing test deadlines.

Docker integration tests require a responsive daemon, cached Alpine and
`registry:2.8.3` images or registry access, and buildx with OCI export support.
Granted-approval tests create a private builder and loopback registry, build an
image from a Dockerfile, load and push every tag, and verify each registry
manifest against the built config digest. They remove their builder, registry,
and image tags on completion. `docker info`
alone does not establish that containers can start within the service readiness
deadline. Diagnose container startup delays before changing readiness budgets.
The real Codex envelope smoke is opt-in with `SMTHRS_CODEX_SMOKE=1`; it requires
an authenticated `codex` CLI and makes a model request.

## Run a build from Node

Open a session for a trusted checkout. The session resolves the workspace
path once and reads the current target graph on each request.

```ts
import * as Build from "@smthrs/build-cli/Build"

const build = Build.open({ workspace: process.cwd() })
try {
  const targets = ["//:test"]
  const plan = await build.plan({ targets })
  console.log(plan.roots)
  const receipt = await build.run({
    targets,
    onEvent(event) {
      if (event.type === "finished") console.log(event.label, event.status)
    }
  })
  if (!receipt.ok) process.exitCode = 1
} finally {
  await build.close()
}
```

Run one request at a time per session. Pass an AbortSignal as `signal` to
cancel a request. Closing aborts active work and waits for cleanup. A failed
target returns a receipt. Invalid requests and caller cancellation reject.
The summary event carries the same portable receipt returned to the caller.
Use `@smthrs/cli/BuildSession` for a dedicated worker serving build command
arguments. The worker owns its process, working directory and message protocol.
