---
title: Preserve external job types in packaged declarations
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/flows/flow/src/ExternalJob.ts
  - .smithers/flows/release/check-api-baseline.mjs
  - .smithers/flows/release/check-api-baseline.test.mjs
---

When TypeScript could not name the recursive return type of an annotated
external job across packages, it emitted `/*elided*/ any`. An agent or
sandbox consumer could then access arbitrary fields and call a job with
an invalid payload. Exporting `BoundaryFlow` keeps the child call typed.
The baseline check rejects this compiler marker before hashing declarations,
including during an explicit update.

The 54-package comparison kept every export path. Eight declarations
changed across seven packages. These include the four host flows, the
annotation fix, runtime encoding services and the optional failed test key.
Strict ESM and CommonJS consumers accepted older reports and rejected
invalid field access, command inputs and key types.
