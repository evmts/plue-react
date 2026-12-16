---
title: "Run affected checks after an edit"
description: "Give your agent a one-shot command for a configured workspace or try the pnpm preview on WhatsABI, Effect and T3 Code."
---

Your agent can check an edit before pushing. Smithers selects the tests
that depend on the changed files, runs them once and exits. Keep your
required CI jobs in place.

## Try the pnpm preview

Start in a clean, trusted checkout of WhatsABI, Effect or T3 Code with
the project’s Node and pnpm versions. Give your agent the
[Smithers CI skill](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-ci/SKILL.md#pnpm-setup)
and this prompt.

> Use $smithers-ci to set up incremental checks in this trusted pnpm workspace. Run setup once and report its summary.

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
- **Effect** selects core and isolated Vitest tests.
- **T3 Code** selects web unit tests with Vite+.

Effect and T3 Code compare local edits with HEAD. To inspect the last
commit, run `pnpm smithers affected --base HEAD~1 --dry-run`.
Use `pnpm smithers check` to run the entire configured test project.

## Other workspaces

For a [configured Bun workspace](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-ci/SKILL.md#bun-setup)
with a test suite, run `bun run smithers-bun affected`. Add
`--dry-run --explain` to see which tests an edit affects.

If you already have Smithers build targets, use
[smithers-ci check](quickstart.md#report-a-live-check-on-github)
to run affected targets locally or on your worker pool.
