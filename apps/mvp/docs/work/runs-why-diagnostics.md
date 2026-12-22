---
title: "runs why: workflow diagnostics command"
status: done
area: cli
owner: claude-opus-4-6
updated: 2026-12-21
links:
  - feature: docs/features/runs-why.md
---

Native `smthrs runs why` command for diagnosing why a run rebuilt, what changed,
where the first failure was, or why a run is waiting. Read-only, pure function
API with CLI integration.

## Delivered

- `packages/smithers/src/diagnosis/Why.ts` — pure diagnosis functions
- `packages/smithers/src/diagnosis/WhyRender.ts` — human and machine rendering
- `packages/smithers/src/cli/WhyCommand.ts` — CLI registration on `runs` group
- `packages/smithers/test/Why.test.ts` — unit + CLI integration tests
- `apps/mvp/docs/features/runs-why.md` — feature doc
- Package exports in both `exports` and `publishConfig.exports` (ESM + CJS)
- README subpath-only entries, CHANGELOG entry

## Review fixes applied

- WhyRender.diffDetail shows outcome, cache tag, and sequence delta together
- Downstream nodes carry dependency paths including multi-hop; diamond edges
  deduplicated via BFS with visited map
- Multiple execution IDs refuse step extraction (empty steps, explicit gap);
  scoped to graph-relevant event types only so parent lifecycle events are
  ignored
- First-failure refuses analysis with multiple execution IDs
- Missing telemetry summary says "cause unknown (missing engine telemetry)"
- Downstream labelled "reachable" not "affected"
- Top file comment reports correlation, not causation
- Raw digests and secret fields never in output
- `planIdentity` field: compares recorded plan digests privately; reports
  unchanged, changed, or unknown (forced unknown on ambiguous or projection gap)
- Step key changes with unchanged plan and no cache decisions carry explicit
  caveat that step keys can be run-specific
- General gap "no cache decisions recorded; cache cause unknown" when target
  steps exist but no cache provenance observed
- One side missing telemetry summary includes "cause unknown" even with diffs
- `noTelemetry` declared before use
