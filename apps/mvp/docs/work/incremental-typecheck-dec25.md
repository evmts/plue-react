---
title: Reuse compiler state between app typechecks
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - apps/mvp/package.json
  - .smithers/flows/land/typecheck.test.mjs
---

The landing check inserts one error at a time in the browser, worker,
infrastructure and eval projects. Each invocation starts at the browser
project and stops on its first error. Previously, later probes compiled
every earlier project from scratch.

The five VibeLang projects now keep separate incremental state in
`apps/mvp/node_modules/.cache/typecheck/`. The Node attach project has its
own file because its platform libraries differ from those of the worker.
The normal `pnpm typecheck` command still visits the same five projects
in order. The compiler checks the current inputs on every invocation.

Run `pnpm exec smthrs test '//.smithers/flows:land'` from the repository
root to exercise the real error probes. Afterward, run `pnpm typecheck`
twice in `apps/mvp` to check recovery after the probes are removed and
to measure the repeat run. The compiler state is local to the checkout
and disposable. Keep it out of shared test results and source archives.
