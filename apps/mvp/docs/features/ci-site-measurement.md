# CI site measurement

The CI site records page categories, actions and optional answers to the
[quickstart](https://ci.smithers.sh/docs/getting-started/quickstart) question.
Use **Site measurement** below the footer to disable counting in this browser
or to opt in to counting return visits within seven days. With Do Not Track,
Global Privacy Control, disabled storage or no scripts, the site remains
usable and omits measurement.

## Reading a daily report

- A **visitor** is one participating browser with a random ID that changes
  each UTC day. Multiple devices, cleared storage and private browsing can
  count the same person more than once. Counts are estimates. Script
  blockers and lost connections can reduce coverage.
- **Events** count actions. **Visitors** count unique daily IDs at each
  stage. Stages overlap. Someone can start on a docs page or reload it.
  The docs total includes quickstart, benchmark and predictive pages. The
  prompt copy total includes benchmark and setup prompts. A denied clipboard
  write counts as a manual fallback.
- Receipt events mean the browser received a confirmation. For accepted
  inquiries or bug reports, use the server inbox. The site does not infer
  a successful installation from copying a prompt or a purchase from visiting
  a page.
- The six voluntary replay outcomes describe the visitor's own experience.
  The quickstart accepts one answer per participating browser per UTC day.
  Selecting a choice sends nothing until **Share my answer**. A failed send
  leaves the choice intact. A repeated delivery of the same answer counts
  once. There is no automatic reporting from local CLI runs.
- Return measurement is off by default. A participating browser remembers
  the day of its last visit locally. A visit one to seven UTC days later
  contributes to `return_7d`. The denominator `return_opt_in` is today's
  participating visitors. This measures the share of participating visitors
  who came back recently. It cannot measure retention of an earlier cohort
  or establish that anyone reran the CLI.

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
workerd and SQLite. It checks opt-out, consent, concurrent delivery,
failed storage, one-answer semantics and redaction. Seed 1217 generates
256 requests at concurrency eight. The local latency budgets are 500 ms
at p95 for that workload and two seconds from clicking Share to an
acknowledgement in the browser. A separate three-second budget covers
navigating to the quickstart and copying a prompt while requests to the
collector are held open. These budgets exclude hosted network latency.
