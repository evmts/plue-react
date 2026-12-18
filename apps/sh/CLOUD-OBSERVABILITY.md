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
emit pending, failed or settled stop outcomes. Measure age from the original
stop timestamp (or pending creation), so retries and restarts retain backlog age.
CI emits pending and terminal categories, distinguishes customer failures from
interruptions/infrastructure, and counts optional view, learning and gift observer
failures separately. Replaying a stored CI receipt does not count a new terminal
execution. Success is emitted only after its authoritative receipt is saved.

## Check an hour of outcomes

From a trusted checkout use Node 26 and a private operator account. Filter a
Workers Logs export to the events above and the CI messages below. Use one JSON
object per line with the structured log fields at the top level, the log record's
unique stable `$metadata.id` (or `id`), and its `timestamp` (ISO UTC or epoch
milliseconds). Keep Effect's `message` and `annotations` object intact. Use
the event ID from the log store. Request IDs span multiple stages and cannot
identify individual records. Keep the raw export out of source control and chat.

```sh
node apps/ci-site/ops/outcomes.mjs --ingest < "$PRIVATE_JSONL" |
  jq '{imported,plannedRuns,site:.byStage.site,steps:.byStage.step,stop:.byStage.stop}'
node apps/ci-site/ops/outcomes.mjs | jq '.byStage'
```

The first command imports records into `~/.smithers/ci-health/outcomes.sqlite`.
The second reads the rolling hour. Both prune samples older than seven days.
Use a separate profile per environment. The database stores keyed event and
execution digests, fixed categories, times and numeric values. Reimporting the
same events preserves counts. Exit 2 indicates skipped rows or an empty window.
Check `imported` before interpreting any rate. A null stage means no evidence.

- Compare each stage's observed count and category shares. Compare `http5xxRate`
  with Worker errors. Look for changes in stream interruptions and pending stop
  ages. Maximum observed age describes the sample. Check current queue depth and
  oldest open work separately.
- `ci.start` measures admission. `ci.job.call` counts checkout and step attempts.
  `ci.repo_flow.plan` defines the execution cohort by first plan seen in the hour.
  Inspect `plannedRuns` for unique runs, including refusals. Final
  `ci.repo_flow.status` records provide separate job verdict and publication counts.
  A reported failure counts as published. A retry cannot inflate that rate.
  Investigate conflicting verdicts immediately.
- A missing final record can mean work in flight, loss of telemetry or failure to
  publish. Compare the oldest unresolved age with the run deadline, then check the
  run and the expected GitHub SHA privately. Continue tracking long-running work
  after it leaves this window. A logged send still needs a GitHub readback.

These are observed rates in an operator export. Verify sampling, ingestion,
an end-to-end hosted receipt and independent paging before claiming coverage.

Run `node --test apps/ci-site/ops/outcomes.test.mjs` at repository root and
`vitest run test/RequestTelemetry.test.ts test/Cloud.test.ts test/AgentCi.test.ts`
from `apps/sh` with Node 26 and prepared workspace dependencies. The tests use
SQLite and local services without delivering alerts or contacting billing providers.
