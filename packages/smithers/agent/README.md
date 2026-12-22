# @smthrs/agent

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

This package declares `effect` as an exact `4.1.1` peer dependency. Install one
`effect` release at that version so all Smithers packages share one Effect
runtime.

**Documentation:** https://github.com/smithersai/smithers/tree/main/packages/smithers/agent/docs

The Smithers agent, and the two ways to run it.

`Agent` **is** the agent: one service whose single method runs one whole cell
loop on the durable engine. A **cell** is the JavaScript program the model emits
each frame; it runs in the sandbox, and its only authority is
`ctx.call(flowName, input)`, so every capability a cell reaches is an ordinary
flow settling through a durable boundary. The contract is
[`@smthrs/harness/Cell`](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/harness/docs/concepts.md#the-cell-loop).

`AgentSession` runs that agent as a durable control-plane run — the production
`ControlExecutor`, where the launch is a flow execution, the events go to the
journal, and an operator steers and approves it. `AgentAction` runs that same
agent as one typed step inside a larger flow, bounded by a declared output
schema and replayed like any other action.

Neither adapter reimplements the loop. A future agent that drives a foreign CLI
is another implementation of `Agent.Service`, not a second loop beside this one.

## Code Mode engine

`Agent.layerDefaults` and `Agent.layerSandbox` use zembed persistent WASM sessions.
For QuickJS use `Agent.layerDefaultsQuickJS` or `Agent.layerSandboxQuickJS`.
When constructing `AgentSession.make`, pass `codeModeEngine: "quickjs"` to select QuickJS.
Keep the engine fixed for the lifetime of a run, including recovery of existing QuickJS runs.
The session host selects the engine on each launch. The journal does not select it automatically.

## Read a workspace with VibeLang

Use `workspace-v1` when a model should select a file and return one field from it.
For example, ask for the contents of the root README. The entire model reply should look like this.

```workspace-v1
read "README.md" as file
finish file.content
```

The host opts in when it calls the agent. Reuse a configured service and its
usual seat, registry, capability envelope and bounded sandbox.

```ts
const events = agent.run({
  ...options,
  prompt: "Return the contents of the root README.",
  codeModeLanguage: "workspace-v1"
})
```

The same option works on `AgentSession.make` and `AgentAction`. Engine selection
is independent. Omit `codeModeLanguage` for the usual JavaScript and TypeScript
contract. Start a new run when changing the language.

### Host setup

Register a trusted, model-invocable `sandbox/read` flow that declares no writes,
accepts `{ path: string }` and returns `{ path: string, content: string, bytes: number, truncated: boolean }`.
Restrict reads to the intended workspace and apply the host's normal access and
size limits. In particular, check symlinks and resolved paths in the file service.
The syntax check alone cannot confine file access.

Smithers teaches the read form only when that flow is in the frame's visible
catalog. A call still passes through the usual capability and authorization
checks. A refused read cannot turn into a successful file result. The model
cannot use other flow names, provider tools, imports, writes or arbitrary code
in this mode. The host remains responsible for any separate system instructions
and the actual behavior of the registered flow.

### Language reference

- Emit one fenced `workspace-v1` block, with no surrounding prose. The body
  may contain at most 8,192 UTF-8 bytes.
- Write one `read "path" as name` followed by `finish name.field`.
  Use a JSON string for a relative path. Separate nonempty components with
  forward slashes. Absolute paths, dot components, backslashes, colons and
  ASCII control characters are rejected.
- Start the name with an ASCII letter or underscore. Further characters may
  also be digits. Select `content`, `path`, `bytes` or `truncated` on the same name.
  A content result may be partial. Ask for `truncated` to check the read limit.
- A single `finish "message"` returns a JSON string without reading a file.
  This form remains available when the catalog lacks a reader. A literal
  answer alone provides no evidence that the model read a file.

A syntax error consumes no flow calls. The agent receives a correction during
the normal in-frame retry loop. A model cannot append a JavaScript cell to
recover. The first version ends the turn with a result. It does not support
loops, multiple reads, edits or publishing workflow files.

### Compilation and replay

The [harness plugin](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/harness/README.md#workspace-v1-plugin)
converts the complete program to a JavaScript cell. Smithers validates the
generated code before evaluation and journals a `workspace-program` record per
attempt. The record includes the authored reply, compiler revision, reader
declaration digest, engine identifier, program or diagnostic, and a digest
covering those fields. Treat the journal as workspace data.

Resume with the same language, engine and reader configuration. A recorded
attempt reuses its pinned program. A mismatch fails with `incompatible_journal`
before another call. A custom sandbox must supply a stable `engineId` and
change it when its runtime changes. Both shipped engines supply identifiers.

## Install

```bash
npm install @smthrs/agent@next effect
```

Node.js 22.19.0 or later. The shortest real use is one model-backed step: an
ordinary action that ships its own implementation and answers in the shape you
declared.

```ts
import { AgentAction } from "@smthrs/agent"
import * as Schema from "effect/Schema"

const Research = AgentAction.make("docs/Research", {
  payload: { topic: Schema.String },
  output: Schema.Struct({ summary: Schema.String }),
  seat: "anthropic:claude-sonnet-4-5",
  system: ["You are a research assistant."],
  prompt: ({ topic }) => `Research ${topic}.`
})
```

[The quickstart](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/docs/quickstart.md) runs that step end to
end against a scripted model, with no API key. The rest of this file is the
composition guide: what each piece is, and what a host has to provide.

## `Agent`

`Agent.layer` provides the production implementation and requires both a quota
classifier and a budget, captures both during layer construction, and uses those
policies as defaults for its runs. Fresh provider attempts require budget admission; a sealed replay restores its answer and usage even if the day's cap has since been reached. An explicit per-run policy, including an
approved envelope budget, takes precedence. It composes the whole cell path, the controller in
`@smthrs/harness/CellTurn`, registry-backed call
resolution in `@smthrs/harness/CellCalls`, the zembed sandbox, the durable
engine port `FlowEngineLike`, and the plugin kernel, then returns the
framework-neutral `Stream<AgentEvent>` the controller emits. There is no
callback, no event emitter, and no host-shaped result type; a caller renders the
stream, journals it, or ignores it.

```ts
import { Agent, Budget, ChildFlows, QuotaPolicy, SeatResolver, StandardFlows } from "@smthrs/agent"
import type * as ChildProcessSpawner from "@smthrs/kernel/ChildProcessSpawner"
import type * as Path from "@smthrs/kernel/Path"
import * as Evaluator from "@smthrs/model/Evaluator"
import { Effect, Stream } from "effect"
import type * as FileSystem from "effect/FileSystem"

// Inside a flow body — `FlowInstance` is per-execution.
const run = Effect.gen(function*() {
  const agent = yield* Agent.Agent
  // The host's resolver owns the credentials. `agent.run` only ever accepts a
  // seat that came out of one.
  const seats = yield* SeatResolver.SeatResolver
  const seat = yield* seats.resolve("anthropic:claude-opus-5")
  // Each standard flow takes exactly the context its handlers require, so the
  // two capabilities are built from two different slices of the host.
  const filesystemServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
  const shellServices = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | Path.Path
  >()
  return agent.run({
    session,
    seat,
    prompt: task,
    registry,
    // Capabilities are flows. All of them.
    flows: [
      StandardFlows.filesystem(filesystemServices),
      StandardFlows.shell(shellServices),
      ChildFlows.source(children)
    ],
    plugins
  }).pipe(Stream.provide(Agent.layerDefaults))
}).pipe(
  Effect.provide(Agent.layer),
  // This direct host should park reset-bearing refusals. It has no approved
  // plan envelope from which to derive a spend ceiling.
  Effect.provide(QuotaPolicy.layerDefault()),
  Effect.provide(Budget.layerUnbounded()),
  // The completion brake never falls back, so every host binds a transport.
  // Resolve judgeSeat through the host's existing subscription seat resolver.
  Effect.provide(Evaluator.layerFromSeat(judgeSeat))
)
```

`Seat.make` is documented as the resolved-seat constructor, and a `SeatResolver`
implementation is what calls it. A caller reaches a seat through the resolver,
never by assembling one from a model and a route it happened to hold.

`Agent.layerDefaults` supplies the two services a run leaves to the host —
the zembed sandbox and an empty steering source — with browser-safe defaults. A
host that accepts mid-run messages provides its own `Steering.layer` instead.

The third service a run leaves to the host is the `Evaluator` from
[`@smthrs/model`](/api/model), and it is not in `layerDefaults` because it is
a host-owned judge decision. Bind `Evaluator.layerFromSeat(judgeSeat)` using
an existing resolved subscription seat. Native hosts select a subscription
through their seat resolver; no provider API key or gateway key is required.
An unavailable seat or invalid judgment fails as `completion_unjudged`.
Offline tests deliberately bind `Evaluator.layerScripted` with an
evidence-based judge. Scripts must dispatch by question id and read the
supplied evidence; see the [whole-host fixture](https://github.com/smithersai/smithers/blob/main/.smithers/flows/test/fixtures/scripted-judge.ts).
The completion-only `ScriptedJudge.layer` fixture rejects named commands missing
from the record and refuses questions it does not understand. Neither it nor
`Evaluator.layerUnavailable()` is a production default.

`Agent.layerDefaultsWithVariant` is the same pair over the QuickJS build the
host names, taken from `QuickJSSandbox.Variant`. A runtime that refuses to
compile WebAssembly from bytes, such as Cloudflare's workerd, uses it and
provides `QuickJSSandbox.layerVariant(variant)` beneath. See
[Run on Cloudflare workerd](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/harness/docs/guides/workerd.md) for how
a worker builds that variant.

`flows` is an ordered list of `FlowBinding.Source`s; plugin `cellFlows` handlers
run after them, in resolution order. The composed catalog is what the model is
shown _and_ what the boundary resolves against, so the declaration digest a cell
was written against is the one checked when the call arrives. Duplicate names
fail composition rather than dispatching one descriptor to another
implementation.

- `StandardFlows` — `filesystem`, `shell`, `memory`, `clock` (a durable wait on
  the engine's `DurableClock`), and `approval` (a narrow injected `Asker` port,
  because a host with nobody to ask should refuse honestly rather than fake an
  answer).
- `ChildFlows` — subagents. An attached child needs nothing here: a dynamic or
  markdown flow called with `ctx.call` already runs inside its own durable
  boundary. Detached lifecycle — `agent/spawn`, `agent/send`, `agent/await` — is
  bound over an injected `Children` port, because nothing browser-safe can
  honestly claim to persist a detached run.
- `EngineChildren` — that port, over a durable engine. `spawn` starts the named
  flow as a run of its own and answers once its row exists. Its start deadline
  includes storage latency and interrupts stalled admission. Explicit `null`
  input reaches payload validation unchanged; only omitted input defaults to
  `{}`. Detached failure diagnostics redact credentials. `await` reads the
  child's result back out of the run store (so another process, another engine,
  and a later incarnation all work). Inside a flow it parks on durable timers
  with a journaled deadline; host collectors outside a flow poll in memory.
  Polling failures are catchable `ChildError` failures. `send` steers the child through
  `Control.steer`, naming the message with the calling step's key, an ordinal
  counted inside the enclosing dispatch, so a re-driven round delivers it once
  and a send after a park never inherits a replayed step's number. The message
  carries a timestamp read inside a sealed step, so a re-drive submits the same
  bytes and the control plane recognises its own earlier admission. `send`
  answers from the receipt: `Accepted` and `AlreadyApplied` report
  `delivered: true`, and every other receipt fails the call, because nothing
  was admitted. It reaches no engine internals: `FlowRuntime`, `RunStore`, and
  `Control` are the whole dependency set.
  `EngineChildren.layer({ flows })` names the flows a child may run; anything
  else is `ChildError { code: "not_found" }`. `await` and `send` reach the
  calling run's own children and no others: the child id is derived from the
  parent's execution id, so a call from inside a run that names an id outside
  that namespace is `not_found`. A call from outside any run is the host
  collecting its own child and is not restricted.
- `CellPlugin.fromBindings` — the one-liner for authoring a harness plugin that
  contributes capabilities.

The provider-tool-call loop is gone. `@smthrs/harness` deleted it along with
every module that existed only to serve it, and nothing replaced it beside the
cell path. A foreign-CLI agent returns as another implementation of
`Agent.Service`, not as a second loop.

## `Seat` and `SeatResolver`

A seat has two halves, and they live in different places on purpose.

The declared half is an ordinary string, and the package ships no schema for
it. It is what a markdown flow's `model:` frontmatter carries and what
`AgentAction`'s `seat` option takes. It carries no credentials, no endpoint, and
no client — a declaration is portable, and a run that reads one out of a
repository must not be handed the keys with it. `provider:modelId`
(`anthropic:claude-sonnet-4-5`) is the convention the resolver in
[`@smthrs/cli`](https://github.com/smithersai/smithers/tree/main/packages/smithers/docs) understands, not a rule the agent
enforces.

`Seat.Seat` is the resolved half, and the only thing `Agent.run` accepts: a live
`Model`, the `RouteResolver` that seals its requests, and the model's context
window in tokens so compaction has a real budget. `Seat.make` constructs one,
and a `SeatResolver` implementation is what calls it.

`SeatResolver` is the seam between them, and the credentialed half of the
composition. `@smthrs/cli`'s `NodeControl` installs the resolver that reads keys
from the environment; a test installs one that answers with a scripted model and
never touches the network. `SeatResolver.contextWindowTokensFor` is the catalog
of known models, with a conservative floor — never zero, because zero is
`CellTurn`'s "compaction disabled". A seat the host cannot serve is a typed
`Seat.SeatUnresolved`, not a run that fails halfway through.

Because the resolver owns the seat vocabulary, a host may define its own. A
resolver that maps `reviewer` onto a particular model is an ordinary
implementation of its one method.

## `AgentSession`

`AgentSession.layer(options)` is the production `ControlExecutor` for
`@smthrs/control`: when the control plane accepts a launch, the session looks
the flow up in the registry, loads its markdown prompt body, resolves its
declared seat through `SeatResolver`, and runs the `Agent` service as the body
of one durable flow execution whose id is the control run id.

A completed prompt stores its `output` and optional structured `value` as the
execution result. Each field uses the trail's `maxTracedBytes` limit; larger
fields become byte-count and digest markers. Streamed deltas do not accumulate
in the result. Trail shutdown finishes the current batch and flushes pending
records on success, failure, or interruption, including opening failures.

The composition declares everything a control-plane host has to supply: explicit
`Sandbox.Limits` (never unlimited), a `Steering.Source` over the journal-backed
notification queue `Control.steer` admits into, and an approval `ask` gated in
`authorize` — before the durable boundary opens — that registers an in-run
approval token, parks the run with an encoded `Permission.PermissionRequired`,
and is re-decided against the grant store when `Control.approve` and
`Control.resume` bring the run back.

Approval callbacks, journal notifications and the durable follower share admission
by run and durable delegation sequence. A consumed or superseded offer records no
second `control.run.claimed` fact and cannot wake a later unanswered park. Engine
wakes and explicit operator resumes keep their existing ownership and consent rules.

Both policies are required options, not defaults the session invents.
`Options.quotaPolicy` is the `QuotaClassifier` layer every model call in the run
is decided under, and `Options.budget` is a function from the approved
`Envelope` to a `Budget` layer, so the ceiling a run is held to is derived from
the plan that was admitted rather than from anything the host held. The session
provides the budget layer inside each body invocation; the latency clock is
durable so a parked run does not get its whole `milliseconds` allowance back
when it wakes. A host that means to enforce nothing says so with
`QuotaPolicy.layerUnclassified()` and `Budget.layerUnbounded()`.

`@smthrs/cli`'s `NodeControl.layerExecutor` is the Node wiring: a `SeatResolver`
over real `Route.anthropic` / `Route.openai` routes with API keys read from the
environment, and `StandardFlows.filesystem/shell/memory` over the
permission-guarded host layers from
[`@smthrs/kernel`](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/kernel/docs).

The module also exports the pieces the session builds itself out of, and they
stay public because a host that runs the agent its own way needs the same ones:
`trace` and `patterns` are the projection half (agent events to durable
`control.agent.*` trail entries, declared capability strings to patterns), and
`waitForRunning`, `waitForParked`, `preserveDriverInterrupt`, `registerDriver`,
and `settleDriverFailure` are the wait and driver-lifecycle half.

## `AgentAction`

`AgentAction.make` declares an ordinary `Action` (same tag, same payload schema,
same `.call()`, same plan node, same durable replay) and ships the
implementation with it, as the `Research` step above does. An author never
writes `toLayer` for a model call, because there is only one implementation.

The declared output schema is rendered into the run's system teaching and
enforced against the run's final answer; a decode miss spends a correction slot
on a re-prompt before it becomes a typed `StructuredOutputFailure`. The host
half is `AgentAction.Host`, the registry, the sandbox budget, and the catalog
every model-backed action in a composition shares, plus `SeatResolver` and
`Agent`. A test swaps the whole model for a scripted one by providing a
different `SeatResolver`.

`Host` also carries the defaults a step inherits: `defaultCorrections` (the
correction budget for a step that declares none), `modelRetryPolicy` (the
engine `RetryPolicy` one model call's attempts run under, which `maxAttempts: 1`
turns off), `maxQuotaParks` (how many quota waits one step may take), `system`,
`maxFrames`, and `capabilityEnvelope`.

### The structured-output correction policy

Three numbers decide how hard a step tries to answer in shape, and each is
declared where the person who cares about it works:

| Where                     | What it says                                                                   |
| ------------------------- | ------------------------------------------------------------------------------ |
| `Options.corrections`     | This step's budget. Zero makes a first miss terminal.                          |
| `Host.defaultCorrections` | The composition's budget for steps that declare none. One when neither is set. |
| `Options.repair`          | One bounded ask after the budget is spent.                                     |

A correction repeats the task verbatim and appends the validation issues: it
assumes the model can still answer the question it was asked. A repair does not.
It is the author's own prompt, written from the failure, asked exactly once, and
decoded by the same schema:

```ts
const Review = AgentAction.make("review/Diff", {
  payload: { diff: Schema.String },
  output: Schema.Struct({ approved: Schema.Boolean, issues: Schema.Array(Schema.String) }),
  seat: "anthropic:claude-sonnet-4-5",
  prompt: ({ diff }) => `Review this diff:\n${diff}`,
  corrections: 2,
  repair: {
    prompt: (failure) => `Return ONLY the JSON review. The last answer failed with: ${failure.issues.join("; ")}`
  }
})
```

Every rejection writes one `flows.agent.structured-output-rejected.v1` record on
the journal's lossy channel, carrying the action, the attempt, the budget, the
schema digest, and a digest of the issues. The record exists because the final
failure only describes the LAST candidate: a run that answered three times
should say so in its own trail, and two runs that spent their budget the same
way should be distinguishable without the answers themselves being journaled.
A composition without a journal, such as the reference memory engine or a test,
writes nothing and behaves the same otherwise.

The record is evidence, not a decision: nothing in the ladder reads it back,
and compaction may drop it without changing what the run does.

What makes the ladder durable is the step underneath it. Each attempt is a
whole cell run under its own session and its own prompt, so its model call is a
distinct sealed step with its own content key and its own attempt row on the
journal's durable channel. A run that settles and is asked again replays the
entire ladder, corrections included, and pays the provider nothing, including
when the second ask arrives on a different engine over the same database.

The rung is readable as well as distinct. A session is key material and is
hashed into the step key, so three distinct keys say a ladder ran and not which
call was the ask. `AgentAction` sets `FlowEngineLike.Correction` around each
rung and the port stamps the ordinal onto that rung's own `RecordedModelStep`,
so a projection reading the run's sealed steps gets `correction: 0` for the ask
and `1`, `2` for its re-prompts. The field is optional: a model call outside a
ladder has no ordinal, and a record written before the field existed still
decodes for a parked run resuming onto a newer package.

### Composing it

Every layer a model-backed step needs, trimmed from
[`packages/smithers/agent/examples/11-agent-step.ts`](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/examples/11-agent-step.ts).
`AgentAction.make` returns the declaration and its `.layer` together, so the
composition names the action once.

```ts
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Agent, AgentAction, Budget, QuotaPolicy, Seat, SeatResolver } from "@smthrs/agent"
import { FlowEngine } from "@smthrs/engine"
import { Action, Interpreter } from "@smthrs/flow"
import * as Evaluator from "@smthrs/model/Evaluator"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

const layer = Layer.mergeAll(
  Research.layer,
  Interpreter.layer(SimpleWorkflow)
).pipe(
  // The registry, the sandbox budget, and the catalog every model-backed
  // action shares, plus the credentialed seam and the agent itself.
  Layer.provideMerge(Layer.mergeAll(
    AgentAction.layerHost({ registry, limits: { calls: 8 }, capabilityEnvelope: [], maxFrames: 4 }),
    SeatResolver.layer({
      resolve: (id) =>
        Effect.succeed(Seat.make({ id, modelId: "test-model", model, route, contextWindowTokens: 200_000 }))
    }),
    Agent.layer
  )),
  // A provider refusal with a reset should park. This standalone composition
  // has no approved plan envelope from which to derive a spend ceiling.
  Layer.provideMerge(Layer.mergeAll(QuotaPolicy.layerDefault(), Budget.layerUnbounded())),
  // The zembed sandbox a cell runs in and the steering source it drains.
  Layer.provideMerge(Agent.layerDefaults),
  // Resolve judgeSeat with the host's subscription resolver.
  Layer.provideMerge(Evaluator.layerFromSeat(judgeSeat)),
  // Ordinary flow composition: action implementations, a durable engine, crypto.
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)
```

### Watching it run

A step answers with one decoded value, which it only knows at the end. Provide
`EventSink` to observe its provider and controller events, including the cell
it produced and the calls it made. Model deltas reach the sink live, while the
provider is still streaming; a replay emits the recorded events without calling
the provider.

```ts
import { EventSink } from "@smthrs/agent"
import * as Effect from "effect/Effect"

const watched = Layer.merge(
  layer,
  EventSink.layer({ emit: (event) => Effect.sync(() => render(event)) })
)
```

An observer's `emit` consumes the public event stream. Keep it short, for
example by updating a view or resolving a deferred.

The module host installs `EventSink.durable` automatically. It checkpoints
projected events at the controller source. Each bounded fact and its checkpoint
outcome commit in one transaction before the owning agent step settles.
Provider execution holds no checkpoint transaction. Recorded invocation,
attempt, correction, quota retry, and generation coordinates keep concurrent
steps and replayed observations separate.

`AgentAction.make` accepts either one `seat` or an ordered list, including a
payload callback returning that list. Markdown flows use the same ordering:

```yaml
model: [openai:gpt-6-sol, anthropic:claude-opus-5-5]
```

Capacity dispatch refreshes and resolves seats only as they are considered; an
unused fallback cannot fail a primary call. Pre-dispatch request records skip
spent and cooling routes. Factory seats have no pre-dispatch route record,
because their route is known only after the keyed refresh. A failed refresh or
resolution tries the next seat and emits the ordinary seat-failover event.

A capacity park has a default ceiling of `QuotaPolicy.maxWaitMillis` (one hour).
`Options.capacity.maxParkMillis` explicitly overrides that ceiling.

The first model is primary. Remaining models are tried after a capacity refusal,
context overflow, or HTTP 5xx failure. Transport retries finish before fallback;
overflow and 5xx failures do not create a quota park. Exhausting those fallbacks
returns the last provider error. The declared order is part of flow identity,
and durable replay does not repeat completed provider calls.

Terminal credit refusals (`out_of_credit` or an unclassified
`quota_exceeded`) skip the refused account for later frames of that invocation;
explicit model scope skips only that model. Timed refusals remain eligible after
their cooldown, including when the remaining backup must park. Durable replay
reconstructs the skips; a new run can try replenished credit. Hosts retain
session-wide credit decisions and
enforce a pinned model by passing `fallbackSeats: []`.

`AgentAction`'s whole-action `timeout` starts with a durable timestamp before
seat resolution. A park or host restart retains that deadline and refuses an
expired action before resolving seats or contacting a provider again.

## Quota-aware waits

A `rate_limited` or `quota_exceeded` answer is not a defect report: the provider
is saying when to come back. `QuotaPolicy` is the classifier that reads it, and
`AgentAction` is what parks on it.

```ts
import { QuotaPolicy } from "@smthrs/agent"

// In the composition, beside the host and the seat resolver.
const quota = QuotaPolicy.layerDefault({ maxWaitMillis: 900_000 })
```

The classifier answers one question, whether this refusal is a wait and until
when, in order of how much the provider actually said: `resetAtEpochMillis`, then
`retryAfterMillis`, then a delay parsed out of the message text, then
`Config.defaultWaitMillis`. A deadline beyond `Config.maxWaitMillis` is not a
wait at all: the classifier answers `None` and the original `ModelError`
propagates, because a run parked for a day is indistinguishable from a run that
hung. `QuotaPolicy.layerUnclassified()` explicitly keeps refusals as failures.

A classified refusal parks for real:

- the decision is a **recorded step**, so a replay waits out the deadline the
  first pass chose instead of computing a new one;
- `annotateWaiting({ reason: "quota", wakeAt })` and `DurableClock.sleep`
  suspend the run, so a supervisor sees a parked run with a wake time and
  `waitingRuns({ reason: "quota" })` finds it;
- the retry runs under `Action.retry`, so the re-issued model call is a new
  attempt of the same step rather than a replay of the one the provider
  refused, and the step's correction budget is untouched;
- `Host.maxQuotaParks` bounds it, because a window still closed after its own
  deadline is not one a run waits out forever.

One more thing changes at the engine port: `FlowEngineLike` records a provider
refusal as the sealed step's result, which is right for every failure except
this one. A quota refusal says nothing about the request, because the same bytes
succeed a minute later, so recording it under a content key would pin
"this prompt is refused" into the shared cache and make the wake pointless. A
classified refusal fails the sealed action instead, which records an attempt
rather than a result.

## Budgets

`Sandbox.Limits` bounds one cell and `Agent.Options.maxFrames` bounds one loop.
Neither accumulates, so `Envelope.budget`, the tokens, dollars and milliseconds
a control plane approved for a plan, bound nothing until `Budget` existed.

```ts
import { Budget } from "@smthrs/agent"

const budget = Budget.layer({
  tokens: { max: 200_000, onExceeded: "fail" },
  latency: { maxMillis: 900_000 }
})

// Or straight from what the control plane approved:
const approved = Budget.layerFromEnvelope(envelope)
```

Enforcement sits at the model boundary in `FlowEngineLike`, which every model
call passes through, so a step that assembles its own loop cannot evade a budget
declared for the run. Five rules make it usable:

- **The accumulator is per run, keyed by the model step's content key, and
  projected from the journal.** Every accounted call writes a
  `flows.agent.usage.v1` record on the journal's DURABLE channel, and a budget
  entering a run folds that run's records back before it decides anything. The
  projection is what makes the budget survive a restart: the engine resumes a
  run from its recorded NODE results and never re-enters a settled step, so an
  in-memory accumulator would start a resumed run at zero and hand it a second
  full allowance. The record is durable rather than lossy for the same reason:
  the lossy channel is droppable telemetry, and a dropped record here would
  hand out that second allowance silently. The content key is the other half: a
  recovered record and its own live call are the same key, so the call counts
  once.
- **One instance serves every run.** A composition provides `Budget` above its
  engine, so the tally is keyed by execution id. `Budget.usageOf(runId)` reads
  one run's spend, from its live accumulator when the run is here and from its
  records when it is not. `Budget.defaultMaxRuns` bounds how many tallies are
  held in memory; `Budget.layer(policy, { maxRuns })` sets it.
  Uncached reads combine journal and spend-ledger charges by step key. Only
  journal-backed accounts can be evicted: a spend ledger alone cannot restore
  latency clocks, suspension spans or skip decisions.
- **Admission reserves a projection.** Before dispatch, `reserve(stepKey)`
  atomically counts actual spend plus estimates for all in-flight calls. The
  largest observed call sets the estimate; larger completed calls raise
  outstanding estimates. Recorded usage replaces the estimate, and scope exit
  releases the reservation, including failure or cancellation.
- **An unmeasured call holds capacity.** Until a positive cost is known, one
  call reserves the full token allowance. A zero allowance refuses even the
  first call unless `warn` permits it. Concurrent distinct calls compete for
  the reserved capacity; duplicates of the same sealed key share a reservation
  until every holder finishes.
- **The accounting fails closed.** A record that could not be written, a ledger
  that could not be read, and a ledger longer than one recovery reads
  (`Budget.defaultRecoveryEntries`, overridable with
  `Budget.layer(policy, { recoveryEntries })`) all raise
  `Budget.AccountingUnavailable` rather than answering. Each of them is a run
  whose spend is UNKNOWN, and a budget that read an unknown as zero would hand
  a resumed run its whole allowance back and report itself healthy. The step
  that made the call fails instead; its sealed model step replays from the
  recorded answer, so a re-dispatch pays the ledger again and not the provider.
  The `flows.agent.budget-warning.v1` record is the one this module still lets
  go: nothing reads it back.
  Suspension and resumption transitions must run outside journal transactions,
  so a rollback cannot leave live latency accounting ahead of durable history.
  A latency warning still checks daily, token and USD ceilings. Approval raises
  have a minimum of one token or millisecond, or one cent, including a zero ceiling.

These are soft admission bounds: an admitted call can cost more than its
forecast, including the first call. Concurrent admission requires one shared
`Budget` instance per run. `check(stepKey)` is an advisory preview; custom
model boundaries must use scoped `reserve` through the provider call and its
`record`.

Recovery rejects an incomplete empty page and enforces its entry bound on the
final page too. Duplicate charges must agree on both tokens and dollars,
including whether a price is known. A spend ledger alone cannot restore latency
or skip state, so accounts without a journal remain pinned in the bounded cache;
a full cache refuses a new run rather than resetting an existing allowance.

A `skip-remaining` refusal durably records the original decision as
`flows.agent.budget-latched.v1` before returning. Recovery restores that latch
independently of usage and transient reservations, including after cache
eviction. Releasing a peer reservation without usage cannot reopen the run.
Already counted steps may still replay. See the
[quota and budget guide](docs/guides/quota-and-budgets.md#limit-admission-using-a-spending-forecast)
for the admission and recovery contract.

`onExceeded` decides what running out means: `fail` reports a typed
`BudgetExceeded { scope, used, max, next }` at the step, `warn` writes a
`flows.agent.budget-warning.v1` journal record and proceeds, and
`skip-remaining` latches, so every later model call in the run fails typed
`skipped` without asking a provider anything. `Budget.layerUnbounded()`
explicitly accounts nothing and refuses nothing; omitting a budget is a type
error.

A latched refusal is its own failure, `Budget.Skipped`, carrying the
`BudgetExceeded` it latched on. The distinction is what an operator needs: one
step broke the budget and every other step was stopped by it. It is
quarantine-compatible, naming a verdict no retry can change, and
`Budget.neverRetrySkipped(policy)` adds its tag to a retry policy so a ladder
that would otherwise re-dispatch a skipped step gives up on the first refusal.

## The engine port

`@smthrs/harness` owns the _port_ — `sealStep`, `call`, `splice`, `record`,
`suspend` — and ships only `EngineLike.layer(implementation)` and
`EngineLike.layerNoop()`. It deliberately does not depend on any engine: the
browser app supplies its own in-tab implementation, and pulling the durable
engine into the port package would put it in every harness consumer's bundle.
`FlowEngineLike` is the other implementation: the same port executed on the
durable engine.

```ts
import { FlowEngineLike } from "@smthrs/agent"
import { Effect } from "effect"

// Inside a flow body — `FlowInstance` is per-execution.
const program = Effect.gen(function*() {
  const engine = yield* FlowEngineLike.make({
    model,
    route: FlowEngineLike.routeResolver(anthropic),
    calls: { authorize: (call) => checkGrants(call), run: (call) => runFlow(call) }
  })
  // ...provide `engine` to the harness.
})
```

## What durability buys

- **`sealStep`** resolves the route, runs `Route.prepare`, and digests the
  credential-free prepared request together with the harness's declared key
  material into a `StepKey`. It dispatches the call through the same
  implementation as `ModelStep.run`, under that key as the sealed activity's
  idempotency key: a replayed turn re-emits the recorded model events instead
  of calling the provider again, and a provider wire change produces a new
  key. Credentials are signed on after the digest and never enter it.
- **`call`** runs one flow call from inside a running cell as its own activity
  at the tier the flow declares. A sealed call is content-addressed on its
  declaration digest, resolved layers, declared capabilities, and arguments, so
  it replays wherever it appears; anything else folds in the whole cell
  identity — session, frame, cell digest, and the call's execution ordinal — so
  two invocations stay distinct, an irreversible effect is run-scoped, and a
  cell re-executed after a park replays exactly the boundaries that already
  settled. Authorization is checked _before_ the activity opens: an activity's
  outcome is journaled, so a permission requirement raised from inside one
  would replay forever and no later grant could unblock it.
- **`splice`** retains the harness port shape but refuses every non-empty
  elaborated batch with a typed `engine_failed` error because the cell loop
  superseded the provider-tool-call path. An empty batch produces no events.
- **Composition identity.** `Options.layers` is the resolved layer stack and
  plugin list the host actually built, and it is folded into every key this
  port derives. A boundary resolved under a different composition is a
  different boundary, so a plugin swap can never be served a recorded result
  from the composition it replaced. The port also declares that layer set as
  the engine's content environment (`Activity.CurrentContentEnvironment`).
- **Authority identity.** The other half of the content environment is
  `Options.capabilities`, and the port never invents it. A sealed boundary is
  cross-run cacheable, so a result computed under a broad capability envelope
  must not be served to a run with an attenuated one, even when the call
  declares identical capabilities — the envelope is what attenuates it.
  Supplying the composition's **complete** authority is what makes a sealed
  boundary shareable across runs; omitting it is the honest
  "unknown", and the engine answers it by pinning every sealed key to the
  current execution. `Agent.run` declares the capability envelope it actually
  built, so hosts on that path get cross-run reuse without asserting anything
  false.
- **`record`** journals one nondeterministic controller read — the
  turn-boundary steering drain — as its own run-scoped boundary. A resumed
  run replays the recorded drain instead of reading an already-drained queue,
  which is what keeps a resume on the original attempt's sealed steps.
- **`suspend`** is a real durable suspension (`Flow.suspend`). The execution
  parks and the engine can resume it, rather than the port failing.
- **`observe`** measures the workspace around a frame through
  `WorkspaceObservation.Observer`, so the loop's mutation accounting is a fact
  about the tree rather than a claim a declaration made. `bash` is why it
  exists: a spawned process writes wherever it likes and tells nobody. The
  measurement is identity, not content — path, size, and modification time
  folded into one digest — because reading every byte costs the whole tree
  twice per frame. A composition that provides no observer answers `None`, and
  the loop falls back to declarations.
- **`capture`** takes the pinned git tree a cell call names. `@smthrs/harness`
  decides _whether_ a call may name one, mints the handle, bounds how many a run
  may hold, and folds the checkpoint into the call's key; `Checkpointed` is the
  other half, the `CallRunner` decorator that asks the store for that tree as a
  directory, points the call at it, and gives the directory back when the call
  ends. A composition that pins nothing is still wrapped, by
  `Checkpointed.unpinned`, because a call carrying an `at` must never quietly
  read the live tree instead.

`MemorySnapshotRecorder` is the third adapter in this direction: it implements
`@smthrs/memory`'s `SnapshotRecorder` port by translating a snapshot identity
into an `EngineLike.record` boundary, so a memory snapshot a run takes is
journaled and replays with it.

Supervisor memory recalls only readable banks; a write-only grant never invokes
recall. Store failures leave fixed warning logs and journal diagnostics with bounded
error codes, without store messages or causes. Failed tool spans likewise
carry only the failure code; the cell still receives the original failure envelope.

## Saving the script a run just wrote

A run that solved something once solved it as a script: a few cells that read the right things, called the right boundaries, and printed an answer. `PromoteFlows` is how that script becomes a flow anyone can call again, and it is two ordinary flows rather than a new affordance.

`flows/show-script` hands the model its own turn back — the source of every cell it executed, in order — together with the rules a saved flow has to follow and the file skeleton to fill in. It reads `@smthrs/harness/CellHistory`, the optional service the cell controller records into, so a host that keeps no history reports an empty script instead of failing. `flows/write-flow` takes the three files that come back — the flow, its end-to-end test, and the fixture that test replays — and writes them through a `FlowStore`. When a `Registry` is in context it is refreshed afterwards, which is what makes the saved flow appear in `ctx.flows` on the next frame rather than the next run.

`FlowStore` is where the files land, and the host decides where that is: `FlowStore.layerFileSystem(root)` writes `<root>/.smithers/flows/<id>/{flow.ts,flow.e2e.ts,fixtures/<id>.json}` through Effect's `FileSystem`, `FlowStore.layerMemory()` keeps them in a map, and `FlowStore.layerNoop()` refuses with a message the model can read. The filesystem host must support the kernel's no-follow confinement (on Node,
`NodeHost.layer` from `@smthrs/platform-node`). A plain
path-based host is refused. Publication and rollback stay pinned to the root;
staging cleanup failure logs a warning and preserves the publication result.

The store is also the last place an id is still text, so `FlowStore.validateId` runs before any path is built from it: `../escape` is refused as a bad id rather than caught as a surprising write. The rules and the skeleton are the host's too — `PromoteFlows.Options` replaces both for a host whose flows are laid out differently.

## Test-first file factories

Start with [the VibeLang factory starter](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-factory/assets/starter.vibe).
Use `AgentFiles.pipeline` to bind shared source and disjoint output paths.
The host provides sandboxed compiler checks, independent acceptance and
model budgets. `GenerationEvidence` binds each result to the actual inputs
and retains the original generation when a repair changes the outputs.

## Estimation

See [docs/estimation.md](docs/estimation.md) for the operator guide covering the `Estimate`, `EstimateMonitor`, and `SideQuestion` namespaces.

## Test ModelStep recovery

Run `pnpm exec smthrs test //packages/smithers/agent:test` from the repository root
with PostgreSQL 18's `initdb` and `pg_ctl` on `PATH`. The suite starts a temporary
loopback server for ModelStep and its child processes, then removes it after the tests.
To run just the recovery suite from this package, set
`SMITHERS_MODEL_STEP_TEMPORARY_POSTGRES=1` and run
`pnpm exec vitest run test/ModelStep.test.ts --coverage.enabled=false`.
Direct Vitest runs without that setting still use the local compose database.

## Public API

The root entry point exports these namespaces, and each is also importable from
`@smthrs/agent/<Module>`:

`Acp`, `Agent`, `AgentAction`, `AgentFiles`, `AgentRunner`, `AgentSession`, `Budget`,
`CellPlugin`, `Checkpointed`, `ChildFlows`, `EngineChildren`, `Estimate`, `EstimateMonitor`, `EventSink`,
`ExternalAgent`, `FlowEngineLike`, `FlowStore`, `GenerationEvidence`,
`InMemoryWorkspaceSandbox`,
`Memory`, `MemoryCalibration`, `MemoryMine`, `MemorySnapshotRecorder`,
`ModelPolicy`, `ModelStep`, `PromoteFlows`, `QuotaPolicy`, `RunawayGuard`, `ScriptedJudge`,
`Seat`, `SeatResolver`, `SeatRouter`, `SideQuestion`, `SmithersPlugin`, `StandardFlows`,
`Transcript`, `WorkspaceObservation`, `WorkspaceSandbox`.

Every export of every one of them, with its signature and its errors, is
documented on [the API reference](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/docs/api.md).
That page is the list; this README is the composition guide.

`@smthrs/agent/package.json` is also exported. `internal/*` and nested `*/index`
subpaths are not public.

## Not to be confused with

[`@smthrs/testing`](https://github.com/smithersai/smithers/tree/main/packages/testing/docs) exports a `FlowEngineLike` of
its own, and it is a different thing. That one adapts the same engine to
`EngineSubject` (`run` / `result` / `interrupt` / `resume` / `journal`), the
conformance contract that library checks engine implementations against. The
two share a backing engine and nothing else.

Host `maxQuotaParks` must be a non-negative safe integer; invalid bounds fail
when the host is constructed. Budget attribution retains the declared purpose
when reading shares do not sum to the recorded token and USD charge. Recovery
fails closed when duplicate step records disagree on tokens or USD, including
missing versus known USD charges.

The package test suite builds `smithers-jj-export` from this checkout with Cargo
before running. FlowStore disk tests use its real descriptor-relative filesystem;
a clean checkout needs the workspace Rust toolchain as well as pnpm dependencies.

The coverage suite uses at most three workers. Each file opens real engines;
parallel replay, migrations and filesystem work can exhaust a case's budget.
Timer cases report their last durable wait and virtual-clock progress if they
are interrupted before completion; deadlines and coverage thresholds stay fixed.

The declared test target provisions PostgreSQL for ModelStep's durable and
process-boundary cases. Those cases require an authenticated server on the
fixture's dedicated endpoint; a TCP listener alone does not satisfy them.

A host with a shared billing limit may supply both `Budget.Service.reserveCall`
and `recordCall`. Each physical provider invocation reserves before opening the
stream, including an in-step reissue. Its credential-free string receipt, final
usage and stream settlement flag are saved with the model step. Accounting runs
after the answer is sealed; a ledger failure can replay the receipt without
asking the provider again. `recordCall` must be idempotent. Unsealed failures
also reconcile their receipts; a process killed before that write conservatively
leaves the reservation held. Hosts decide how to charge absent or partial usage.
Logical-step `record` still tracks aggregate agent usage and marks a reissued
step's accounting as incomplete. It does not replace physical-call billing.
