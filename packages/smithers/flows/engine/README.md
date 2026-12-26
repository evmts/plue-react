# @smthrs/engine

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

This package declares `effect` as an exact `4.1.1` peer dependency. Install one
`effect` release at that version so all Smithers packages share one Effect
runtime.

**Documentation:** https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/engine/docs

The runtime that executes `@smthrs/flow` flows, plus the transport
projections that expose them. It implements `FlowRuntime`, the port
`@smthrs/flow` declares, over a low-level encoded contract, and ships a
volatile in-memory implementation of it; `@smthrs/engine-store` supplies
durable persistence over the same seam.

In-memory admission publishes a parent ownership edge only with its execution.
Rejected or interrupted payload construction leaves no edge behind. Concurrent
action dispatches share a settlement; if its owner is interrupted, surviving
dispatches can claim the key again without inheriting that interruption.

```bash
npm install @smthrs/engine@next effect
```

Built on [Effect](https://effect.website): flows, actions, and the engine are
Effect values you compose as layers. `effect` is a peer dependency in the
version `4.1.1`, listed under `peerDependencies` in `package.json`.

## Mental model

A `Flow` is the durable program and `Action` values are its recorded
operations, both defined in `@smthrs/flow`. This package is what runs them.

```text
@smthrs/flow                    @smthrs/engine
  Flow, Action,   ── port ──▶   FlowEngine
  DurableDeferred,  FlowRuntime   records, suspends, resumes
  DurableClock,                        │
  DurableQueue,                        ▼
  RetryPolicy                    Encoded seam
                                 (in-memory here,
                                  durable in engine-store)
```

Everything that decides behavior lives above the seam, in `makeUnsafe`: step
identity, the retry decision, trampoline rounds, and the suspended-resume loop.
Everything below it decides only where state lives. That is what makes
`layerMemory` a real engine rather than a mock, and what lets
`@smthrs/engine-store` swap in durability without changing a single decision.

## The shortest program

```ts
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

const Compile = Action.make("build/Compile", {
  payload: { target: Schema.String },
  success: Schema.String
})

const Build = Flow.make("build/Build", {
  payload: { target: Schema.String },
  success: Schema.String,
  body: (payload) => Compile.call(payload)
})

const BuildLayer = Layer.mergeAll(
  Compile.toLayer(({ target }) => Effect.succeed(`${target}.js`)),
  Interpreter.layer(Build)
).pipe(
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)

const built: Effect.Effect<string> = Build.execute(
  { target: "app" },
  { executionId: "build-app-1" }
).pipe(Effect.orDie, Effect.provide(BuildLayer))
```

Submitting the same `executionId` again returns the recorded result and never
calls `Compile` a second time.

## Public API

The root exports `FlowEngine`, `Hosts`, `PlacedAction`, `FlowProxy`,
`FlowProxyServer`, and `StepTrace`. All except `StepTrace` also resolve from
matching `@smthrs/engine/*` subpaths. `Hosts` supplies the host registry,
`PlacedAction` executes an action on its declared host, and `StepTrace`
supplies observations for live run views. The flow-authoring namespaces live in
[`@smthrs/flow`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/flow/docs).

| Namespace         | What it is                                                                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlowEngine`      | The `Encoded` seam a store implements, the `makeUnsafe` adapter, in-memory `layerMemory`, per-run state `makeInstance`, journal `Lineage`, trampoline `Round`, the compensable `SnapshotBoundary`, and the coded refusals. |
| `FlowProxy`       | Derives an Effect `RpcGroup` or `HttpApiGroup` from a list of flows: execute, discard, resume, and interrupt per flow.                                                                                                     |
| `Hosts`           | The injected table that binds a flow's placement to this engine or another engine's served group.                                                                                                                          |
| `PlacedAction`    | Implements an action whose body runs on the host its placement names, under the action's invocation key.                                                                                                                   |
| `FlowProxyServer` | Binds those derived definitions to a running engine.                                                                                                                                                                       |

Full signatures: <https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/api.md>.

## Documentation

| Page                                                                                                                                       | What it covers                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| [Quickstart](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/quickstart.md)                           | Run a flow, then prove the second submission replays.            |
| [The port and the seam](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/concepts/port-and-seam.md)    | Why the engine is two layers, and what crosses the seam encoded. |
| [Execution identity](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/concepts/execution-identity.md)  | Caller-supplied execution ids, joins, and refused reuses.        |
| [Step identity](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/concepts/step-identity.md)            | Cache keys, invocation keys, and the keyless-dispatch guard.     |
| [Retries and attempts](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/concepts/retries.md)           | The single retry decision point and the durable attempt counter. |
| [Suspension and cancellation](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/concepts/suspension.md) | Parking, the caller's budget, and interrupt semantics.           |
| [Trampoline rounds](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/concepts/trampoline-rounds.md)    | Handoffs, derived round ids, and `maxRounds`.                    |
| [Troubleshooting](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/engine/docs/troubleshooting.md)                 | Every refusal and warning, with the fix.                         |

## Examples

Examples are run and checked by `test/examples.test.ts`,
`test/examples/*.test.ts` and `test/quickstart.test.vibe`, including a browser-bundle check for `09-browser-use.ts`.

| File                                                             | What it shows                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`examples/01-define-and-run.ts`](examples/01-define-and-run.ts) | Define a typed flow and run it on the in-memory engine.                                               |
| [`examples/09-browser-use.ts`](examples/09-browser-use.ts)       | Run a flow and derive a step key; bundle the example for the browser with no `node:` imports.         |
| [`examples/quickstart.ts`](examples/quickstart.ts)               | A repeated execution id joins the recorded run; the same id with another payload is refused.          |
| [`examples/serveRpc.ts`](examples/serveRpc.ts)                   | Serve a flow over RPC with `FlowProxy` and `FlowProxyServer`, then call it from an in-process client. |
| [`examples/vibe/quickstart.vibe`](examples/vibe/quickstart.vibe) | Run the quickstart in VibeLang, including replay and payload-conflict checks.                         |

## In-memory lifetime

`FlowEngine.layerMemory` keeps all live and parked runs and the most recent
`FlowEngine.settledLineageRetention` (1,024) settled top-level runs. When
it forgets a run, it also drops its exclusively owned settled children,
action history, published cache entries, deferred results, and clocks.
Other runs keep results they already recorded. A forgotten id is unknown
to `poll`, and `execute` can start a new run with it. Closing the layer
releases parked resources and discards the remaining state.

The memory engine rebuilds a submitted payload through the flow's own
payload schema constructor at admission and again on every re-drive, so caller
or handler mutation cannot rewrite replay state: structs, arrays, and records
the schema declares are copied, and values it declares opaque are shared by
reference. Same-key in-flight actions share one settlement.

`executionId` is caller-supplied identity. A repeated id joins the run that
already owns it and answers with that run's recorded result, so a retried
submission is idempotent; a reuse that names a different flow declaration, or
that arrives with a different payload, is refused with
`ExecutionIdentityConflict`. The derived transports pass the field through from
the request body by default. Set the `executionId` option on either
`FlowProxyServer` layer to apply one `ExecutionIdScope` to execute, discard, and
resume requests before they reach the engine.

A terminal action failure carries `FlowEngine.FailureSite` cause annotations with its action name, actual durable attempt count and interpreted node address. The registered flow's schema boundary preserves those annotations; durable hosts can persist a diagnostic without inspecting action payloads or repeating the action.

Action error codecs and outcome decoding preserve cause annotations, including the original failure site of a child flow invoked inside an action. Durable hosts retain those coordinates in failed-attempt evidence for replay.

## Live step observations

`StepTrace.Sink` (root export) is an optional Effect reference. A host provides
`{ emit(event) }` around execution to project live step attempts in memory or
into an event stream. Both drivers use the same dispatch hook. Events carry
only the execution id, flow tag, action name, engine invocation key, attempt, timestamp
and lifecycle (`running`, `passed`, `failed`, `cancelled`, `waiting`). They never
carry payloads, results or failure messages. Replays may emit the same key and
attempt; projections upsert that identity. This is observational telemetry,
not a durable journal, and a host must not re-enter storage from its callback.

A sink defect or self-interruption logs only `engine.step_trace.observer_failed`;
it never changes the step's result. Caller cancellation still interrupts execution.
