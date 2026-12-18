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
