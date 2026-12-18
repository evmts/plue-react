# Run your agent’s checks in a paid Cloud fork

An attached coding agent can check the TypeScript workspace in your running
Smithers Cloud fork. The agent uses the files mounted in the fork, including
edits there. Changes on a laptop stay on the laptop until you sync them.
Keep required GitHub checks in place. The fork reports results to the agent
and has no authority to approve a merge.

## Connect an agent

1. Use an approved public repository with Smithers workspace targets. Ask
   the deployment operator to confirm a funded team allocation for that
   repository. Open a prepaid fork and check the maximum price and duration,
   or use a [sponsored team gift](#sponsored-team-gifts).
2. Install the project's dependencies in the fork. Verify that the project
   provides a priority-aware `smthrs` in `node_modules/.bin`. Use a build
   containing the [priority scheduler](../../packages/smithers/build/build-cli/src/internal/PackageRunner.ts).
   Older registry builds can ignore the ordering hint. The image's global
   CLI does not supply this integration.
3. Use the MCP connection in the workspace. Give the agent the fork ID and
   the instructions below. Each agent needs a distinct request ID for each
   new check. Each fork runs one automatic check at a time.

> After each change in this fork, use the smithers_ci tool with my sandboxId
> and a fresh lowercase UUID as requestId. While exitCode is -1, wait a few
> seconds and call again with the same two values. Keep the ID on reconnect.
> Report the first failing targets. Only exitCode 0 confirms success. If the
> workspace changed, use a new ID. If CI is unavailable, say why. Never start
> a paid fork or add credits on my behalf.

For example, call `smithers_ci` with the following arguments. Substitute the
actual fork ID and generate the request ID once for this edit.

```json
{
  "sandboxId": "cloud-28cf91b1-10ce-4213-9155-0f46aaadfd1e",
  "requestId": "512ce906-c3c5-490b-b07f-82165b05eb00"
}
```

The Code Mode equivalent is `await smithers.ci.check(sandboxId, requestId)`.
The check runs `smthrs ci //...` in the single mounted repository. If you
need logs for a failure, run the reported label inside the same fork, for
example `smthrs ci //web:test`. Stop the session from the Cloud page when
done. Closing a tab leaves the prepaid session running.

## What the team learns

A completed run updates a small per-team, per-repository failure classifier
in the Hub. It estimates risk from recent failures and successful executions,
favors cheaper checks at similar risk and gradually forgets old evidence.
It sends at most 100 target names to the next ready queue. Dependencies,
the full target selection and the rules for cache reuse stay the same.
The classifier ignores hits and skipped targets. An interruption, an invalid
receipt or a changed Hub generation cannot supply a successful result.
A lost execution stays uncertain and is never automatically launched again.

The team shares target names and aggregate statistics. Keep private data out
of target names. No source, prompts or raw logs enter the classifier. The
model keeps up to 256 targets and 128 hashed run IDs. The separate local
Predictive CI history stays on the developer's machine. No paid model API
is called. Treat these observations as advisory because the guest controls
its own build tools.

## Operator setup

Enable [paid Cloud forks](../mvp/docs/features/compute-billing.md#smitherssh-cloud-forks)
first. The Cloud host also needs a private `CLOUD_CI_TEAMS` binding. Its
value is a JSON array. An empty or malformed configuration disables the
automatic checks. Only an operator can allocate funds. The binding is a
manual entitlement list until subscription provisioning is connected.

For each allocation provide the following fields.

| Field | Meaning |
| --- | --- |
| `team` | Stable, unique team ID. Never reuse it for another customer. |
| `repo` | Exact lowercase owner/repository from the approved mount. |
| `members` | Array of billing person IDs authorized to contribute observations. |
| `fundingId` | Unique, immutable allocation ID for this team, repo and period, used by one Hub only. |
| `expiresAt` | Period end in Unix milliseconds. |
| `netMicroUsd` | Settled, unallocated plan revenue in millionths of a US dollar after fees, refunds and other obligations. Exclude the fork wallet and promotional credit. |
| `overheadMicroUsd` | Positive, reviewed upper bound per run for egress, cache storage, requests, retries, orchestration and other costs after provider limits are applied. |

Split an invoice across its repositories once. Never grant the full invoice
to each repository. Renew with a fresh funded ID. Remove members to end
access. The next request checks membership again. Do not enable a plan
when its overhead is unknown or the provider limits are missing.

The existing checkout reserves the fork separately. Each automated run
also reserves plan capacity before execution. The ledger keeps 20% of
net revenue unallocated and reserves 67 micro-USD per second for the paid fork
rounded up from the [Cloudflare rate](https://developers.cloudflare.com/containers/pricing/),
plus 180 seconds of headroom and the operator's overhead allowance. No
free-tier usage is assumed. Execution stops at 15 minutes or sooner near
the end of the paid session. A fork admits up to 128 distinct requests.
Duplicate polls use the same receipt. Failures and uncertain executions
retain the reservation. The reserve is an internal spending limit and
does not trigger another wallet debit.

For example, 900 seconds plus headroom and 3,000 micro-USD of overhead
reserve 75,360 micro-USD. A one-dollar net allocation admits at most 10
such runs. This example demonstrates the arithmetic. Measure the real
overhead before enabling a customer. Reconcile `sh_ci_budget.reserved`
and `sh_ci_runs` against provider invoices and actual collected revenue
each period. Pause allocations if the assumptions no longer hold. The
ledger cannot cap unmetered third-party costs or guarantee a profit.

## Sponsored team gifts

Open `/cloud?gift=1` and sign in with an invited GitHub account.
The `smithers-sh gift` command prints this link. Enter the code only in the browser. Check the
team, repository and shared limits. One teammate enters the private code once.
Refresh this page to see the whole team's usage, readiness status, end time and $0 due.
Redeeming the single-use code enters `pending_activation` without starting the 30-day
countdown. The 30 × 24 hour clock starts only once **both** local agent checks and hosted
GitHub checks work for the team. A passing agent CI check (`exitCode: 0`) on a sponsored
fork automatically marks local agent checks ready, and teammates (or deployment maintainers)
can confirm local agent checks or hosted GitHub checks on the gift page. Open the approved
workspace, then choose **Start 15 min · $0** on the gift page. Only its owner
can run the agent checks in that fork. Follow the setup above. A normal
prepaid fork uses the normal payment and plan rules.

There is no card, automatic charge, subscription or automatic renewal. A new
gift requires a new funded offer and code. Paid service requires a separate
explicit purchase. The gift covers Cloud forks and the existing agent CI
command on their single mount. It grants no repository access. Keep GitHub
checks in place. GitHub-hosted runners, Actions minutes, private source
import, models and deployment sandboxes are outside the gift.

### Operator checklist

Keep production disabled pending company infrastructure, two-factor
authentication, 1Password, independent security review and a fork rehearsal.
Confirm approved public source, existing person sessions, Cloud service and
lease bindings, provider caps, measured overhead and a dedicated sponsor
budget first. Do not allocate promotional funds to `CLOUD_CI_TEAMS`.

Use one private `CLOUD_CI_GIFT` JSON object on the single owning Hub. Omit
it to disable. Obtain person IDs after sign-in and verify membership separately.
Never put the code in a link, command, log, analytics, source or ticket.
Generate 32 random bytes in an approved secret manager and use the 43-character
unpadded base64url representation as the code. Store only its SHA-256 digest
in the binding. Share the code separately through approved secure delivery.

| Field | Meaning |
| --- | --- |
| `team`, `repo`, `members` | Same team ID, exact approved lowercase slug and authorized billing person IDs as above. The roster is live. |
| `fundingId` | New immutable sponsor allocation ID for this period. Only one Hub may use it. |
| `codeHash` | 64 lowercase hexadecimal characters, SHA-256 of the exact code text. |
| `redeemBy` | Exclusive redemption deadline in Unix milliseconds. |
| `activateBy` | Optional exclusive activation deadline in Unix milliseconds (`>= redeemBy`) before which an unactivated gift expires. |
| `forkMicroUsd`, `ciMicroUsd` | Separate, already funded sponsor budgets in micro-USD. Each must cover at least one reservation. |
| `overheadMicroUsd` | Reviewed positive upper bound per fork or check, including storage, requests, orchestration and egress. |

The optional boolean `isolatedSfsView` uses the same private SFS workspace
mode as paid agent CI. Leave it off until the image supports it.

Each budget retains 20% headroom. Every start permanently reserves 900 seconds
plus 180 seconds of provider headroom and the full overhead, even on failure,
early stop or an uncertain outcome. A session needs the full 18 minutes left
in the gift. Existing per-user quotas, stop alarms, per-fork run limits and
check deadlines still apply. Remove a member or the binding to block further
admission. Stop open sessions and verify provider shutdown. Keep the Hub
database and lease bindings intact. Changing pinned terms disables the offer.
Never restore an old database snapshot to reissue spent capacity.

Reconcile `sh_ci_gifts` (`redeemed`, `local_ready`, `hosted_ready`, `activated`,
`expires` and `forks`) with `sh_cloud` lease records and the `gift/` funding
namespace in `sh_ci_budget` and `sh_ci_runs`. These are internal reservations,
not sales. Check actual provider invoices separately. The browser uses
same-origin person-only POSTs to `/api/cloud/gift`, `/api/cloud/gift/fork` and
`/api/cloud/gift/activate` (`{"check":"local_agent"}` or `{"check":"hosted_github"}`
for members or maintainers, and operator-only `{"action":"activate"}` for
maintainers). The fork route has no paid fallback. `GET /api/cloud` reports counters
only to current members. Rehearse locally with the CloudGift tests in
`apps/sh/test`. Setting `SH_GIFT_SCREENSHOTS` to a local directory during
the browser test captures synthetic sign-in, redemption, pending activation,
usage, active clock and expiry.

## Measuring performance

A paid fork runs up to two independent CI jobs in parallel. The container has
2.25 vCPUs, 8 GiB of memory and 16 GB of disk. To compare against GitHub
Actions, run the same required checks at the same commit with the same
toolchain on a private two-core Linux x64 runner. Record queue, setup,
execution, time to first failure, cache hits and total billable time.
Compare cold runs and repeat runs separately, reporting median and p95
end-to-end times. Include the whole fork lifetime in the bill, including
idle time, and round each GitHub job to a whole minute. A faster check
only reduces the charge if the session also ends earlier.
