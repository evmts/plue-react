# @smthrs/flow

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

The supported `effect` peer range is `^4.1.1`. The repository tests against
`4.1.1`. Install one compatible release shared by all Smithers packages.

**Documentation:** https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/flow/docs

`@smthrs/flow` is the authoring model for durable workflows in TypeScript. You
declare each step as an **action**: a stable name and the schemas on either side
of it, with no code. You compose those declarations into a **flow** whose body is
a pure function that builds a plan. The code that does the work attaches
separately, as an Effect layer.

A typed `prompt` can declare a single model-backed step with the same
`Flow.make(tag, options)` signature. It lowers to an ordinary action; the host
implements `flow.action` and renders `flow.prompt` at execution. See
[Prompt-backed flows](./docs/guides/use-a-prompt.md).

The package carries no engine. It declares the `FlowRuntime` port that an engine
implements, so the whole authoring surface bundles for a browser and a test can
swap the runtime for a fixture without touching a declaration.
[`@smthrs/engine`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/engine/docs) implements that port;
[`@smthrs/engine-store`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/engine-store/docs) makes it durable.

## Why

A job that calls a model, spawns a build, uploads an artifact, or waits on a
person cannot afford to start over when the process dies. Recovering by hand
means writing your own checkpoint table, your own idempotency keys, and your own
"did this already run" branch around every call.

A flow builds its plan before anything runs. Reproducible keys require callbacks
whose source and complete semantic captures are stable. `Node.capture` declares
those captures; the canonical `Interpreter.layerWithImplementations` composition
refuses callbacks with process-local identity before dispatch. An engine records
each step as it settles, so a re-run
under the same execution id reads the recorded result rather than repeating the
work. The same property is what lets the engine retry a step, cache it, park a
run on a timer or a human answer for a week, and put one step on another machine,
none of which the flow's author arranges.

## Install

```bash
npm install @smthrs/flow@next effect@^4.1.1
```

Use Node.js 22.19.0 or later and a single `effect` runtime in the `^4.1.1` range.

To run the example, also install the engine, plan API and Node crypto service.

```bash
npm install @smthrs/engine@next @smthrs/plan@next @effect/platform-node@^4.1.1
```

## Declare a flow and run it

Save this program as `digest.mts` and run `node digest.mts`. It executes the
same flow twice with one execution ID and one in-memory engine.

```ts
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

/** A step declaration is data: a stable tag and the schemas either side of it. */
const Summarize = Action.make("digest/Summarize", {
  implementationVersion: "summarize/v1",
  payload: { url: Schema.String },
  success: Schema.String
})

/** A flow body records nodes. `Summarize.call` plans a step and runs nothing. */
const Digest = Flow.make("digest/Digest", {
  payload: { url: Schema.String },
  success: Schema.String,
  body: Node.capture(
    { action: Summarize.name, implementationVersion: "digest/v1" },
    (payload) => Summarize.call(payload)
  )
})

let calls = 0

/** The code arrives separately, filed against the tag by `toLayer`. */
const layer = Interpreter.layerWithImplementations(
  Digest,
  Summarize.toLayer(
    ({ url }) =>
      Effect.sync(() => {
        calls++
        return `A summary of ${url}.`
      }),
    { implementationVersion: "summarize/v1" }
  )
).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)

const run = Digest.execute(
  { url: "https://example.com/post" },
  { executionId: "digest-example-post" }
)
const main = Effect.gen(function*() {
  const first = yield* run
  const replayed = yield* run
  return { first, replayed, calls }
}).pipe(Effect.orDie, Effect.provide(layer))

console.log(await Effect.runPromise(main))
```

Both results contain `A summary of https://example.com/post.` and `calls` is
`1`. The second execution reads the recorded result. Starting a new process
creates a fresh in-memory engine. Use persistent storage from
`@smthrs/engine-store` to replay across restarts.

Forgetting an implementation is a compile error rather than a run that dies
partway through. `Summarize.call(payload)` puts a requirement in the node's type,
`Flow.make` reads the union of those off the node its body returns, and
`Summarize.toLayer(...)` is what discharges it.

## Callback identity and persisted compatibility

Use `Node.capture` for flow bodies, `Node.map` callbacks, `Node.branch` predicates,
and `Node.bindPlanned` builders. Validate external configuration with its schema
first, then close over the exact record passed to `Node.capture`; it is deeply
frozen. Include every semantic value, including payload fields used by a nested
callback and an explicit version for imported implementation behavior. JavaScript
cannot inspect closures, so the library cannot prove that a capture declaration
is complete. Capturing `{}` is valid only when no semantic state outside the
callback source affects its behavior.

`Graph.build(flow, payload, { callbackIdentity: "stable" })` reports unstable
callback sites and `Graph.drafts` refuses them. `Interpreter.layerWithImplementations`
uses that policy by default and rejects the graph before any action dispatch.
The lower-level `Graph.build`, `Interpreter.interpret`, and `Interpreter.layer`
default to `process-local` for compatibility; they make no reproducible callback
identity guarantee unless `callbackIdentity: "stable"` is selected. An explicit
`process-local` option is available on the canonical composition for experimentation.

`sha256-source-captures/v5` includes shared-reference topology in capture
identity. Equal source and captures reproduce identity across processes.
The v5 encoding re-keys captured callbacks from earlier versions. Changed source, captures, or captured implementation version require
a newly planned run; this check does not migrate or reapprove existing plans.
Action implementations use a separate `implementationVersion` contract.
Every interpreter path requires it for sealed actions that declare an idempotency
key, because those actions can reuse recorded content. This includes
`Interpreter.layerWithImplementations`, `Interpreter.layer`, and
`Interpreter.interpret`.
Declare the version on `Action.make`, and attest the same version in `toLayer`.
A missing or different registration version is refused. The interpreter also
checks each graph declaration against the registry before dispatching any action,
including actions in untaken branches. The declared version enters plan material,
sealed result keys, and ordinal invocation scopes. Object-form idempotency keys
remain rename-stable; their caller-owned input cannot override the explicit
implementation version.

The version is a semantic compatibility declaration. Cover the handler and every
service/configuration change that can affect its result. Equal versions authorize
reuse even if JavaScript source changed. Different versions require a new plan
and execution ID; this is not an upgrade API for an already persisted run. Existing
completed executions keep their recorded outcomes. An inline action dispatched
from a handler does not pass through the interpreter's declaration checks.
There, an omitted version preserves legacy key material: equal identity inputs
can return the old handler's recorded result after its code changes. No path
infers handler identity from source.

Version admission is independent of `callbackIdentity`; choosing
`process-local` callbacks cannot bypass it on any interpreter path. Keyless sealed actions use run-local
invocation keys, while compensable and irreversible actions do not use content-key
caching, so those declarations may omit a version. The canonical interpreter also
refuses detached action nodes whose declarations are unavailable for checking.
No policy can verify that an author's semantic version declaration is complete.

## What is in the package

Import `JournalDecode`, `RunMetrics` and `SpanFailure` from the package root.
The other namespaces below also have matching `@smthrs/flow/*` subpaths.

| Namespace         | Role                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------- |
| `Flow`            | Declares a durable program and its execute, poll, interrupt, resume, and rollback API.  |
| `Action`          | Declares one recorded step: schemas, tier, idempotency identity, retry policy, caching. |
| `Graph`           | Builds the plan a body describes, before any of it runs.                                |
| `Interpreter`     | Drives that plan, and registers a flow with the runtime.                                |
| `FlowRuntime`     | The execution port this package declares and an engine implements.                      |
| `Deadline`        | Bounds a run from its first start, including time spent parked.                         |
| `DurableDeferred` | A persisted promise a flow awaits across process restarts, completed by token.          |
| `DurableClock`    | A timer that eventually completes a `DurableDeferred`.                                  |
| `DurableQueue`    | Sends work to a persisted worker and awaits its result.                                 |
| `ExternalJob`     | Tracks work on external workers through recorded actions and timers.                    |
| `Sleep`           | The system timer, declared as an ordinary action.                                       |
| `WaitFor`         | The system wait point, declared as an ordinary action.                                  |
| `Poll`            | The durable poller: attempts as rounds, waits as durable timers.                        |
| `Stall`           | The stall breaker: ends rounds whose tree, failing checks, or output held still.        |
| `HumanTask`       | Asking a person something, with validation, re-asking, and a deadline.                  |
| `Fault`           | Classifies failures and maps them to responses.                                         |
| `RetryPolicy`     | Data describing when a runtime should retry a failed action.                            |
| `SharedCache`     | Shares cached results across executions and refreshes stale values.                     |
| `RunMetrics`      | Records run duration, steps, retries, waits and model calls.                            |
| `SpanFailure`     | Reports the failure tag and token code without the message or stack.                    |
| `JournalDecode`   | Diagnoses persisted data that a different build cannot decode.                          |
| `StepIdentity`    | The one canonical derivation of ordinal step identity.                                  |

## Documentation

Full documentation is at [the package docs](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/flow/docs).

- [Quickstart](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/quickstart.md): the program above end to
  end, including what happens on the second run.
- [Flows and actions](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/concepts/flows-and-actions.md): the
  two nouns, and why an implementation attaches as a layer.
- [Bodies are plans](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/concepts/bodies-and-plans.md): what a
  body may not do, and why that restriction is what makes replay work.
- [Guides](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/guides/build-a-body.md): composing a body,
  retries, durable waits, human decisions, child flows, and rollback.
- [API reference](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/api.md): every public export.
- [Testing](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/flow/docs/testing.md): topology, interpretation, and
  execution, and which level a given assertion belongs at.

## License

MIT. See `LICENSE`.

`Action.InfraInterrupt` is an explicit adapter marker for `interruptRetryPolicy`; ordinary fiber interruption is never converted to it.

Payload identity assigns a separate input slot to each planned reference
occurrence in canonical traversal order, without hashing structural node addresses.
Fatal graph diagnostics refuse public node drafts. Placement diagnostics do not
invoke accessors on non-plain values. Durable race replay uses the same recorded
interruption classification as deferred awaiting. Queue completion retry logs
exclude persistence defects and handler exits; worker recovery logs only whether
interruption occurred.
Worker spans withhold successful result values and failure text, while durable
storage and callers retain the original handler exit.
