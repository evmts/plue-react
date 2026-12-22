# Smithers CI public site

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>Compare CI runs and see which checks ran again.</strong></p>

<p align="center">
  <a href="https://ci.smithers.sh">Live site</a> ·
  <a href="../../packages/ci/README.md">CLI</a> ·
  <a href="../../packages/ci/docs/">Guides</a> ·
  <a href="#deployment">Deployment</a>
</p>

## Overview

The public site pairs the same jobs across two timelines. Select a job to see where it spent time and which work Smithers reused.

Effect UI renders the landing page and public CI docs at build time.
Browser scripts copy prompts and highlight matching jobs on both timelines. The benchmark charts use the
`@effect/ui` server renderer from the library catalog and native radio buttons.
The build also generates the sitemap, robots file and agent index. Edit the view and assets in
`packages/ci/scripts/site` or the Markdown in `packages/ci/docs`.

The public `/ci` page links to the workspace viewer and quickstart. The
`/pricing` page describes local use and sponsored trials. Both are static
articles in `packages/ci/scripts/site` and use the same renderer as the guides.

## Quickstart

Run from the repository root with workspace dependencies installed.

```sh
node packages/ci/scripts/site/build.mjs
node --test packages/ci/scripts/splash.browser.mjs packages/ci/scripts/report.browser.mjs packages/ci/scripts/playground.browser.mjs packages/ci/scripts/cloud-offer.test.mjs apps/site/scripts/deployment.test.mjs apps/ci-site/inquiries.test.mjs apps/ci-site/*.eval.mjs
```

The build refreshes the checked-in `packages/ci/docs/splash/index.html` and
writes the static Worker assets to `apps/ci-site/dist`. The tests need
Playwright Chromium or a local browser set via `CHROMIUM_EXECUTABLE_PATH`.
The report eval intercepts all browser requests and uses the production
bug handler with in-memory storage. It never sends a live report.
Release from a clean checkout to avoid stale assets.

The landing, invitation and contact pages embed [Geist and Geist Mono](https://github.com/vercel/geist-font/tree/d07fbc10040381664adb11ca590ba9402ee1914c) with their OFL license.

## Component playground

Open `apps/ci-site/dist/playground.html` directly after building, or follow
**Component playground** in a guide footer to `/playground`. Press `/` to
search. Choose a state, color scheme and width, then copy a link to that view.
Previews use local samples. Submitting a form validates it locally.

See the [CI design system](../mvp/docs/features/ci-component-playground.md)
for the shared tokens, styles and instructions for adding examples.

## Private delivery review

The observer’s private heartbeat lists the oldest 50 parked mail batches under
`parked`. Compare the total by status before assuming the list is complete.
Each row counts events, mirrored events, human inquiries or bugs, and alerts
with a later confirmed delivery for the same check. A later delivery does
not establish delivery of the earlier alert. Review ambiguous attempts in
the private inbox before retrying. The active count separates mirrored alert-only
batches older than a day that were rejected or never started. Every check in
the batch must be passing now with at least three samples and no failures in
the past five minutes. The original rows remain in the parked list. The
`historical-` prefix records recovery, never mail delivery. A stale or failed
probe brings the batch back into review. The public status page excludes this data.

## CI availability

The Worker renders `/status` with the catalog’s Effect UI HTML renderer and
serves the same snapshot at `/api/status`. The status source is the
`health` key in `CI_STATUS` (the site stack’s `ci-status` KV namespace).
The monitor writes a UTC millisecond `at` and a `checks` array of
`{name, ok, ms}`. Only recognized names, numeric outcomes and durations
are public. An HTTP 200 means the reader responded. Use `overall` to
distinguish `passing`, `degraded` and `unknown` results.

The preview check requires the advertised version on `smithers-ci@next`, `smthrs@next`
and `@smthrs/cli@next`, their executable entries and both exact CLI dependencies.
The homepage must contain the command displayed on the status page. Its exact
npm manifest must identify that package and version and declare a nonblank
executable path. A change to all three preview tags leaves preview status
degraded until the command and tags agree again. The default npm check
validates the package and executable at `latest` independently. These checks
read registry declarations. A clean installation still requires a separate test.
The API also reports four independent verdicts under `components`. The pinned
`preview` includes the homepage, preview executables and quickstart.
`defaultInstall` checks npm latest. `site` covers contact, validation,
bug intake, measurement and registry scanning. `cloud` covers all five Cloud
checks. Only a passing preview displays the versioned local command.
All four components use the same timestamp and failure precedence as `overall`.

All fourteen probes must pass in a snapshot less than five minutes old
to show a passing result. A fresh failure takes precedence over missing
data. An absent snapshot, stale sample or unreadable store means unknown.
The Cloud probes check the Hub, API and build cache health responses.
The session and billing checks expect a JSON 401 for anonymous requests.
They never sign in, read balances, start jobs or place orders. Confirm
payment processing separately with the [billing runbook](../mvp/docs/features/compute-billing.md).
Deploy the observer first and confirm the new keys in its heartbeat.
An older writer leaves the corresponding results unknown.
The page shares the site Worker and can be unavailable during a site outage.

## Cloud invitations

The private alpha form at `/invite` posts to `/api/invitations` with or without
scripts. It requires an email and a public GitHub repository URL in the
`repository` field. The Worker checks the URL format. Reviewers confirm public
access when reviewing requests. Direct private projects to `/contact`.
An invitation request never starts a workload or grants access.

Look for `service: "cloud-alpha"` in the private inquiry records described
below. The Worker sets that value from the route. These records use the
same retention, limit and opaque receipt format as consulting. To smoke-test
without creating a record, POST an empty URL-encoded form to `/api/invitations`
and expect HTTP 400.

## Consulting inquiries

The form at `/contact` posts to `/api/inquiries` with or without
scripts. The Worker validates the fields and writes to its private `INQUIRIES`
KV namespace. Open the Worker's **Bindings** in Cloudflare, select
**INQUIRIES**, then open a key beginning with `inquiry:` to read the message.
The namespace name is the Worker name followed by `-inquiries`. Entries
expire after 90 days. There is no public read endpoint. A separate scheduled [Smithers
workflow](../mvp/docs/features/ci-monitoring.md) reconciles receipts with the
private event stream and email outbox. Sending requires a configured provider.

Deploy the Worker with the assets and all bindings on **every release**.
An assets-only upload removes the form handler. Smoke-test the route without
writing a record by posting an empty URL-encoded form and checking for HTTP 400.
The browser tests use local workerd and temporary KV for real submissions.

## Updating benchmark results

The home page summarizes the full historical replay. The benchmark reference includes the interactive comparisons. See
[`measurements.mjs`](../../packages/ci/scripts/site/measurements.mjs). The
WhatsABI chart uses [paired clean and warm runs](../../nix/whatsabi/results.jsonl).
The predictive charts use the all-checks series from the [full historical
report](../../packages/ci/benchmarks/results/2026-12-15/report.json).
Run `node packages/ci/benchmarks/results/2026-12-15/failure-times.mjs` from the
root to regenerate the repository breakdown from the pinned job archives.
Each pair records seconds to the first new failure in the usual and Smithers
orders. The homepage compares the pooled mean waits from the full report,
giving each change with a new failure equal weight. A repository with no
such changes has no timing estimate.
Generate `confidence.json` with the adjacent `confidence.mjs` against the same full run.
The Vite example uses recorded durations and two simulated orders for the same jobs.
The controller in `inspect.js` highlights pairs. Native radio buttons work even with scripts disabled.
The skipping experiment is separate. Keep the sample, units and slower
results visible when updating a figure.

To refresh the snapshot, [run the full benchmark](../../packages/ci/docs/predictive-benchmark.md).
Save the report alongside the earlier `prior-report.json` for the same corpus in a new dated results directory. To reproduce the separate
graph timing, run the accompanying `live-impact.mjs` from a clean, built
checkout at the revision recorded in `live-impact.json` and redirect stdout outside the checkout.
Keep the timing data and script with that report. Update the snapshot path,
check the captions against the data and run the browser tests above.

## Deployment

Use an authenticated Alchemy environment. Select a stage and review the plan
before deploying. By default the Worker uses workers.dev. Set
`CI_SITE_WORKER_NAME` for a distinct preview and leave `CI_SITE_DOMAIN`
unset until the existing hostname and routes are ready to migrate.
For an existing installation, set `CI_SITE_STATUS_NAMESPACE` to the current
status KV title if it differs from the Worker name followed by `-status`.
Verify the plan preserves both KV namespaces, the FunnelStore Durable Object,
both rate limits and the custom domain before deploying.
The build generates `/llms.txt` from the public pages and renders
`/blog/launch` from `docs/blog/smithers-ci-launch.md`. The legacy path
`/benchmarks` redirects to the benchmark reference.

```sh
cd apps/ci-site
../bug-worker/node_modules/.bin/alchemy deploy --dry-run --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
../bug-worker/node_modules/.bin/alchemy deploy --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
```

The [five-minute Cloud health review](../mvp/docs/features/ci-monitoring.md#five-minute-cloud-health-review)
combines independent Cloud checks, hosted canary results, Worker deployments,
errors and the private heartbeat. Its history and findings stay on the operator host.
