---
title: Test the TypeScript tool guide
status: done
area: sdk
owner: Codex (CI tool evals)
updated: 2026-12-16
links: [../../../../packages/ci/docs/reference/typescript-tools.md]
---

The CI unit and eval suites exercise each tool in the homepage section through
the public Smithers API. The tests check declarations, dependency edges and
planned commands without running releases or model reviews. The Vitest example
is a typed fixture that must match the guide.

The testRest target tracks the guide and homepage. Literal file references
connect those inputs to the tests that read them. The resolver eval checks
that both pages and the example remain reachable from the tool guide test.

The tsup check caught a missing external list in the build example. The guide
now distinguishes the build options from the declaration options.
