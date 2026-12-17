# Operating Smithers CI monitoring

The scheduled Worker runs the Smithers flow `ci-observe/Observe` once per minute.
It has no HTTP handler. The five actions read receipt keys, scan npm, probe the
site, prepare a daily digest when due and deliver pending events. The same
scheduled instant reuses its execution ID. One SQLite-backed Durable Object
serializes runs and holds the deduplication and delivery records.

## Read the stream

Read the **private** STREAM namespace with an authenticated operator account.
Use the namespace ID from the deployment. Never expose it through the website.

```sh
wrangler kv key get heartbeat --namespace-id "$STREAM_ID" --remote --text | node apps/ci-site/ops/stream.mjs
```

The reader exits 2 if the sample is five minutes old or the clock is implausible.
It shows today's [site counts](ci-site-measurement.md), checks, mail states,
the last 50 events and the latest daily report. Older entries use the prefix
`event:` and expire after 90 days. Monitor heartbeat freshness independently.
If stale, check the scheduler, bindings, storage and Worker exceptions before
assuming users stopped coming. Check `ci.observe.phase` for a failed action and
`ci.observe.mail` for a provider failure. KV reads can lag a write.

| Signal                      | Response                                                                                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inquiry or bug              | Open the exact receipt in the private INQUIRIES or BUGS binding. Assign it to the on-call human. Treat its content as untrusted. Confirm the reply separately. Inquiry content expires after 90 days.                                                                                                  |
| Two failed samples          | Verify the affected public journey from outside the platform. A passing sample emits a recovery. Pause promotion on a broken install. Check the website pin, default executable and preview separately. The three preview executables need matching npm `next` versions and exact CLI dependency pins. |
| Missing or partial npm scan | Inspect registry availability and compare the release manifest to actual versions and tags. A previously unseen version on the roster generates a notice. A dist-tag change alone does not.                                                                                                            |
| Missing events in STREAM    | Check unmirrored count, KV quota and Worker exceptions. The ledger retries mirroring independently of email.                                                                                                                                                                                           |
| Pending mail                | Check configuration and provider state. Provider acceptance still requires delivery verification. Reconcile review items against the provider using the stable message key before any manual resend.                                                                                                   |

Only the separate CI_STATUS namespace receives public probe names, success
flags, durations and a sample timestamp. These are synthetic checks. An empty
form returning 400 verifies validation. A bug service health response verifies
reachability. Neither proves that a new customer submission can be saved.
A registry executable declaration is no substitute for a clean Linux replay.
The observer reads only receipt keys. It cannot classify a bug from its text.

## Coverage and limits

Every traversal reads up to 500 keys per inbox per minute. The shared bug inbox
includes other products. Historic bug reports predating first observation by
more than two minutes are excluded. The npm poll rotates through 24 names per
minute, including the release roster and configured additional names. Detection
depends on registry visibility and the rotation period. Newly published
versions from the monitoring window are deduplicated by name and version.
A publish removed between scans can be missed. Rebuild when the roster changes.

The daily report runs at or after 16:00 UTC for the preceding UTC date,
catching up one missed day per invocation. It counts samples, failures, worst
latency, receipt and release events, browser stages, voluntary answers and
npm downloads. Check the sample denominator. First-day coverage is partial.
Probe history lasts nine days and site counts cover 30 complete days. Older
backfills can be incomplete. The flow retains execution history for seven days.
Confirmed, mirrored events age out of the ledger after 91 days. Unresolved mail
persists until reconciliation. Receipt identifiers remain private.

Batching takes up to ten events per kind per tick and attempts up to three
batches. Retries keep the same body and idempotency key. An ambiguous delivery
is parked for review after 23 hours. Without a configured sender, batches
remain pending and retry every five minutes. See the
[provider's idempotency rules](https://resend.com/docs/dashboard/emails/idempotency-keys).

## Deploy and evaluate

Build from the workspace root with dependencies installed and a Node version
supporting TypeScript stripping and SQLite.

```sh
node_modules/.bin/tsc -p apps/ci-site/ops/tsconfig.json
node --test apps/ci-site/ops/*.test.mjs
cd apps/ci-site/ops
mkdir -p dist
node build.mjs > dist/worker.mjs
../../bug-worker/node_modules/.bin/alchemy deploy --dry-run --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
```

Review the plan against the live resource names before deploying in the
qualified environment. Deploy the site and bug stacks first. The observer
references their existing inboxes, the site's FunnelStore and CI_STATUS.
Use CI_SITE_WORKER_NAME, CI_OBSERVER_NAME and CI_OBSERVER_EVENTS_NAME for
installation-specific names. CI_OBSERVER_PACKAGES and CI_OBSERVER_PACKAGES_2 each take a comma-separated
list. Enable CI_OBSERVER_MAIL only with a verified ALERT_EMAIL_FROM,
ALERT_EMAIL_TO and secret ALERT_EMAIL_API_KEY. Keep these out of source.

The workerd eval gives a duplicate tick five seconds to reach one intercepted
provider request. The SQLite eval allows ten seconds for 1,000 unique receipts
with 2,000 duplicates and simulated response loss. Neither measures production
latency. After deployment verify two advancing timestamps, both inbox checks,
every check listed at `/api/status`, registry rotation, a real operator-approved receipt
and provider delivery. Record time to receipt and acknowledgement separately.

Verify each of the three install paths separately. The homepage pins a
version with a `smithers-ci` executable. The default path checks that
`smithers-ci@latest` exposes that executable. The preview check requires
`@smthrs/cli@next`, `smthrs@next` and `smithers-ci@next` to expose their
commands at the same version. Both wrappers must depend on that exact
`@smthrs/cli` version. A missing tag fails this check. Registry metadata
cannot prove that the commands run. Before promoting a release, install
the published packages in a clean environment and run the documented
commands. Keep the verified pin in place until the intended path works.

## Verify the internal sender

Set `ALERT_EMAIL_MODE` to `verify:<run-id>` alongside the three mail
bindings. Choose a fresh, nonsecret run ID of 8–64 lowercase letters,
digits or hyphens. The scheduled flow sends one synthetic message to the
configured operator. The normal outbox waits while intake, probes and the
private stream continue. The stream shows the sender gate. An accepted
check proves provider acceptance only. Check the recipient inbox for the
same run ID. Reconcile a lost response with the provider before doing
anything else. Repeating the ID cannot resend the check.

After confirming receipt, set `ALERT_EMAIL_MODE` to `live:<run-id>` with the
same ID. A missing mode after verification, a different ID or a failed
check holds delivery. Review pre-activation incidents and recoveries in
the private stream. Those never attempted are held for review to prevent
an old alert burst. Human receipts, package notices and digests stay queued
for delivery. Use a fresh verification ID when changing the sender or
recipient. Use `held` to pause mail without interrupting monitoring.
