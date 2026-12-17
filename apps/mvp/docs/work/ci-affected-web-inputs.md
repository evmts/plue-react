# Tracing web test inputs

The pnpm preview now explains why it selected each group of web tests.
The plan names shared inputs that force a full run, the input reaching the
most tests and tests that must run because their reads cannot be traced.
A first-run comparison drops the generated manifest edit only when setup can
reproduce the entire file from the selected base.

## Regression sample

I used two [T3 Code](https://github.com/pingdotgg/t3code) commits from the
[original comparison](https://github.com/smithersai/t3code/pull/4). The
previous published preview selected all 376 files for both, citing mobile
translation JSON. Both commits also changed web translations, web code and
shared contracts. An import from a shared package can legitimately reach
most of the web suite.

| Commit | Previous files | Selected files | Cases run | Parent cases reused | Mismatches |
| --- | ---: | ---: | ---: | ---: | ---: |
| [57448](https://github.com/pingdotgg/t3code/commit/54e2ae0ccd963c1e19487e5266994cfc7d28bb84) | 376 | 284 | 3,956 | 343 | 0 |
| [57460](https://github.com/pingdotgg/t3code/commit/54368285fff1dd2291f80437d971ece7ebb76b8e) | 376 | 284 | 3,956 | 343 | 0 |

I ran the Web unit project on Linux with Node 26.14.0, pnpm 12.26.0,
the frozen lockfile and a five-CPU limit. I compared the full report for
each commit with selected files from that commit and omitted files from its
parent. I checked file names, case names and statuses, including every file
the selector requested. The reports came from Vite+ with the JSON reporter.
These comparisons cover the two Web unit runs only. Keep all required jobs.

In the first pass the full and selected commands took 168 and 170 seconds
on 57448, then 98 and 100 seconds on 57460. These are single wall-clock
samples from a shared machine, excluding installation and test selection.
The file reduction did not translate into a measured time saving in that pass.
This check does not update the 30-merge benchmark or predict whole-CI speed.

I repeated the comparison with the selected command first. On 57448 it
took 105 seconds and the full command took 125. On 57460 the times were
145 and 150 seconds. Both repeated reports again matched after adding the
omitted files from the parent. Run order and concurrent load varied. These
four pairs establish a repeatable selection of 92 fewer files per merge,
with mixed timing results. The pinned setup command reproduced the exact
selected file lists on both commits without a workspace installation.
