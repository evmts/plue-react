# PORT-4401: a placed run that is posted, not phoned

**Decision: EXPERIMENT.** `@smthrs/engine` lets a durable flow run a child on another machine
(`Flow.Placement`, `Hosts`, `FlowProxy`). The parent stops being durable while it does: it waits on one open HTTP
request, and what happens to that request happens to the run. This experiment replaces the wait, not the API. The
parent stores its request, parks as it would for any durable wait, and one link per holder carries every request
and every answer.

Base: `e256d95933f794bc3b597c35ff82621d4b9afa05`. The published `1.0.0-rc.29` builds the experiment runs on have the
same `src` as that commit for `engine`, `flow` and `engine-store`.

## The job

A flow author delegates a step to a machine that has what the caller lacks (a secret, a GPU, a sandbox) and expects
the parent to survive the wait as it survives `Sleep` or an approval. The package promises waits of days "without
holding a thread open". For a placed child, unmodified and in real time:

| Path to the holder | Parent fails after | Requests |
| --- | --- | --- |
| Proxy answers an error page (its idle timeout, a deploy) | the first page | 1 |
| Holder unreachable | 364 s | 13, by its schedule |
| Connection cut after 60 s idle | 1,146 s (19 min) | 13 |
| Nothing in between, Node's `fetch` | 4,278 s (71 min) | 13 |

The child finishes later and nobody is told: asking the parent again returns the recorded failure. The source is
`FlowEngine/Placed.ts`: `callRemote` holds one RPC per child, asks again only for a transport error, at most 12
times, and calls anything else a defect.

## Whose behaviour this is

`engine` owns the binding, the RPC contract, the server and the retry. `flow` (PORT-4403) owns `DurableDeferred` and
parking, `engine-store` (PORT-4402) owns run rows, leases and wakes, `journal` (PORT-4406) owns the record. The
courier plugs into the public `Hosts` `connect` seam and uses the others as they are. Flow declarations do not change.

## Three designs

- **proxy**: today, `FlowProxy` and `FlowProxyServer`.
- **patient** (`src/Patient.ts`): the best small fix. The same held request, asked again for as long as it takes.
- **courier** (`src/Caller.ts`, `src/Holder.ts`, `src/Protocol.ts`): two RPCs, `Send` and `Receive`, over the
  caller's and the holder's own databases. The holder runs each call through the package's own `FlowProxyServer`
  handlers, so decoding, ceilings, id scope and defect redaction stay the package's.

```ts
// Before                                          // After
Hosts.layer({ holder: { _tag: "Proxy", connect } })  Caller.layer({ holder: connect })
// and beside FlowProxyServer.layerRpcHandlers(flows) on the holder: Holder.layer(flows)
```

| What happens during the wait | proxy | patient | courier |
| --- | --- | --- | --- |
| A proxy times out a silent request | parent fails | completes | completes |
| Holder restarts behind a 503 page | parent fails | completes | completes |
| Holder refuses the caller for a second (401) | parent fails | completes | completes; `links` says why |
| Connection dies unseen | still waiting at 5 s | still waiting at 5 s | link asks again |
| Holder gone after it answered, parent replays | parent fails | waits for the holder | completes, 0 requests |
| Parent cancelled during an outage | child stays | cancelled if it ends within 5 s | cancelled when reachable |
| Two waits resume first under `resumeConcurrency: 2` | third run stands still | third run stands still | third completes |
| Caller killed, child finishes, caller restarts | 29.6 s (29.5-30.0) | 30.0 s (29.0-30.4) | **1.6 s** (1.2-2.0) |

100 waiting parents, 15 s window, and one placed child end to end (medians, range, 12 interleaved rounds):

| | proxy | patient | courier |
| --- | --- | --- | --- |
| Open requests | 100 | 100 | **1** |
| Rows the caller writes per minute | 23,664 | 23,295 | **0** |
| Caller CPU per minute | 8.2 s | 7.9 s | **4.6 s** |
| Quick child, start to parent done | 116 ms (99-125) | 114 ms (100-161) | 111 ms (103-130) |
| Release to parent done | 80 ms (71-129) | **75 ms** (67-85) | 112 ms (102-131) |
| All 100 released to all done | **9.0 s** | 14.2 s | 13.8 s |

`resumeConcurrency: 2` is what `platform-browser` sets; it was run here on Node 22.24 (the repository's own gates want
26.15). Load average was 2.6 to 10 on 4 shared cores; the counts do not depend on it. The last row is one run each and
varied from 9 to 24 s across runs, so it ranks nothing.

**Against the courier:** a parked parent answers about 35 ms later, because waking it is a replay; on a busier machine
the same run showed 105 ms. It adds five tables and a protocol. It sweeps once a second, and that is linear in open waits: 3 ms at 1,600, 56 ms at 12,800.

**What was predicted and is not so:** the proxy does cancel a waiting sibling when its parent fails, if the holder is
reachable. The first courier sent parallel children one after another; the pause in `lingerMs` and a test fix that.

## Run it

From this directory, with the repository's `node_modules` resolvable:

```sh
npx vitest run             # 74 tests, about 3 minutes; each file runs alone too
npx tsc -p tsconfig.json
node demo.ts               # one release, three designs, 20 s
node bench/bench.ts latency 12
node bench/bench.ts idle 100 15
node bench/bench.ts crash 5
SEEDS=7,8,9 npx vitest run test/faults.test.ts -t "courier, seed"
```

- `test/differential.test.ts`: a placed child ends as the same child ends unplaced, for every design; also a run
  parked under the proxy is picked up by the courier on the same remote run.
- `test/adverse.test.ts`: the table above. Today's failures are its controls.
- `test/faults.test.ts`: random outages, lost answers and restarts; SIGKILL of both processes; two links broken on
  purpose, which the checks catch.

## When to switch, when to drop it

Switch when, on Postgres and in the browser client: 1,000 random lives lose and duplicate nothing; 1,000 waits hold
one request per holder and write no rows; release to done stays within 100 ms of patient; and a killed caller's parent
is done within 5 s of its restart. Drop it if a parent can release its lease while its request stays open, and that
gives the same restart and lane results; or if real holders never leave and never wait on anything.

**Worth doing first, whatever is decided:** patient's rule in `Placed.ts`. It is a few lines and ends the most common
failure, a proxy's error page.

## Not measured, not done

- Postgres, a real browser, Cloudflare, a real load balancer, WebSocket transport. The proxy here is a small local one.
- Settled rows are never pruned. `Holder` binds nothing to an authenticated caller: the link id must be tied to the
  principal before anyone else can reach the route.
- `cancelOrphans` reads `flows_runs`, which `engine-store` owns. A real version needs a public read for "has this run
  ended". Two caller processes on one database would each run a link; that is safe by design and untested.
- An action the holder was killed in the middle of can run twice, as on any engine here.

Library catalog (`docs/libraries.md`): `@smthrs/engine` and `@smthrs/flow`'s durable waits are used. `@smthrs/sync`
follows a run but does not submit or settle one, and the TanStack DB outbox is tied to its collections.
