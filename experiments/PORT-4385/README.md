# PORT-4385: memory that follows the repository

An experiment beside `@smthrs/memory` (`packages/smithers/agent/memory`). It changes no production file.

## The job

Agents remember facts about a repository, such as which command runs the tests, what a limit is, or what a function
takes. Later runs recall those facts and act on them. The repository moves on and the facts do not.

The package owns the durable store and its replaceable `Recall` binding. `SupervisorMemory`, the memory CLI, the
standard flows, `AgentSession` and the chat in `apps/mvp` read from it. In production they rank with `RecallKeyword`.

## What happens today

Nothing in the package can tell that a fact has gone stale. A fact records which run wrote it, not what it was read
from. A time limit hides true and false facts alike. `apps/mvp/docs/rulings.md` says of all memories that they are out
of date. The wiki already drops a page when any of its input files changes; facts have nothing like that.

`node demo.ts` shows it with the unmodified store and `RecallKeyword`, one release after the facts were written:

| Question | Today | Grounded |
| --- | --- | --- |
| How do I run the test script? | runs `jest --ci` | runs `vitest run` |
| What is busyTimeoutMs? | 10000 | 30000 |
| What is maxRetries? (deleted) | 3 | nothing |
| What does addItem take? (file moved, parameter added) | (cart, sku) | (cart, sku, quantity) |

## What this builds

`remember` takes a claim and the lines it was read from. It refuses a quote that the file does not hold, or holds
twice. The lines go into the fact's own JSON value, so the store and its schema stay as they are, and every existing
binding still reads the same rows.

`recall` ranks rows with the store's own full-text table, then finds each row's lines in the files as they are now:

- **current**: the lines still say it. White space, wrapping, quote style, comments and moved files do not matter.
- **changed**: the claim is rewritten when the edit says how. Otherwise it is shown as `OUTDATED` with the line that
  stands there now.
- **gone**: the subject no longer exists, so the row is left out.
- **unverified**: the file could not be read, and the row says so.

It calls no model and parses no particular language. `Grounded.layer` is a drop-in `Recall` service.

| File | Role |
| --- | --- |
| `src/evidence.ts` | The core: `capture` and `check`, pure text work |
| `src/files.ts` | A checkout on disk, with an index for finding moved subjects |
| `src/grounded.ts` | `remember`, `recall` and the `Recall` layer over the original store |
| `src/original.ts` | Loads the unmodified package |
| `bench/` | The oracle and the benchmarks |

## How it was measured

`bench/claims.ts` reads up to 1,600 facts out of an old release of a real repository with `JSON.parse` and the
TypeScript syntax tree: package scripts, dependency versions, constants and parameter lists. It then reads a later
release the same way to learn which facts still hold. The code under test sees neither parser.

A statement counts as **false** when it is served without a flag and is not literally true of the later release.

Four thresholds were written down before the first held-out run:

1. at most 1% of the statements served without a flag are false;
2. at least 90% of the facts that still hold are served unflagged;
3. at least 60% of the changed facts are rewritten to the right value;
4. at 10,000 rows, checking evidence adds at most 25 ms to the median recall.

### Development and held-out data

The code was first written against Smithers rc.0 to rc.10 only. It was then frozen four times, and each time run once
on pairs it had never seen. After freezes 1, 2 and 3 real defects were fixed, so those pairs count as development data
from then on. **The honest score is the first run of each pair: 8 of 14 passed thresholds 1 to 3, and 6 failed at least
one.**

| Freeze | Pair, first run | False today | False grounded | Kept | Rewritten | Result |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Smithers rc.10 to main | 48% | 5.8 to 6.4% | 97.6 to 98.9% | 94.9 to 95.4% | **fails 1** |
| 1 | vite 6 to 7 | 21% | 0.2 to 0.3% | 99.7% | 92.5 to 94.5% | passes |
| 1 | vitest 3 to 4 | 36% | 0% | 97.3 to 97.7% | 91.5 to 93.4% | passes |
| 2 | trpc 10.45 to 11 | 81% | 0.8% | 91.7 to 92.6% | 91.2 to 93.5% | passes |
| 2 | TanStack Query 4 to 5 | 60% | 0.2% | 99.3% | 93.4 to 95.9% | passes |
| 2 | hono 4.0 to 4.9 | 49% | 1.4 to 1.5% (1 fact) | 97.6 to 100% | 81.3 to 93.8% | **fails 1** |
| 3 | vue 3.3 to 3.5 | 21% | 0 to 0.2% | 94.7 to 95.5% | 84.2 to 87.8% | passes |
| 3 | typescript-eslint 7 to 8 | 36% | 0 to 0.2% | 99.1 to 99.6% | 97.7 to 98.8% | passes |
| 3 | storybook 8 to 9 | 51% | 0.3 to 0.6% | 97.1 to 98.1% | 82.0 to 85.4% | passes |
| 3 | nuxt 3.0 to 3.12 | 74% | 1.3 to 1.6% | 93.0 to 94.3% | 87.0 to 91.3% | **fails 1** |
| 4 | prisma 5 to 6 | 37% | 0% | 88.0% | 84.9% | **fails 2** |
| 4 | apollo-client 3.0 to 3.12 | 67% | 0% | 89.8% | 92.7% | **fails 2** |
| 4 | redux-toolkit 1.9 to 2.0 | 11% | 0% | 98.2% | 93.0% | passes |
| 4 | drizzle-orm 0.29 to 0.36 | 13% | 3.1% | 99.3 to 99.7% | 72.2% | **fails 1** |

Ranges are over three samples. "False today" is the share of all facts that no longer hold, which is what serving them
as written gets wrong.

Why the six failed:

- **Smithers, drizzle:** mostly the oracle. It skipped `.smithers/` and `.vibe` files and private declarations, and it
  read the hidden implementation of overloaded functions. A real bug with escaped quotes was in the Smithers run too.
- **hono:** a script lost a trailing space inside its string. White space is ignored, so the fact stayed.
- **nuxt:** the quoted line stood in two sections of one `package.json`. Such quotes are now refused, and since then the
  benchmark widens a refused quote upwards, as an agent told so would.
- **prisma:** dependencies moved to `devDependencies` with the same version. The new section makes the row `OUTDATED`.
- **apollo-client:** new type parameters around an unchanged parameter list are taken for a contradiction.

After the last freeze the oracle was corrected for overloads, and a speed change skipped files that cannot match. The
verdicts are the same before and after the speed change on 11,768 facts. With the final code and oracle, 11 of the 14
pairs pass thresholds 1 to 3. hono (1.4% false), prisma (88.0% kept) and apollo-client (89.8% kept) still fail. That
score is not held out.

### The same tasks through the store

`bench/history.ts` puts the facts in one bank and asks every system about 200 of them, for two samples. "Whole question"
is a sentence such as "What is the value of X and is it the right one for this change?". "Names" is only the names in
it. The ranges are over six pairs: Smithers rc.0 to rc.10 and rc.10 to main, and the four of freeze 4. This is the final
code and every pair had been run before, so **these numbers are not held out**.

| Whole question | False statements | Holds: told | Changed: new value | Changed: old value | Gone: told anyway |
| --- | --- | --- | --- | --- | --- |
| Today, `RecallKeyword` | 16 to 68% | 23 to 52% | 0% | 37 to 59% | 23 to 55% |
| Today, `RecallFts` | says nothing | 0% | 0% | 0% | 0% |
| Better ranking alone | 8 to 64% | 98 to 100% | 0 to 3% | 97 to 100% | 95 to 100% |
| Better ranking and file digests | 0% | 0 to 36% | 0% | 0% | 0% |
| Grounded | 0% | 89 to 99% | 80 to 100% | 0% | 0% |

| Names | False statements | Holds: told | Changed: new value | Changed: old value | Gone: told anyway |
| --- | --- | --- | --- | --- | --- |
| Today, `RecallKeyword` | 11 to 92% | 98 to 100% | 0 to 3% | 93 to 100% | 96 to 100% |
| Today, `RecallFts` | 10 to 84% | 99 to 100% | 0 to 3% | 97 to 100% | 99 to 100% |
| Better ranking alone | 11 to 89% | 98 to 100% | 0 to 3% | 97 to 100% | 98 to 100% |
| Better ranking and file digests | 0% | 0 to 36% | 0% | 0% | 0% |
| Grounded | 0 to 0.1% | 89 to 100% | 83 to 100% | 0% | 0% |

Grounded recall shows 0 to 16% of the changed facts as `OUTDATED` with the line that stands there now.

- **Today** either misses the fact or repeats the old value. `RecallFts` needs every word of the question to match, so
  it answers nothing to a whole question.
- **The best improvement on the current stack** is better ranking plus the wiki's rule, a digest of each cited file. It
  said nothing false here, and it forgets most facts that still hold, because busy files change in every release.
- **Better ranking alone** finds nearly every fact and repeats the old value just as today does. It is worth having by
  itself.
- **On facts that still hold, the original wins** when asked by name: it repeats them all, and grounded recall flags or
  drops up to 11% of them.

### Latency

Facts from Smithers rc.0, recalled against rc.10 (8,503 indexed files). Intel Xeon at 2.10 GHz, 4 shared cores, 15 GB,
Node 26.15.1. Milliseconds for one recall, median and 95th percentile, 40 tasks each, systems interleaved. Other work
kept the load average at 5 to 6 during this run.

| Rows | Today, keyword | Today, full text | Better ranking alone | Grounded | Grounded, new process each time |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 13 / 22 | 0.7 / 1.1 | 4 / 7 | 14 / 63 | 132 / 154 |
| 10,000 | 118 / 137 | 0.7 / 0.9 | 11 / 17 | 15 / 174 | 129 / 289 |
| 10,000, every fact dead | 115 / 140 | 0.6 / 0.8 | 15 / 25 | 165 / 304 | 282 / 331 |
| 100,000 (15 tasks, earlier run, load 1) | 2,121 / 2,558 | 1.7 / 2.1 | 117 / 323 | 228 / 1,020 | 221 / 1,045 |

At 10,000 rows evidence adds 4.5 ms to the median, and it added 10.5 ms in the earlier run at load 1. Threshold 4 is
met by a process that stays alive. It is **not** met when every recall starts a new process, which adds about 118 ms to
list and check the tree. Binding a new claim to its lines takes 0.7 ms (95th percentile 4 ms). The name index takes 2.1
to 2.7 seconds to build once and is kept in a file.

**The original wins on speed in three cases.** `RecallFts` answers in about 1 ms at every size, when it answers.
`RecallKeyword` has the better 95th percentile at 10,000 rows, because every few seconds a grounded recall lists the
tree again. It is also faster in a bank where every fact is dead.

The earlier run also had a variant that lists the tree at every lookup (`relistMs: 0`). Its median was 1 to 1.5 seconds
up to 10,000 rows and its worst recalls took over 20, so the run hit its time limit before the bank of dead facts. The
variant was then left out.

### Adverse conditions

`bench/storm.ts` edits every file of a checkout at once. Results for Smithers rc.10, vite 6 and storybook 8 together:

| Storm | Facts | Stay | Rewritten right | Rewritten wrong | Shown | Left out |
| --- | --- | --- | --- | --- | --- | --- |
| Tabs, CRLF and other quotes everywhere | 3,816 | 3,816 | 0 | 0 | 0 | 0 |
| Every file moved | 3,816 | 3,816 | 0 | 0 | 0 | 0 |
| Both | 3,816 | 3,816 | 0 | 0 | 0 | 0 |
| Control: every number raised by 1,000 | 1,197 | **0** | 1,101 | 0 | 31 | 65 |
| Control: every file emptied | 3,816 | **0** | 0 | 0 | 0 | 3,816 |

The number control was corrected twice, because raising numbers by one turned `field1` into a true `field2`, and
because `10_000` was read as two numbers.

`npm test` runs 49 tests. They cover rows without evidence against the original, decoy lines, invented and ambiguous
quotes, paths outside the repository, unreadable files, 4,000 generated edits, and a control in which stale files make
grounded recall exactly as wrong as the original. `node test/faults.ts` breaks one thing at a time in a copy:

| Fault | Failing tests |
| --- | --- |
| none | 0 |
| every statement that is found counts as current | 18 |
| a missing subject is reported current | 6 |
| the lines around a statement are ignored | 1 |
| a quote is accepted without reading the file | 3 |
| a file is never read twice | 4 |
| recall skips the evidence | 4 |

## Limitations

- The claims and quotes come from templates, not from a model. Whether agents quote the right lines is UNMEASURED.
- Only facts with a quote are followed. Preferences, decisions and facts written before this get no check.
- Notes carry no evidence here, only facts do.
- A claim that paraphrases a value ("two kilobytes") is shown as `OUTDATED`, not rewritten.
- White space inside a string is ignored, and a function that gained overloads can be rewritten to the hidden signature
  (2 facts in drizzle).
- A subject that moved into a test helper still counts as current.
- A file that moved in the last five seconds may be taken for gone.
- One recall reads the evidence of at most 256 facts among the best 1,024 rows of a bank. Below that many dead facts a
  live one can hide.
- The benchmarks only cover TypeScript repositories. Other languages are UNMEASURED.

## Decision: EXPERIMENT

The gain is large on every pair. Today 11 to 81% of the remembered facts are false one release later. Grounded recall
cut that to between 0 and 6.4% of what it says on first runs. But the thresholds asked for a pass on every held-out
pair, and six pairs failed on their first run. That is not a SWITCH.

**Switch if**, with the code frozen, on five repository pairs never run before, at least one of them not TypeScript, and
on at least 200 facts that agents wrote during real runs:

- at most 1% of the statements served without a flag are false, on every pair;
- at least 90% of the facts that still hold are served unflagged, on every pair;
- at least 80% of repository facts arrive with a quote that is accepted at the first try;
- the median recall at 10,000 rows gains at most 25 ms.

**Drop it if** more than 1% of the statements are false on two of those pairs, or if agents quote fewer than half of
their facts. Better ranking (`rank` in `src/grounded.ts`) is worth taking either way.

## Run it

Node 26 and an installed Smithers checkout. In place, the checkout is found by itself; elsewhere set `SMITHERS_BASE`.

```sh
cd experiments/PORT-4385
npm test                    # 49 tests
node demo.ts                # the table at the top
node test/faults.ts         # seeded faults
sh bench/fetch.sh /tmp/snapshots rtk1 rtk2 rc0 rc10   # public release archives; no names fetches all
node bench/verdicts.ts /tmp/snapshots/rtk1 /tmp/snapshots/rtk2 --seeds 3
node bench/history.ts /tmp/snapshots/rtk1 /tmp/snapshots/rtk2 --seeds 2 --tasks 200 [--short]
node bench/storm.ts /tmp/snapshots/rtk1
node bench/latency.ts /tmp/snapshots/rc0 /tmp/snapshots/rc10
```
