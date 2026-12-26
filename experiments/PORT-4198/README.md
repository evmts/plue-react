# PORT-4198: which of these exports run on my host?

A side-by-side experiment beside `packages/repo-targets`. It changes nothing in
the package and nothing depends on it.

## The job

`@smthrs/repo-targets` is private. The people it serves are the ones who install
what it gates: a developer who writes `import { Sandbox } from "@smthrs/flows"`
in a Cloudflare Worker and needs to know that it will run there. The gate's
answer today is one word per package, taken from a list of three global names and
a load in a Node worker thread, which is neither a browser nor a Worker.

`hostproof` answers for each export, on the host itself:

    node experiments/PORT-4198/hostproof.mjs packages/smithers/flows/src/index.ts --host workerd
    node experiments/PORT-4198/hostproof.mjs packages/smithers/agent/src/index.ts --only Agent

An export runs, does not load, may break when called, or is unknown. Anything
but "runs" comes with the source line, or the path of names from the export to
the call that fails. The exit code is 0 only when everything shown runs.

## The three designs

| Design | How it decides |
| --- | --- |
| today | `browser-check.mjs`: bundle, look for `process`, `Bun`, `Deno`, hidden imports, load in a Node worker thread |
| improved | The same flat list per tree-shaken export, every free name the real host lacks, and a load on the real host (`src/baseline.mjs`) |
| prototype | Load on the real host; then a graph of names, specialised to that host: conditions the host decides are decided before looking (`src/demand.mjs`) |

What a host has is never written down. `HostProfile` asks the running host for
exactly the names the bundle uses.

## Run it

From the repository root, after `pnpm install` (Node 22.18 or newer; `workerd`
comes from the lockfile, Bun from `PATH`):

    node --test experiments/PORT-4198/test/*.test.mjs
    node experiments/PORT-4198/bench-calls.mjs
    node experiments/PORT-4198/bench-seeded.mjs 6
    node experiments/PORT-4198/bench-corpus.mjs > corpus.json
    node experiments/PORT-4198/summary.mjs corpus.json

## Results

Base `4610240e6f75b58872a18c1364435d0aa4c5c5d7`, workerd 2026-12-10 (compatibility
date 2026-10-01, no `nodejs_compat`), Node 22.24. The repository asks for Node
26.15. Five of the 37 gated entry points were not installed and are not counted.

**Loading.** Each of 501 root exports, imported alone, was loaded on workerd. Two
fail: `Sandbox` from `@smthrs/flows` and `SandboxConformance` from
`@smthrs/sandbox`. Today's gate prints "worker ok" for both packages. The cause is
one random draw at module scope, `sandbox/src/SandboxConformance/posixCommands.ts:60`,
which a Worker refuses. The prototype names that line and those two exports, with no
miss and no false alarm. Drawing the seed on first use (tried in scratch, not in this
patch) makes all 187 `@smthrs/sandbox` exports load. A load on the real host is all it takes to
find this, so the improved design finds it too.

**Calling, fixtures.** 49 exports, called for real on workerd, Node and Bun.

| | asked | right | said runs, broke | said breaks, ran | unknown |
| --- | --- | --- | --- | --- | --- |
| today (workerd only) | 49 | 22 | 23 | 4 | 0 |
| improved | 147 | 100 | 23 | 24 | 0 |
| prototype | 147 | 131 | 4 | 6 | 6 |

The fixtures were written with the prototype, so read them as a list of what
each design can follow, not as a rate to expect.

**Calling, seeded breaks in real code.** 24 functions across six packages, each
given a read of `document`; 82 exports then failed when called on workerd.

| | failures caught | exports reported | reported when the read was guarded |
| --- | --- | --- | --- |
| improved | 82 of 82 | 2,904 | 2,904 |
| prototype | 82 of 82 | 1,036 | 0 |

Sampled calls take few paths, so a report beyond the 82 is not proven false.

**Calling, the code as it ships.** Of 6,229 places a consumer can name (packages
re-exported by `@smthrs/flows` count again), the prototype reports 252 as "may
break" on workerd and 78 as unknown. The improved design marks the roots of 1,425.

- 6 in `@smthrs/agent`, among them `Agent.layerDefaults`. Four were built on
  workerd and all four fail; the harness documentation says why, the gate does not.
- 14 in the browser host packages, which are not meant for a Worker.
- 224 in `@smthrs/rpc`, all one zod path. 217 are schemas; all 217 parse on
  workerd. **These are false alarms.**
- 8 in `SharedText`, through a yjs method that nothing here calls.

Checking all 32 entry points took 65 s against 178 s for the improved design, on a
shared machine, once each.

Building the agent layers also caught the prototype out: an earlier version passed
the two QuickJS layers, which fail. It had taken a `catch` that throws through a
helper for a recovery. That is fixed and has a test.

## Decision: EXPERIMENT

Adopt the real-host load in today's gate now; it needs none of this engine. Keep
the per-export answers an experiment.

Switch when, for every gated entry point on workerd, Chromium's window and worker,
Node and Bun:

1. of at least 200 exports called or built for real, chosen without looking at the
   answers, none that was said to run fails for want of a host feature;
2. at most 5% of "may break" answers are refuted by running them (today at least
   217 of 252 are);
3. all five hosts finish within 5 minutes on one machine.

Stay, and delete this, if with the zod path fixed fewer than 10 "may break" answers
in the libraries meant for a Worker are confirmed by running them (4 are now).

## What it cannot see

- "May break" is reachability. zod asks once whether it may generate code and
  remembers the answer; the walk does not follow that, so `@smthrs/rpc` schemas
  are reported and do run.
- A `Function` reached through `.constructor`, and a failure returned as a value
  instead of thrown, pass unseen. A local async function awaited inside `try` is
  reported though its failure is caught. `fixtures/calls.mjs` keeps one of each.
- A host function that exists and always throws looks present.
- Browsers are not covered: Chromium could not start its sandbox on the machine
  this was built on, so no browser host is included.
