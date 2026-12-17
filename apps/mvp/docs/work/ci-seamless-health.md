---
title: Operate hosted CI using bounded run statistics
status: done
area: app
owner: Codex CI operations
updated: 2026-12-16
links: [../../worker/flows/CiPerformance.vibe]
---

Use the library catalog's durable @smthrs/flow, @smthrs/agent ModelStep
and @smthrs/model Classifier. Only aggregate durations and counts cross
the model boundary. Reports and suggested changes stay in operator runs.

The observer runs after settlement, using the engine's execution timestamps.
It requires ten comparable completed runs, reads at most 100 candidate
rows and ten primary keys, and has a two-second budget. The idempotency
key admits one report per repository and flow per UTC day. Missing history
and failed starts leave verification unchanged. Inspect the outcome counts
on `smithers_ci_performance_reviews`, trace `ci.performance.inspect` and
look for `ci.performance.report`. A proposal never edits a checkout, sends
mail or authorizes customer contact.

The PostgreSQL tests run the report through the durable engine with a
scripted model, including metering, uncertain decisions and redaction.
The decision table checks 8,192 failure and timing combinations. Run
`z3 worker/flows/CiTrend.smt2` for the integer median and threshold proofs.
Both queries must return `unsat`. These proofs cover the timing predicates
only.
