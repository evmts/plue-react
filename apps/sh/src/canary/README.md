# Canary state and delivery

This monitor measures URL and package contracts. Hosted CI needs its own completion receipt.
`/status` returns `unknown` for missing, future or older than seven minute evidence.
`/healthz` returns 503 when ticks are absent or expired. An independent heartbeat
watcher must poll that route and verify its own destination. Deploying this code
alone does not establish that watcher or recipient delivery.

Flows Studio serves the editor at `https://flows.smithers.sh/`. Check it with
`homepage:flows`. The separate `docs-redirect:flows` probe checks that `/docs/`
still redirects to the Flows documentation directory on GitHub.

Check authenticated `/history?limit=1` for `configuredChannelCount` and
`pendingAlertCount`. Zero channels means there is no remote destination.
The pending count covers the entire queue even when the response lists only
one recent alert. It should reach zero after each destination accepts delivery.

The deployed Worker defaults to two consecutive failures before an incident
and two consecutive passes before a recovery. A single pass during a continuing
outage does not send an all-clear. The latest probe results remain visible on
each tick even while the notification threshold is pending.

Worker transitions and their outbox commit together in Durable Object SQLite.
Each channel records attempts, HTTP status, acceptance and attempt time separately.
Failed and unconfigured batches remain pending across ticks and restarts. A tick reads the oldest eight pending alerts. A recovery waits for the incident on each failed channel. Retries
retain the original batch and report. Accepted channels are excluded. HTTP success
means provider acceptance, never human acknowledgement. Reconcile ambiguous Slack
and Telegram requests privately. Those providers offer no idempotency contract.

The CLI requires `--state-file <sqlite-path>` with `--notify`. An exclusive lock
directory rejects concurrent invocations. After a crashed CLI, reconcile pending
provider attempts before removing its `.lock` directory. JSON state files from the
old implementation are incompatible. Reconcile their outstanding alerts before
initializing SQLite. No added library is needed (Node's built-in SQLite, existing
canary state/transport modules).

GitHub Actions serializes full runs without cancelling active runs. It restores
the last trusted main run’s state artifact, including runs with failed probes,
and uploads the updated database even when probes or notifications fail. Filtered
manual diagnostic runs use a separate queue and never restore or upload alert state.
The next full run skips diagnostics when finding the last state owner. For a
single attempt, it also logs and passes over a cancellation with zero jobs or
a failed restore where both the probe and outbox upload were skipped. GitHub
must confirm the full job list. A retry, an interrupted job or a run that
entered the suite remains a possible writer even when no artifact is found.
Skipping nonwriters cannot establish first use. State artifacts last seven days.
Missing or expired state after adoption fails closed. First adoption (no previous
trusted run, or a previous workflow without the durable outbox) initializes state
automatically. After adoption, manually dispatch `bootstrap_state=true` only after
reconciling outstanding alerts. This deliberately starts a new incident baseline.
Do not silently fall back to an older artifact. A terminated runner before upload
requires reconciliation. Keep artifact access private. Reports contain operational
probe details, while credentials are never persisted in this database.

Run offline regressions from repository root with Node 26:

```sh
(cd apps/sh && node node_modules/vitest/vitest.mjs run --config vitest.canary.config.ts --coverage.enabled=false)
```

The API health probe is owned by `apps/sh/worker/Router.ts` at `/api/health`.
A 502 remains a failed upstream health observation.
Live destination acceptance, recipient acknowledgement, deployment identity and
independent heartbeat coverage require separately authorized operational checks.

## Route scheduled alerts through the CI observer

For a same-account production deployment, first validate the existing observer
sender and verify its single intended recipient using the
[CI mail gate](../../../mvp/docs/features/ci-monitoring.md#verify-the-internal-sender).
Set the optional secret `CANARY_EMAIL_RECIPIENT_SHA256` on the Alchemy deployment
to the lowercase SHA-256 hex digest of the trimmed, lowercased recipient address.
Keep that configuration in the approved deployment environment for updates.
Omitting it disables the binding. The canary never receives the provider API key.

The private `CI_OBSERVER` binding targets `smithers-ci-observe` and the named
`ci-observe` Durable Object. The observer validates the recipient digest and
live verification gate, then queues only the original timestamp and bounded
probe identifiers. It ignores new events at least one day old. Reconcile those
privately. For a recent event, allow one minute for the normal sender tick and
one more five-minute canary interval for confirmation. The canary uses the
original timestamp on retries. Queuing alone does not clear the alert.
Only `accepted` from the same observer batch can clear this channel. Confirm
the actual inbox separately. GitHub Actions keeps its own destination settings.
