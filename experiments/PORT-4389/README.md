# An approval that lasts as long as the code it approved

Experiment for `@smthrs/registry`, base `acec81215b2a1be500df52761fa7aa74246e30af`. Nothing outside this directory
changes.

## The job

Someone approves a flow, or leaves a run parked, and expects that decision to hold until the approved code changes.

Today `measureLockfiles` hashes the project's whole lockfile into every flow's identity. Any lockfile change, such as a
linter update, therefore ends every approval and parked run in the project. The person sees two hashes and the flag
`--allow-code-drift`, which also accepts edited source. This is documented behavior, not a bug.

It also misses two changes: a lockfile that was already pulled but is installed only after approval, and a lockfile that
sits above the project directory.

## What was built

| Variant   | What a flow's identity contains                                            |
| --------- | -------------------------------------------------------------------------- |
| `today`   | the original, untouched                                                    |
| `project` | the packages that any of the project's flows can load; the smallest change |
| `flow`    | the packages this flow can load, plus a receipt so a refusal can say why   |

All three run the original's discovery, source check, pinning, restore and loading. They differ only in what the
original reads as the lockfile, so the original's own check makes every refusal. `flow` and `project` prefer the
installer's record of what it installed (`node_modules/.pnpm/lock.yaml`, `node_modules/.package-lock.json`).

A flow keeps the whole lockfile, exactly as today, when:

- it may run commands, because a command loads packages the flow's imports do not show;
- it computes which module it loads, or imports a package its lockfile does not declare;
- the lockfile is not pnpm 9.0 or npm 2/3, or contains anything the reader does not know.

`impact.mjs` lists, before a dependency update is merged, the approvals it would end and why.

## Run it

Needs Node 26 and a checkout with its dependencies installed. From this directory:

```sh
export SMITHERS_BASE=/path/to/smithers      # optional inside the repository
npm test                                    # 35 tests
npm run test:faults                         # breaks one rule at a time; the tests must notice
node impact.mjs <project> <new lockfile>
node bench/compare.mjs                      # 20 scenarios with answers fixed in advance
node bench/history.mjs <cache directory>    # downloads 24 public lockfiles
node bench/customer.mjs <work directory>    # resolves an npm application, installs nothing
node bench/loaded.mjs <installed project> effect zod ...
node bench/latency.mjs 7
```

## Results

Linux VM, 4 shared cores, Intel Xeon 2.10 GHz, 15 GB, Node 26.15.1.

**Scenarios.** 20 scenarios, two flows each. Asterisks in the output mark the adverse ones.

| Variant   | Right | Refused for nothing | Missed a real change |
| --------- | ----: | ------------------: | -------------------: |
| `today`   | 18/40 |                  18 |                    4 |
| `project` | 36/40 |                   4 |                    0 |
| `flow`    | 38/40 |                   2 |                    0 |

The two remaining false refusals are the Yarn lockfile. Today is as good as the others when a flow's own packages change
in a lockfile that sits in the project directory and is already installed.

**This repository's own history.** 94 flows, of which 66 may run commands, and 24 differences between 25 real lockfiles.
Each cell counts approvals that survive, out of 2,242. Today none does.

| Rule                                                      |       `project` |          `flow` |
| --------------------------------------------------------- | --------------: | --------------: |
| **as built: host included, commands keep whole lockfile** | **336 (15.0%)** | **336 (15.0%)** |
| host counted separately                                   |     420 (18.7%) |     611 (27.3%) |
| host included, commands not covered                       |   1,118 (49.9%) |   1,118 (49.9%) |
| host counted separately, commands not covered             |   1,118 (49.9%) |   1,921 (85.7%) |

The last two rows show what the command rule costs. They check less than today does and are not offered as a variant.
As built, one identity per flow gains nothing here over one per project, because every flow shares the CLI's packages.

**An ordinary npm application.** Invented for this test: 21 direct dependencies, 531 packages, and six flows, one of
which runs commands. Each dependency is updated once, then the Smithers packages together: 132 answers. npm resolved the versions on
2026-12-25, so a later run differs.

| Approvals that survive       |  `today` |      `project` |         `flow` |
| ---------------------------- | -------: | -------------: | -------------: |
| host CLI's packages included | 0 (0.0%) | 55/132 (41.7%) | 75/132 (56.8%) |
| host CLI counted separately  | 0 (0.0%) | 70/132 (53.0%) | 98/132 (74.2%) |

**Correctness.** In the history and application runs, no closure disagrees with a separately written, slower reference.
Neither do 3,000 random lockfile changes. In one real npm install and one real pnpm install, Node opened 4,219 files each
for ten packages, and every file belonged to a package in the computed closure. As a control, 8 of those 10 loads fall
outside a neighbouring package's closure. All nine seeded faults are caught, and the unbroken copy passes.

**Time.** Seven interleaved rounds from cold on this repository, load average 6 to 8. Every flow is measured here, even
those that may run commands, so the costs are upper bounds.

| Step                                             | Median ms |     Min to max |
| ------------------------------------------------ | --------: | -------------: |
| scan, which every command already pays for       |     2,514 | 2,196 to 3,478 |
| identity today: hash the lockfile                |        21 |       19 to 31 |
| `project` identity                               |       100 |      93 to 120 |
| `flow` identity, 94 flows                        |        81 |       66 to 88 |
| `flow` identity, 1,000 flows with random imports |     1,492 | 1,406 to 1,766 |

Today's hash is the cheapest. `flow` costs 3.2% of a scan. Its receipt is 159 KB for the first flow, mostly the CLI's
packages.

## Limits

- "Host counted separately" leaves the CLI's own dependencies out of the approval. Runs already record the engine
  version, but not the versions of the packages below it. Whether that is enough is the maintainers' decision.
- A flow is trusted to declare that it runs commands. Declared capabilities and process imports are checked; a dependency
  that starts a process by itself is not noticed.
- Flows that keep the whole lockfile also keep today's two missed changes and today's unexplained refusal.
- A package loaded without being declared anywhere would be missed. None was seen in the ten packages traced.
- The history run uses today's flows against older and newer lockfiles. The lockfiles come from pull requests and
  branches, not from a dated history of main.
- UNMEASURED: a full `smthrs runs resume`, standing triggers and the step cache. The slice stops at the registry, because
  the engine does not load under plain Node. Also unmeasured: Bun, Windows, and how often people really lose an approval.
- Yarn and Bun lockfiles are not read. Titles and states of related pull requests could not be read (HTTP 403).

## Decision: EXPERIMENT

Do not switch yet. As built, 15.0% of approvals survive on this repository, and `flow` leads `project` by 0 points.

Try both variants on at least three real projects with 20 lockfile updates each, host included and commands covered:

- **Switch to `flow`** if at least 50% of approvals survive, it leads `project` by at least 10 points, no approval is
  wrongly kept, and identity adds at most 10% to a cold scan.
- **Adopt only `project`** if at least 10% survive but `flow` misses either of the first two marks, with the same limits
  on errors and time. This repository falls here today.
- **Stay** if fewer than 10% survive, or if any approval is wrongly kept.

Two decisions by the maintainers would move the numbers more than any code: whether an approval must cover the CLI's own
packages, and whether it must cover what a flow's commands load.
