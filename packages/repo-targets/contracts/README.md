# Repo-contract gates

## Resolved CI and runtime policy

`node packages/repo-targets/contracts/ci-inventory.mjs <output.json>` plans the actual commands in the
generated CI workflow, with no target execution. The required
`ci-inventory.test.mjs` gate checks those roots against the package/app/script/
eval/fault requirements and retains a machine-readable row for each selected
target and platform: runner argv, input declarations, config, CI job/step,
trigger, installed runtime versions, required/advisory status and cache policy.
The `ci //packages/...` and `test //packages/...` selections must agree on every
package test root. A `unitTests` target cannot sit in an E2E step. `browserE2e`
must invoke the real Playwright entrypoint; every `faults` root must invoke its
actual serial Vitest fault config. The former `browserContract` is now named
`webBundleContract`, with a compilation-only displayed job name. The historical
job id `browser` is pinned by the release roster test; it does not claim E2E
execution. Every selected browser/E2E/faults suite name must map to its real
Playwright or serial fault runner.

The inventory plans each distinct command for its declared runner. For example,
a Mac inspecting an Ubuntu job includes Linux-only tests. The inventory passes
`planHost` to the embedded CLI for read-only plans and preserves any
`--skip-other-hosts` flag from the workflow. Unknown runner labels fail the
inventory. A real execution always checks the host where it runs.

A single credential-free worker measures each installed dependency tree once
across the serial selections. Before accepting the inventory, it checks the
workspace declarations again, resolves every dependency directory again
(including missing ones) and measures the trees without cached fingerprints.
A change invalidates the batch. Each command still reads its own source inputs,
and the worker never passes a plan to execution. For aggregate `ci` commands,
the worker reads the full CLI plan and returns the roots, runner metadata,
action keys, cache policy and input declarations. Expanded file lists and
key material stay in the worker. The public `--plan --json` output is unchanged.

Each row's `platform` identifies the workflow runner. The report's top-level
`platform` identifies the machine that measured the checkout. Compare action
keys within that report to check that two commands select the same work.
Use the runner's results to verify execution and cache hits.

`platform-browser:browserTest` is a required root of both package selections.
The inventory verifies its `Shell.Test` command, declared browser config,
browser test glob and Playwright Chromium harness. The focused regression is
`node --test --test-name-pattern='durable browser suite' packages/repo-targets/contracts/ci-inventory.test.mjs`.
The `ui:browserProbes` and `terminal-frame:browserProbes` roots likewise verify
their Bun browser command, working directory, probe inputs and Chromium launch.
Run all three focused regressions with `--test-name-pattern='Chromium runner'`.

Linux on Node 26.15.1 is the required release-candidate package platform.
macOS and Windows package rows are advisory, so the generated root README
explicitly makes no support guarantee for them. The required web UI scope is
offline Chromium. Node 26.10.0 is the additional local gateway baseline,
not a claim that every package was re-certified here on every newer Node.

### Bun coverage exceptions

The owning app `PACKAGE.ts` files declare `Coverage policy: assertion-only`.
Their Bun suites remain required. None claims a numeric source coverage floor:
Bun's loaded-module measurements do not by themselves establish a complete
production denominator across Worker, CLI, React and static assets.

| Owner | Required behavior | Missing coverage evidence |
| --- | --- | --- |
| `.smithers/flows/review` | Strict source/test typechecks, host registry integration and seeded review contracts | Live model review quality remains separate from deterministic coverage. |
| `apps/tui` | Bun unit and terminal assertions | Explicit source roster is measured by the Istanbul collector; no numeric floor until TUI child-launch paths and complete behavior coverage are qualified. |
| `apps/bug-worker` | Real fetch handler against in-memory KV | Complete Worker branch measurement, including transport failures. |

These are explicit transitional exceptions owned by the corresponding app, not
zero-percent thresholds or completed coverage work. A future numeric gate must
first measure all production sources, add missing behavior tests and establish
a baseline. Existing package floors and ignore rationales remain in
[`conformance/coverage.test.ts`](../conformance/coverage.test.ts) and the flows coverage-isolation suite. The lower
build-cli, std, migrate and CLI branch floors remain behavioral test debt owned
by those packages; this lane changes none of their thresholds or exclusions.

### Failure propagation and cache identity

`runner-contract.test.mjs` creates disposable workspaces and uses the real CLI:
a Bun server assertion and a Vitest coverage threshold each fail the target.
The coverage sentinel first passes its assertion, so an assertion failure
cannot accidentally stand in for a coverage failure. Captured runner logs stay
inside each temporary fixture and are removed with it. Assertion failures
include the runner output.

Each invocation starts a fresh CLI process. These processes can reuse Node
compilation work in a temporary directory outside the fixtures. The suite
deletes its directory on exit and leaves caller-owned caches alone. V8
coverage and explicit cache opt-outs take precedence. Each workspace keeps
its own Smithers result cache, so the warm-hit and invalidation checks still
exercise the real build graph.

The current general NodeTest and Vitest runners are uncacheable. The inventory
ratchets that policy until their ambient helpers, fixtures, configs, dependency
implementations, actual runtime and seeds have a complete identity. A separate
cacheable Shell.Test fixture proves a genuine warmed result-cache hit, then
independent helper, fixture, config and declared seed changes must each fail
instead of returning the previous pass. Scheduled campaigns run directly and
never consult build-result caches. This establishes the current safe policy;
it does not claim complete cacheability for all workspace rules.
The `codingHostSize` NodeTest explicitly stays uncached so the current host
bundle is measured on every CI execution; its planner regression pins that policy.

Workflow drift uses `pnpm exec smthrs lint '//:ci'`. Regeneration uses
`node --import vibelang/register packages/repo-targets/contracts/generate-ci.mjs`,
which calls `GithubCiGen.render` in its declared
`write` mode and the generated-file writer. This legacy rule keeps its explicit
`mode: "check"` even when the CLI receives `target --write`; that command was
verified to check drift without applying it. The YAML is never edited by hand.
For Drift, pass `'//:driftCi'` to that command.
Its native filesystem helper shares CI's `cargoBinaries` declaration: a locked
build installs under `RUNNER_TEMP` and exports its path through `GITHUB_ENV`.
The helper is the final setup sentinel, so a failed install prevents every gate.
The `driftJob` contract rejects a missing helper, an altered CI command, or a
gate before helper setup. Decision 0127's no-root and no-secrets checks remain.

The claims this repository makes about itself, checked. Each file here is a
`node:test` suite that reads the real tree rather than a fixture, because the
defects they exist for are the ones a fixture cannot have: a package that is
installed and never tested, a barrel that typechecks and throws at load, a
fault case that has quietly not run since somebody focused a test in it.

Two records sit beside the suites rather than inside them.
[`fault-gaps.md`](./fault-gaps.md) is what the fault matrix does not cover and
what closing each entry would cost; [`fault-flake-log.md`](./fault-flake-log.md)
is the hand-kept flake history. Both used to live in the standalone `e2e/`
workspace member. The cases moved into the packages they test, and these two are
the part of that directory that belongs to no single package: they are read
across all of them.

Run them by label, which is what CI does:

```sh
pnpm exec smithers-build test '//packages/repo-targets/...'
```

`ci-inventory.test.mjs`, `test-script-wiring.test.mjs`,
`egress-http-client.test.mjs`, `mac-distribution.test.mjs`, the
dependency-boundary and lockfile-parity gates and the repository conformance
suites under `../conformance/` run here too. `smithers-links.test.mjs` is the
site's own gate, `//apps/site:smithersLinks`.

| Suite | What it guards |
| --- | --- |
| `package-contract.test.mjs` | One version across the release line, a declared publishable surface, the `next` dist-tag, the scripts every gate invokes, and no published `dependencies`, `peerDependencies` or `optionalDependencies` edge to a private package. |
| `barrels.test.mjs` | `@smthrs/flows` re-exports exactly the namespaces it lists, declares every package it re-exports, and every published root export points at a file that exists. |
| `public-export-maps.test.mjs` | Explicit development/publication allowlists retain reviewed entrypoints, deny internal migrations and future files, and resolve equivalently through Node's ESM and CommonJS resolvers. |
| `packages/repo-targets/contracts/test-script-wiring.test.mjs` | Every workspace member with tests owns a `test` target that a required `ci.yml` job selects, or a reasoned exemption; no required job is advisory in any spelling of `continue-on-error`; and the pnpm workspace and the root manifest name the same members. |
| `reliability-workflow.test.mjs` | The scheduled `signal-state-machine` job in `reliability.yml` records its seed, preserves histories and results on failure, verifies the evidence and proves mutation sensitivity. The nightly fault matrix runs the Linux host only; the reference host, which refuses every case, runs only when a dispatch selects `faults-reference`. |
| `project-copy-changes.test.mjs` | The root `projectCopy` target's `changes` list names exactly the files `apps/site/scripts/generate-project-copy.mjs` writes and deletes, found by running the generator in a copy of the tree where each is out of date. |
| `packages/repo-targets/contracts/ci-inventory.test.mjs` | The planned CI commands cover every package, app, script, eval and fault root, with a retained row per selected target and platform. |
| `cli-verbs.test.mjs` | The CLI reference indexes every canonical command, retains the compatibility pages, and documents only flags the public parser accepts. |
| `apps/site/scripts/smithers-links.test.mjs` | Every smithers.sh URL a published package ships or prints lands on a built page about the URL's own path, fragment included; a redirect that drops a path segment fails. Rules: `apps/site/scripts/published-links.mjs`. |
| `fault-skips.test.mjs` | No focused, parked, or inverted test in any package's `test/faults` tree, every conditional skip declared with its reason, every required gate still in the matrix — including the ones that are red — and every package carrying fault cases wired to a `faults` target, a serial fault config, and the CI step that runs them. |
| `machine-paths.test.mjs` | No tracked file under `evals/`, `scripts/`, or a package's `test/faults` tree names one machine's home directory (`/Users/<name>`, `/home/<name>`, the superuser's `root` home, or `C:\Users\<name>`). Recorded material — wave reports, archives, the authoring corpus — is exempt, because rewriting it would falsify a record. |

## Retired-suite coverage

These gates preserve the requirements that remain relevant from the retired
test suite. The table records where each surviving behavior is checked and why
obsolete checks were removed.

| Retired suite | Outcome |
| --- | --- |
| `package-and-build-contract`, `package-and-build-process-contract` | Ported into `package-contract.test.mjs`. The half that asserted a `tsup` entry-point layout, a `dist/` shape, and a bin shim went with the build system; the manifest claims survived. |
| `barrels`, `umbrella-agent-exports` | Ported into `barrels.test.mjs`. The 0.x umbrella is now a migration notice that throws, so "re-exports the agent surface" became "refuses to run". |
| `test-script-wiring-gate` | Ported into `test-script-wiring.test.mjs`. The 0.x version drove `scripts/check-smithers-test-script.mjs` against synthetic workspaces; the script is gone, so the claim is checked against the real tree. |
| `fault-skip-audit-gate`, `fault-only-todo-audit` | Ported into `fault-skips.test.mjs`. The 0.x ratchet pinned a per-file skip *count*; this one requires a declared reason instead, which is the thing a reviewer can act on. It also refuses `.fails`, which the 0.x gate had no rule about, and it pins the required gates by title. The two rules are one rule: when the product does not meet a requirement the matrix covers, the sanctioned form is a plain test that fails, kept in the matrix with its owner cited and reported as a failure in the gate line. `.fails` turns that test into a pass and deletion turns it into prose; `requiredRedGates` refuses the deletion and the `.fails` rule refuses the marking. `fault-gaps.md` beside it records the shipped limitation next to the red gate, not instead of it. |
| `effect-version-gate` | Dropped. It unit-tested `packages/repo-targets/contracts/check-single-effect-version.mjs` against synthetic lockfiles. That script survived the migration and is executed against the real tree as `//packages/repo-targets:effectVersion`, which is a stronger check than a fixture. |
| `version-bump-propagation` | Dropped. It tested `scripts/bump.mjs`, which is gone; version propagation is now `.smithers/flows/release/set-release-version.mjs` and has its own suite at `//scripts:releaseVersion`. |
| `release-tag-guard` | Dropped. `scripts/release-tag-guard.mjs` has no successor: the RC release flow is `release.yml`, whose dry-run and tag-push paths are covered by `//scripts:releaseRehearsal`. |
| `coverage-script-gate` | Dropped. It tested `scripts/coverage.mjs` and the Bun LCOV merge, neither of which exists. Coverage is vitest's, and the gate that keeps its denominator honest is `packages/repo-targets/conformance/coverage.test.ts`. |
| `workspace-test-sharding` | Dropped. `scripts/run-workspace-tests.mjs` and the Windows shard runner are gone; the Windows lane runs `//packages/...` directly. |
| `bin-smithers-delegation`, `bin-dangling-workspace-link-hint`, `dangling-many-links` | The dangling-workspace-link diagnosis is `packages/smithers/bin/dangling-workspace-links.mjs`, driven by `packages/smithers/test/DanglingWorkspaceLinks.test.ts`, and the executable resolution order is pinned by `packages/smithers/test/Bin.test.ts`. Delegation to a locally installed CLI has no successor because `@smthrs/cli` runs `dist/esm/bin.js` or `src/bin.ts` in its own package and delegates to nothing. |
