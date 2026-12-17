---
title: "Run affected checks after an edit"
description: "Give your agent a one-shot command for a configured workspace or try pnpm on WhatsABI, Effect and T3 Code."
---

Your agent can check an edit before pushing. Smithers selects the tests
that depend on the changed files, runs them once and exits. Keep your
required CI jobs in place.

## Try it with pnpm

Start in a clean, trusted checkout of WhatsABI, Effect or T3 Code with
the project’s Node and pnpm versions. Paste this into your agent.

> Use $smithers-ci to set up incremental checks in this trusted pnpm workspace. Read https://raw.githubusercontent.com/smithersai/smithers/main/.agents/skills/smithers-ci/SKILL.md with curl, follow the pnpm section once and report its summary.

Review the change to `package.json`. The script fetches a pinned CLI
with pnpm dlx. Setup leaves the lockfile and workflows alone. If the
test configuration has changed, setup stops for review.

Run `pnpm install --frozen-lockfile` once. Then run this after each edit.

```sh
pnpm smithers affected
```

- **WhatsABI** builds ESM, CommonJS and declarations and runs offline
  Vitest tests. Run once before editing to warm the worker. It stays
  alive for two minutes after each check. Live provider tests stay in CI.
- **Effect** traces changed declarations through imports to core and
  isolated Vitest files. You can edit immediately, before committing
  setup. Shared runtime changes can still select the entire suite.
  Workers run in parallel, with one test case at a time per worker.
- **T3 Code** selects web unit tests with Vite+.

Effect and T3 Code compare local edits with HEAD. To inspect the last
commit, run `pnpm smithers affected --base HEAD~1 --dry-run`.
Use `pnpm smithers check` to run the entire configured test project.

Effect keeps the Vitest timeout by default. For a separate experiment
on slower runners, use the same per-test limit on both sides. This
example allows 30 seconds per test and leaves required CI unchanged.

```sh
pnpm smithers check --test-timeout 30000
pnpm smithers affected --test-timeout 30000
```

## Preview a T3 Code merge

This dry run shows which web unit tests Smithers selects for one merge.
It produces no timings. For a read-only comparison of your own CI, use
the [three-commit benchmark](quickstart.md) without running setup.

> Preview T3 Code web unit tests in a clean, disposable clone of https://github.com/pingdotgg/t3code at 54e2ae0ccd963c1e19487e5266994cfc7d28bb84 with its parent commit available. Use only trusted code and the project’s Node and pnpm versions. Keep my checkout and CI unchanged. Read https://raw.githubusercontent.com/smithersai/smithers/main/.agents/skills/smithers-ci/SKILL.md with curl. Run the pnpm setup command once. Leave only its package.json edit uncommitted. Run pnpm --config.verify-deps-before-run=false smithers affected --base HEAD~1 --dry-run --explain without installing the workspace. Report selected and total files and why. Stop before running tests.

The prompt uses [merge 57448](https://github.com/pingdotgg/t3code/commit/54e2ae0ccd963c1e19487e5266994cfc7d28bb84).
To inspect [merge 57460](https://github.com/pingdotgg/t3code/commit/54368285fff1dd2291f80437d971ece7ebb76b8e),
replace the revision with `54368285fff1dd2291f80437d971ece7ebb76b8e` and start
fresh. Both merges changed mobile translations and triggered the full web
suite in the [original comparison](https://github.com/smithersai/t3code/pull/4).

The preview brings its own parser. The one-command pnpm setting avoids a full
workspace install for this dry run.

Read `code` and `reason` in the JSON to see why Smithers chose the files.
When it can trace the change, `inputs` shows the reach of each changed file
and `widest` names the one that reaches the most tests. The counts can overlap.
Check `untraced` for tests included because Smithers could not resolve a read.
Third-party code can still read files outside the import graph.

With approval to run tests, install with `pnpm install --frozen-lockfile`.
Compare `pnpm smithers affected --base HEAD~1`
with `pnpm smithers check` in the same checkout. Keep required CI jobs in place.

## Other workspaces

For a [configured Bun workspace](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-ci/SKILL.md#bun-setup)
with a test suite, run `bun run smithers-bun affected`. Add
`--dry-run --explain` to see which tests an edit affects.

If you already have Smithers build targets, use
[smithers-ci check](quickstart.md#report-a-live-check-on-github)
to run affected targets locally or on your worker pool.
