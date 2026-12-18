# Cloud Compute Billing & Prepaid Credits

Cloud is on a private waitlist. Local and self-hosted use remains free. This backend has no self-serve team subscription or automatic trial conversion. The metering and recovery details below describe existing obligations and the disabled purchase path.

## Pausing sales

Leave `COMPUTE_SALES_ENABLED` unset on ChatApi and its execution host. Leave the independent `SH_CLOUD_SALES` switch unset on ShApi as well. A pause rejects new checkout links, paid machine admission, paid fork reservations and credit grants, including queued work. An existing wallet alone grants no access. Explicit deployment membership, sponsored owner access and separately invited repositories retain their existing limits.

An exact retry of an outstanding hold returns its prior result without a second debit. A different duration or a closed lease cannot start another reservation. New paid usage stays paused even for invited buyers with a balance.

New discretionary grants stay closed during the pause. A previously queued grant reports `SalesPaused` and logs `billing.grant.paused` with the grant ID. The execution retries for up to 30 minutes. When an alarm runs out of time, the next alarm resumes the same execution. Do not submit a second grant while the first is retrying. If retries expire, check the original grant ID against the ledger and execution history before considering any replacement. Refunds and verified payment credits use separate paths.

Keep webhook, inventory, support, refund and settlement services running. A pause cannot revoke a link already issued by Stripe or stop subscriptions managed outside this service. Check outstanding provider sessions and external recurring charges separately. Unissued orders marked `sales_paused` stop retrying. Reconcile them against Stripe before considering a replacement order.

## Deployment branch pricing and metering

- **Rate:** `2×` Cloudflare Containers pricing (`COMPUTE_PRICE_MULTIPLIER`, default `2`). For `standard-1` (0.5 vCPU, 4 GiB, 8 GB disk), this is `41.12 micro-USD/sec` (~`\$0.148/hr`).
- **Free tier:** `\$0` free cloud sandbox credit. Deployment Members of `GITHUB_REPOSITORY` continue using deployment-funded machines (`billing_mode = 'deployment'`).
- **Top-up packs:** `pack_10` (`\$10`), `pack_25` (`\$25`), `pack_50` (`\$50`) via Stripe Checkout.
- **Hard cap:** Minimum balance to wake a paid sandbox is `\$0.05` (`50_000` micro-USD). `sandbox/Keep` bills incremental elapsed seconds on every 60-second `Budget.seen` tick; when balance hits `0`, the container checkpoints and sleeps immediately.

## smithers.sh cloud forks

When enabled, Cloud uses the same Postgres balance as ChatApi. Preview access is independent. An explicit same-origin `POST /api/cloud` reserves 900 or 3600 seconds with a per-person idempotency key. The [launch rate](../decisions/0175-third-party-contributors-paid-compute-and-forks.md#public-cloud-forks) is $0.36 per hour, independent of the deployment multiplier. A 15-minute hold requires $0.09 and a 60-minute hold requires $0.36. The browser sends the quoted hourly price in `x-smithers-hourly-micro-usd`. Both services reject mismatched quotes for new reservations. Settlement prorates the original hold and rounds the total up once to the next micro-dollar. The Hub starts the clock after the fork is ready and maintains an alarm for timeout, shutdown and settlement retries. Once the Hub accepts Stop, it records the end time and schedules recovery before checkpointing. A failed snapshot or delayed wallet cannot extend that time. The unused part of the hold returns after confirmed shutdown and successful settlement. Startup failure costs zero. The ledger has one hold and one settlement for each funded lease.

For activation, configure the following in the deployment environments.

1. Bind the same high-entropy `CLOUD_LEASE_KEY` (at least 32 characters) to ShApi and ChatApi. Only the service binding calls `POST /api/billing/cloud-lease`. Keep this key available until all outstanding sessions have settled.
2. Apply migrations 0144 through 0146 before the billing workers start. Configure a separate test merchant environment with both Stripe secrets and the event list below. Start with no eligible buyers. Confirm the scheduler completes an inventory scan and a reconciliation pass before approving one test account.
3. Deploy ChatApi and the matching ShApi, sandbox image and site. Check the production `CHAT_API_SERVICE` binding, session cookies and approved repository list. Set an R2 expiration policy scoped to `cloud-cache/` only. Other prefixes hold durable workspace data.
4. Verify a test top-up and duplicate delivery, start a paid fork from a ready preview, run a cacheable build and stop early. Confirm the credit returned in recent activity and a cache hit on a second fork of the same source. Let the second session expire with the browser closed and check the container has stopped and the total charge is capped.

## Sponsored team CI

A [team gift](../../../sh/AGENT-CI.md#sponsored-team-gifts) funds 15-minute
Cloud forks and automated checks for one approved repository for 30 days once
both local agent checks and hosted GitHub checks work for the team.
The Hub keeps separate capped sponsor reservations and records the person who
redeemed the gift, team, repository, activation state, expiry and usage. Gift starts never request
a wallet hold, settlement, Stripe checkout or subscription. A gift creates no
repository rights and supplies no settled revenue. It is disabled by default.

## Sponsored owner

Set `COMPUTE_OWNER_GITHUB_ID` to one numeric GitHub account ID in the ChatApi deployment environment before planning and deploying. Omit it for no owner. The server checks the immutable GitHub identity in Postgres. A login string, repository role or request header cannot enable this exemption. It grants no repository permissions. Other accounts retain the existing deployment and prepaid rules.

The owner starts without a minimum balance. A zero-value cloud hold records the quoted maximum. Settlement writes the prorated list amount in ledger metadata exactly once. Existing paid holds keep their refund terms. Sandbox ticks record usage at the configured multiplier without debiting prepaid credits. Account settings and Cloud show cumulative sponsored usage separately from actual spending. Provider invoices and model charges are separate.

Before enabling traffic, check the signed-in account response for `sponsored: true`, then verify a short test session increases `sponsoredUsageMicroUsd` and leaves lifetime spending and credit unchanged. Roll out the binding and both services together.

## Enabling a compute purchase

Checkout starts disabled. Use distinct databases, Stripe credentials, webhook secrets and return origins per environment. Set these values in the ChatApi deployment plan, including the durable execution worker. Use the production API endpoint except in isolated tests.

| Variable | Purpose |
|---|---|
| `STRIPE_SECRET_KEY` | Create, list and retrieve Checkout Sessions, read expanded charges and list disputes |
| `STRIPE_WEBHOOK_SECRET` | Verify callbacks at `https://smithers.sh/api/billing/webhook` |
| `COMPUTE_SALES_ENABLED` | Only the exact string `true` permits sales. Missing or any other value keeps sales paused |
| `COMPUTE_BUYER_GITHUB_IDS` | Comma-separated numeric GitHub account IDs approved for checkout and paid admission. Empty admits none |
| `COMPUTE_TAX_MODE` | Set `automatic` after configuring Stripe Tax or `manual` only after finance approves collecting no tax in Checkout. Other values close sales |
| `COMPUTE_CHECKOUT_ORIGIN` | Trusted HTTPS origin without a trailing slash. Defaults to `https://smithers.sh` |
| `COMPUTE_PRICE_MULTIPLIER` | Deployment sandbox multiplier. Defaults to 2 |

Before inviting a buyer, confirm usable workspace access, seller identity, payment and payout eligibility, approval for prepaid credit, permitted territories, tax treatment, published terms, refunds and support ownership. Record the approved terms version in the order writer whenever the offer changes. The recorded version identifies the quote. It does not establish consent to renew.

Register Checkout events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`. Include `charge.refunded`, `charge.refund.updated`, `refund.created`, `refund.updated`, `refund.failed` and the `charge.dispute.` events `created`, `updated`, `closed`, `funds_withdrawn` and `funds_reinstated`. Verify a signed delivery using Stripe test mode.

## Payment lifecycle

1. A signed-in person sends `POST /api/billing/checkout` with `{ "packId": "pack_10" }` and a UUID `Idempotency-Key`. Keep that UUID across retries. The database binds it to the buyer, pack, amount, tax mode and return destination before `billing/Payment` starts. A successful response includes the Stripe URL. On 202, repeat the same request. On 409, check the existing order before starting another. Deployment admins must also supply a fresh UUID per intended `POST /api/billing/admin/grant` and keep it across retries.
2. Stripe receives a stable key per order. Never recreate an unresolved order after the 20-hour cutoff. Check the original in Stripe using its order metadata. If a payment exists, match it to the order and recover that session under review.
3. Signed callbacks store event references before waking reconciliation. The five-minute cron recovers missed starts and missed callbacks, checking up to three outstanding orders and ten due sessions per run. Completed sessions are checked daily subject to backlog. Monitor the oldest due check and increase capacity before expanding the pilot.
4. Reconciliation retrieves current Stripe state. Paid USD subtotal must match the pack. Tax is tracked separately. A transaction with a locked wallet posts one top-up per session. A revision check rejects stale concurrent reads. A signed-in `GET /api/billing/account` with `x-smithers-order` returns the buyer's receipt. A return URL alone proves nothing.
5. Authorized operators initiate approved refunds through Stripe against the original charge. The wallet tracks cumulative refunds and disputes, capped at the pack value and prorated for tax. Reinstated funds can restore credit. Spent shortfalls block new paid consumption and purchases while existing reservations settle. Do not use admin grants to simulate refunds.

## Reconciliation and incident response

- An independent [Stripe session inventory](https://docs.stripe.com/api/checkout/sessions/list) scans 50 sessions per scheduled run, saves its cursor atomically and starts over an hour after reaching the end. This catches restored databases and missed events even if the original local order is missing. Only references and quoted credit for paid compute persist. An unmatched payment creates a review item and never grants credit by itself. Track `last_page` and `last_complete` in `compute_audit_progress`. Monitor the scheduler externally so a total cron outage is detected.
- The checkout gate requires a successful scheduled reconciliation in the last 15 minutes, a provider inventory page in the last 90 minutes and a full inventory in the last 24 hours. A session or order more than 15 minutes past its scheduled check also pauses sales. An incomplete provider pass cannot refresh the reconciliation timestamp. Existing payments, signed events, balances and lease settlement remain available during the pause.
- Every five minutes, separate `billing/Watch` runs inspect recovery freshness and the review queue. Configure [Admin alert channels](spend-alerts.md#channels) and confirm delivery independently. Each category has one active incident until it clears. The notice carries only the category and settings link. Check the queue for every case, including new arrivals during an open incident. Look up the delivery receipt for each channel. A refused delivery requires intervention.
- Route `billing.watch.start_failed`, `billing.reconciliation.incomplete`, `billing.inventory.failed`, `billing.reconciliation.start_failed`, `billing.payment.failed`, `billing.inspect.failed` and `billing.reconciliation.review` logs to an on-call operator. Alert if `billing.reconciliation.complete` is absent for 15 minutes while Stripe is configured. Check the following at least daily and after an outage.

```sql
SELECT ready, last_reconciled, last_page, last_complete
FROM compute_payment_health JOIN compute_audit_progress USING (singleton);
SELECT i.kind, i.opened_at, d.channel, d.status, d.updated_at
FROM compute_payment_incidents i LEFT JOIN alert_deliveries d
  ON d.alert_id = 'payment-' || i.incident_id::text;
SELECT source, reference, reason FROM compute_payment_review ORDER BY source, reference;
SELECT count(*) AS due, min(next_check) AS oldest_due
FROM compute_checkout_sessions WHERE next_check <= now() AND person_id IS NOT NULL;
```

- For unmatched events or missing ledger evidence, compare the Stripe event, order metadata, payment intent, charge, currency and totals with the order, session and wallet journal. Preserve the original references. Correct the underlying association under review, then reconcile using the original session. For a failed refund, verify the refund and payment in Stripe, record the resolution and clear the event problem only after finance confirms the outcome.
- Investigate overdue reservations in the Hub. Confirm stop and replay settlement for the original lease. Check that there is one hold and one settlement. For a $10 top-up and 15-minute hold, available credit is $9.91 during the hold and $9.94 after 600 billable seconds.
- Compare provider payments, tax, refunds, disputes, fees and bank payouts against the journal, outstanding credits and usage. Review shortfalls and dispute deadlines with finance. Limit access to financial records. Settle open orders and unused balances before account closure. Deletion removes the profile link and checkout URL while retaining transaction records and identifiers for investigation under the approved retention policy.
- To pause, empty the buyer list and redeploy. Already issued links can still be paid. Expire open sessions in Stripe when required. Keep credentials, callbacks, scheduled recovery and settlement running. Preserve the migrated journal on rollback and keep sales closed until recovery is verified.
