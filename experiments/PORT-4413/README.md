# PORT-4413: a plan history a reviewer can question

Experiment on `packages/smithers/flows/plan-store`, base `4610240e6f75b58872a18c1364435d0aa4c5c5d7`.
Nothing under `packages/` changes. **Decision: EXPERIMENT.**

## The job nobody can do today

A reviewer approves an agent flow's plan. The flow is planned again, the digest
no longer matches, and the approval is void. The reviewer has one question: what
changed since the plan I approved?

Today the product can say only that the digest moved:

- `PlanStore` reads one plan by an exact id. It cannot list a flow's plans or
  find the one an approval names.
- `PlanDiff` lists every step whose key moved. Plan the shipped `ScanFixVerify`
  pattern twice with nothing changed and it lists 263 of 268 steps.
- `PlanDiff` calls a plan unchanged when only a priority, an ordering edge or a
  conflict strategy moved, although each of those moves the approval digest.
- `PlanStore.get` re-derives every key, so reading a large plan takes seconds.
- Every plan stores every step again, and the tables forbid deletion.

Nobody in production meets this yet. `PlanScheduler` is the only caller of
`PlanStore.record`, and nothing shipped calls `PlanScheduler`. `smthrs flow plan`
compiles plans and does not store them here. That is why this is an experiment.

## What it looks like

`PlanHistory` keeps every plan of a flow and answers in the reviewer's terms.
This is the output of `node demo/review.ts`. Its keys and receipts differ on every
run, because the flow holds functions declared without `Node.capture`:

```text
$ plan log coding/Sweep
  #3 thursday   208 steps  key1_c324090e  receipt1_fbd30adc
  #2 wednesday  208 steps  key1_85c45762  receipt1_b88b9aa0
  #1 tuesday    206 steps  key1_488552ee  receipt1_6280d304
  #0 monday     206 steps  key1_73ceeb3f  receipt1_f5136645

$ plan diff monday tuesday
  edited       2  ISSUE-00007.andThen.then (input[0]), ISSUE-00007.andThen (body input[1])
  reissued     2  andThen, root
  cascaded     5  ISSUE-00007.then, ISSUE-00007, andThen.then, and 2 more
  unchanged  197
  checked 15 objects, 23 KB
  (PlanDiff: 0 added, 0 removed, 9 rekeyed)

$ plan diff tuesday wednesday
  added        2  andThen.andThen, andThen.then
  edited       2  andThen (body input[0] input[1]), then (body input[0] input[1])
  moved      202  andThen.andThen -> andThen.andThen.andThen, andThen.then.all.ISSUE-00000.andThen.andThen -> andThen.andThen.then.all.ISSUE-00000.andThen.andThen, andThen.then.all.ISSUE-00000.andThen.then -> andThen.andThen.then.all.ISSUE-00000.andThen.then, and 199 more
  reissued     1  root
  cascaded     1  root.flow
  unchanged  202
  checked 34 objects, 49 KB
  (PlanDiff: 2 added, 0 removed, 4 rekeyed)

$ plan diff wednesday thursday
  adjusted     1  andThen.andThen.andThen (priority)
  reissued     2  andThen.andThen, root
  cascaded     4  andThen.then, andThen, then, and 1 more
  unchanged  202
  checked 15 objects, 21 KB
  (PlanDiff: 0 added, 0 removed, 6 rekeyed)

$ plan blame ISSUE-00007.andThen.then
  #2 wednesday  moved
  #1 tuesday    edited     input[0]
  #0 monday     introduced
```

- **edited** steps are the ones somebody changed. **cascaded** steps only sit
  below another change. **adjusted** steps kept their key, but their priority,
  order or conflict handling changed.
- **reissued** steps hold a function declared without `Node.capture`. Its
  identity lasts one process, so planning the same source again moves it. The
  source is the same; what the function closes over is not in either plan.
- Everything read is checked against its hash. An approval that keeps the
  `receipt` beside its digest makes later answers checkable without a rebuild.
- `restore` returns the exact plan and proves it with the shipped `Plan.verify`.

## Three approaches

|  | A. Today | B. Best on the current stack | C. `PlanHistory` |
| --- | --- | --- | --- |
| Design | One JSON row a step a plan; re-derive every key to trust it | Same rows and checks, without the thrown probes | Objects named by hash and shared between plans; read only what differs |
| Code | published `PlanStore` and `PlanDiff` | `src/baseline/` | `src/` |
| Finds a flow's plans | no | no | yes |
| Separates edits from their effects | no | could be added | yes |
| One more plan stores | every step | every step | the steps that changed |

**B** came from profiling A. Most of the time is in
`@smthrs/canonical/internal/nativeBrand`, which learns that a plain object is
not a `Map`, a `Date` or another built-in by catching about fourteen
`TypeError`s. There are two forms:

- `CheapBrands.mjs` replaces that one module and asks Node instead. It also
  speeds up `Plan.compile`, which `smthrs flow plan` runs today.
- `FastPlanReader.ts` checks a stored plan without the probes and hands anything
  it doubts to the shipped `get`, so it can only agree with it.

**C** splits a plan into declarations that refer to other steps by distance,
runs of about 32 steps, a separate list of what moves in each run when nobody
edits it, and one envelope. An edit rewrites its own run, a cascade rewrites
only keys, and an inserted step leaves the declarations after it alone.

It lives in its own tables beside `PlanStore`'s, over the host's connection and
writer. It adds no queue, lease, ledger or connection, and touches no existing
migration. `PlanHistory.layerRecording` is a drop-in `PlanStore`: the shipped
`PlanScheduler` records history through it unchanged, and a plan and its history
commit together or not at all.

## Results

### What the reviewer is told, on flows this repository ships

`bench/patterns.ts` plans three shipped patterns, then plans each again. Bytes
are payload, against the JSON `PlanStore` writes for the same plan. Both
approaches list the same added and removed steps, left out here.

| Flow | Change | `PlanDiff` re-keyed | edited | reissued | cascaded | New bytes |
| --- | --- | --- | --- | --- | --- | --- |
| ScanFixVerify, 12 issues, 3 rounds (268 steps) | nothing changed | 263 | 0 | 43 | 220 | 13,844 of 388,515 (4%) |
| ScanFixVerify, 12 issues, 3 rounds (268 steps) | verifier prompt | 263 | 3 | 43 | 217 | 36,474 of 388,584 (9%) |
| ScanFixVerify, 12 issues, 3 rounds (268 steps) | one more round | 263 | 69 | 43 | 151 | 159,722 of 573,567 (28%) |
| Kanban, 40 cards (612 steps) | nothing changed | 604 | 0 | 80 | 524 | 26,950 of 799,407 (3%) |
| Kanban, 40 cards (612 steps) | reviewer prompt | 608 | 40 | 80 | 488 | 80,044 of 800,327 (10%) |
| Kanban, 40 cards (612 steps) | one more card | 602 | 8 | 80 | 514 | 103,282 of 833,384 (12%) |
| MapReduce, 60 shards (158 steps) | nothing changed | 149 | 0 | 61 | 88 | 9,924 of 343,399 (3%) |
| MapReduce, 60 shards (158 steps) | reducer prompt | 150 | 1 | 61 | 88 | 21,600 of 343,422 (6%) |
| MapReduce, 60 shards (158 steps) | one more shard | 158 | 127 | 0 | 31 | 195,224 of 350,910 (56%) |

The last row of each pattern is the adverse case: one more round, card or shard
changes the shape of the plan, and sharing saves less.

### Time

Milliseconds, median (lowest to highest). The host has four cores shared with
other jobs, and its load average was 1.2 to 8.9. Read the ratios.

From 1,006 steps up, a compare process times A once, first, and then B and C
five times each. A's number therefore includes warm-up and their medians do not.
The fresh-process rows charge all three for it. In the row that records a plan,
C writes `PlanStore`'s rows and its own.

| Task | Steps | A. Today | B. Same rows, faster | C. `PlanHistory` |
| --- | --- | --- | --- | --- |
| Compare, one step edited | 106 | 728 (621 to 1,339) | 12 (7.8 to 69) | 5.8 (2.6 to 30) |
| Compare, one step edited | 1,006 | 5,952 (5,886 to 8,254) | 84 (76 to 123) | 6.5 (4.6 to 14) |
| Compare, two steps inserted | 1,006 | 6,180 (5,922 to 6,573) | 80 (72 to 122) | 12 (9.0 to 16) |
| Compare, one priority changed | 1,006 | 5,990 (5,529 to 7,159) | 81 (72 to 122) | 2.6 (2.0 to 4.7) |
| Compare, first step edited | 1,006 | 6,467 (6,085 to 6,608) | 165 (146 to 210) | 39 (35 to 59) |
| Compare, every step edited | 1,006 | 6,181 (5,813 to 6,510) | 152 (140 to 220) | 80 (75 to 128) |
| Compare, planned again without `Node.capture` | 1,006 | 5,939 (5,346 to 5,991) | 117 (104 to 172) | 31 (24 to 47) |
| Compare, planned again with no change | 1,006 | 6,422 (5,703 to 7,522) | 97 (70 to 147) | 1.2 (0.8 to 4.2) |
| Compare, one step edited | 9,996 | 69,365 (59,844 to 76,440) | 918 (744 to 1,644) | 36 (28 to 73) |
| Compare, two steps inserted | 9,996 | 58,505 (one run) | 823 (780 to 994) | 87 (77 to 99) |
| Compare, first step edited | 9,996 | 69,312 (one run) | 1,772 (1,642 to 2,291) | 543 (463 to 635) |
| Compare, every step edited | 9,996 | 63,124 (one run) | 1,775 (1,679 to 1,938) | 904 (803 to 973) |
| Record the new plan, then compare | 1,006 | 3,014 (2,702 to 4,486) | 109 (98 to 133) | 122 (97 to 429) |
| Fresh process, launch to answer | 1,006 | 7,380 (6,565 to 8,020) | 547 (458 to 575) | 514 (415 to 742) |
| Record the new plan, then compare | 9,996 | 32,183 (one run) | 1,041 (one run) | 870 (one run) |
| Fresh process, launch to answer | 9,996 | 70,230 (one run) | 1,238 (one run) | 398 (one run) |
| A step edited once, through 10 versions | 1,006 | 27,785 (27,520 to 33,448) | 437 (401 to 625) | 3.9 (2.7 to 14) |
| A step edited once, through 50 versions | 1,006 | not measured | 2,279 (2,008 to 2,496) | 11 (8.2 to 16) |
| A step every version changed, through 50 | 1,006 | not measured | 2,082 (1,938 to 3,982) | 84 (74 to 462) |

Approach B's other form, `CheapBrands.mjs`, runs the published code with one
module replaced:

| Task | Steps | Published | With `CheapBrands.mjs` |
| --- | --- | --- | --- |
| `Plan.compile` in a fresh process | 1,006 | 1,829 (1,596 to 1,896) | 514 (390 to 575) |
| Compare one edited step, launch to answer | 1,006 | 7,380 (6,565 to 8,020) | 1,895 (1,855 to 2,034) |
| `Plan.compile` in a fresh process | 9,996 | 14,681 (one run) | 3,522 (one run) |
| Compare one edited step, launch to answer | 9,996 | 70,230 (one run) | 14,367 (one run) |

### Storage

Growth of a database file that holds only that store.

| What is stored | Steps | A and B, bytes | C, bytes | C / A |
| --- | --- | --- | --- | --- |
| The first plan itself | 1,006 | 2,097,152 | 1,425,408 | 68.0% |
| No change | 1,006 | 2,125,824 | 0 | 0.0% |
| One step edited | 1,006 | 2,088,960 | 8,192 | 0.4% |
| One priority changed | 1,006 | 2,121,728 | 8,192 | 0.4% |
| First step edited | 1,006 | 2,084,864 | 49,152 | 2.4% |
| Two steps inserted | 1,008 | 2,215,936 | 114,688 | 5.2% |
| Every step edited | 1,006 | 2,146,304 | 1,421,312 | 66.2% |
| No change, without `Node.capture` | 1,006 | 2,162,688 | 73,728 | 3.4% |
| One step edited | 9,996 | 20,971,520 | 36,864 | 0.2% |
| First step edited | 9,996 | 20,967,424 | 458,752 | 2.2% |
| Two steps inserted | 9,998 | 21,884,928 | 1,138,688 | 5.2% |
| Every step edited | 9,996 | 21,336,064 | 14,123,008 | 66.2% |
| 50 versions in all | 1,006 | 104,579,072 | 2,146,304 | 2.1% |

`results/` has every number, including the smallest and largest samples.

## Correctness

62 tests, all on the published packages and real SQLite.

- **Same answers.** On 3,000 generated plan pairs `compare` equals the shipped
  `PlanDiff.diff`, field labels included. On 1,000 grown plans `restore` equals
  `PlanStore.get` byte for byte. On 1,500 histories `trace` equals comparing
  every neighbouring pair. The default test run uses 250 pairs.
- **Never silent.** In those 3,000 pairs, whenever the approval digest moved the
  comparison was not empty.
- **B agrees too.** It returns the shipped value on honest rows without falling
  back, and the shipped verdict on 500 rows damaged at random.
- **Crashes and races.** Five writers killed with `SIGKILL` left every surviving
  plan with its history. Two connections racing on one flow left no gap.
- **In the engine.** The shipped `PlanScheduler` ran two plans, one of which had
  grown, over the drop-in store.

Negative controls:

- Every stored object was damaged in turn, four ways. Each read gave the honest
  answer or refused, and `restore` always refused.
- Joining the stored `key_digest` columns is the fastest diff there could be. It
  reports no change after a step's JSON is edited in the file.
- A forged row whose hashes all agree **is** believed by `compare` when it is
  looked up by plan id. A pinned receipt or `restore` catches it.
- Fifteen deliberate faults in the source each fail a test. Two survived at
  first and led to the tests that now catch them.

## Limits

- The new code ran on Node, and once on Bun 1.4.5 as a smoke check.
- PostgreSQL is untested. The schema uses the shipped dialect helpers, but the
  local server would not start without an account change.
- No stored plans from real users exist to measure. The large flow is synthetic:
  the shipped builder made its ids, schemas and keys, this experiment its
  prompts and edits.
- `layerRecording` keeps `PlanStore`'s rows, so it adds storage. The saving
  arrives only if the history replaces them.
- A receipt does not cover a version's time or its position in the list, and one
  damaged object affects every plan that shares it.
- Steps are paired as `PlanDiff` pairs them, so a step renamed and edited at once
  is one removed and one added.
- Compiling the new plan still takes longer than comparing it.
- Nothing is ever collected. `PlanStore` collects nothing either.

## Decision

**EXPERIMENT.** Do not replace `PlanStore` now.

Speed does not justify C at 1,000 steps. B answers in about a tenth of a second
with no new table, and recording and comparing together is no faster with C. At
10,000 steps C's compare is far ahead, but recording first takes most of that
back, and nothing here shows that real flows get that large. C earns its place
through what the plan table does not offer at any speed: find the approved plan,
follow one step through a flow's life, and keep every version for a small part
of the space.

Worth taking on its own today: remove the thrown probes from
`@smthrs/canonical`. That helps `smthrs flow plan` now.

**Switch** when a shipped command records plans and all of these hold on real
flows:

1. The median new version adds less than 10% of what `PlanStore` writes for it.
   The nine changes to shipped patterns above have a median of 9%, close
   enough that only real use can settle it.
2. A checked compare of two 10,000-step plans one edit apart takes under 100 ms
   at the median on an idle laptop.
3. The whole test suite passes on PostgreSQL.

**Drop it** if any of these holds:

1. Half of new versions add more than 50%, so sharing buys little.
2. Most flows are planned once, so there is no history to question.
3. A checked compare is less than three times faster than `FastPlanReader` for a
   one-step edit at 1,000 steps.

## Run it

Node 26 or later, with the published `@smthrs/*@1.0.0-rc.29`, `effect@4.1.1`,
`@effect/platform-node@4.1.1`, `@effect/sql-sqlite-node@4.1.1`, `vitest@5.0.0`,
`fast-check@5.0.1` and `typescript@5.9.3` installed where this directory
resolves them.

```sh
node demo/review.ts
npx tsc -p tsconfig.json
npx vitest run
FUZZ_RUNS=3000 npx vitest run --testTimeout=1400000 test/PlanHistory.fuzz.test.ts
node bench/patterns.ts patterns.json

# <directory> <issues> [versions]: 20, 200 and 1,998 issues make 106, 1,006 and 9,996 steps.
node --import ./src/baseline/CheapBrandsHook.mjs bench/build.ts data/n200 200 50
node bench/measure.ts compare data/n200 200 compare.json 5
node bench/measure.ts trace data/n200 200 trace.json 3
node bench/measure.ts review data/n200 200 review.json 3
node bench/cold.ts data/n200 200 cold.json 3
```

`results/timings.json` joins the reports of several such processes. The fixtures
are built with the cheap probes to save time, and `compare` then reads each pair
through the unmodified shipped `PlanStore.get`, which verifies it.

## Layout

- `src/PlanHistory.ts`: the service and the drop-in store. `src/internal/` has
  the byte formats, the pairing and the field attribution.
- `src/baseline/`: approach B.
- `test/`, `bench/`, `demo/`: as above. `results/`: the measured numbers.
