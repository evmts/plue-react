---
"@smthrs/build-cli": patch
---

`TestUnits` now compiles walked resolver rows once into strongly connected
components (SCCs) with bitset reachability and a reverse-DAG inverted index,
avoiding redundant per-test closure walks, repeated sorting, quadratic reason
copying in `select`, and unnecessary workspace-package lookups when a target
has no dependencies. Unit keys, contract 9 closures, and fail-closed selection
for dynamic, unresolved, shared, asset, and unattributed files remain
bit-for-bit identical.

`TestUnits.run` schedules selected units deterministically by longest estimated
weight first. Targets with `coverage: true` continue running one Vitest process
per unit to preserve per-unit coverage blobs for native `--merge-reports`
threshold checks (flagging incomplete coverage evidence when blobs are missing
or a unit fails). Targets with `coverage: false` and no `bail` now run
selected units in deterministic bounded batches verified strictly against
Vitest's native JSON report, failing closed on missing, duplicate, or
unexplained batch failures and reporting that coverage was disabled on the
target.
