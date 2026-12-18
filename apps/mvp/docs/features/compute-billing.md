# Cloud Compute Billing & Prepaid Credits

Third-party contributors can either bring their own agent for free over MCP ([0173](../decisions/0173-byoa-only-mcp-attach-and-jev-config.md)) or purchase prepaid compute credits to run Cloudflare branch sandboxes, terminals, sandbox tools, TODO runs, and CI jobs on repositories and forks where they hold Member+ permission ([0175](../decisions/0175-third-party-contributors-paid-compute-and-forks.md)).

## Deployment branch pricing and metering

- **Rate:** `2×` Cloudflare Containers pricing (`COMPUTE_PRICE_MULTIPLIER`, default `2`). For `standard-1` (0.5 vCPU, 4 GiB, 8 GB disk), this is `41.12 micro-USD/sec` (~`\$0.148/hr`).
- **Free tier:** `\$0` free cloud sandbox credit. Deployment Members of `GITHUB_REPOSITORY` continue using deployment-funded machines (`billing_mode = 'deployment'`).
- **Top-up packs:** `pack_10` (`\$10`), `pack_25` (`\$25`), `pack_50` (`\$50`) via Stripe Checkout.
- **Hard cap:** Minimum balance to wake a paid sandbox is `\$0.05` (`50_000` micro-USD). `sandbox/Keep` bills incremental elapsed seconds on every 60-second `Budget.seen` tick; when balance hits `0`, the container checkpoints and sleeps immediately.

## smithers.sh cloud forks

The public Cloud page uses the same Postgres balance as ChatApi. Preview access is independent. An explicit same-origin `POST /api/cloud` reserves 900 or 3600 seconds with a per-person idempotency key. The [launch rate](../decisions/0175-third-party-contributors-paid-compute-and-forks.md#public-cloud-forks) is $0.36 per hour, independent of the deployment multiplier. A 15-minute hold requires $0.09 and a 60-minute hold requires $0.36. The browser sends the quoted hourly price in `x-smithers-hourly-micro-usd`. Both services reject mismatched quotes for new reservations. Settlement prorates the original hold and rounds the total up once to the next micro-dollar. The Hub starts the clock after the fork is ready and maintains an alarm for timeout, shutdown and settlement retries. A confirmed early stop returns the unused part of the hold. Startup failure costs zero. The ledger has one hold and one settlement for each funded lease.

For activation, configure the following in the deployment environments.

1. Bind the same high-entropy `CLOUD_LEASE_KEY` (at least 32 characters) to ShApi and ChatApi. Only the service binding calls `POST /api/billing/cloud-lease`. Keep this key available until all outstanding sessions have settled.
2. Configure Stripe Checkout and the signing secret on ChatApi. Register `https://smithers.sh/api/billing/webhook` for `checkout.session.completed` and `checkout.session.async_payment_succeeded`. Verify the signed event matches the paid USD amount and the pending checkout. Use Stripe test mode before enabling real payments.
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

## Routes

| Route | Auth | Description |
|---|---|---|
| `GET /api/billing/account` | Signed in | Balance, lifetime totals, compute access mode, packs, hourly rates, Stripe status, recent ledger |
| `POST /api/billing/checkout` | Signed in (person-only) | Creates a Stripe Checkout session for `{ packId }` and returns `{ url, sessionId }` |
| `POST /api/billing/webhook` | Stripe `Stripe-Signature` | Verifies HMAC-SHA256 signature and starts idempotent `billing/CreditTopUp` |
| `POST /api/billing/admin/grant` | Deployment Admin (person-only) | Starts durable `billing/AdminGrant` to grant compute credits by GitHub login |

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `STRIPE_SECRET_KEY` | none | Stripe secret API key; unset disables Checkout (`503 not_configured`) |
| `STRIPE_WEBHOOK_SECRET` | none | Stripe webhook signing secret (`whsec_...`) |
| `STRIPE_API_URL` | `https://api.stripe.com` | Stripe API base URL (overridable for tests) |
| `COMPUTE_PRICE_MULTIPLIER` | `2` | Multiplier over Cloudflare Containers base rate |

## Subscription tiers & bundled decision models (Cloudflare Clef)

Target self-serve subscription tiers align with coding-agent subscriptions while bundling generous decision-model usage (powered by Cloudflare Workers AI `@cf/cloudflare/clef-flash` and `@cf/cloudflare/clef`) for structured `yes`/`no` workflow gates, PR review triggers, and test triage without requiring a separate Jev subscription.

### Unit economics (official Cloudflare Workers AI rates, Dec 2026)

| Model | Input / 1M tokens | Output | Notes |
|---|---:|---:|---|
| `@cf/cloudflare/clef-flash` | `$0.038` | `$0` | Fast decision model; ~250 decisions per 1M tokens at 4k tokens/decision (`$0.15` per 1,000 decisions) |
| `@cf/cloudflare/clef` | `$0.240` | `$0` | 65k context, vision-capable, zero data retention; `$0.96` per 1,000 decisions at 4k tokens/decision |

### Tier caps (bounded at <= 12% max decision-model COGS)

| Tier | Monthly price | Included `clef-flash` cap | Max `clef-flash` COGS | Included `clef` cap | Max `clef` COGS |
|---|---:|---:|---:|---:|---:|
| **Free** | `$0` | Bring your own | `$0.00` | Bring your own | `$0.00` |
| **Starter** | `$20 / mo` | `50M` input tokens (~12.5k decisions) | `$1.90` (9.5%) | `10M` input tokens (~2.5k decisions) | `$2.40` (12.0%) |
| **Pro** | `$200 / mo` | `500M` input tokens (~125k decisions) | `$19.00` (9.5%) | `100M` input tokens (~25k decisions) | `$24.00` (12.0%) |
| **Enterprise** | `Custom` | Custom volume | Custom | Custom volume | Custom |

*Implementation status:* Public pricing tables (`ci.smithers.sh`) show Free / Starter (`$20/mo`) / Pro (`$200/mo`) / Enterprise. Recurring Stripe subscription prices (`$20` and `$200`) and the Workers AI Clef adapter + monthly token meter in `ChatApi` still need to be wired before migrating off the current `$0.006/min` top-up packs.
