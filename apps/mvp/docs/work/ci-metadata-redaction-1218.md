---
title: Exercise registry and journal boundaries with fixed examples
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/agent/registry/test/ModuleMetadata.test.ts
  - packages/smithers/flows/journal/test/RedactionLeakForms.test.ts
---

A helper can shadow a schema name before the import appears in a module.
The new case exercises the start of the token stream and keeps the inferred
metadata conservative.

The journal checks use fixed inputs for an apostrophe within a word, a
truncated container with an escaped quote and trailing whitespace. They
verify which ordinary text must remain after redaction. The focused tests
cover every branch and statement of Redaction.ts without generated examples.

These tests leave production code and thresholds unchanged. Full package
coverage remains a separate CI check.
