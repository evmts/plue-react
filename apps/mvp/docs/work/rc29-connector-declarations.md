---
title: Review the connector declarations for the next preview
status: done
area: ci
owner: codex-release
updated: 2026-12-20
links:
  - .smithers/flows/release/fixtures/public-api-baseline.json
  - packages/smithers/agent/integrations/test/ConnectorBindings.test.ts
  - packages/smithers/agent/integrations/test/Connectors.test.ts
  - packages/smithers/test/MonitorArguments.test.ts
  - packages/smithers/build/build-cli/test/OutputCas.test.ts
---

The rc.29 declaration check compared 54 packages. Every existing export
retains its target. No declaration files were removed.

- Integrations adds the Connectors namespace and the
  `@smthrs/integrations/Connectors` subpath for import and require.
  The build adds 15 declaration files and updates the package index.
  The tests exercise connection selection, authorization and replay with
  fixtures and local HTTP endpoints.
- The CLI argument parser adds monitorArguments for `flow start --ui`.
  The parser tests cover explicit option values and the argument delimiter.
- The build CLI's internal output store takes an optional size bound when
  checking an existing file and an optional rename function for fault
  injection. A refused rename needs a verified file at the destination.

The connector documentation update changed comments in 14 declaration
files. We compared all 80 integrations declarations before and after the
update using the TypeScript printer with comments removed. Every signature
matched. The aggregate export and the Connectors subpath stay the same.

Run `node .smithers/flows/release/check-api-baseline.mjs --build-declarations`
to compare fresh compiler output with this record. A match says nothing
about which package versions have reached the registry.
