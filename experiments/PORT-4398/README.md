# PORT-4398: steps in order, run as fast as their effects allow

An experiment beside `@smthrs/core`. It changes nothing in the package.

## The job

Someone writing a flow wants to list what has to happen, in the order that is
correct, and get the fastest run that ends the same way. Today they choose
between two graphs:

- `Node.andThen` keeps the order and runs one step at a time.
- `Node.all` runs everything at once. Declaring `effects` does not change that.
  `Graph.build` checks them against the enclosing flow's envelope but leaves
  them out of the plan, and the interpreter does not look at them. Two steps
  that append to one file, both declared, lose an update without a diagnostic
  (`test/weave.test.ts`, "sees today's graph lose an update").

To get both, someone has to work out the overlaps and wire the graph by hand.
`AgentFiles.pipeline` in `@smthrs/agent` does that for one shape of plan, and
refuses a plan in which two features edit the same file.

`@smthrs/std` already says what each call touches: `Manifest.effectsFor`.
Nothing else in `packages/smithers` or `.smithers` calls it.

## The idea

```ts
const Rename = Weave.flow("rename", {
  payload: { modules: Schema.Array(Schema.String), from: Schema.String, to: Schema.String },
  success: Schema.Array(Schema.String),
  error: StdError,
  tools: {
    grep: Weave.tool(Grep, { version: "1", effects: Std.Grep.effectsFor }),
    edit: Weave.tool(Edit, { version: "1", effects: Std.Edit.effectsFor })
  },
  body: (w, { from, modules, to }) => {
    for (const module of modules) {
      w.edit({ path: `src/${module}.ts`, oldString: from, newString: to })
      w.edit({ path: "src/index.ts", oldString: "// end", newString: `export * from "./${module}.ts"\n// end` })
    }
    return w.grep({ pattern: from, root: "src", filesWithMatches: true }).files
  }
})
```

The result is an ordinary flow. `Weave` compares what the calls touch, adds the
waits that keep clashing calls in order, and lowers the list to a flat
`Node.all` that the published interpreter runs unchanged. The journal, replay
and resume are the shipped ones. `Weave.explain(flow, payload)` lists each wait
and its reason before anything runs.

- A path may be computed by an earlier step. Steps that might clash with it wait
  until the path exists, then only for a real clash.
- An `irreversible` step waits for every step before it.
- A step whose declaration is `expected`, or missing, runs alone. `expected`
  does not claim to name every path. A hard `fileBoundary` does.

## Run it

`package.json` pins the published `1.0.0-rc.29`. Its `core`, `plan` and `flow`
sources are identical to main at `e256d95933f794bc3b597c35ff82621d4b9afa05`.

```sh
npm install --ignore-scripts --legacy-peer-deps
npm run check
npm test                       # RUNS=1500 npm test tries more random programs
npm run demo                   # real files, the shipped std tools
node bench/corpus.ts 300       # every way of ordering, on random programs
node bench/factory.ts          # against AgentFiles.pipeline
node bench/scale.ts
```

Tests and the demo write to the system temporary directory; set `TMPDIR` to move
them. The repository asks for Node 26.15.1. The results below are from 22.24.

## Results

Each random program is 12 calls to tools that read, write, append, list, clear
and bundle files, run on the published interpreter with a clock that moves only
when every step is asleep. Machine load cannot change these times. "Right" means
the same files, step results and sent messages as running the same function as
plain code, one call at a time.

300 programs over 5 files, with messages sent outside the workspace:

| Order | Right | Wrong | Refused | Time against one by one |
| --- | ---: | ---: | ---: | ---: |
| All at once, today | 1 | 299 | 0 | 23.9% |
| One by one, today | 300 | 0 | 0 | 100% |
| `Plan.compile`, declared effects | 266 | 34 | 0 | 93.2% |
| `Plan.compile`, per-call effects | 41 | 179 | 80 | 48.1% |
| Weave | 300 | 0 | 0 | 47.2% |

300 programs over 40 files in 8 directories, no messages:

| Order | Right | Wrong | Refused | Time against one by one |
| --- | ---: | ---: | ---: | ---: |
| All at once, today | 83 | 217 | 0 | 24.7% |
| One by one, today | 300 | 0 | 0 | 100% |
| `Plan.compile`, declared effects | 300 | 0 | 0 | 100% |
| `Plan.compile`, per-call effects | 119 | 127 | 54 | 36.2% |
| Weave | 300 | 0 | 0 | 31.4% |

Times leave out refused programs. A faster wrong run is not a better one.

`Plan.compile` is the best improvement on the current design: the graph's own
drafts, given each call's effects, with `dependsOn` obeyed at run time. It gets
programs wrong because it puts a reader after a writer even when the read was
written first, and refuses a program when that closes a cycle. It also has no
way to keep two sent messages in order. "Declared effects" is what a signature
can say today: one list for every call, which for these tools is every file.

In the 150 random programs of each test run, Weave's time equals the least time
any schedule that keeps clashing calls in order could take. The test computes
that from a separate model of what the tools touch.

**The factory's own jobs.** `AgentFiles.make` jobs with invented lengths of 3, 6
and 12 minutes, on the same virtual clock:

| Plan | One by one | `AgentFiles.pipeline` | Weave |
| --- | ---: | ---: | ---: |
| 8 features, separate files | 210 min | 51 min | 51 min |
| 24 features, separate files | 546 min | 51 min | 51 min |
| 8 features that all edit `index.ts` | 210 min | refused | 135 min |
| 24 features that all edit `index.ts` | 546 min | refused | 327 min |

Where the pipeline applies, Weave is no faster. Over 100 draws of random job
lengths both averaged 75.54 minutes. It finds the same order from the file
lists alone, and it runs the plans the pipeline refuses.

**Real files.** The demo renames across 24 modules with the shipped `edit` and
`grep`, and adds a line per module to one index. Each call also waits 60 ms in
place of a model. Median of 6 interleaved runs, load average 11 to 15:

| Order | Time | `index.ts` |
| --- | ---: | --- |
| One by one | 3,936 ms (3,643 to 4,062) | right |
| All at once | fails: `edit` finds the file locked | wrong |
| Weave | 2,198 ms (1,976 to 2,342) | right |

**Size.** For 1,000 edits to one file Weave adds 999 waits. `Plan.compile`
refuses it as `graph_too_large`. Ordering 10,000 such edits took 132 ms (99 to
163). A flat graph of 1,500 steps builds, where 1,500 nested `Node.andThen`
calls are refused. The cost is graph size: 1,000 steps with ten edits per file
become 2,806 nodes instead of 1,006. On the in-memory engine that made no
difference to run time that the noise did not hide.

**Resuming.** A run on the SQLite engine, killed with SIGKILL in the middle of a
step, finishes in a new process. Only that step and the one waiting for it run.

## What it does not do

- **Most declarations would not benefit yet.** A text search of `.smithers` and
  `packages/smithers` outside `flows`, tests excluded, finds 165 `mode: "expected"`
  and 26 `mode: "hermetic"`. Steps of the first kind run alone.
- **It believes declarations.** A tool that touches more than it says can still
  race. A test shows it.
- **A failed run is not the same as a failed one-by-one run.** Reversible steps
  after the failure may already have happened. Irreversible ones have not.
- **A retry can erase a neighbor's work** when the host undoes a `compensable`
  step by restoring every file. `Node.all` has the same problem. Mark such a
  tool `restoresWorkspace` and it runs apart from other file steps.
- Two paths that reach one file through a symbolic link look different.
- There is no `if` or loop over a step's result. Put that in a flow and use the
  flow as a tool.
- Waits are part of a step's key, so editing the list can re-key later steps.

## Decision: EXPERIMENT

Adopt it in `@smthrs/flow` if, on at least 20 recorded runs of real flows with
ten or more tool calls each, all three hold:

1. no run ends differently from one call at a time;
2. the median run takes at most 70% of the one-by-one time;
3. at least half of the steps have complete per-call effects.

Otherwise keep today's design. The third would fail today.

Separately, `docs/guides/declare-reads-and-writes.md` should say that `effects`
given to `Action.make` or `Flow.make` never reach the drafts `Plan.compile`
compares. `Graph.drafts` returns those drafts with empty effects.
