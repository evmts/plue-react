# PORT-4412: run the plan at once, get the one-by-one answer

An experiment beside `@smthrs/plan` (`packages/smithers/flows/plan`, published as 1.0.0-rc.29). Nothing in the package is changed.

**Decision: EXPERIMENT.** Adopt approach B's overlap check in the package, under a versioned analysis: it is the best answer for builds. Pilot approach C behind an option for agents, the one case B cannot help. The switch threshold is at the end.

## The job

Someone writes a flow whose steps change files: builds, code generators, coding agents. They want independent steps to run side by side, and they want the result to be right.

Today they must predict every file each step will touch. `Plan.compile` turns those declarations into order. That leaves three outcomes, all reproduced here on the published package:

- **Refused.** Two unrelated package builds that read `packages/a/src/**` and write the tree `packages/a/dist` do not compile. The planner reports a cycle that does not exist, because it treats every glob as touching every other glob and every tree. `test/flow.test.ts` shows it starting from a real `@smthrs/flow` program.
- **Run one by one.** The same builds with globs on both sides compile into one long chain: 200 packages are 200 steps in a row. The largest such plan accepted has 408 packages.
- **Not expressible.** An agent that may edit anything under `src` can only declare `src/**`. Two of those always wait for each other, even when they touch different files.

Naming every file works today, and the results below include it. Agents cannot do it, and builds must be redeclared whenever a file is added.

## Three approaches

| | A. Today | B. Best on this stack | C. Different approach |
|---|---|---|---|
| The author declares | every file, or globs | every file, or globs | nothing |
| Independent work is found by | comparing declarations; globs always collide | comparing declarations exactly | watching what each step really read and wrote |
| When the author is wrong | order is missing or excessive | order is missing or excessive | the step runs again |
| Builds declared with globs | refused or one by one | side by side | side by side, slower than B |
| Agents that may edit `src/**` | one by one | one by one | side by side |

**B** decides whether two path patterns share a path by walking both patterns together, and gives one shared path as the reason for every edge. An index does the same against all earlier outputs at once. The published compiler runs unmodified: it looks its analysis up by key, so the experiment provides another.

**C** treats the order of the plan as the specification.

1. Every step starts at once in its own private copy of the workspace.
2. A small native helper traces the command as an ordinary child process and records each path it looks at, including names that were missing and directories it listed. What the command changed is found by comparing its copy before and after.
3. Results are accepted in plan order. A result is accepted only if the accepted history shows the step exactly what it saw. Otherwise the step runs again.
4. The first step not yet accepted always runs on final history, so every plan finishes.
5. Steps marked `once` (paid, or not reversible) never run on a guess.

Everything runs as the current user: no namespaces, no mounts, no change of privileges or of any file's permissions.

The dependencies found in one run are hints for the next, so later runs of the same plan guess less. A wrong hint costs time and never correctness.

The ideas have precedents: optimistic concurrency in databases, Block-STM, and build tools that trace commands such as Rattle and `fabricate`. The code here is original.

## Results

Node 26.15.1, Linux, 4 cores shared with other jobs, four steps at a time. Approaches took turns within each repeat, in rotating order.

Every timed run was compared with a one-by-one run on a plain copy: names, kinds, modes, link targets and SHA-256 of contents. A and B ran on the real `Plan.compile`, the real `PlanScheduler` and its SQLite stores. Their commands ran in one shared copy with no isolation or observation cost, and with the package's test boundary, which favours them. C has no journal yet, which favours C by the fixed cost visible in the tiny-commands table.

Times are medians in milliseconds with the range in brackets. "Step time" is the total time steps ran, discarded attempts included. For a paid step it is the bill. "Copying" is the total time C spent making and comparing private copies, which its elapsed time includes.

### Scripted agents, all allowed to edit `src/**`

Eight steps. Six are independent and two each need the one before. Thinking is an 800 ms timer; no model was called.

| Approach | Time | Steps run | Step time | Copying | Right |
|---|---|---|---|---|---|
| one by one, no engine | 6,685 (6,680–6,701) | 8 |  |  | 5/5 |
| A today, globs | 6,902 (6,884–7,174) | 8 | 6,677 (6,675–6,840) |  | 5/5 |
| B exact, globs | 6,881 (6,863–7,092) | 8 | 6,665 (6,662–6,782) |  | 5/5 |
| C observed, first run | 3,535 (3,460–3,660) | 10 | 8,757 (8,557–9,221) | 9 (7–13) | 5/5 |
| C observed, later run | 3,506 (3,490–3,623) | 8 | 6,989 (6,927–7,349) | 7 (6–12) | 5/5 |
| *Control: C without its check* | 1,775 (1,735–1,881) | 8 | 7,037 (6,901–7,203) | 7 (6–14) | 0/5 |

Repeats: 5. Load average 4 before, 1 after.

B cannot help here, because the declarations really do overlap.

### Ten `tsc` builds: `core`, four packages that need it, five that stand alone

| Approach | Time | Steps run | Step time | Copying | Right |
|---|---|---|---|---|---|
| one by one, no engine | 2,899 (2,634–3,196) | 10 |  |  | 3/3 |
| A today, trees | refused: `cycle` | | | | |
| B exact, trees | 1,438 (1,361–1,477) | 10 | 4,532 (4,310–4,699) |  | 3/3 |
| A today, globs | 2,947 (2,927–3,107) | 10 | 2,633 (2,596–2,785) |  | 3/3 |
| B exact, globs | 1,486 (1,402–1,571) | 10 | 4,762 (4,454–5,169) |  | 3/3 |
| A today, every file by name | 1,424 (1,331–1,466) | 10 | 4,664 (4,383–4,790) |  | 3/3 |
| B exact, every file by name | 1,448 (1,434–1,495) | 10 | 4,738 (4,698–5,024) |  | 3/3 |
| C observed, first run | 2,599 (2,570–2,892) | 14 | 9,016 (8,944–9,995) | 194 (168–255) | 3/3 |
| C observed, later run | 2,153 (2,052–2,214) | 10 | 7,222 (6,967–7,460) | 110 (100–129) | 3/3 |
| *Control: C without its check* | 676 (580–848) | 7 | 2,520 (1,651–3,135) | 60 (45–76) | 0/3 |

Repeats: 3. Load average 0 before, 2 after.

B makes globs as good as naming every file. C finds the same order with nothing declared, but loses to B: it guesses four steps wrong on a first run, and plain tracing makes `tsc` slower.

### Adverse cases for C

C loses on builds, as above. When every agent reads every source file, each depends on all before it, and C is no faster and does the work twice:

| Approach | Time | Steps run | Step time | Copying | Right |
|---|---|---|---|---|---|
| one by one, no engine | 6,677 (6,666–6,716) | 8 |  |  | 3/3 |
| A today, globs | 6,909 (6,867–6,951) | 8 | 6,671 (6,669–6,688) |  | 3/3 |
| B exact, globs | 6,853 (6,842–6,872) | 8 | 6,664 (6,659–6,666) |  | 3/3 |
| C observed, first run | 6,982 (6,976–7,022) | 15 | 13,047 (12,957–13,831) | 8 (8–9) | 3/3 |
| C observed, later run | 7,023 (7,013–7,029) | 8 | 7,014 (7,005–7,021) | 4 (4–5) | 3/3 |

Repeats: 3. Load average 0 before, 0 after.

Every agent appends to one changelog:

| Approach | Time | Steps run | Step time | Copying | Right |
|---|---|---|---|---|---|
| one by one, no engine | 6,700 (6,685–6,702) | 8 |  |  | 3/3 |
| A today, globs | 6,889 (6,878–6,949) | 8 | 6,678 (6,668–6,685) |  | 3/3 |
| B exact, globs | 6,886 (6,874–6,948) | 8 | 6,677 (6,670–6,713) |  | 3/3 |
| C observed, first run | 6,993 (6,960–6,998) | 16 | 13,842 (13,006–13,844) | 10 (9–10) | 3/3 |
| C observed, later run | 7,034 (7,020–7,060) | 8 | 7,026 (7,011–7,052) | 5 (5–5) | 3/3 |

Repeats: 3. Load average 1 before, 0 after.

Forty tiny commands (`cat in > out`), each file named by hand:

| Approach | Time | Steps run | Step time | Copying | Right |
|---|---|---|---|---|---|
| one by one, no engine | 184 (168–186) | 40 |  |  | 5/5 |
| A today, every file by name | 572 (546–767) | 40 | 582 (541–674) |  | 5/5 |
| B exact, every file by name | 582 (557–614) | 40 | 579 (546–596) |  | 5/5 |
| C observed, first run | 178 (178–189) | 40 | 591 (585–606) | 70 (65–80) | 5/5 |
| C observed, later run | 179 (175–180) | 40 | 589 (584–596) | 67 (64–74) | 5/5 |

Repeats: 5. Load average 0 before, 0 after.

C's lead here is the engine it does not have, not a better schedule.

### Planning alone

Packages that each read one glob and write another:

| Packages | A. Today | B. Exact |
|---|---|---|
| 50 | 50 in a row, 1225 edges, 177 (166–211) ms | 1 in a row, 0 edges, 33 (31–40) ms |
| 200 | 200 in a row, 19900 edges, 2,530 (2,520–2,665) ms | 1 in a row, 0 edges, 131 (125–133) ms |
| 600 | refused, `graph_too_large`, 622 (587–666) ms | 1 in a row, 0 edges, 370 (362–536) ms |
| 2,000 | refused, `graph_too_large`, 1,252 (1,185–1,328) ms | 1 in a row, 0 edges, 1,350 (1,254–1,470) ms |
| 10,000 | refused, `graph_too_large`, 5,664 (5,473–5,680) ms | 1 in a row, 0 edges, 7,472 (7,177–7,904) ms |

Load average 1 before, 1 after.

### What a private copy and watching cost one command

| Command | Plain | Watched | Copying and comparing |
|---|---|---|---|
| start a program, 27 files in the workspace | 3 (2–3) | 7 (5–11) | 1 (1–2) |
| build a package with tsc, 27 files | 275 (260–294) | 510 (469–538) | 2 (1–2) |
| start a program, 3,000 files | 3 (2–4) | 8 (5–8) | 82 (74–90) |
| read all of 3,000 files | 40 (36–42) | 794 (762–867) | 78 (76–87) |

9 repeats each.

Load average 2 before, 2 after.

### How dense can real dependencies be?

`bench/sweep.ts` runs the real scheduler on a virtual clock, so machine load does not matter. 16 steps, 200 random plans per row, medians, up to three guesses per step.

| Steps that need another | 4 workers: first run | later runs | extra step time | 8 workers: first run | later runs | extra step time |
|---|---|---|---|---|---|---|
| 0% | 3.6× | 3.6× | 0% | 6.3× | 6.3× | 0% |
| 10% | 3.5× | 3.6× | 4% | 5.8× | 6.2× | 7% |
| 25% | 3.2× | 3.6× | 12% | 4.8× | 5.7× | 18% |
| 50% | 2.9× | 3.5× | 26% | 3.9× | 4.7× | 43% |
| 75% | 2.5× | 3.2× | 42% | 3.2× | 3.5× | 69% |
| 100% | 2.3× | 2.7× | 59% | 2.7× | 2.8× | 98% |
| each on all before it | 1.0× | 1.0× | 100% | 1.0× | 1.0× | 106% |

## Is it right?

| Check | Result |
|---|---|
| B: 584 patterns, every pair, against the published `FileSet.matchesPattern` | no shared path missed; every reported overlap has a path both patterns accept |
| B: plans without a glob pair | same digest as today |
| C: 6,000 random in-memory plans with random finishing order, failures included | all equal to one-by-one runs |
| C: random shell scripts on real files (moves of files and directories, links, listings, executables) | all equal; 600 plans of seven steps, eight seeds |
| C: 20 awkward cases (missing names, wildcards, whole directories moved or replaced, symlinks, `#!` interpreters, failed replacements, background processes, failing steps) | all equal |
| C: for shell, Node and Python, every file whose change alters the output was observed | yes |

Negative controls, each expected to fail and each caught:

- C with its check removed gives a wrong tree in 5 of 5 agent runs and 3 of 3 build runs.
- Seven weakened checks give wrong results in the random plans: accepts every guess, 1761; ignores what files held, 1084; ignores whether names existed, 224; ignores directory listings, 10; ignores whether a parent was a directory, 17; ignores the mode an overwrite keeps, 188; forgets directories a layer carries along, 20 (of 6,000 plans each).
- Two wrong overlap checks for B miss more than 1,000 real overlaps each.

Testing found six correctness bugs in this experiment while it was built. All are fixed and have tests: a symlink appearing above a path that was missing; a name beneath a file; a parent directory carried along in a step's result; a background process that outlived its step; the interpreter named by `#!`; and a failed replacement counted as a real one.

## Limits

- **C is Linux on x86-64 only.** It needs `ptrace` of its own children, which some containers forbid. Other systems would need another way to observe.
- **C copies the whole workspace for every attempt.** The cost grows with the number of files, as the last results table shows, and copies stay on disk. A layered mount would avoid the copying. That needs namespace and mount privileges, which were ruled out for this work, so its speed is unmeasured.
- **A step does not run at the workspace's own path.** A command that records where it ran leaves the path of its private copy in the result. Using the original workspace by its absolute path is refused.
- **C assumes a step depends only on files it reads.** Network, clock and randomness are not observed. For an agent the promise is weaker but useful: the result is one that some one-by-one run could have produced.
- **Discarded attempts cost money** when a step calls a model. Mark such steps `once`, or accept the extra step time shown above.
- **Writes outside the workspace** are reported, not contained. The helper is not a security boundary.
- **Refused, not guessed:** sockets and pipes left in the workspace, names that are not UTF-8, in-place edits of a file with other hard links, and file modes the umask would alter.
- **File times** follow when a step ran, not plan order.
- **The workspace must not be changed by anyone else** during a run.
- A program loader inside the workspace named by a compiled binary is not observed.
- **B changes stored plans.** A recorded plan with glob edges fails `Plan.verify` under the exact analysis (`MIGRATION HAZARD` test), so approvals would be lost unless the analysis is versioned.
- **B's planning is not faster at 10,000 packages** than today's refusal. It takes seconds in both cases.
- Not measured: large workspaces beyond 3,000 files, real models, real user flows, C inside the engine with its journal, sandbox and cache, and how today's sandbox handles undeclared reads.

## Decision and threshold

**B: adopt.** It accepts correct flows that are refused today, and its answers were checked against the package's own matcher. It needs an analysis version in the plan.

**C: EXPERIMENT, for agents.** It is the only approach here that runs agents side by side. It is not ready to replace declarations: with two dependent steps in eight it was 2.0 times faster than today on a first run and used 31% more step time. That misses the 15% bar for switching below and is just over the 30% line for staying. For builds it was slower than B.

Pilot C on at least 20 real flows and 1,000 real steps, comparing each deterministic flow with a one-by-one replay and each time with the better of A and B.

- **SWITCH** if no accepted result differs, the median first run takes at most 60% of that time, and extra step time is at most 15%. The sweep puts that at about one step in four needing another when four run at once. The scripted agents had that density and used 31% extra where the sweep has 12%, so real flows may need to be sparser.
- **STAY** if any accepted result differs with no error, or the median first run takes more than 90% of that time, or extra step time is above 30%.
- Otherwise keep it an option.

On speed the scripted agents pass; on extra step time they fall on the STAY side by a small margin. They are one synthetic flow of eight steps, too little to decide either way, which is why the pilot comes first.

## Run it

Linux, Node 26 or later, a C compiler. Run from this directory after installing the dependencies in `package.json`.

```sh
npm run build                 # native/observe
npm run check                 # types
npm test
npm run demo
node bench/run.ts agents 5    # also: builds, searchers, one-file, tiny, compile, overhead
node bench/sweep.ts
```

`PORT_4412_SCRATCH` chooses where runs are kept. Nothing is deleted. `PORT_4412_SEED` and `PORT_4412_ROUNDS` control the random script test. Raw numbers are in `results/`.

## Files

- `src/pathLanguage.ts`, `src/pathIndex.ts`, `src/exactPlan.ts`: approach B
- `src/layers.ts`: what a step saw, and whether another history shows the same
- `src/speculate.ts`: the scheduler
- `src/host.ts`, `native/observe.c`: real commands on Linux
- `test/memory.ts`, `test/disk.ts`: the independent one-by-one runs used as the answer
