---
title: Correct sandbox, migration and debugger command guidance
status: done
area: sdk
owner: Codex command guide review
updated: 2026-12-25
links: [../../../../packages/smithers/flows/sandbox/docs/guides/run-a-long-command.md, ../../../../packages/smithers/migrate/README.md, ../../../debugger/README.md]
---

The sandbox guide now registers the four host flow declarations. The
migration README describes how the verifier handles captured output and
why both reports still need review. The debugger README explains the
120-second wait and how to inspect the run without starting it twice.

The sandbox registration and migration redaction tests passed in
Cloudflare, along with formatting checks. A debugger smoke check ran
the bundled audit example with and without waiting. The first call
returned while running. The second reported the expected failure,
which matched the saved run.
