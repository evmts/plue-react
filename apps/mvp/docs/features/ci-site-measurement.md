# CI site measurement

Browser-side site measurement, the footer **Site measurement** toggle, and the
quickstart replay outcome survey have been removed from the public CI site.
Public pages do not store a daily browser ID in `localStorage` or send
`POST /api/funnel` requests.

The backend collector and `FunnelStore` Durable Object remain in place so
existing storage bindings and monitoring flows keep operating without breaking.

## Storage and operation

The [site collector](../../../ci-site/funnel.ts) accepts same-origin JSON
at `POST /api/funnel`. Browser requests omit credentials and referrers.
The collector accepts a fixed stage list and a daily UUID. A voluntary
outcome also requires an explicit consent flag. The platform rate limiter
uses the source address, but the measurement table stores no address, URL,
form contents, clipboard contents, repository name or account.

Bind `FUNNEL_LIMIT` to a dedicated rate limiter and `FUNNEL_DB` to the
SQLite-backed [FunnelStore](../../../ci-site/funnel-store.ts). Its only
stored values are UTC day, a day-specific digest of the browser ID, stage
and event count. On first access each UTC day, it removes dates older than
the preceding 30 complete days. The daily Smithers workflow can call
`funnelSummary(env, day)` with a UTC date. Missing storage raises an error.
Surface the failure as unavailable and do not substitute zero. The public
collector exposes no read route.

## Reproduce the evaluation

From an installed checkout with Playwright Chromium, run
`node --test apps/ci-site/funnel.eval.mjs`. The [evaluation](../../../ci-site/funnel.eval.mjs)
builds the real Effect UI pages and runs the collector against local
workerd and SQLite. It checks backend validation, consent, concurrent delivery,
failed storage, one-answer semantics, and verifies that public pages render
without measurement UI, browser storage writes, or `/api/funnel` requests.

## Voluntary local results (local evaluation only)

The [preview](../../../ci-site/journey-preview.js) lives outside the public
build. No deployment binds `CI_VOLUNTARY_RUNS`. Keep both gates closed
pending legal and privacy review, including consent copy, retention and
deletion. No CLI, cross-site links, accounts or invitation records supply
measurement data. The existing daily report continues to show unknown
public conversion. No aggregate is included in public status or alert mail.

In the local browser evaluation, **Start sharing** posts one `interest`
event. After acknowledgement, the tab keeps a random UUID in same-origin
session storage. **Stop sharing** clears it and prevents subsequent sends.
It expires logically at midnight UTC. Previously submitted events remain
subject to the storage cleanup above. A new opt-in starts a new sample.

With the test binding enabled, each same-origin JSON POST to `/api/funnel`
requires exactly `consent: true`, `day` (current UTC YYYY-MM-DD), `visitor`
(UUID v4) and one `stage` below. GPC and DNT block submissions.
The separate store requires interest first, deduplicates retries per
day, tab ID and stage, and rejects a conflicting result with HTTP 409.

| Stage | Evidence |
| --- | --- |
| interest | Explicit opt-in |
| copy | Successful prompt clipboard event |
| local_start | Participant says a run started |
| local_success, local_blocked | One voluntary answer, without execution proof |
| waitlist_click | Click on the link to the invitation page |
| waitlist_submit | Form submission attempted |
| waitlist_receipt | Browser observed an accepted response. Only the inbox can verify acceptance. |

The private observer's `voluntaryReport(day)` returns the
[aggregate](../../../ci-site/journey.ts) as JSON-compatible data. The
reader also requires the opt-in binding. A disabled reader returns
`disabled`. An enabled reader with no accepted opt-in for that day returns
`no-data`, including when the site producer is off. Neither returns counts.
Storage failures propagate. Only a stored opt-in permits `observed`.
The local test fixture alone exposes a read URL.

Every report identifies the UTC day and read time (`observedAt`).
`partial` flags the current UTC day. A closed day can still have gaps.
`collectionCoverage` remains unknown because accepted events cannot
establish when the producer was active. An internal write crossing midnight
retains the day validated on receipt. The collector rejects stale browser dates.

Counts represent consenting tab-days. Missing steps use same-ID set
differences, independent of event order. A missing answer can mean loss of
coverage or a skipped step. Result coverage divides starts with a reported
result by all reported starts and is null without starts. Results without
starts are counted separately. Overall visitor coverage stays unknown.
Multiple tabs, resets, midnight, lost requests and voluntary participation
limit interpretation. Never infer total users, verified runs or signups.
