# Flow trees on Cloudflare without a database server

An experiment beside `@smthrs/platform-cloudflare`. It changes no package. Base: `4610240e6f75b58872a18c1364435d0aa4c5c5d7`, packages at `1.0.0-rc.29`.

**Decision: EXPERIMENT.** Pilot one Durable Object per execution, each with its own embedded store, joined by durable messages. Don't switch yet: nothing here ran on Cloudflare's network. [The threshold](#decision-and-threshold) says what would settle it.

## The unmet job

Someone building on Cloudflare wants a flow that starts other flows (an agent run that starts a sandbox command, a review that fans out over files) to start quickly, survive resets, and run in their account without a database server beside it.

Today they can't have that:

- The package's embedded store, `ObjectDatabase`, is documented for hosts "whose flows start no children" (`.changeset/platform-cloudflare-object-database.md`, `docs/libraries.md`). A tree needs a Postgres server and a Hyperdrive configuration.
- With Postgres, every durable step is a sequence of round trips. The maintainers measured 30 production TODOs on 2026-11-01: commit to first event took 22.8 s at p50 and 36.4 s at p95, and "every stage up to the enqueue is database round trips, one after another" (`apps/mvp/docs/work/todo-production-start-latency.md`). Their target is commit to claim in under 3 seconds.
- The same note says the goal "needs engine state in the execution's Durable Object" and lists what that would break: a child's admission, inherited cancellation, and completions and wakes between runs. This experiment builds those parts and measures them.

## Three approaches

| | Today | Tree object | Federated objects |
| --- | --- | --- | --- |
| Source | `Shared` in `src/worker.ts` | `src/tree.ts` | `src/federation.ts` |
| Where a tree lives | One object per execution, one shared Postgres | One object holds the whole tree | One object and one SQLite store per execution |
| How a parent hears from a child | Reads the child's row | Reads the child's row | The child's object sends a message |
| Provision besides the Worker | Postgres and Hyperdrive | Nothing | Nothing |

- **Today** is the published package composed as its quickstart documents.
- **Tree object** is the best host I could build from the pieces that exist now. Each execution keeps an unmodified `ExecutionObject`, whose storage and alarm become rows of one store.
- **Federated objects** is the different approach. The engine writes a child's row in the parent's store as it always does, but that row never runs there. The parent's object asks the child's object to run it (`Ask`), and the child's object replies with how it settled (`Answer`). Both messages are stored before they are acknowledged, sent until they are acknowledged, and harmless when repeated.

All three drive the same flows with the same published `ExecutionObject` and `CloudflareRuntime`. The engine is neither forked nor bypassed.

## Results

### How soon things happen

One root starts children, each child does one 100 ms step, and the root does one more step with their answers. Seconds, median of 5 rounds (range). Today's columns name the round trip to Postgres.

**Commit to the first child's step**

| Children | Today, 25 ms | Today, 5 ms | Today, 0 ms | Tree object | Federated | Federated, 25 ms between objects |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 6.95 (6.69–7.57) | 1.75 (1.48–2.13) | 0.56 (0.30–0.97) | 0.14 (0.11–0.31) | 0.18 (0.14–0.42) | 0.19 (0.14–0.43) |
| 8 | 10.28 (9.03–15.25) | 2.29 (2.16–3.50) | 0.74 (0.48–1.60) | 0.45 (0.24–0.77) | 0.21 (0.14–0.34) | 0.46 (0.25–0.74) |
| 32 | 9.95 (8.72–10.15) | 2.30 (2.18–2.39) | 0.73 (0.67–0.81) | 0.24 (0.22–0.30) | 0.19 (0.18–0.25) | 0.46 (0.43–0.63) |

**Commit to the whole tree settled**

| Children | Today, 25 ms | Today, 5 ms | Today, 0 ms | Tree object | Federated | Federated, 25 ms between objects |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 14.74 (14.25–15.86) | 3.61 (3.18–4.33) | 1.11 (0.70–1.93) | 0.34 (0.30–0.76) | 0.47 (0.33–0.77) | 0.42 (0.35–0.81) |
| 8 | 34.26 (28.47–36.71) | 8.70 (5.79–10.78) | 2.22 (1.55–4.73) | 1.38 (0.68–1.94) | 1.72 (0.94–2.93) | 1.61 (0.88–2.61) |
| 32 | 97.70 (95.49–99.06) | 21.83 (21.45–21.89) | 5.56 (5.14–7.21) | 2.50 (2.28–2.89) | 3.41 (3.35–3.89) | 3.52 (3.20–3.82) |

- **Against today at 25 ms.** With 25 ms added between objects as well, the federated first child step came at least 13 times sooner in every round, at every width.
- **The network is most of it, not all.** With no network delay at all, the federated first child step still came 2.3 to 3.7 times sooner (median by width).
- **The round-trip cuts already listed would not reach 3 s.** Today's host makes 609 to 612 round trips for one child. The slope between 0 and 25 ms implies about 256 of them happen one after another before the child's first step. Reaching 3 s at 25 ms allows about 98, so 62% would have to go. The largest cut the maintainers still list is about 80 of the 276 in a child's alarm, or 29%.
- **The tree object finishes sooner than the federated host here**, by a median of 1.1 to 1.4 times, and writes far less. This machine can't show the federated host's parallelism ([limits](#method-and-limits)).

### When something breaks

Twelve children, each in a 4-second step. Three runs per cell, all with the same outcome.

| Fault | Today | Tree object | Federated |
| --- | ---: | ---: | ---: |
| One object is reset: steps that run again | 1 | 12 | 1 |
| Postgres refuses connections for 6 s: steps that run again | 12 | 0 | 0 |

Every run still reached the right answer. A step that runs again is work paid for twice, such as another model call or another sandbox command. The two hosts without a database have nothing to cut, so their second row is the control.

### What it costs

| Stored after a fan-out (executions) | Tree object | Federated |
| --- | ---: | ---: |
| 1 child (2): bytes | 0.57 MB | 1.09 MB |
| 8 children (9): bytes | 0.87 MB | 4.95 MB |
| 32 children (33): bytes | 2.08 MB | 18.28 MB |
| 32 children: rows written, whole tree | 10,703 | 21,164 |
| 32 children: rows written, busiest object | 10,703 | 6,892 |

- Each federated object creates the engine's whole schema, so it stores about 0.55 MB however little it does. That is the approach's main price.
- The minified bundle is 475 KB gzipped, against 507 KB with the Postgres driver. All three still need `nodejs_compat`.
- Reading a finished 32-child tree from its objects took 43 ms locally, in one run.

### Correctness

- **Same trees, every host.** 27 cases (fan-out, three levels, typed failure, handoff rounds, inherited authority, a race's loser, cancellation, and resets of a child's and the root's object) and 24 cases over 8 generated trees. The expected answers and steps are plain arithmetic in `src/flows.ts`, computed without an engine.
- **Lossy calls.** With 20% of calls lost, 20% unacknowledged and 30% repeated, federated trees ran every step exactly once.
- **Soak.** 100 generated trees, with 15% of calls lost, 15% unacknowledged and 30% repeated, and one object reset in each of the 75 that can succeed. None hung or answered wrongly. The 25 with a failing leaf all failed as they should, and the 75 resets repeated 75 steps.
- **Process stopped mid-tree.** A new process over the same storage finished the tree.
- **Negative controls.** Today's per-object store given a tree never settles, although its children finish. A federated parent that ignores answers never settles, and does once it stops ignoring them. The oracle rejects a wrong value, a missing step, a foreign step and a repeated step.
- **A defect found in review.** The first version marked every answer applied in one statement. Durable Object SQLite refuses a statement with more than 100 bound parameters, so a fan-out of 120 hung. The test added for it fails on the old code.

## Decision and threshold

Both hosts without a database do the job, and both are far sooner than today's. They differ in what a reset costs. One object reset repeats every running step of a tree held in one object, and only its own step in a federated tree. When a step is a paid model call or a sandbox command, that decides it. A tree held in one object also shares one thread and one storage limit.

The federated host is therefore the one to pilot, with the tree object as its control.

Run the same fan-outs on a real deployment, at least 200 trees at widths 1 and 8, beside today's host in the same account and region.

**Switch** trees to federated objects if all of these hold:

1. Commit to the child's first step is at most 3 s at p95, the maintainers' own target.
2. That is at least 4 times sooner than today's host at p95.
3. No tree hangs or answers wrongly, and no step repeats without a reset.
4. The run catalogue, retention and signals from outside a tree have a working replacement.

**Stay** on Postgres if the first condition fails, if any answer is lost, or if today's host comes within 2 times of it.

**Use the tree object instead** if, over the same trees, resets repeat less than 1% of its step work and it still finishes at least 1.25 times sooner.

## What the federated host does not do

- **No view across trees.** Postgres lists every run and feeds the MVP's run pages. Here a reader can only walk one tree from its root. A catalogue would need its own projection.
- **No step cache or durable queue shared between executions**, and no `retryFrom` that carries children over.
- **No refusal of cycles between objects.** `.child()` can't form one, because a child's id derives from its parent's. An action that starts an execution by an explicit id could.
- **No retention.** A settled object keeps its store.
- **No signal from outside** (an approval, a completion) routed to the object that waits for it.
- **Undecodable payloads look cancelled.** A child whose deployed flow can no longer decode its payload is reported to its parent as cancelled, not failed.
- Detached children were not tested.

The protocol in `src/federation.ts` needs a transactional store with SQL, one alarm and a way to call an object by name. It is written against Durable Object storage. I did not run it on another host.

## Method and limits

- **Runtime.** Real workerd (2026-12-10) through Miniflare 5.20261210.1, with real Durable Object classes, SQLite storage and alarms, on one 4-core Linux machine shared with other jobs.
- **Postgres.** Version 17.10 on the same machine, behind a TCP proxy that adds a fixed round trip and counts round trips. Hyperdrive itself did not run. The proxy leaves connection startup undelayed, on the assumption that Hyperdrive answers it near the Worker, which favours today's host. 25 ms is the round trip the repository's own `CommandLatency` benchmark uses, taken from production.
- **Order.** Every round runs all arms on identical input, and the starting arm rotates. Tables show medians with the range. Rounds 0 to 2 at 1 and 8 children ran while the machine was busy (load 8 to 15 on 4 cores), and the rest while it was quiet, which is most of the range.
- **A discarded run.** The first two rounds at 32 children cut today's host off at 100 s, and its unfinished tree slowed the arm after it. All five were run with a 240 s limit instead. The summary script refuses a cut-off run rather than dropping it.
- **One thread.** Local workerd runs every object on one thread. On Cloudflare a tree's objects can run in parallel, so wide federated trees are penalised here, and calls between objects are cheaper than real ones. One federated arm adds a 25 ms round trip to every call to bound that. Today's objects call each other too, and got no such delay.
- **Not measured.** Edge latency, billing, eviction policy, placement, memory limits, the 15-minute alarm limit, and storage beyond these sizes. No Cloudflare account or API was contacted.
- **Source.** The published `src` of `platform-cloudflare`, `engine-store`, `run-store`, `database` and `flow` is identical to the base's. `journal` differs in two files and `canonical` in one, so "today" means the published packages. I compared sources, not the built output.

## Run it

Needs Node 26.15.1 or later.

```sh
npm install
npm run check
npm test            # today's host is skipped without a Postgres
npm run demo        # a tree, its process stopped half way, and the tree finishing

export PORT_4416_PG_URL=postgresql://user@127.0.0.1:5432/database
npm test
node bench/latency.ts --width 1,8 --round 0 --out latency.jsonl
node bench/faults.ts --case reset --host federated --out faults.jsonl
node bench/soak.ts --from 1 --to 25 --out soak.jsonl
node bench/footprint.ts --out footprint.json
node bench/summarize.ts --latency latency.jsonl --faults faults.jsonl --soak soak.jsonl --footprint footprint.json --out results.json
```

`results/results.json` holds the summary. `results/latency.jsonl`, `results/faults.jsonl` and `results/soak.jsonl` hold every run behind it.
