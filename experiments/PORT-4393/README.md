# Situations: start an agent when it matters

An experiment beside `@smthrs/triggers`. Nothing in the package changes.

## The job

People use triggers to have the right agent run start at the right moment. The moments that matter most are rarely one
event or a time of day:

- CI failed three times on one branch within 30 minutes
- a pull request has been quiet for 20 minutes, or open for 4 hours without a review
- CI passed and a reviewer approved, with no push since
- a deploy started and was never reported healthy
- errors spiked within 30 minutes of a release
- the 03:00 backup did not arrive

## The limit today

A trigger is one push, one pull request, a person or a clock. `Trigger.ManifestRow` refuses anything else, and
`Webhook` maps one verified request to one start or signal. The first test in `test/Smithers.test.ts` shows it on the
package itself.

So people write one of two things. A flow on `* * * * *` looks for the moment, late, and mostly finds nothing. Or a
webhook starts a run for every event, and each run works out whether it matters. Neither can say, before it is turned
on, what it would have done.

## What this does

A situation is a small declaration, plain JSON like a trigger row:

```ts
Situation.make({
  id: "ci-broken",
  flowId: "ci/diagnose",
  by: ["repo", "branch"],
  lateness: seconds(30),
  when: Situation.count("ci.failed", 3, minutes(30))
})
```

There are five shapes: `Count`, `Absent` (and `quiet`), `Sequence`, `All`, and `Overdue`, which follows the package's
own cron and time zones.

1. **Ask first.** `host.backtest([situation])` answers "what would this have started last month?" from the real log.
2. **Turn it on.** Live runs the same code over the same log, so it starts exactly what the backtest says.
3. **It sleeps.** Between events the host only needs a wake-up at `nextDue()`. There is no polling.

`src/Engine.ts` is a pure function of the log: no clock, no I/O. Memory is a cache of the log, so a restart, a new
situation and a backtest are the same replay. An event and its starts are one transaction. Starts reach the package's
`Runner.start` at least once, under a stable idempotency key, as cron starts do now. `lateness` is how long a situation
waits for events that arrive out of order. After an outage, deadlines wait for `settle`, so what the host missed is not
taken for silence.

## Try it

Node 26, from this directory. `SMITHERS_BASE` names a checkout with its packages installed. Without it, the checkout
this directory is in is used.

```sh
node demo.ts                         # four weeks asked about, then one Monday live
node --test test/*.test.ts           # about 10 seconds
CASES=60000 node --test test/Engine.test.ts
node test/faults.ts                  # one mistake at a time, about 20 seconds
node bench/moments.ts                # how late, how many runs, how many wrong
node bench/speed.ts                  # month, busy, delivery, waiting, restart
node bench/live.ts                   # real clock, real timers, real file
```

## Results

The events are made up, from one seed. Intel Xeon at 2.10 GHz, 4 cores shared with other work (load 1 to 10), 15 GB,
Node 26.15.1.

Three designs saw the same deliveries: **today** (the real `Scheduler`, `SqlTriggerStore` and webhook door), the
**improved** current stack (`baseline/Requery.ts`: an indexed SQL query on each event and a table of deadlines), and
**situations**. The polling flow is given a perfect, free detector, so only the scheduler's timing counts against it.
Truth is the written definitions (`test/Reference.ts`), applied to what really happened.

**A usual week**, 4 repositories, 2,503 events, 671 moments that matter:

| | p50 behind | p95 | runs | runs that find nothing | wrong | missed |
|---|---|---|---|---|---|---|
| today, poll every 5 minutes | 142 s | 284 s | 2,979 | 1,862 | 1 | 0 |
| today, poll every minute | 30 s | 57 s | 12,211 | 10,945 | 1 | 0 |
| today, a run for each event | unmeasured | unmeasured | 2,503 | unmeasured | unmeasured | unmeasured |
| improved, SQL on arrival | 0 s | 0.6 s | 673 | 0 | 2 | 0 |
| situations, allowance 0 | 0 s | 0.6 s | 672 | 0 | 1 | 0 |
| situations, allowance 30 s | 30 s | 30 s | 672 | 0 | 1 | 0 |

**Bad deliveries**, one in ten up to 15 minutes late: polling each minute 23 wrong and 8 missed, SQL 44 and 2,
situations with no allowance 24 and 8. With a 15 minute allowance situations gets all 671 right, 15 minutes later.

**The host is down for 3 hours**, and senders deliver 259 kept events within 90 s of its return. Absences only, 541
moments: polling 11 wrong and 31 missed, SQL 79 wrong, situations without `settle` 8 wrong and 33 missed. With a
2 minute `settle`, none wrong and none missed.

| | improved, SQL | situations |
|---|---|---|
| backtest of 30 days, 108,240 events, 10 situations | 3,155 ms (2,916 to 3,778) | 330 ms (255 to 400) |
| 40 variants of one situation over that month | unmeasured | 1,552 ms |
| one event, flushed to disk, p50 / p99 | 0.17 / 1.01 ms | 0.13 / 0.82 ms |

- Real clock, real timers, 350 moments, three rounds: from the third failure arriving to the runner, p50 0.3 ms and p99
  at most 1.3 ms. From a 120 ms silence ending to the runner, p50 2.4 to 2.6 ms and p99 at most 3.4 ms. The 50 deploys
  answered in time started nothing.
- Waiting: one `Scheduler.tick` takes 25 ms with 100 triggers waiting and 185 ms with 1,000. The command line ticks
  each second. One wake here takes about 0.001 ms with a million open deadlines, which need 298 MB.
- A log of 1,000,721 events is 191 MB. It restarts in 0.8 s, and a backtest of all of it takes 7 s.

**Where it does not win.** For a plain schedule it adds nothing: keep cron. On a quiet stream the SQL design is as fast
and nearly as accurate, and a month's backtest in 3 s is quick enough for most people. It could also gain a `settle`. An
allowance for late events would need an ordered buffer, which is most of this design. That allowance costs its full
length on every start, so 30 s of it is no faster than polling each minute, only quieter.

## Checks

- 60,000 random histories, in order and then late and shuffled, agree with a separate, slow reading of the definitions
  (`test/Reference.ts`). As many show that neither the wake-up pattern nor a restart at any row changes a start, and
  15,000 that `nextDue` is exact.
- 150 random crash and repeat histories, a child process killed with SIGKILL, a failed commit, a clock that steps back.
- `Overdue` fires for exactly the occurrences the package's `Cron` lists, for a year in four time zones, under the ids
  `Scheduler.idempotencyKey` gives.
- Controls that must fail, and do: no allowance under late deliveries, no `settle` after an outage, a forged signature,
  eleven bad declarations.
- Seeded faults: `test/faults.ts` makes 16 one-line mistakes in a copy of `src`, one at a time. The tests notice all 16.
  Its first full run missed two (memory swept 1 ms early, a deadline start left out of the log), and each now has its
  own test.

## Limits

- The host is SQLite on one machine, driven by its caller. The package needs layers over `SqlClient` and the engine's
  durable timer. Postgres and Cloudflare are unmeasured.
- The log is never trimmed. A trimmed log also forgets which deliveries it has seen.
- `settle` helps only if senders deliver again. Some do not retry by themselves and need a queue in front.
- Real traffic, token cost and people's judgement of the starts are unmeasured.
- `overlap` is not applied to situations. Repeats of one subject can overlap, as webhook starts can today.
- The formatter's plugin could not be downloaded here, so the files are formatted by hand.

## Decision: EXPERIMENT

The cron scheduler stays. Situations are worth trying beside it, first as a log and a backtest that start nothing.

Run it on one real repository for 14 days. Adopt it if all of these hold:

- live starts and a backtest of the same log differ by 0
- at an allowance of 30 s or less, at least 95% of starts are right and at least 99% of moments are caught, over at
  least 200 moments
- p99 from the deadline or the delivery to the durable start is under 1 s, beyond the allowance
- it needs at most a fifth of the runs of polling each minute

Stop if people name fewer than 5 such moments a week. Ship the SQL design instead if, on that traffic, its wrong and
missed starts are within 1 percentage point of these and a 30 day backtest stays under 5 s.
