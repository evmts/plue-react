# Witness: pick tests from what they did, not from what they import

**Decision: EXPERIMENT.** On 120 seeded faults witness missed no failing test and
ran about half as many test files as the best extension of today's design. It
also finds failures that today's import graph misses. The evidence is one code
base and one generated project, which is not enough to rely on in CI.

## The job

After an edit, a developer wants to run the few tests that can change their
result, and to trust that none is missing. That should work in any Vitest
project, with or without a commit to compare with.

`packages/smithers/bin/affected` does this from the import graph today.

- It accepts three projects. Any other workspace gets "No supported pnpm
  example matches this workspace. Leave required CI in place."
- It cannot trace every file that code opens at run time. Its own guide says so:
  "Third-party code can still read files outside the import graph."
- For T3 Code and Effect it compares with a commit. It needs git, and by default
  work that is committed but never tested counts as unchanged.
- For T3 Code, one comment in a shared file selects every test that imports it.

## The design

Witness runs each test once and writes down what it did.

1. Each module is split into the code that runs on load, its declarations and
   each function body. Every piece has a hash that ignores comments, types and
   layout.
2. While a test file runs, probes note which pieces ran, and which files,
   directories, missing paths and environment variables it read. That includes
   reads by third-party code. Values of variables are stored as keyed digests.
3. A test still holds if all of that is the same now. If not, it runs.
4. With `--calls`, calls of functions that only compute are recorded too. After
   an edit the new version is called with the same arguments. The tool shows
   each result that changed. If none did, the test need not run.

Unclear cases run the test: another process, a thread, a connection, a
recursive listing, a failed or unfinished run, damaged records, or a
configuration change.

## Use it

```sh
export SMITHERS_BASE=/path/to/smithers   # a checkout with dependencies installed
cd experiments/PORT-4394

node --test "test/*.test.mjs"            # unit and end-to-end tests, about 70 s

node cli.mjs record --root DIR --from PACKAGE   # run everything once
node cli.mjs check  --root DIR --from PACKAGE   # what would run now, and why
node cli.mjs run    --root DIR --from PACKAGE   # run that and update the records
```

`--from` names a package that has `typescript` and `vitest`. Neither git nor
a supported project is needed. Example with `--calls`, after an edit to a helper
that 40 test files share:

```
39 functions give the same result for 39 recorded calls
widget in apps/web/src/widget1.ts: 1 of 1 recorded call changed
  widget(100) was 100, now 99
Run 2 of 70 test files.
  apps/web/src/child.test.ts: starts another process, and 2 more
  apps/web/src/widget1.test.ts: runs clamp in apps/web/src/clamp.ts:2
```

## Results

Machine: 4 virtual cores (Xeon 2.1 GHz), 15 GB, Linux, Node 26.15.1, Vitest
5.0.0, shared with other jobs. Load averages are given with each timing.

Compared on the same files and the same edits:

- **today**: `affectedFiles`, imported from the repository and called directly,
  because the command refuses both projects.
- **extended**: the best version of the current design. It opens `selectSymbols`,
  which only the Effect project uses, to any workspace, and keeps the tests that
  `affectedFiles` runs on every change. A changed file that is not a module runs
  every test.
- **witness**: this design, as recorded by default.
- **witness --calls**: with recorded calls.

### Edits that are easy to miss

32 edits to a generated project with 70 test files. Truth is a full run after
each edit: 27 of them break one test. `node bench/adverse-run.mjs NEW_DIR`

| | today | extended | witness | witness --calls |
|---|---|---|---|---|
| Failing tests missed | 5 of 27 | 3 of 27 | 0 of 27 | 0 of 27 |
| Test files run, all edits | 650 | 876 | 211 | 127 |

Today misses a JSON file read by a library, a new file in a listed directory, an
optional file that appears, a new `.js` file that wins an import, and a changed
environment variable. Extended still misses the last two, and a test that
depends on a line number. I wrote these cases to stress every design. Two of
them first exposed misses in witness itself (a data file behind a workspace
link and a SQLite file), which are now fixed.

### Seeded faults in real code

160 edits to a copy of `flows/canonical` and `flows/plan` and the packages they
use, judged by 50 of their test files. Truth is a full run after every fault. 66
of the 120 faults break a test, 183 failing test files in all. In three faults
some test files never end, and those count as failing.

| | today | extended | witness | witness --calls |
|---|---|---|---|---|
| Failing test files missed | 0 of 183 | 0 of 183 | 0 of 183 | 0 of 183 |
| Test files run per fault | 19.9 | 17.1 | 9.0 | 8.9 |
| Share of test time, faults (120) | 55% | 37% | 24% | 24% |
| Comment added (10) | 38% | 14% | 3% | 3% |
| Type added (10) | 61% | 40% | 3% | 3% |
| Function added (10) | 70% | 20% | 3% | 3% |
| Returned value moved to a variable (10) | 65% | 42% | 30% | 30% |

`selectSymbols` alone runs 13.9 files per fault and misses one failing file.
No miss in 66 faults means a true miss rate below about 4.5% per fault, with 95%
confidence. The four files that always run are included in every witness figure.
Two stress cases of `Plan.test.ts` are left out of all runs, because they take
about 35 of 44 seconds. Shares of test time use one plain run under the same lock as the timings.

```sh
F=packages/smithers/flows/flow
node bench/corpus.mjs DIR                                       # a copy to edit
node cli.mjs record --calls --root DIR --from $F --state WORK
CAMPAIGN_FAULTS=120 node bench/campaign.mjs plan WORK DIR $F
node bench/campaign.mjs truth WORK DIR $F                       # repeat until it says every fault has its outcome
node bench/campaign.mjs cost WORK DIR $F
node bench/campaign.mjs report WORK
```

### Time

Select and run after one edit in `canonical`, 21 test files, median of 5 rounds
with rotated order, load 4.6 to 6.7. Two test files fail after the second edit,
and every selector finds both. `node bench/time.mjs RECORDS DIR FROM 5`

| | all tests | today | extended | witness |
|---|---|---|---|---|
| Comment in a function | 6.6 s | 1.6 s | 1.6 s | 1.0 s |
| Function with another output | 7.1 s | **1.8 s** | 2.2 s | 3.1 s |

- Choosing takes 90 ms in a warm process. Today needs 6 ms.
- A cold `check` of 144 test files takes 0.23 s, or 0.69 s with recorded calls.
- Recording 8 test files takes 10.8 s (9.4 to 15.6) against 9.7 s (7.4 to 14.0)
  for a plain run, and 13.0 s (9.8 to 13.8) with calls. Medians of 5.
- Records of 144 test files take 6 MB, or 75 MB with calls.

### What did not work

Recorded calls hardly pay in this code. Only 15 of 160 edits had a
recorded call to replay. Replays spared a test file in 5 edits and showed changed
results in 9, and they make the records twelve times larger. They are therefore
off unless asked for.

### Controls

- Seeded fault: `WITNESS_FAULT=files`, `env` or `process,env` drops one kind of
  observation. The same scenarios then lose their failing tests, and
  `test/end-to-end.test.mjs` checks that they do.
- Negative control: the same file checks that today's import graph misses
  exactly the five tests above.
- Control for the campaign: with the picks of the next fault instead of
  its own, witness misses 123 of the 183 failing files.
- A test file that never ends counts as failed. Each run has its own process
  group, which is stopped on timeout, and a run cannot start while a process is
  left in the project. `test/run-tests.test.mjs` checks this.

## Limitations

- A test that starts a process or a thread, opens a connection, lists a tree
  recursively or loads a native addon always runs. Reads inside those are
  never seen.
- Edits inside `node_modules` are noticed only through the lockfile. Packages
  linked from the workspace are followed.
- Files that the Vitest configuration or the global setup opens at run time are
  not watched. The modules that they import are.
- The clock, random values and host facts such as the number of CPUs are not
  inputs. A test that depends on them can go stale, as with any test cache.
- Timing is not a result. An edit that only makes code slower selects the tests
  that ran the code, except when recorded calls answer for them.
- Modules that another plugin rewrites, such as `.vibe` files, are watched as
  whole files.
- Isolated `forks` and `threads` pools and one Vitest project are supported.
  Every test runs under any other setup.
- With `--calls`, records hold test arguments and results in plain text on the
  local disk. Without it they hold paths, names, hashes, the locale
  and `NODE_OPTIONS`.
- The first use needs one full run, which is slower than a plain one.

## What would change this decision

Next step: record T3 Code, Effect and one more project, and seed faults there
until 300 of them break a test.

- **SWITCH** if witness misses none of them, runs at most 75% of the test time
  of the extended design (66% here), and recording takes at most 1.3 times a
  plain run (1.1 here).
- **STAY** if it misses one failing test for a reason that the limitations do
  not name, or if either ratio fails.
