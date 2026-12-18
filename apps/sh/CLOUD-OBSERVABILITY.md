# Cloud outcome records

`RequestTelemetry.ts` is the allowlisted diagnostic boundary. HTTP records contain
only a fixed stage, route template, known method (or `OTHER`), status, category,
elapsed time and validated/generated request UUID. Exception names, messages,
causes, URL hosts, parameters, query strings, headers and customer identifiers
are excluded. Unknown routes use a fixed fallback, never the concrete path.

The existing `site.api_exception` and `site.api_5xx` alert filters still work.
Their `path` field now contains the same fixed route template as `route`.

Count `*.request_outcome` once per stage to retain request denominators, including
early returns and handled 4xx/5xx responses. Do not sum site, edge API, Hub and
`cloud_http` records into one denominator. A single request can cross all three boundaries. Categories distinguish policy, quota, invalid input and infrastructure.
An HTTP response describes headers. The value `completion=upgraded` does not claim that a
WebSocket finished. The site proxy separately emits `site.stream_outcome` for EOF,
upstream read failure or downstream cancellation while retaining backpressure.

`cloud.outcome` contains a fixed stage, category and age in milliseconds, never
run, team, repository, lease, funding or workspace identifiers. Wallet holds and
settlements distinguish policy/quota refusal from infrastructure failures. Sweeps
emit pending, failed or settled stop outcomes; age is measured from the original
stop timestamp (or pending creation), so retries and restarts retain backlog age.
CI emits pending and terminal categories, distinguishes customer failures from
interruptions/infrastructure, and counts optional view, learning and gift observer
failures separately. Replaying a stored CI receipt does not count a new terminal
execution. Success is emitted only after its authoritative receipt is saved.

These logs supply bounded inputs for persisted log queries. Runtime invocation
error counts and isolate-local counters do not establish product success. Private
execution deduplication, oldest-queue snapshots, missing GitHub publication,
end-to-end hosted CI receipts, Loki ingestion and independent paging still require
separate evidence; absence of records must remain unknown. No deployment or
production dashboard ingestion is asserted by the local tests.

Validation: run `vitest run test/RequestTelemetry.test.ts test/Cloud.test.ts
test/AgentCi.test.ts` from `apps/sh` with Node 26 and prepared workspace dependencies.
The tests capture console sinks, use real SQLite failures and local Effect services,
and never deliver notifications or contact billing providers.
