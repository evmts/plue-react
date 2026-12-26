# PORT-4168: failures that find out what happened

`@smthrs/errors` holds `SmithersError`, which only `@smthrs/integrations` uses.
When a provider loses the answer to a write, the error can say
`outcomeUnknown: true`, and the connector tells the caller "do not retry blindly
without checking external state". The developer then has to open Jira and look.

This experiment makes the failure do the looking. Each write gets an identity
before it is sent and a row in a local ledger. If the answer is lost, any
process can settle the row to `landed` (with the receipt), `not-applied`, or
`undecided` with the thing to check.

**Decision: EXPERIMENT.** Keep `SmithersError` and its two codes as they are.

## How it settles

| Evidence | Example here | When it may send again |
| --- | --- | --- |
| The provider refuses a repeated id | Linear | Any time |
| We can search for our marker | Jira label | After a search that misses once the horizon has passed |
| We can read the state back | Trello card | As above, and only if the state is still what it was before |
| The provider calls us back | Twilio status callback | Never |
| None | Telegram | Never |

The horizon is the longest time we allow a write to land late and the search
to lag, counted from the newest send. A process must move the ledger's attempt
counter before sending, so of several settlers only one sends.

## Run it

Node 22.19 or later, no build step.

```sh
npm install --ignore-scripts
npm test                      # 12 tests, about 10 seconds
npm run demo
npm run bench                 # under 15 minutes; add `-- --quick` for 5 jobs per cell
```

## Results

Node 22.24, 4 shared cores, one run. The baselines are the published
`@smthrs/*` 1.0.0-rc.29 packages: the shipped connector transport and catalog,
`Action.once`, and the shipped retry policy. The provider is synthetic, on
loopback. The client timeout is 200 ms and the horizon 2.5 s.

51 fault cells of 20 writes each. "Asks" means the user is told the outcome is
unknown.

| Design | Right | Asks a person | Duplicated | Overwrote a teammate | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- |
| Today, stop on unknown | 400/1020 | 620 | 0 | 0 | 70 ms | 1082 ms |
| Today, retry anyway | 680/1020 | 0 | 320 | 20 | 588 ms | 1512 ms |
| `Action.once` with new adapters | 720/1020 | 240 | 40 | 20 | 87 ms | 1514 ms |
| `Action.once`, every miss waits out the horizon | 760/1020 | 240 | 0 | 20 | 2513 ms | 8507 ms |
| **Settled failures** | **840/1020** | 180 | 0 | 0 | 193 ms | 2580 ms |
| Control: settled, no horizon | 780/1020 | 180 | 60 | 0 | 200 ms | 1971 ms |

The fault mix is chosen to cover cases, so these totals are not rates to expect
in production.

Without faults every design was right on every write. Settled failures cost
about 1 ms more at p50 than today (2 ms against 1 ms), for the ledger's disk
sync. They sent 1.20 requests per write, against 1.60 for `Action.once`, which
searches before each write.

Duplicates in Jira by how late the lost write landed, out of 20:

| Delay | 100 ms | 400 ms | 800 ms | 1500 ms | 2200 ms | 3500 ms |
| --- | --- | --- | --- | --- | --- | --- |
| `Action.once` with new adapters | 0 | 0 | 20 | 20 | 20 | 20 |
| `Action.once`, cautious | 0 | 0 | 0 | 0 | 0 | 0 |
| Settled failures | 0 | 0 | 0 | 0 | 0 | **20** |

## What this does not show

- **A write that lands after the horizon is duplicated.** The last column and a
  test show it. The horizon is a bet on the provider.
- **Linear gains no correctness** over `Action.once` with an adapter. For
  providers that refuse a repeated id, adding that adapter is the smaller fix.
- **Telegram gains nothing.** It offers no evidence, so a person still checks.
- **No real provider was contacted.** That Linear takes our id, that a Jira
  label is searchable, and that Twilio calls back are recalled from public
  documentation. The delays are invented.
- Five of the catalog's 13 write operations are covered. The other eight fall
  back to `undecided`.
- Settling needs the ledger file. A lost file loses the identity.
- The label is visible to people in Jira. The Twilio callback needs a public
  URL and signature checking, which the host must supply.
- The core is plain async TypeScript. Shipping it would mean an Effect service,
  with the ledger in the engine's own store.
- `Core.ActionFailure.fromIntegrationError` drops the new `settlement` field, so
  the action boundary would have to carry it.

## What would change the decision

Test on sandbox accounts for at least three providers, with 1,000 lost answers
injected at each.

- **Switch** if there are no duplicates, at least 95% settle without a person,
  the horizon needed is two minutes or less, and p50 without faults rises by
  5 ms or less.
- **Stay** if any write is duplicated at its declared horizon, or if fewer than
  7 of the 13 write operations turn out to offer evidence.
