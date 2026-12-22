---
title: "API reference"
description: "Every public export of @smthrs/agent: the Agent service, the AgentSession and AgentAction adapters, seats, the quota and budget policies, the capability catalog, and the durable engine port."
---

`@smthrs/agent` exports thirty-eight modules from its root entry point, and each is
also importable from `@smthrs/agent/<Module>`:

```ts
import { Agent, AgentAction, Seat } from "@smthrs/agent"
// or
import * as Agent from "@smthrs/agent/Agent"
```

`@smthrs/agent/internal/*` and `@smthrs/agent/*/index` are not public.
`@smthrs/agent/package.json` is exported.

Services and tags are Effect constructs: a `Layer` provides a service, and a
flow body or stream reads it from context. For the authoring model behind
flows, actions, and interpreters, see the
[`@smthrs/flow` reference](/api/flow). For the cell contract, the controller,
and the sandbox vocabulary the loop runs on, see the
[`@smthrs/harness` reference](/api/harness).

## AgentFiles

`AgentFiles.make({ name, reads, writes, prompt, seat, system })` declares a
compensable string-valued AgentAction. Give it literal workspace-relative
paths. Call `AgentFiles.assertDisjoint(jobs)` before composing jobs. Connect
each returned layer to its own seat resolver. The host must still enforce
the declared read and write sets, including symlink isolation. Use
`AgentAction` directly for whole-tree edits or dynamic boundaries.

`AgentFiles.pipeline(contract, features, integration)` takes lanes with
`docs`, `tests` and `implementation` jobs. Each test reads its own docs.
Each implementation reads its own tests. Supply actual contract source
to every downstream test and implementation and all feature sources to
integration. The host mounts these files. The optional `prerequisite`
payload field carries the planned result for scheduling only. Bind every
job layer and run independent acceptance after integration.

`AgentFiles.route({ economy, expert }, role, failedChecks)` selects an
expert for design, tests, contracts, integration and review. Implementation
and the first objective repair use economy. A second repair escalates.
Further attempts are rejected. Enforce cash and call limits at dispatch,
including repairs. See the smithers-factory skill for an example.

## GenerationEvidence

`GenerationEvidence.summarize(rows, elapsedMs, acceptance?)` takes
topologically ordered measurements. Record explicit nulls for unknown
model, tokens or cost. The longest dependency path sums measured active
work. Queueing and contention affect wall time separately. Acceptance
requires verified evidence for the expected output digest and every
required check. Pin that digest and the gate list outside generated code.

`GenerationEvidence.createReceipt` binds a model, action, execution, prompt,
submitted task, system instructions, and exact input and output SHA-256
digests. Use `reuseReceipt` with a trusted prior receipt and newly measured
bytes. Reuse retains the original execution and previous receipt digest.
`createEvidence` starts unverified. `addRepair` records the changed paths
and resets verification. `addVerification` requires measured inputs,
an executable digest, check identity, result and report. A passing check
covers only that check. The host decides which checks are required.

`emit` writes a digest-only record to the execution's generation companion
stream. Increment the per-action sequence when evidence changes.
`readFromJournal` validates a complete batch of up to 10,000 entries.
Keep bytes in the host's ArtifactStore. Compare receipts to the trusted
journal before reuse. Digests detect inconsistencies and carry no signature.
Keep secrets out of identifiers and repair reasons.

## Estimate

`Estimate.withEstimate(agent, options)` wraps a service to request a
prediction at launch. Supply an identity for each run, launch and attempt,
an adapter, strategies, a timeout and a store. Choose turns, tokens or wall
seconds for each strategy. A timeout or malformed prediction has no values.
Treat it as missing data when comparing predictions with outcomes.

Use `Estimate.createMemoryStore()` for a single process. Await the store's
`drain()` before reading the results of background requests. For a durable
setup, see the [estimation guide](./estimation.md).

## EstimateMonitor

`EstimateMonitor.project(entries, now)` combines each claim with available
prediction, progress and outcome records. It lists running overruns first.
Pass time in epoch milliseconds, even for strategies measured in seconds.

`EstimateMonitor.schedule(rows, now)` checks expected starts independently
of run records. After the grace period, a missing start is either
`missed_unclaimed` or `claimed_no_start`. With recovery evidence, `status`
becomes `recovered` and `startStatus` preserves the original classification.

## SideQuestion

`SideQuestion.prepare(input)` budgets a tool-free request against the
context window, reserving space for the answer. It can shorten the supplied
context. Only include history the selected provider may receive.

`SideQuestion.ask(adapter, request, signal)` uses the adapter's fork for
a native request and its ordinary request method for a snapshot. It checks
the provider and model on both the request and response. Pass an abort
signal to let the adapter cancel work.

## Example

```ts
import { AgentAction } from "@smthrs/agent"
import * as Schema from "effect/Schema"
const Research = AgentAction.make("docs/Research", {
  payload: { topic: Schema.String },
  output: Schema.Struct({ summary: Schema.String }),
  seat: "anthropic:claude-sonnet-4-5",
  prompt: ({ topic }) => `Research ${topic}.`
})
```

## Agent

The agent: one service whose `run` executes one whole agent loop and returns
the framework-neutral `Stream<AgentEvent>` the controller emits. A run must be
started from inside a running flow body, because the engine port is built per
execution; that is why `FlowRuntime.FlowRuntime` and `FlowRuntime.FlowInstance`
are in the stream's requirements rather than in the service's construction.

### Agent.Service

```ts
interface Service {
  readonly run: (
    options: Options
  ) => Stream.Stream<
    AgentEvent.AgentEvent,
    HarnessError | PluginError,
    | FlowRuntime.FlowRuntime
    | FlowRuntime.FlowInstance
    | Sandbox.Sandbox
    | Steering.Source
    | Budget.Budget
    | QuotaPolicy.QuotaClassifier
    | Evaluator.Evaluator
  >
}
```

`run` assembles the run's catalog from the registry and the declared `flows`
(plugin `cellFlows` handlers run after them, in resolution order), shows the
model exactly the registry the boundary resolves against, and runs the cell
controller. Duplicate flow names fail composition rather than dispatching one
descriptor to another implementation.

### Agent.Options

Everything one assembled cell run declares. The required half is the run
itself; every default on the optional half is the conservative one.

| Field                | Type                                                                                                                                 | What it decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session`            | `string`                                                                                                                             | The durable session or lineage every call identity is scoped to. Required.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `seat`               | `Seat.Seat`                                                                                                                          | The resolved seat this run streams from: model, route, and context window together. Required.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `fallbackSeats`      | `ReadonlyArray<Seat.Seat>`                                                                                                           | Resolved seats tried in order after capacity refusal, context overflow, or HTTP 5xx failure. Rate limits cool the refused model on its route; account quota and HTTP 529 cool the route; overflow and 5xx do not park.                                                                                                                                                                                                                                                                                          |
| `capacity`           | `{ park: boolean; maxParkMillis?: number; maxParks?: number }`                                                                       | Capacity handling. Parking defaults to true, with a one-hour wait ceiling (`maxParkMillis` defaults to `QuotaPolicy.maxWaitMillis`, 3,600,000 ms); unknown resets are re-probed after 15 minutes. `maxParkMillis` overrides that ceiling. `maxParks` (default `QuotaPolicy.defaultMaxParks`, 8) bounds the parks per run; the next refusal fails the run with the provider's typed `ModelError`.                                                                                                                |
| `prompt`             | `string`                                                                                                                             | The task the run was admitted with. Required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `registry`           | `Registry.Registry`                                                                                                                  | The catalog shown to the model and the registry its calls resolve against. Required.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `system`             | `ReadonlyArray<string>`                                                                                                              | Stable system teaching placed ahead of the cell contract.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `profile`            | `CellTurn.Profile`                                                                                                                   | The cell contract the run is taught. Omitted is `workspace`. `conversation` teaches the REPL and rules 1 to 6 without the bug-fix example, rules 7 to 9, the history fact or the unpinned-tree fact, and defaults `repeatCap` and `narrowingCap` to zero; a value set explicitly still wins.                                                                                                                                                                                                                    |
| `flows`              | `ReadonlyArray<FlowBinding.Source>`                                                                                                  | Ordered executable-flow sources composed into the run's catalog.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `implementations`    | `ReadonlyMap<string, CellCalls.Implementation>`                                                                                      | Host implementations for module-backed flows, keyed by flow name.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `promptRunner`       | `CellCalls.PromptRunner`                                                                                                             | Runs a rendered markdown flow. A host with none refuses them catchably.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `children`           | `Agent.Children`                                                                                                                     | Runs each markdown flow a cell calls as a nested run of this same loop: `{ flows, seats, self?, observe }`. `promptRunner` wins when both are set. See [Delegate to child agents](guides/subagents.md).                                                                                                                                                                                                                                                                                                         |
| `authorize`          | `(call: Cell.Call) => Effect<void, HarnessError>`                                                                                    | Decides whether a call may proceed, before its durable boundary opens.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `plugins`            | `PluginInput<FlowsHooks>`                                                                                                            | Shared-kernel plugins resolved for the harness target.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `config`             | `FlowsConfig`                                                                                                                        | Raw config threaded through the plugin kernel's config waterfall.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `memory`             | `MemorySource.Declared`                                                                                                              | One explicitly selected memory snapshot, `{ rows, digest }` from `Source.declared`. The opening renders every row with `Source.render`; a judged run's relevance reading judges each row and renders only the kept ones. Omitting it injects no memory.                                                                                                                                                                                                                                                         |
| `modelParams`        | `ModelRequest.GenerationParams`                                                                                                      | Generation parameters for the run's model calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `modelRetryPolicy`   | `RetryPolicy.RetryPolicy`                                                                                                            | Overrides the engine retry policy of every model step, `FlowEngineLike.defaultModelRetryPolicy` by default. It must bound `maxAttempts`.                                                                                                                                                                                                                                                                                                                                                                        |
| `layers`             | `ReadonlyArray<string>`                                                                                                              | The resolved composition identity folded into every durable key.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `capabilityEnvelope` | `ReadonlyArray<Capability.CapabilityPattern>`                                                                                        | The run's complete authority. The default is nothing granted.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `placement`          | `Option<Descriptor.Placement>`                                                                                                       | The run's placement identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `maxFrames`          | `number`                                                                                                                             | Bounds one loop's frames.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `readOnlyCap`        | `number`                                                                                                                             | Caps consecutive read-only frames. Armed for task runs only; see `CellTurn.make` in [`@smthrs/harness`](/api/harness).                                                                                                                                                                                                                                                                                                                                                                                          |
| `modelCallMs`        | `number`                                                                                                                             | Caps the wall clock one model call may spend. Armed by default at `CellTurn.modelCallMsFor(effort)` (300,000 ms up to `medium`, 1,800,000 ms at `max`); zero disarms it.                                                                                                                                                                                                                                                                                                                                        |
| `repeatCap`          | `number`                                                                                                                             | Caps consecutive repeat-observation frames. Armed by default at `CellTurn.defaultRepeatFrames`; zero disarms it. A `conversation` run defaults it to zero.                                                                                                                                                                                                                                                                                                                                                      |
| `narrowingCap`       | `number`                                                                                                                             | Caps completions bounced for narrowed evidence. Armed by default at `CellTurn.defaultNarrowingDemands`. A `conversation` run defaults it to zero.                                                                                                                                                                                                                                                                                                                                                               |
| `unmovedCap`         | `number`                                                                                                                             | Caps completions bounced for an unmoved tree. Armed by default at `CellTurn.defaultUnmovedDemands`.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unresolvedCap`      | `number`                                                                                                                             | Caps completions bounced for a failing check the run replaced rather than answered. Armed by default at `CellTurn.defaultUnresolvedDemands`.                                                                                                                                                                                                                                                                                                                                                                    |
| `claimCap`           | `number`                                                                                                                             | Caps completions bounced for a claim the run's record does not support; the one brake that asks the `Evaluator`. Off by default (`CellTurn.defaultClaimDemands` is 0); a workflow arms it with a positive cap.                                                                                                                                                                                                                                                                                                  |
| `approvalChannel`    | `boolean`                                                                                                                            | Whether a human can answer this run. Defaults to false; a run that claims it wrongly buys a run that waits forever.                                                                                                                                                                                                                                                                                                                                                                                             |
| `limits`             | `Sandbox.Limits`                                                                                                                     | The sandbox budget every cell runs under.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `supervisor`         | `{ remember?: boolean; banks?: ReadonlyArray<string>; monitors?: ReadonlyArray<Monitor.Monitor>; stance?: "careful" \| "paranoid" }` | What the supervisor may do with its readings. `banks` are the memory banks recalled from and written to. `remember` mines the run's transcript once, at run end, through `MemoryMine`, when a bank is writable. `monitors` are added after `Monitor.defaults()` and before the `cellMonitors` hook; a duplicate or malformed monitor fails the run with `assembly_failed` before its first frame. `stance` is the static stance a judged run is taught, `careful` when omitted; an unjudged run is taught none. |
| `judged`             | `boolean`                                                                                                                            | Whether the host's `Evaluator` is a real judge. True arms Jev's features, among them the supervisor's nudges and memory inserts and the run-start relevance reading. Defaults to false.                                                                                                                                                                                                                                                                                                                         |
| `instructions`       | `ReadonlyArray<{ path: string; text: string }>`                                                                                      | Human-provided instruction files, such as `AGENTS.md`, shown after `system`. A judged run drops the chunks Jev is confident the task does not need; see `CellTurn.Input.instructions`.                                                                                                                                                                                                                                                                                                                          |
| `pinnedSources`      | `ReadonlyArray<string>`                                                                                                              | Names of `flows` sources whose flows a judged run never withholds, beside `StandardFlows.coreSources`.                                                                                                                                                                                                                                                                                                                                                                                                          |

### Agent.Agent

```ts
class Agent extends Context.Service<Agent, Service>()("@smthrs/agent/Agent")
```

The `Service` tag.

### Agent.make

```ts
const make: (implementation: Service) => Service
```

Builds a `Service` from an implementation of its one method. A future agent
that drives a foreign CLI is another implementation built here, not a second
loop.

### Agent.makeNoop

```ts
const makeNoop: (overrides?: Partial<Service>) => Service
```

A `Service` that emits nothing and runs no model.

### Agent.layer

```ts
const layer: Layer.Layer<Agent, never, QuotaPolicy.QuotaClassifier | Budget.Budget>
```

Provides the production agent. The policy services are requirements of the
layer so a composition cannot erase them before `run` reaches the model
boundary.

### Agent.layerNoop

```ts
const layerNoop: (overrides?: Partial<Service>) => Layer.Layer<Agent>
```

Provides `makeNoop`.

### Agent.layerDefaults

```ts
const layerDefaults: Layer.Layer<Sandbox.Sandbox | Steering.Source, Sandbox.SandboxError>
```

The browser-safe defaults for the two services a run leaves to the host: the
QuickJS single-file sandbox build, which runs unchanged in Node and in a
browser, and an empty steering source. A host that accepts mid-run messages
provides its own `Steering.layer` instead.

### Agent.layerDefaultsWithVariant

```ts
const layerDefaultsWithVariant: Layer.Layer<
  Sandbox.Sandbox | Steering.Source,
  Sandbox.SandboxError,
  QuickJSSandbox.Variant
>
```

`layerDefaults` over the QuickJS build the host names. A runtime that refuses
to compile WebAssembly from bytes, such as Cloudflare's workerd, provides
`QuickJSSandbox.layerVariant(variant)` beneath this and builds that variant
from a `.wasm` module import.

### Agent.layerSandbox

```ts
const layerSandbox: Layer.Layer<Sandbox.Sandbox, Sandbox.SandboxError>
```

The sandbox half of `layerDefaults` alone, with no steering source. A host
that takes people's messages while a run works provides its own
`Steering.Source` beside it, such as `@smthrs/harness`'s
`Notifications.layerForExecution()` over the durable notification queue.
Merging `layerDefaults` with a real source instead leaves two providers of
one service, and which one the agent drains depends on merge order.

```ts
const steered = Layer.mergeAll(
  Agent.layerSandbox,
  Notifications.layerForExecution().pipe(Layer.provide(NotificationQueue.layer))
)
```

### Agent.layerSandboxWithVariant

```ts
const layerSandboxWithVariant: Layer.Layer<
  Sandbox.Sandbox,
  Sandbox.SandboxError,
  QuickJSSandbox.Variant
>
```

`layerSandbox` over the QuickJS build the host names, as
`layerDefaultsWithVariant` is `layerDefaults` over it.

## AgentSession

The production `ControlExecutor` for [`@smthrs/control`](/api/control). When
the control plane accepts a launch, the session looks the flow up in the
registry. For a markdown prompt flow, it loads the body, resolves its declared seat through
`SeatResolver`, and runs `Agent` as the body of one durable flow execution
whose id is the control run id. Run-status writes stay fenced: the executor
waits for the control plane's own `running` transition, writes
`waiting-approval` when the execution parks, and writes the terminal status
when it settles.

Before starting a prompt, the session checks the plan's `executionDigest`
against the registry descriptor and verifies the loaded source bytes. The
same checks run on every drive or resume. An absent measured identity or a
change to the prompt, model, parameters, or discovered metadata refuses the
run; a refreshed registry needs a new plan and approval. A registry mismatch
is retained as the typed cause of the launch failure.

Module flows execute when the host provides `Executable.Catalog` with an
executable matching the approved descriptor's execution digest and registers
the flow and its action implementations with the durable runtime.
`AgentSession` runs a native module as a durable child with a deterministic
execution id, preserving its action outputs, waits, and replay. The child
receives the approved budget, quota policy, and attenuated capabilities; the
session owns control admission, cancellation, and settlement.

A module remains `pending` when the host supplies no executable catalog or
has not registered its declared delegate. A missing executable or a mismatched
approved identity otherwise fails the launch with `LaunchFailed`.

A prompt flow whose frontmatter selects a `sandbox:` runs its tools on a
machine the host's `Options.sandbox` opens for it: one machine per run,
acquired under the key `sandbox:<runId>` on its first drive, kept across its
parks, and ended when the run settles or the executor closes. The machine's
sources replace `Options.flows` for that run, and the host's workspace
observer and checkpoint store are withheld from it. A selection the host
cannot provide fails the launch with `LaunchFailed` whose cause is
`SandboxRefused` (`unconfigured`, `options`, or `module`), before any body
loads.

### AgentSession.Options

`reentryCheckpoint?: (runId, flowId) => Effect<void, unknown, ControlRuntime |
FlowRuntime | FlowInstance>` (since 1.0.0) runs host controls before entering or
resuming a module named in `reenterModules`, including a child still waiting
for an answer. Its failure prevents entry.

`abandonedParkAfter?: Duration.Duration` sets how long a foreign host's resume
delegation must stand before this host asks whether that host is dead. The
default is `Ownership.heartbeatStaleAfter` (30 seconds); the cutoff is
inclusive. Age alone adopts nothing: it compares two hosts' clocks.

`orderTerminalStatusWithin?: Duration.Duration` (since 1.0.0) bounds how long
a terminal status waits on `orderTerminalStatus`. The default is 30 seconds.
Past it the status is written without the ordering and the lapse is logged.

`confirmParkHostDead?: (runId, parkedBy) => Effect<boolean>` (since 1.0.0)
confirms that the host that parked a run is dead. A delegation at the cutoff is
adopted only when it answers `true`. Without it a foreign park is never
adopted, and a run whose host is gone needs an explicit resume.
`AgentSession.parkHostDead(owner, isAlive)` builds one from the host's own
`Ownership.LivenessCheck`: dead only when the park's fence names an owner on
`owner`'s host that `isAlive` says is gone.

| Field              | Type                                                                      | What it decides                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limits`           | `Sandbox.Limits`                                                          | The explicit sandbox budget every cell runs under. Required; never unlimited.                                                                       |
| `quotaPolicy`      | `Layer<QuotaPolicy.QuotaClassifier>`                                      | The required quota park/retry policy every model call in the run is decided under.                                                                  |
| `budget`           | `(envelope: Envelope) => Layer<Budget.Budget, Budget.ConfigurationError>` | Builds the run-local spending policy from the plan that was approved. Provided inside each body invocation.                                         |
| `flows`            | `ReadonlyArray<FlowBinding.Source>`                                       | Host executable-flow sources composed into every run's catalog. The durable wait and the control-wired approval are composed by the session itself. |
| `markdownChildren` | `boolean`                                                                 | Runs each markdown flow a cell calls as a nested run through `Agent.Options.children`, journaled under `control.child.*`. Defaults to false.        |
| `sandbox`          | `(selection) => Effect<SandboxOpener, SandboxRefused> \| undefined`       | Opens the machine for a flow's `sandbox:` selection; `undefined` when no provider of that name is configured. Absent, every selection is refused.   |
| `system`           | `ReadonlyArray<string>`                                                   | Stable system teaching placed ahead of the cell contract.                                                                                           |
| `maxFrames`        | `number`                                                                  | The cell-loop bound.                                                                                                                                |
| `readOnlyCap`      | `number`                                                                  | Consecutive read-only frames a task run may spend. Defaults to `CellTurn.defaultReadOnlyFrames`.                                                    |
| `modelCallMs`      | `number`                                                                  | Wall-clock milliseconds one model call may spend. Defaults to `CellTurn.modelCallMsFor(effort)`; zero disarms it.                                   |
| `repeatCap`        | `number`                                                                  | Consecutive repeat-observation frames. Defaults to `CellTurn.defaultRepeatFrames`; zero disarms it.                                                 |
| `narrowingCap`     | `number`                                                                  | Completions bounced for narrowed evidence. Defaults to `CellTurn.defaultNarrowingDemands`; zero disarms it.                                         |
| `unmovedCap`       | `number`                                                                  | Completions bounced for an unmoved tree. Defaults to `CellTurn.defaultUnmovedDemands`; zero disarms it.                                             |
| `unresolvedCap`    | `number`                                                                  | Completions bounced for a failing check the run replaced. Defaults to `CellTurn.defaultUnresolvedDemands`; zero disarms it.                         |
| `approvalChannel`  | `boolean`                                                                 | Whether a human answers this executor's runs. Defaults to false; a run that claims false has its `park` transitions refused and answered in-frame.  |
| `judged`           | `boolean`                                                                 | Whether the host's `Evaluator` is a real judge; forwarded to `Agent.Options.judged`.                                                                |
| `reasoningEffort`  | `ModelRequest.ReasoningEffort`                                            | The reasoning effort agent seats run at when their flow declares none. The flow's own `effort:` frontmatter wins; the built-in default is `high`.   |

### AgentSession.make

```ts
const make: (
  options: Options
) => Effect.Effect<ControlExecutor.Service, never, Services | Scope.Scope>
```

Constructs the production executor. It must be built in a scope: the scope owns
the registered agent flow, every forked run driver, every detached terminal
write, and the resume bridge that follows the journal. Closing it interrupts and
awaits each of those fibers. The resume bridge is supervised: a resume event
whose take-up fails is logged and skipped, and a journal subscription that
fails or ends is replaced after one second. `AgentSession.resumeBridgeStops`
(`smithers_agent_resume_bridge_stops`) counts each replacement. Every cause the
executor logs is redacted first. Its requirements are `Agent`, `ControlRuntime`,
`(EffectDigest.Digest | SecureRandom.SecureRandom)`, `DurableEngineState`, `FlowRuntime`, `Journal`,
`NotificationQueue`, `Registry`, `RunStore`, and `SeatResolver`.

### AgentSession.layer

```ts
const layer: (options: Options) => Layer.Layer<ControlExecutor.ControlExecutor, never, Services>
```

Provides the production `ControlExecutor`.

### AgentSession.trace

```ts
const trace: (
  event: AgentEvent.AgentEvent,
  previous?: RequestTrail
) => { readonly eventType: string; readonly payload: unknown } | undefined

interface RequestTrail {
  readonly systemDigest: string
  readonly messageDigests: ReadonlyArray<string>
}
```

The journal projection of one agent event: `model-settled` becomes
`control.agent.model-settled`, and so on for the run's whole trail.
`model-delta` is the one omission, returning `undefined`, because deltas are
the token-by-token prefix of `model-settled` and journaling them would multiply
a run's event count by its token count. Free-text and value fields larger than
`maxTracedBytes` are replaced with a deterministic truncation marker carrying
the field's byte count and digest. This includes completion `output` nested in
`cell-settled.outcome.transition` and `transition-applied.transition`; the
containing outcome and transition retain their tags.

A completed prompt's `agent/run` result contains `output` and, when present,
`value`, each bounded by `maxTracedBytes` with the same truncation marker.
It does not collect event tags or streamed deltas. Shutdown completes an
in-flight trail batch before flushing newer records, including when opening
memory or instructions fails before the agent starts.

Two records hold what a step was asked, so a reader can reopen one step:

| Event type                       | Payload                                                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control.agent.model-requested`  | `scope`, `frame`, `attempt`, `purpose`, `seat`, `modelId`, `routeId?`, `protocolId?`, `system?`, `task?`, `systemDigest`, `messages`, `messagesDigest`, `prefixCount`, `prefixDigest?`, `params`, `paramsDigest`, `toolCount`, `truncated?` |
| `control.agent.decision-settled` | `scope`, `frame`, `classifier`, `digest`, `state`, `stateDigest`, `questions`, `questionsDigest`, `answers`, `answersDigest`, `latencyMs`, `acted`, `decidedBy`, `truncated?`                                                               |

`scope` and `frame` join either record to its turn; position never does.
`system` is the system text, part by part, and `messages` is `{ role, text }`
per message. `params` carries `GenerationParams` with `maxTokens` written as
`maxOutput`, because the journal redacts a key ending in `token` and a composer
prefilled from `"[REDACTED]"` would send a lie.

A `model-requested` record holds what its call added to the call before it,
where "before" is the previous record of the same `scope` and `purpose` in
`(frame, attempt)` order:

- `prefixCount` is how many leading messages the call shares with that
  record's whole transcript, and `messages` is the rest. It is the longest
  common prefix, so an in-frame re-ask, the next frame, and the realm note a
  frame closes on each cost only what changed. The first call, a compaction,
  and a host rewrite share nothing and are written whole with `prefixCount: 0`.
- `prefixDigest` is present when `prefixCount` is above zero. It is
  `Digest.digest(CanonicalJson.stringify(digests))`, where `digests` holds one
  `Digest.digest(CanonicalJson.stringify({ role, text }))` per shared message.
- `system` is written when `systemDigest` differs from the previous record's,
  and is otherwise left out. `systemDigest` is always written.
- `task` is the step's task (the system part after `The task for this run:`),
  written with `system` and bounded on its own, so a reader keeps the step's
  input when the whole system text is too large to journal.

A reader rebuilds one call by walking back through those records until
`prefixCount` is `0`, taking the first `prefixCount` messages of each rebuilt
predecessor, and reads `system` from the nearest record at or before the call
that carries it under the same `systemDigest`. The request is unavailable when
any record on the walk carries `truncated: true`, when a `prefixDigest` does
not match the messages taken, or when a predecessor is missing. A resumed run
that diverged can leave two records at one `(scope, purpose, frame, attempt)`;
the one whose messages satisfy the next record's `prefixDigest` is on the walk.

Every field a record is rebuilt from travels with the digest of that field as
it stood before the journal saw it: `systemDigest`, `messagesDigest` and
`paramsDigest`, and `stateDigest`, `questionsDigest` and `answersDigest`. Each
is `Digest.digest(CanonicalJson.stringify(field))` over the JSON the record
holds. The journal's redaction rewrites text that only looks like a credential
(`maxTokens: 4096`, `cacheKey = id`, `secret = hunter2`) and leaves no mark on
the row. A reader re-digests each field it read and treats a mismatch as
"redacted, not re-askable", the same way it treats `truncated`.

`system` and `params`, and `state`, `questions` and `answers`, are each bounded
by `maxTracedBytes`, and a field over the bound is replaced by its marker,
whose `digest` equals the field's sibling digest. The messages of one record
share one `maxTracedBytes` between them: each is written whole while the field
has room and as its own marker after, so one oversized message does not erase
the messages beside it and the record stays inside the step-fact payload
bound. When any marker is written the record also carries `truncated: true` at
the top level, so a reader reports the request unavailable instead of
rebuilding it from the fields that fit. A call whose host could not say what
would be sent writes no `model-requested`. A trail written before these
records existed has neither: a request or decision that was not journaled is
absent, never reconstructed.

`decision-settled` writes every name a classifier's author chose as a value,
never as a key, because the journal replaces the value under any key it reads
as a credential name (`auth`, `session`, `token`). `questions` is an array of
`{ id, type, instructions, criteria? }` in declaration order, and a choice
question's `criteria` is an array of `{ option, description }`. `answers` is an
array of `{ id, kind, ... }`, and the `probabilities` of a choice or a score is
an array of `{ option, p }`. `digest` hashes the wire form, which keys the
questions by id and a choice's criteria by option, so a reader rebuilds those
records from the entries before checking them against it.

The executor writes both without advancing the frame ordinal that
`traceIdentity` folds in, so a run journaled before they existed and resumed
after still deduplicates its recorded prefix.

### AgentSession.tracer

```ts
const tracer: () => (event: AgentEvent.AgentEvent) => ReturnType<typeof trace>
```

`trace` over one run's events in order. It keeps one `RequestTrail` per
`(scope, purpose)`, which is what a `model-requested` record is written
against; every other event projects exactly as `trace` projects it. Make one
per incarnation, where the events are consumed, and never keep it across a
restart: a resumed attempt replays from its first frame, and a fold that starts
empty regenerates the payloads, and so the identities, the first attempt wrote.

`trace(event, previous?)` takes the same `RequestTrail` as an argument and
stays pure. Without one it writes the request whole.

### AgentSession.childTracer

```ts
const childEventPrefix: "control.child."

interface ChildRecord {
  readonly sourceSeq: JournalEvent.SourceSeq
  readonly eventType: string
  readonly payload: Record<string, unknown>
}

const childTracer: () => (child: Agent.Child, event: AgentEvent.AgentEvent) => ChildRecord | undefined
```

The journal projection of a run's markdown children (since 1.0.0-rc.17). Each
child is projected as `tracer` projects a run, under its own frame clock, and
its record type replaces `control.agent.` with `control.child.`:
`control.child.model-settled` is the child's own `control.agent.model-settled`.
Every payload gains `child: { callId, flow, scope }`. `callId` is the caller's
call, the same value its `control.agent.cell-call-started` and
`control.agent.cell-call-settled` records carry; `scope` is the child's
session, `<run>/child/<callId>`. The identity is `traceIdentity` over the
child's own coordinates with `child` in its material, so a child that runs
again after a crash journals each record once and moves no row of its caller's.

A separate prefix keeps every reader of `control.agent.*` folding only the
caller's frames, and keeps a child's records out of resume validation.
`AgentSession` writes these records into the run's trail when
`Options.markdownChildren` is set; `AgentAction` writes them on the lossy
channel under producer `/agent/action/child` when its host sets
`markdownChildren` and the composition has a journal.

### AgentSession.traceIdentity

```ts
const traceIdentity: (
  frame: number,
  ordinal: number,
  cell: string,
  eventType: string,
  payload: Readonly<Record<string, unknown>>
) => JournalEvent.SourceSeq
```

The producer identity of one journaled agent event, derived from where the
event sits and what it says: the frame, its ordinal within that frame, the cell
that frame produced, the event type, and the event's payload minus the
observation-only fields `at` and `durationMillis`. A resumed attempt
republishes its whole prefix, and this identity is what lets the journal's
`UNIQUE (run_id, source_id, source_seq)` index refuse the duplicates while
admitting events produced after a divergence.

### AgentSession.agentFlow

```ts
const agentFlow: Flow.Flow<"agent/run", ...>
```

The one durable flow every agent run executes, registered by `make`. Its
execution id is the control run id. `FlowRuntime.resume(agentFlow, runId)`
re-drives a parked run through the registered handler; a round nobody
requested re-parks on the same wait, token, and question.

### AgentSession.maxTracedBytes

```ts
const maxTracedBytes = 65_536
```

The largest free-text or value field one trail record carries.

### AgentSession.patterns

```ts
const patterns: (
  capabilities: ReadonlyArray<string>
) => ReadonlyArray<Capability.CapabilityPattern>
```

Parses a run envelope's formatted capabilities, dropping every entry the
capability grammar cannot name. Dropping narrows authority, which is the
fail-closed direction.

### AgentSession.settlementFailure

```ts
const settlementFailure: (error: unknown) => unknown
```

Renders the failure the engine persists as the agent flow's settlement. Values
the JSON codec already accepts keep their identity; other objects are
round-tripped through JSON so their enumerable fields, `_tag` above all,
survive; anything else falls back to a text rendering. The mapper never throws:
a cycle, a `BigInt` field, or excessive depth still settles as text.

### AgentSession.settlementSuccess

```ts
const settlementSuccess: (value: unknown) => unknown
```

Renders the success the engine persists as the agent flow's settlement. A flow
whose success is `Schema.Void` completes with `undefined`, which is not JSON, so
absence settles as `null`; every JSON value settles unchanged.

### Wait and driver helpers

`AgentSession.readExecution(runId)` returns `Missing` when no engine execution
is visible, or an `Observed` value with current lifecycle and waiting state.
When a run has continued to a later trampoline round, lifecycle and waiting
state come from the latest round; parent and round ordinal still describe the
requested `runId`. A root therefore remains round zero and never becomes its
own parent. A row's explicit parent takes precedence over its earliest durable
spawn edge.

The engine reads share its existing transaction. With the SQLite adapter this
holds a short writer lock during the scoped reads and releases it before any
execution or waiting. Store failures become typed `PersistenceError` values
with their original cause; interruption remains interruption. Control metadata
comes from a separate database read: this contract does not supply a global
snapshot, revision watermark, or bounded run-list query.

The pieces the session builds itself out of, public because a host that runs
the agent its own way needs the same ones:

| Export                    | Signature                                                                    | Behavior                                                                                                                                                                                                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitForRunning`          | `(status, runId, journal) => Effect<boolean, unknown>`                       | Waits for the control plane to publish its `running` transition before a driver starts the engine. Subscribes before rechecking and waits for a committed journal transition without store polling. Fails with `LaunchFailed` after a 60-second admission deadline; answers false for any other status. |
| `waitForParked`           | `(poll, attempts) => Effect<boolean, unknown>`                               | Polls a durable execution until it is published as parked. A missing poll is a still-live execution, so retries are bounded.                                                                                                                                                                            |
| `preserveDriverInterrupt` | `(interrupt) => Effect<void, never, R>`                                      | Keeps a control cancellation durable even when its engine interrupt fails: a non-interrupt cause is logged, and an interrupt-only cause is re-thrown.                                                                                                                                                   |
| `registerDriver`          | `(register, runId) => Effect<void, LaunchFailed>`                            | Translates a failed driver registration into the executor's launch error.                                                                                                                                                                                                                               |
| `settleDriverFailure`     | `(cause, runId, writeFailed) => Effect<void, E, R>`                          | Re-throws a cancelled driver while logging a non-interrupt engine failure and writing the run's `failed` status.                                                                                                                                                                                        |
| `requestCancel`           | `(input: CancelRequest) => Effect<CancelRecord, PersistenceError, RunStore>` | Atomically records cancellation across the engine's trampoline lineage, whichever process owns it. `Terminal` requires every round to have settled; a missing row answers `unknown`; a repeat answers `already-requested`.                                                                              |
| `deliverSignal`           | `(input: Signal) => Effect<SignalDelivery, PersistenceError, ...>`           | Completes the matching `WaitFor` token. Answers `delivered` only when the stored completion matches the payload, `no-match` for a conflicting token or completion, and `unknown` when completion cannot be established.                                                                                 |
| `drainRecordedSignals`    | `Effect<void, never, ...>`                                                   | Reconciles a bounded rotating page of admitted commands at startup and every 250 ms. Commands remain pending until delivery is established, rejected, or their unbound run becomes terminal.                                                                                                            |

A durable signal command carries its admission identity and requires the
admitting `ControlRuntime`. Its first token binding wins, so retrying after a
lost acknowledgment addresses the same wait even after the run advances or
settles. Two commands cannot consume the same token. A competing resolver's
different payload is a conflict, and a write acknowledgment alone is not proof
of delivery: the matching completion must be readable from engine state.

Delivery rechecks the bound token's deferred name against the signal name.
Only `WaitFor/<name>` or a positive numbered `WaitFor/<name>#<attempt>` matches;
a token for another name returns `no-match`, including after restart.

If resume temporarily clears the wait before replay parks on the same token,
delivery returns `unknown` and keeps the command bound for retry. It returns
`no-match` when another token replaces it. With `RunStore` available, a missing
or terminal bound execution also returns `no-match`. A previously stored
matching completion still proves delivery.

One failed command does not prevent the rest of a reconciliation page from
being attempted. The failed command stays pending for a later pass. Legacy
payload-only messages are not replayed because they have no durable application
identity.

## AgentAction

The authoring surface for a model-backed step. `make` declares an ordinary
`Action`, with the same tag, payload schema, `.call()`, plan node, and durable
replay as any other, and ships the implementation with it. An author never
writes `toLayer` for a model call, because there is only one implementation.

### AgentAction.make

```ts
const make: <Tag extends string, Payload, Output>(
  tag: Tag,
  options: Options<Payload, Output>
) => AgentAction<Tag, PayloadSchemaOf<Payload>, Output>
```

Declares a model-backed action and ships its implementation. The returned value
is used exactly like any other declared action: `.call()` in a flow body,
`.layer` in the composition. The layer resolves the seat through `SeatResolver`,
runs one agent loop through `Agent` inside the current flow execution, and
decodes the run's final answer with the declared output schema, spending
`Options.corrections` corrections before it reports a typed
`StructuredOutputFailure`.

### AgentAction.implement

```ts
const implement: <Tag extends string, Payload, Output>(
  declared: Action.Declared<Tag, Payload, Output, typeof AgentFailure>,
  policy: Omit<Options<Payload, Output>, "payload" | "output">
) => AgentAction<Tag, Payload, Output>["layer"]
```

Attaches the existing agent implementation to an already declared action.
The action retains its tag, payload, output, and failure schemas. A canonical
prompt flow passes `flow.action` and renders `flow.prompt` through this policy;
its authored flow is never rebuilt. The host supplies the resolved seat and
system teaching. The declaration must use `error: AgentAction.AgentFailure`;
other error schemas throw `TypeError` before the layer is built.

### AgentAction.Options

| Field         | Type                                               | What it decides                                                                                                                                                                                                                                          |
| ------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payload`     | `Schema.Struct.Fields \| Flow.AnyStructSchema`     | The step's typed input, exactly as `Action.make` takes it. Required.                                                                                                                                                                                     |
| `output`      | `Schema.Top`                                       | The schema the answer must satisfy. Rendered into the prompt and enforced. Required.                                                                                                                                                                     |
| `seat`        | `ModelSelection \| ((payload) => ModelSelection)`  | One seat or a non-empty ordered list. The first seat is primary, the rest are fallbacks. A callback is evaluated once per execution. Required.                                                                                                           |
| `phase`       | `SeatRouter.Phase`                                 | The phase of work a `Seat.auto` seat routes as. Jev classifies it when absent. A panel route runs the members in parallel, then the merger on the answers of those that did not fail.                                                                    |
| `prompt`      | `(payload) => string`                              | The task, built from the decoded payload. Required.                                                                                                                                                                                                      |
| `system`      | `ReadonlyArray<string>`                            | Stable system teaching for this step, after the host's and before the schema's.                                                                                                                                                                          |
| `profile`     | `CellTurn.Profile`                                 | The cell contract every ask of this step is taught, corrections and repair included. Forwarded to `Agent.Options.profile`; omitted is `workspace`. A step that answers a person through the host's flows, such as a chat reply, declares `conversation`. |
| `corrections` | `number`                                           | How many times a decode miss may be corrected, in the same session or a fresh one. Falls back to `Host.defaultCorrections`, then to one. Zero declares a first miss terminal.                                                                            |
| `repair`      | `Repair<Payload>`                                  | One bounded repair ask made after the correction budget is spent, decoded by the same schema.                                                                                                                                                            |
| `modelParams` | `ModelRequest.GenerationParams`                    | Generation parameters for the step's model calls.                                                                                                                                                                                                        |
| `timeout`     | `Duration.Input \| ((payload) => Duration.Input)`  | Bounds the entire action, including seat resolution, retries and corrections. Expiry interrupts the agent with a typed `HarnessError`; shared host budgets and model-call limits still apply.                                                            |
| `maxFrames`   | `number`                                           | The cell-loop bound for this step, ahead of the host's.                                                                                                                                                                                                  |
| `claimCap`    | `number`                                           | Overrides `Host.claimCap` for this step. A positive cap arms the completion claim brake; zero disarms it. Omitted on both, no judge reads the step's completion.                                                                                         |
| `memory`      | `(payload) => ReadonlyArray<SnapshotRecorder.Row>` | Opening memory rows for this step. A judged step's run-start relevance reading withholds the rows Jev is confident the task does not need and journals `relevance-settled`. Keep them out of `prompt`.                                                   |

For a fixed deadline, use `timeout: "2 minutes"`; for an input-dependent
limit, use `timeout: payload => Duration.minutes(payload.timeout)`. The
callback receives the decoded payload. An omitted timeout adds no action
deadline. Expiry interrupts outstanding seat resolution, model streams and
correction/retry work, then fails with `HarnessError` and the message
`<action tag> timed out.` Caller cancellation remains interruption rather than
being converted into timeout failure. Host budgets and model-call limits
continue to apply independently; a deadline does not refund spent budget.
Under a timeout the agent reads the time it has left at each turn it continues
through (`Steering.withTimeLeft`, "Time left: 12 of your 40 minutes."), so it
can finish before the deadline ends it.

### AgentAction.Repair

```ts
interface Repair<Payload> {
  readonly prompt: (
    failure: StructuredOutput.StructuredOutputFailure,
    payload: Payload
  ) => string
  readonly seat?: string | undefined
  readonly system?: ReadonlyArray<string> | undefined
}
```

The bounded repair ask made after a correction budget is spent. The failure
carries the declared schema's digest, the issues the last candidate raised, and
how many corrections were spent. `seat` and `system` default to the step's own.

### AgentAction.AgentAction

```ts
interface AgentAction<Tag, Payload, Output> extends Action.Declared<Tag, Payload, Output, typeof AgentFailure> {
  readonly layer: Layer.Layer<Action.Requirement<Tag>, never, ...>
}
```

A declared model-backed action, plus the layer that implements it. The layer's
requirements are `Agent`, `FlowRuntime`, `Host`, `Sandbox.Sandbox`,
`SeatResolver`, `Steering.Source`, `(EffectDigest.Digest | SecureRandom.SecureRandom)`, `Budget.Budget`,
`QuotaPolicy.QuotaClassifier`, and `Evaluator.Evaluator`.

### AgentAction.Host

The host composition every model-backed action in a run shares, provided once
through `layerHost`:

| Field                | Type                                            | What it decides                                                                                                                                                         |
| -------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry`           | `Registry.Registry`                             | The catalog a cell is shown and the registry its calls resolve against. Required.                                                                                       |
| `limits`             | `Sandbox.Limits`                                | The explicit sandbox budget every cell runs under. Required; never unlimited.                                                                                           |
| `flows`              | `ReadonlyArray<FlowBinding.Source>`             | Host executable-flow sources composed into every run's catalog.                                                                                                         |
| `implementations`    | `ReadonlyMap<string, CellCalls.Implementation>` | Host implementations for module-backed flows, keyed by flow name.                                                                                                       |
| `markdownChildren`   | `boolean`                                       | Runs each markdown flow a step's cell calls as a nested run through `Agent.Options.children`. Defaults to false.                                                        |
| `plugins`            | `PluginInput<FlowsHooks>`                       | Plugins composed into every run.                                                                                                                                        |
| `config`             | `FlowsConfig`                                   | Configuration composed into every run.                                                                                                                                  |
| `system`             | `ReadonlyArray<string>`                         | Stable system teaching placed ahead of every action's own.                                                                                                              |
| `capabilityEnvelope` | `ReadonlyArray<Capability.CapabilityPattern>`   | What the composition grants, and what its sealed step keys are computed under.                                                                                          |
| `maxFrames`          | `number`                                        | The default cell-loop bound for steps that declare none.                                                                                                                |
| `defaultCorrections` | `number`                                        | The correction budget for steps that declare none. Omitting both leaves the budget at one.                                                                              |
| `approvalChannel`    | `boolean`                                       | Whether this host can answer a parked step. Defaults to false.                                                                                                          |
| `modelRetryPolicy`   | `RetryPolicy.RetryPolicy`                       | The engine retry policy one model call's attempts run under. Defaults to the port's own; `maxAttempts: 1` turns retries off.                                            |
| `maxQuotaParks`      | `number`                                        | How many quota waits one ask may take. Defaults to `QuotaPolicy.defaultMaxParks` (8). The bound is per ask: a corrected step starts its next ask with a full allowance. |
| `judged`             | `boolean`                                       | Whether the host's `Evaluator` is a real judge; forwarded to each step's `Agent.Options.judged`, so every subagent is armed on its own session.                         |
| `supervisor`         | `Agent.Options["supervisor"]`                   | Forwarded to each step's `Agent.Options.supervisor`, so a subagent recalls from the run's memory bank and is taught the operator's stance.                              |

### AgentAction.makeHost

```ts
const makeHost: (host: Host) => Host
```

Constructs a host composition value. A `defaultCorrections` that is not a
non-negative safe integer is refused here with `InvalidCorrectionBudget`
rather than at the first decode miss.

### AgentAction.layerHost

```ts
const layerHost: (host: Host) => Layer.Layer<Host>
```

Provides one host composition to every model-backed action in a run.

### AgentAction.AgentFailure

```ts
const AgentFailure = Schema.Union([
  StructuredOutput.StructuredOutputFailure,
  Seat.SeatUnresolved,
  Seat.SeatUnrouted,
  Budget.BudgetExceeded,
  Budget.Skipped,
  HarnessError,
  PluginError
])
```

Everything a model-backed action can fail with. `StructuredOutputFailure` is
the one an author handles: the model answered and the answer did not fit the
declared schema after its correction budget. `SeatUnresolved` is the host
having no model for the declared seat. `SeatUnrouted` is Jev not picking one
for a step that declared `auto`. `BudgetExceeded` is the run having spent
what it was approved for, and `Budget.Skipped` is every later model call in a
run whose budget declared `skip-remaining`. `HarnessError` and `PluginError`
are the composition failing underneath the step.

### AgentAction.structuredOutputRejectedEvent

```ts
const structuredOutputRejectedEvent = "flows.agent.structured-output-rejected.v1"
```

The journal event one rejected answer writes on the lossy channel, carrying the
action, the attempt, the budget, the schema digest, and a digest of the issues.
The record is evidence, not a decision: nothing in the ladder reads it back,
and a composition without a journal writes nothing and behaves the same
otherwise.

### AgentAction.InvalidCorrectionBudget

```ts
class InvalidCorrectionBudget extends Schema.TaggedError<InvalidCorrectionBudget>()(
  "flows/agent/InvalidCorrectionBudget",
  { corrections: Schema.Number, message: Schema.String }
)
```

Raised synchronously when an action declaration or a host composition has an
unbounded correction budget: not a non-negative safe integer.

## Seat

The seat: what a flow or an action declares to pick the model it runs on. The
declared half is an ordinary string this module deliberately ships no schema
for; the resolved half is `Seat`, the only thing `Agent.run` accepts. For the
mental model, see [Seats](./concepts/seats.md).

### Seat.Seat

```ts
interface Seat {
  readonly id: string
  readonly modelId: string
  readonly model: Model.Model
  readonly route: FlowEngineLike.RouteResolver
  readonly contextWindowTokens: number
}
```

One resolved seat: the declared `id`, the provider `modelId` used for generation
and compaction, the model to stream from, the
route that seals its requests, and the model's context window in tokens so
compaction has a real budget. `contextWindowTokens` must never be zero: zero is
the controller's "compaction disabled".

### Seat.make

```ts
const make: (seat: Seat) => Seat
```

Constructs a resolved seat. A `SeatResolver` implementation is what calls it; a
caller reaches a seat through the resolver, never by assembling one from a
model and a route it happened to hold.

### Seat.SeatUnresolved

```ts
class SeatUnresolved extends Schema.TaggedError<SeatUnresolved>()(
  "@smthrs/agent/Seat/SeatUnresolved",
  { seat: Schema.String, message: Schema.String }
)
```

A seat the host could not turn into a model route: an unknown provider, a
missing API key, an invalid endpoint. Typed, so the run refuses at the seam
rather than failing halfway through.

### Seat.auto

```ts
const auto: "auto"
```

The declared seat that asks Jev to pick the model. See
[SeatRouter](#seatrouter).

### Seat.SeatUnrouted

```ts
class SeatUnrouted extends Schema.TaggedError<SeatUnrouted>()(
  "@smthrs/agent/Seat/SeatUnrouted",
  {
    seat: Schema.String,
    reason: Schema.Literals([
      "unconfigured",
      "interrupted",
      "no_candidates",
      ...Evaluator.EvaluatorErrorCode.literals
    ]),
    message: Schema.String
  }
)
```

A seat Jev could not pick. `unconfigured` means no judge is bound or the
catalog could not list its seats; `no_candidates` means the catalog offered
no seat the routing graph picked; any other reason is the judge's own failure. No default seat is ever picked instead.

### Seat.modelIdOf

```ts
const modelIdOf: (id: string) => string
```

The model id half of a seat string: the part after the first `:`. A seat with
no separator is its own model id.

## SeatResolver

The host seam that turns a declared seat string into a live model. The
credentialed half of the composition lives here and nowhere else.

### SeatResolver.Service

```ts
interface Service {
  readonly resolve: (id: string) => Effect.Effect<Seat.Seat, Seat.SeatUnresolved>
  readonly routedAs?: ((id: string) => Routed | undefined) | undefined
}

interface Routed {
  readonly phase: SeatRouter.Phase | undefined
}
```

One seat string in, one resolved seat out. Because the resolver owns the seat
vocabulary, a host may define its own: `provider:modelId` is the convention the
resolver in [`@smthrs/cli`](/api/cli) understands, not a rule the agent
enforces.

`routedAs` names the ids the host routes by the routing graph instead of
resolving them, such as a role it maps to `auto`, and the phase each routes
as; `undefined` leaves Jev to classify the phase. `AgentAction` and
`AgentSession` route such an id exactly as a declared `auto`, with that phase
pinned. Without the method, every id resolves as declared.

### SeatResolver.SeatResolver

```ts
class SeatResolver extends Context.Service<SeatResolver, Service>()("@smthrs/agent/SeatResolver")
```

The `Service` tag.

### SeatResolver.make, SeatResolver.layer

```ts
const make: (implementation: Service) => Service
const layer: (implementation: Service) => Layer.Layer<SeatResolver>
```

Builds or provides a `Service` from an implementation of its one method.

### SeatResolver.makeNoop, SeatResolver.layerNoop

```ts
const makeNoop: (overrides?: Partial<Service>) => Service
const layerNoop: (overrides?: Partial<Service>) => Layer.Layer<SeatResolver>
```

A resolver that resolves nothing. Refusing is the honest default: a composition
with no configured resolver has no credentials, and inventing a model here
would turn a missing key into a failed provider call halfway through a run.
The refusal is `SeatUnresolved` with the message "No seat resolver is
configured".

### SeatResolver.contextWindowTokensFor

```ts
const contextWindowTokensFor: (modelId: string) => number
```

The context window, in tokens, of a known model id, with a conservative floor
of 128,000 for models the catalog has not met. Never zero.

| Pattern                                                                      | Tokens    |
| ---------------------------------------------------------------------------- | --------- |
| `claude-opus-5`, `claude-sonnet-5`                                           | 1,000,000 |
| `claude-fable-5*`, `claude-mythos-5*` (numeric version suffixes)             | 1,000,000 |
| `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-sonnet-4-6` | 1,000,000 |
| Other `claude` ids, including Haiku and Bedrock/Vertex-prefixed ids          | 200,000   |
| `gpt-6.1-sol`                                                                | 1,050,000 |
| Other `gpt-5*`, `gpt-6*` ids                                                 | 400,000   |
| `gpt-4.1`                                                                    | 1,000,000 |
| `gpt-4o`                                                                     | 128,000   |
| `o1`, `o3`, `o4`                                                             | 200,000   |
| anything else                                                                | 128,000   |

## SeatRouter

Routes a run by a routing graph: the host's own, which its `Catalog` carries
as a `Graph`, or the maintainer's (`defaultGraph`) when the catalog names
none. A declared seat always wins
and asks nothing. A run that declares `auto` asks Jev once, at its start, the
graph's edge questions and the system-prompt variant in one call; a pure
table picks the seat, its backups, and, for important plans and reviews, a
panel. Each subagent routes on its own prompt. A judge that cannot answer, or
a pick with nothing available, fails as `Seat.SeatUnrouted`.

### SeatRouter.seats, SeatRouter.phases

```ts
const seats: readonly ["luna", "sol", "opus", "fable", "sonnet", "kimi"]
type GraphSeat = typeof seats[number]
const phases: readonly ["plan", "implement", "review", "ui", "tool", "other"]
type Phase = typeof phases[number]
```

The default graph's seats, by their `Providers.seatAliases` names, and the
phases of work every graph routes by.

### SeatRouter.plan, SeatRouter.backupsOf

```ts
const Answers: Schema.Struct<{
  phase: Schema.Literals<Phase>
  size: Schema.Literals<["trivial", "simple", "middle", "important"]>
  clarity: Schema.Literals<["clear", "unknowns"]>
  binary: Schema.Boolean
}>
interface Planned<Seat extends string = GraphSeat> {
  readonly seat: Seat
  readonly panel?: { readonly seats: ReadonlyArray<Seat>; readonly merger: Seat }
}
const plan: (answers: Answers) => Planned
const backupsOf: (seat: GraphSeat, phase: Phase) => ReadonlyArray<GraphSeat>
```

`plan` is the default graph; the panel is Opus, Fable, and Sol, merged by Fable.

| Phase       | Pick                                                                     |
| ----------- | ------------------------------------------------------------------------ |
| `plan`      | trivial: Sonnet; simple: Opus; middle: Fable; important: the panel       |
| `implement` | important with unknowns: Fable; important or unknowns: Opus; else Sonnet |
| `review`    | important: the panel; else Opus                                          |
| `ui`        | Opus                                                                     |
| `tool`      | binary and clear: Luna when trivial, else Sonnet; else Opus              |
| `other`     | Opus                                                                     |

Writing code never runs on Luna. `backupsOf` is the failover order: Fable to
Sol; Opus to Sol, or Kimi then Sol for `ui`; Kimi to none; every other seat
to Kimi.

### SeatRouter.Graph, SeatRouter.defaultGraph

```ts
interface Graph {
  readonly seats: ReadonlyArray<string>
  readonly plan: (answers: Answers) => Planned<string>
  readonly backupsOf: (seat: string, phase: Phase) => ReadonlyArray<string>
}
const defaultGraph: Graph
```

A routing graph: the seats it names, its pick for one set of answers, and each
seat's failover order. `defaultGraph` is `seats`, `plan` and `backupsOf`
above. A host whose seats have other names passes its own graph as
`Service.graph`:

```ts
const graph: SeatRouter.Graph = {
  seats: ["a", "b"],
  plan: (answers) => ({ seat: answers.size === "important" ? "a" : "b" }),
  backupsOf: (seat) => seat === "a" ? ["b"] : ["a"]
}
const catalog = SeatRouter.layer({
  candidates: Effect.succeed(graph.seats),
  variants: SeatRouter.defaultVariants,
  graph
})
```

### SeatRouter.fit, SeatRouter.Route

```ts
const RouteSchema: Schema.Struct<{
  seat: Schema.String
  backups: Schema.Array<Schema.String>
  panel: Schema.optionalKey<typeof AgentEvent.SeatPanel>
}>
type Route = typeof RouteSchema.Type
const fit: (
  planned: Planned<string>,
  phase: Phase,
  available: ReadonlyArray<string>,
  graph?: Pick<Graph, "backupsOf">
) => Route | undefined
```

Keeps the available seats of a pick. Each seat becomes the first available of
itself and its backups in `graph` (`defaultGraph` unless given), and the rest
available are its backups. Panel members
that land on one seat are one member with the union of their backups, in
order, less the seats on the panel. A panel left with one member is that
member's seat and backups alone. `undefined` when
the pick's seat and backups are all unavailable.

### SeatRouter.Variant

```ts
interface Variant {
  readonly id: string
  readonly description: string
  readonly system: ReadonlyArray<string>
}
```

Jev reads each `description`; a run picked for a variant is given its
`system` text.

### SeatRouter.Catalog, SeatRouter.Service, SeatRouter.layer

```ts
interface Service {
  readonly candidates: Effect.Effect<ReadonlyArray<string>, Seat.SeatUnresolved>
  readonly variants: ReadonlyArray<Variant>
  readonly graph?: Graph | undefined
}
class Catalog extends Context.Service<Catalog, Service>()("@smthrs/agent/SeatRouter/Catalog")
const layer: (implementation: Service) => Layer.Layer<Catalog>
```

What the host offers: the graph seats its `SeatResolver` runs here, the
variants, and the routing graph its `auto` runs route by. Without `graph` they
route by `defaultGraph`, so a catalog whose seats that graph does not name
must carry its own or every pick fails `no_candidates`.

### SeatRouter.defaultVariants

| Id            | System text                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `change`      | "Edit the workspace to do what the task asks." "Prove the change with a check whose result is recorded before you finish." |
| `investigate` | "Read what the task needs and cite the files and lines you rely on." "Change nothing."                                     |
| `answer`      | "Reply only: the task needs an answer, not a change."                                                                      |
| `review`      | "Judge the diff you were given and cite each problem where it is." "Make no edits."                                        |

### SeatRouter.State

```ts
const State: Schema.Struct<{
  task: Schema.String
  flow: Schema.String
  description: Schema.String
  capabilities: Schema.Array<Schema.String>
}>
```

What Jev reads. Callers pass the task whole; `route` sends it as
`Judgement.task` carries it, both ends kept.

### SeatRouter.classifierFor, SeatRouter.edgeQuestions

```ts
const classifierFor: (
  variants: ReadonlyArray<Variant>,
  pinned: boolean
) => Classifier.Classifier<"seat/route", typeof State, Classifier.Questions>
```

The `seat/route` classifier: the `edgeQuestions` `phase`, `size`, `clarity`,
and `binary`, without `phase` when the caller pinned it, and `system`, a choice
over the variants with `systemInstructions`, asked only when there are at
least two. The same variants and pin return the same classifier.

### SeatRouter.Decision, SeatRouter.DecisionSchema

```ts
type Decision = {
  readonly seat: string
  readonly backups: ReadonlyArray<string>
  readonly panel?: AgentEvent.SeatPanel
  readonly variant: string | null
  readonly decidedBy: "jev" | "declared"
  readonly answers: Answers | null
  readonly latencyMs: number
  readonly candidates: ReadonlyArray<string>
  readonly asked: {
    readonly classifier: string
    readonly digest: string
    readonly questions: Readonly<Record<string, Schema.Json>>
    readonly state: Schema.Json
    readonly answers: Readonly<Record<string, AgentEvent.DecisionAnswer>>
    readonly usage?: Evaluator.Usage
  } | null
}
```

The route, the variant, and the graph's inputs. `candidates` are the seats that
were available. `asked.questions` is the wire form.

### SeatRouter.route

```ts
const route: (input: Input) => Effect.Effect<Decision, Seat.SeatUnrouted, Catalog>
```

`Input` is `{ declared, state, phase?, panel? }`. A seat other than
`Seat.auto` is kept with `decidedBy: "declared"`. Otherwise Jev answers the
edge questions, with `phase` taken from the input when given, and the route is
`fit` of `plan` over the catalog's seats. `panel: false`, for a caller that
does not fan out, routes a panel pick to its merger and its backups alone, so
no panel is recorded that does not run. An empty catalog, or a pick with
nothing available, fails as `no_candidates`.

### SeatRouter.mergePrompt

```ts
const mergePrompt: (
  task: string,
  answers: ReadonlyArray<readonly [seat: string, answer: string]>,
  failed: ReadonlyArray<string>
) => string
```

The merger's task: the task, each member's answer as `seat: answer`, and the
members that failed without one.

### SeatRouter.durable

```ts
const durable: (
  input: Input,
  key: { readonly executionId: string; readonly purpose: string }
) => Action.Action<typeof DecisionSchema, typeof Seat.SeatUnrouted, Catalog>
```

`route` as the sealed action `agent/route-seat`, keyed
`seat/route:${executionId}:${purpose}`. A replay is served the recorded
decision; a process that dies before it is recorded asks again. The key leaves
out the classifier digest, so editing a description does not re-route a run in
flight. A replay is served the recorded route, panel included.

### SeatRouter.events

```ts
const events: (
  decision: Decision,
  at: { readonly scope: string; readonly modelId: string }
) => ReadonlyArray<AgentEvent.AgentEvent>
```

`seat-routed`, with the route's `backups` and `panel`, and the reading's
`decision-settled` row (frame 0, acted); nothing for a declared seat.

### SeatRouter.variantText

```ts
const variantText: (variants: ReadonlyArray<Variant>, id: string | null) => ReadonlyArray<string> | undefined
```

The system text of the variant `id` names: `[]` for `null`, and `undefined` for
an id no variant has.

## QuotaPolicy

The classification half of quota-aware waits: it answers one question, "is
this refusal a wait, and until when?", and nothing else. The park itself
belongs to `AgentAction`. For the full behavior, see
[Park on quota refusals and limit model admission](./guides/quota-and-budgets.md).

### QuotaPolicy.QuotaClassifier and QuotaPolicy.Service

```ts
interface Service {
  readonly classify: (error: unknown, nowMillis: number) => Option.Option<Park>
}

class QuotaClassifier extends Context.Service<QuotaClassifier, Service>()(
  "@smthrs/agent/QuotaPolicy/QuotaClassifier"
)
```

Decides whether a failure is a quota wait. `now` is passed in rather than read:
the classifier is pure, so a caller inside a flow takes the instant from the
injected clock and a test states it outright.

### QuotaPolicy.Park and QuotaPolicy.ParkSource

```ts
const Park = Schema.Struct({
  wakeAt: Schema.Number,
  source: ParkSource
})

const ParkSource = Schema.Literals(["reset", "retry-after", "text", "default"])
```

One classified refusal: the absolute epoch instant the run may ask again, and
on whose authority. It is a schema rather than an interface because the
decision is recorded: a replayed body waits out the deadline the first pass
chose.

### QuotaPolicy.makeDefault, QuotaPolicy.layerDefault

```ts
const makeDefault: (config?: Config) => Service
const layerDefault: (config?: Config) => Layer.Layer<QuotaClassifier>
```

The production classifier. It classifies a `ModelError` whose code is
`rate_limited` or `quota_exceeded`, or whose HTTP status is 429 or 529, and decides
the deadline in order of how much the provider said: `resetAtEpochMillis`,
then `retryAfterMillis`, then a delay parsed out of the message text, then
`Config.defaultWaitMillis`. A deadline more than `Config.maxWaitMillis` away
answers `None` and the original `ModelError` propagates, because a run parked
for a day is indistinguishable from a run that hung. A deadline already past is
a park of zero, not a refusal to park.

A TERMINAL refusal never parks, however the deadline reads. `isTerminalRefusal`
names them: an exhausted balance (`quota_exceeded` with neither
`resetAtEpochMillis` nor `retryAfterMillis`, or HTTP 402), a bad key
(`authentication`, HTTP 401/403), a model or request the provider will refuse
again (`invalid_request`, `no_route`, `content_policy`, `context_overflow`,
`invalid_provider_output`, and the 4xx statuses), and the step fails on the
attempt that earned it with the provider's own message. A `quota_exceeded` that
DOES name a reset is a subscription window, and still parks. `rate_limited`,
HTTP 429 and HTTP 529 keep their bounded wait.

```ts
const isTerminalRefusal: (error: ModelError) => boolean
```

### QuotaPolicy.Config, QuotaPolicy.defaultWaitMillis, QuotaPolicy.maxWaitMillis

```ts
interface Config {
  readonly defaultWaitMillis?: number | undefined
  readonly maxWaitMillis?: number | undefined
}

const defaultWaitMillis = 60_000
const maxWaitMillis = 3_600_000
```

`defaultWaitMillis` is how long a refusal that names no deadline parks for.
`maxWaitMillis` is the longest wait a refusal may buy before it stays a
failure. A non-finite deadline or a NaN maximum refuses parking. An invalid
fallback does not prevent parking on an explicit finite provider deadline.

### QuotaPolicy.makeUnclassified, QuotaPolicy.layerUnclassified

```ts
const makeUnclassified: () => Service
const layerUnclassified: () => Layer.Layer<QuotaClassifier>
```

A classifier that classifies nothing, so every refusal stays a failure. This is
an explicit safety-policy decision, not a default: the recorder's independent
capacity-refusal floor still prevents those failures from becoming durable
sealed values.

### QuotaPolicy.parseDelay

```ts
const parseDelay: (message: string) => number | undefined
```

The delay a refusal's message names, in milliseconds, read from prose forms
such as "try again in 30 seconds", "retry-after: 2 minutes", and "resets in 1
hour". `undefined` means the text named none, which is not the same as naming
zero: the caller falls back to its configured default. Bare `Retry-After`
values must be complete seconds counts. Dates, clock times, grouped numbers
such as `3,600`, and unknown units such as `120ms` use the configured default
rather than a numeric prefix.

### QuotaPolicy.modelErrorOf

```ts
const modelErrorOf: (error: unknown) => Option.Option<ModelError>
```

The `ModelError` a failure is, or wraps. Walks the `cause` chain, up to eight
levels, and accepts a plain object with the right shape as well as a class
instance, because a failure that has been through a journal round trip is
decoded, not reconstructed.

### QuotaPolicy.quotaParkedEvent

```ts
const quotaParkedEvent = "flows.agent.quota-parked.v1"
```

The journal event one park writes.

### QuotaPolicy.defaultMaxParks

```ts
const defaultMaxParks = 8
```

The most times one ask parks before its refusal is reported. The bound is per
ask: a step that parks, answers, and is corrected starts again from zero.

### QuotaPolicy.current

```ts
const current: Effect.Effect<Service, never, QuotaClassifier>
```

Reads the classifier a composition explicitly provided. There is deliberately
no fallback: omitting the decision is a type error.

## Budget

What a run may spend across its model calls, and what happens when it has
spent it. Enforcement sits at the model boundary in `FlowEngineLike`, which
every model call passes through, so a step that assembles its own loop cannot
evade a budget declared for the run.

### Budget.Policy, Budget.TokenBudget, Budget.UsdBudget, Budget.LatencyBudget, Budget.OnExceeded

```ts
const OnExceeded = Schema.Literals(["fail", "warn", "skip-remaining", "park"])

interface Policy {
  readonly tokens?: TokenBudget | undefined
  readonly usd?: UsdBudget | undefined
  readonly latency?: LatencyBudget | undefined
}

interface TokenBudget {
  readonly max: number
  readonly onExceeded?: OnExceeded | undefined
}

interface UsdBudget {
  readonly max: number
  readonly onExceeded?: OnExceeded | undefined
}

interface LatencyBudget {
  readonly maxMillis: number
  readonly onExceeded?: OnExceeded | undefined
}
```

Everything one composition declares about spending. An empty policy is a real
policy: it accumulates usage and refuses nothing. A latency budget bounds when
a call may start, not how long one may take; cutting a call off is
`Agent.Options.modelCallMs`, a different budget. Its zero is the run's first
budget question and is durable, so a park or restart does not grant the run the
whole interval again. A zero ceiling refuses the first call, including an
evaluator reading, unless `onExceeded: "warn"` permits it. The ceiling counts active time only: time the run spends
suspended on an approval, a question, or a budget raise is recorded durably and
subtracted, including across a process restart. That includes a native module
execution suspended on a `HumanTask`, an approval, or a timer.

A `maxMillis: 0` ceiling refuses the first new call, including calls in the
same millisecond. An explicit `onExceeded: "warn"` permits the call with a
warning. Positive ceilings still admit a call exactly at the limit.

A USD budget admits calls as a token budget does, in dollars: each call costs
its `Pricing.cost`, the provider's reported charge or its usage at the rate
card with `Policy.prices` rows over it, and the largest call so far is the next
one's forecast. A call whose model has no price leaves the run's spend unknown,
so the next admission fails with `AccountingUnavailable` rather than counting
it free. A USD `park` asks for a raised `Envelope.budget.usd`, as a token park
asks for raised `tokens`.

`onExceeded` decides what running out means, and defaults to `fail`:

| Setting          | Behavior                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fail`           | The step fails with `BudgetExceeded { scope, used, max, next }`.                                                                                                                                                                               |
| `warn`           | A `flows.agent.budget-warning.v1` record is written and the call proceeds.                                                                                                                                                                     |
| `skip-remaining` | The budget latches. Every later model call in the run fails typed `skipped` without asking a provider.                                                                                                                                         |
| `park`           | The run parks with waiting reason `budget` and an approval request for a raised budget. Approving it resumes the run under the raised ceiling; denying it fails the call as `fail` does. Timeouts park too; see [RunawayGuard](#runawayguard). |

A flow sets it in frontmatter as `budget.onExceeded`, and `smthrs flow start`
sets it for one run with `--on-exceeded`, beside `--budget-tokens`,
`--budget-ms` and `--budget-usd`. A composition without `Budget.Parking`
treats `park` as `fail`.

### Budget.Budget and Budget.Service

```ts
interface Service {
  readonly reserveCall?: (
    request: ModelRequest.ModelRequest
  ) => Effect.Effect<string, AccountingUnavailable | HarnessError.HarnessError>
  readonly recordCall?: (
    receipt: string,
    usage: ModelEvent.Usage,
    settled: boolean
  ) => Effect.Effect<void, AccountingUnavailable>
  readonly check: (stepKey: string | undefined) => Effect.Effect<Verdict, AccountingUnavailable>
  readonly reserve: (stepKey: string) => Effect.Effect<Verdict, AccountingUnavailable, Scope.Scope>
  readonly admitReading: (stepKey: string) => Effect.Effect<Verdict, AccountingUnavailable>
  readonly record: (
    stepKey: string,
    usage: ModelEvent.Usage,
    modelId?: string,
    quality?: { readonly unreported?: true }
  ) => Effect.Effect<void, AccountingUnavailable>
  readonly usage: Effect.Effect<Usage, AccountingUnavailable>
  readonly usageOf: (runId: string) => Effect.Effect<Usage, AccountingUnavailable>
  readonly suspend: Effect.Effect<void, AccountingUnavailable>
  readonly resume: (at?: number) => Effect.Effect<void, AccountingUnavailable>
}

class Budget extends Context.Service<Budget, Service>()("@smthrs/agent/Budget")
```

- `reserveCall` and `recordCall` are an optional pair for a host that bills
  each physical provider invocation. A model step calls `reserveCall` before it
  opens each provider stream, including an in-step reissue, and saves the
  returned receipt, the call's final usage and whether the stream settled with
  the sealed answer. After sealing it calls `recordCall` for each receipt; a
  ledger failure there replays the receipts without another provider call. A
  failed unsealed call also reconciles its receipt. `recordCall` must be
  idempotent in its receipt. The receipt must hold no credentials. The host
  decides how to charge absent or partial usage. Supply both or neither.
- `check` previews admission without reserving capacity. A step
  the ledger has already counted proceeds, whatever the ceiling says, because
  its replay costs nothing. `undefined` gets the projection, because a call the
  ledger cannot recognize is a call the run has not made.
- `reserve` atomically admits a sealed key and holds its forecast until scope
  exit. Dispatch through this method, not a separate check-then-call sequence.
  All concurrent calls of a run must share one budget instance. Token
  forecasts are soft, not hard provider billing limits.
- `admitReading` admits a paid evaluator reading without a forecast: it
  refuses only once the ceiling is already spent (tokens at or past the
  maximum, latency or the UTC day exhausted, or a latch), under the same
  `onExceeded` policy, and reserves nothing. A counted key proceeds.
- `record` accounts finite non-negative usage, idempotently in its step key,
  priced under `modelId` when given, and replaces its reservation's estimate.
  `quality.unreported` marks the charge's usage incomplete, as a reissued step's
  aggregate is, so `usage` counts it in `unreported`. Failed/uncommitted writes remain
  retryable and block uncounted steps; retries must supply the same cost.
- `usage` is what the current run has spent.
- `usageOf` reads one named run's spend, from its live accumulator when this
  process is driving it and from its durable records when it is not.
- `suspend` and `resume` open and close the current run's suspension span,
  `resume` at `at` when given. The harness engine port calls `suspend` when it
  parks a frame and `resume` when it is built for the next drive; a native
  module execution calls them when it suspends and when it enters. Admission
  also closes an open span. A port or module execution whose `resume` was not
  recorded does no work: it retries the record at the instant it resumed and
  fails the run with `AccountingUnavailable` while it cannot, because an open
  span would subtract that work as parked time.

### Budget.Verdict and Budget.Usage

```ts
type Verdict =
  | { readonly _tag: "proceed" }
  | { readonly _tag: "warn"; readonly exceeded: BudgetExceeded }
  | { readonly _tag: "refuse"; readonly exceeded: BudgetExceeded; readonly failure: BudgetExceeded | Skipped }

interface Usage {
  readonly tokens: number
  readonly calls: number
  readonly largestCall: number
  readonly unreported?: number
}
```

The answer to "may this call be made", and what one run has spent so far.
`largestCall` is what the next call is projected to cost. `calls` counts
distinct model steps, replays included exactly once. `unreported` counts the
calls whose provider reported no usable token count (`Budget.reportsTokens`), so
`tokens` is then a lower bound on what the provider charged; it is absent when
every call reported one, and it survives recovery from the journal and the
spend ledger.

Before a positive cost is known, a reservation holds the full token allowance.
`BudgetExceeded.used` remains actual spend; its optional `reserved` field is
the forecast held by other in-flight calls. Usage reports exclude forecasts
but include actual spend whose journal write is still pending.

### Budget.make, Budget.layer

```ts
const make: (policy: Policy, options?: Options) => Effect.Effect<Service, ConfigurationError>
const layer: (policy: Policy, options?: Options) => Layer.Layer<Budget, ConfigurationError>
```

Builds a budget over one policy. One instance serves a whole composition: the
accumulator is keyed by execution id, so a layer built once above an engine
accounts every run it drives separately. Every accounted call writes a
`flows.agent.usage.v1` record on the journal's durable channel, and the run's
first decision writes its latency clock zero as a
`flows.agent.budget-started.v1` record; a budget entering a resumed run folds
both back before it decides anything.

Acquisition validates and snapshots configuration. Token ceilings must be
non-negative safe integers; latency ceilings finite non-negative milliseconds.
`maxRuns` and `recoveryEntries` must be positive safe integers. Invalid values
and unknown exceeded policies fail with `ConfigurationError`; omit a ceiling
for no limit. Later mutations to input objects do not affect the built service.

### Budget.Options, Budget.defaultMaxRuns, Budget.defaultRecoveryEntries, Budget.looseRunId

```ts
interface Options {
  readonly maxRuns?: number | undefined
  readonly recoveryEntries?: number | undefined
}

const defaultMaxRuns = 256
const defaultRecoveryEntries = 1_000_000
const looseRunId = ""
```

`maxRuns` bounds how many runs' tallies one budget keeps in memory; an evicted
run projects both its spend and its original latency zero back from its own
durable records the next time it asks. `recoveryEntries` bounds how many
journal entries one recovery reads before it fails closed: a recovery pages to
the end of the run's journal, so the bound is the point at which the budget
declares the ledger unreadable, not a stopping point. `looseRunId` names the
tally of calls recorded outside any run, held apart from the run map so no
bound evicts it.

### Budget.makeUnbounded, Budget.layerUnbounded

```ts
const makeUnbounded: () => Service
const layerUnbounded: () => Layer.Layer<Budget>
```

A budget that accounts nothing and refuses nothing. This is an explicit
decision to give up plan-envelope spending enforcement, never a production
default.

### Budget.policyFromEnvelope, Budget.layerFromEnvelope

```ts
const policyFromEnvelope: (
  envelope: ControlSchema.Envelope,
  options?: { readonly onExceeded?: OnExceeded | undefined }
) => Policy

const layerFromEnvelope: (
  envelope: ControlSchema.Envelope,
  options?: { readonly onExceeded?: OnExceeded | undefined }
) => Layer.Layer<Budget, ConfigurationError>
```

Turns an approved plan envelope into a policy or a layer: `budget.tokens`,
`budget.usd` and `budget.milliseconds` become the token, USD and latency
ceilings. A missing field is not a zero budget; it is no budget at all, so an
envelope that approves none of them produces an empty policy. The envelope's
`budget.onExceeded` wins over `options.onExceeded`, which is the composition's
default.

### Budget.Parking, Budget.raise, Budget.raisedBy

```ts
class Parking extends Context.Service<Parking, {
  readonly park: (exceeded: BudgetExceeded) => Effect.Effect<Parked, HarnessError.HarnessError>
  readonly guardsTimeouts: boolean
  readonly trip: (timeout: RunawayGuard.Timeout) => Effect.Effect<Parked, HarnessError.HarnessError>
  readonly admit: (
    subject: string
  ) => Effect.Effect<
    { readonly _tag: "proceed"; readonly continued: number } | { readonly _tag: "park"; readonly parked: Parked },
    HarnessError.HarnessError
  >
}>()("@smthrs/agent/Budget/Parking")

const raise: (budget: Envelope["budget"], exceeded: BudgetExceeded) => Envelope["budget"]
const raisedBy: (envelope: Envelope, raises: ReadonlyArray<Envelope["budget"]>) => Envelope
```

`Parking` is how a host that takes approvals parks a `park` budget.
`AgentSession` provides it: it registers a `budget/` approval request whose
envelope carries `raise`'s proposal, which is the exceeded ceiling raised to
cover what the run spent and holds, the refused call, and one more original
allowance, in whole tokens and milliseconds or dollars rounded up to the cent.
Its question names the raise, such as `Raise the USD budget from $1.00 to
$2.20?`. A resumed run spends against `raisedBy` of its card and every
approved raise, and recovers the spend it recorded before the park. Parked
time does not count against a latency ceiling, so an approved latency raise
admits the resumed call however long the park lasted.
The request's fact carries the guard's `incident`, so a restarted host re-parks
on and presents the facts the park was made on.

`guardsTimeouts` is true when the envelope's budget parks. `trip` parks the run
on a `RunawayGuard.Timeout` and `admit` answers work on a subject a timeout
may have parked; see [RunawayGuard](#runawayguard).

### Budget.current

```ts
const current: Effect.Effect<Service, never, Budget>
```

Reads the budget a composition explicitly provided. There is deliberately no
fallback.

### Budget.tokensOf

```ts
const tokensOf: (usage: ModelEvent.Usage) => number
```

The tokens one model call cost. The provider's total wins when present;
otherwise input and output are summed. Reasoning is already included in output.
Every supplied counter, including cache counters, must be finite and
non-negative even when a total is supplied. Malformed components return `NaN`:
they cannot cancel each other or be concealed by total precedence. `record`
refuses that value, leaves the tally unchanged, and blocks fresh admission until
the same step supplies a valid record. This validates reported usage; it does
not reconcile an invoice or recover usage a provider never reported.

### Budget.reportsTokens

```ts
const reportsTokens: (usage: ModelEvent.Usage) => boolean
```

Whether a call's usage carries a token count: a total, or both input and
output. `tokensOf` reads a missing counter as zero, so a call with no count
would look free; `record` marks it `unreported`, and `Usage.unreported` counts
such calls so a caller can charge them something else, such as a reserved
ceiling.

### Budget errors

```ts
class ConfigurationError extends Schema.TaggedError<ConfigurationError>()(
  "flows/agent/BudgetConfigurationError",
  { message: Schema.String }
)

class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()(
  "flows/agent/BudgetExceeded",
  {
    scope: Schema.Literals(["tokens", "usd", "latency", "daily"]),
    onExceeded: OnExceeded,
    used: Schema.Number,
    reserved: Schema.optional(Schema.Number),
    max: Schema.Number,
    next: Schema.Number,
    message: Schema.String
  }
)

class Skipped extends Schema.TaggedError<Skipped>()(
  "flows/agent/Skipped",
  { budget: BudgetExceeded, message: Schema.String }
)

class AccountingUnavailable extends Schema.TaggedError<AccountingUnavailable>()(
  "flows/agent/BudgetAccountingUnavailable",
  {
    phase: Schema.Literals(["record", "recover"]),
    runId: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown)
  }
)
```

- `ConfigurationError`: invalid configuration, rejected during budget acquisition.
- `BudgetExceeded`: a run that would exceed what it was approved for. `used` is
  actual spend, `reserved` is other in-flight forecasts, `max` is the soft
  admission ceiling, and `next` the projected cost of the refused call.
- `Skipped`: a model call refused because the run's budget already latched.
  Carries the `BudgetExceeded` it latched on, so the numbers are the ones the
  first refusal reported. Quarantine-compatible: a verdict no retry can change.
- `AccountingUnavailable`: the budget could not account a run, so it will not
  say what the run may spend. `phase` says which half broke: `record` is the
  write after a call, `recover` is the read a run makes before its first
  decision. The accounting fails closed because each of these is a run whose
  spend is unknown, not zero.

### Budget.neverRetrySkipped, Budget.nonRetryableTags, Budget.skippedTag

```ts
const skippedTag = "flows/agent/Skipped"
const nonRetryableTags: ReadonlyArray<string> = [skippedTag]
const neverRetrySkipped: (policy: RetryPolicy.RetryPolicy) => RetryPolicy.RetryPolicy
```

Adds the `Skipped` tag to a retry policy's non-retryable list, so a ladder that
would otherwise re-dispatch a skipped step gives up on the first refusal.

### Budget records

| Constant               | Value                             | Channel                                                                                                                             |
| ---------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `usageEvent`           | `flows.agent.usage.v1`            | Durable. Read back on resume; a write failure raises `AccountingUnavailable`. Payload schema: `UsageRecord` (`{ stepKey, spent }`). |
| `budgetStartedEvent`   | `flows.agent.budget-started.v1`   | Durable. The run's latency clock zero; the earliest recorded value wins. Payload schema: `BudgetStartedRecord` (`{ startedAt }`).   |
| `budgetSuspendedEvent` | `flows.agent.budget-suspended.v1` | Durable. Opens a suspension span; a second open span keeps the first start. Payload schema: `BudgetClockRecord` (`{ at }`).         |
| `budgetResumedEvent`   | `flows.agent.budget-resumed.v1`   | Durable. Closes the open suspension span. Payload schema: `BudgetClockRecord` (`{ at }`).                                           |
| `budgetWarningEvent`   | `flows.agent.budget-warning.v1`   | Lossy. Evidence only; nothing reads it back.                                                                                        |

A composition with no journal at all, such as the reference memory engine,
accounts within one process and recovers nothing across a restart.

## RunawayGuard

```ts
class Timeout extends Schema.TaggedError<Timeout>()("flows/agent/Timeout", {
  source: Schema.Literals(["model-call", "tool-call", "cell"]),
  subject: Schema.String,
  limitMillis: Schema.optional(Schema.Number),
  message: Schema.String
})

type Incident = typeof ControlFacts.GuardIncident.Type
const incident: (tripped: BudgetExceeded | Timeout, raised?: number) => Incident
const stopped: (facts: Incident) => HarnessError.HarnessError
const callLimitTag: "flows/agent/RunawayGuard/CallLimit"
const callLimitExceeded: (flow: string, limitMillis: number) => HarnessError.HarnessError
const layerFlowLimit: (
  flowName: string,
  limitMillis: number
) => Layer.Layer<FlowRuntime.FlowRuntime, never, FlowRuntime.FlowRuntime>
```

A run whose envelope budget sets `onExceeded: park` parks on every guard for
an operator's Continue or Stop, through `Budget.Parking`:

| Guard                                                                                    | Classification | `source`                   |
| ---------------------------------------------------------------------------------------- | -------------- | -------------------------- |
| A token, USD, or latency ceiling                                                         | `Runaway`      | `tokens`, `usd`, `latency` |
| A model call past `modelCallMs`, after its one overrun retry                             | `Stuck`        | `model-call`               |
| A tool call past its call limit, a command's own timeout, or a child await still running | `Stuck`        | `tool-call`                |
| A cell past its wall-clock limit                                                         | `Stuck`        | `cell`                     |
| One drive of a flow bounded by `layerFlowLimit`, past its limit                          | `Stuck`        | `tool-call`                |

Each park is one `budget/` approval request, with waiting reason `budget`,
whose `control.approval.requested` fact carries the exact `incident` facts
frozen when the guard tripped: `used`, `reserved`, `max`, and `next` in the
source's unit, the `message`, the timed-out `subject`, and the `allowance`
Continue authorizes. A restarted host re-parks on that request without
measuring again.

Approving is Continue. For a budget it raises the ceiling to the recorded
allowance; the ledger keeps every charge. For a timeout it authorizes one more
run of the operation under the same limit: a model call is re-issued under a
key of its own, and a tool call or cell runs again with its settled calls
replayed. The same operation timing out again asks again under a new request.
Denying is Stop: the resumed run fails with `stopped` before the operation
runs again, without calling the provider. A run whose budget does not park
keeps each timeout's own behavior: an exhausted model call fails the run, and
the cell reads a tool or cell timeout as a `timeout` call failure.

`layerFlowLimit` bounds a module flow a host runs as a step, which is not a
cell call and so is reached by neither the sandbox's call limit nor the
`tool-call` trip. Provided to the layer that registers the flow named
`flowName`, it admits each drive of an execution through `Budget.Parking` and
runs it under `limitMillis`; a drive past it parks the run with subject
`<flowName>:<executionId>`. Continue drives it again under a fresh limit with
its settled steps replayed, and Stop fails it before it runs again. A drive is
bounded, not the execution: time suspended on a person, an approval or a timer
is not charged. Under a budget that does not park, the flow runs unbounded.
The configured coding host bounds `coding/PreparePlan` by its project's
`limits.toolMs`.

`callLimitExceeded` is the failure a host's command bound ends a run with
(`callLimitMillis` on [`StandardFlows.shell`](#standardflowsshell) and
[`StandardFlows.tests`](#standardflowstests)): one `bash` or `test` command
ran `limitMillis` and was killed with its process group. It is a
`model_failed` `HarnessError` whose cause carries `callLimitTag`, so the run's
fault is `{ class: "policy", tag: callLimitTag }` and nothing retries past it.
Unlike a command's own `timeoutMs`, which the cell reads as a `timeout` call
failure, the bound ends the run whatever its budget says. A hosted coding host
sets the bound to five minutes; Smithers reads the fault as the turn's
`turn_timed_out`. A hosted turn's own 15 minutes start when it leaves the
queue for a box; a turn still queued 20 minutes after it was sent fails with
`box_busy` and never starts.

## EventSink

The host seam that watches one model-backed step while it runs. `AgentAction`
consumes the whole event stream itself to owe its caller one decoded value; a
provided sink is handed each event on the way past, and the step's answer,
correction budget, and failures are the same with a sink as without one.

With `FlowEngineLike`, model events reach the sink live, from inside the sealed
model-call boundary: each provider delta while the provider is still streaming,
and a transport retry as a `model-retried` event before the next attempt's
deltas. A replay emits the recorded events again without calling the provider.

### EventSink.Service and EventSink.EventSink

```ts
interface Service {
  readonly emit: (event: AgentEvent.AgentEvent) => Effect.Effect<void>
}

class EventSink extends Context.Service<EventSink, Service>()("@smthrs/agent/EventSink")
```

The method cannot fail: a host's rendering is not the run's business. One
constraint governs an implementation: `emit` runs inside the frame that
produced the event, and that frame holds the engine's write transaction. A sink
pushes onto a queue, writes to a socket, or resolves a deferred; a sink that
waits on a durable write stalls the run.

### EventSink.make, EventSink.layer, EventSink.makeNoop, EventSink.layerNoop

```ts
const make: (implementation: Service) => Service
const layer: (implementation: Service) => Layer.Layer<EventSink>
const makeNoop: (overrides?: Partial<Service>) => Service
const layerNoop: (overrides?: Partial<Service>) => Layer.Layer<EventSink>
```

Builds or provides a sink from an implementation. The noop forms drop every
event, which is what a composition that provides no sink already does, written
down so a test can provide the absence explicitly. The service is optional:
`AgentAction` resolves it with `Effect.serviceOption`.

## StandardFlows

The built-in host capabilities, expressed as ordinary executable flows. There
is no `ctx.fs`, no `ctx.shell`, no `ctx.memory`, and no `ctx.wait`: a cell
finds a flow in `ctx.flows` and calls it. Each helper pairs a declaration that
already exists with the handler that already exists, and takes the `Context`
the host built, because a handler's requirements are the host's to supply.

Bindings explicitly publish host-authored refusal messages through
`FlowBinding.Options.publicError`. Shell, test, and search errors with codes
`command_failed` or `request_failed` remain opaque because their messages can
carry process diagnostics. A `timeout` publishes fixed text: "The command timed
out." A `bash` timeout keeps what the command printed before it was stopped
and says so: "The command timed out; error.output holds what it printed before
it was stopped." The streams themselves travel as the call's `error.output`
(`StdError.PartialOutput`), beside the message, never inside it. A command the operating system refused for the size of its arguments
(`E2BIG`) is the caller's own input: it fails with `invalid_input` and fixed
text naming the cause and the fix, never the command line. Search `invalid_pattern` errors use fixed corrective text because native
search can return raw stderr. The portable validator's specific reason is
deliberately omitted too, since both sources share that error code. Custom
services must keep all other refusal messages suitable for cells and journals;
diagnostic causes are never selected.

Shell and test bindings publish only the standard library's closed error-code
set in settlement metadata through `failureKinds`. Custom bindings must declare
their own fixed public tags and codes; undeclared classifications stay opaque,
independently of the message selected by `publicError`.

### StandardFlows.filesystem

```ts
const filesystem: (
  services: Context.Context<FileSystem.FileSystem | Path.Path>,
  search?: Search.Search,
  options?: { readonly remote?: boolean }
) => FlowBinding.Source
```

The standard filesystem capabilities, all seven bound: `read`, `write`,
`edit`, `apply_patch`, `ls`, `glob`, and `grep` from
[`@smthrs/std`](/api/std). The search implementation defaults to
`PortableSearch.make(services)`.

`remote: true` says `services` act on a tree this host does not hold, such as a
container's or a sandbox machine's. The host can neither snapshot that tree
around a write nor measure it under a read, so every flow is bound
`irreversible`: no write runs inside a host snapshot that could not restore it,
and no read is answered from an earlier call's record. Inputs, outputs, and
failures are unchanged. A host sealed to a container binds its file flows this
way, with `RemoteSearch` as the search.

### StandardFlows.shell

```ts
const shell: (
  services: Context.Context<ChildProcessSpawner.ChildProcessSpawner | Path.Path>,
  container?: Container.Container,
  options?: {
    readonly sealedTo?: string | undefined
    readonly sealedCwd?: string | undefined
    readonly terminal?: "agent" | undefined
    readonly callLimitMillis?: number | undefined
  }
) => FlowBinding.Source
```

Shell execution as one ordinary flow, `bash`. The container transport defaults
to `Container.makeCommand()`, the docker or podman CLI; a composition that
supplies none refuses a containerised call. A command that names no `stdin`
reads `/dev/null`, so a command that waits on input ends at once.

`options.sealedTo` restricts execution to one container: a call that names no
container runs there, in `options.sealedCwd` when it names no `cwd`, and a
call that names another container fails with `outside_container`.
`options.terminal`
(since 1.0.0) accepts `"agent"` and fails with `provider_unavailable` until
registered PTY execution and card evidence are available. It never falls back
to container execution.

`options.callLimitMillis` (since 1.0.0) is the host's bound on one command. A
longer or absent `timeoutMs` is lowered to it. A command it stops is killed
with its whole process group and fails the run with
[`RunawayGuard.callLimitExceeded`](#runawayguard) instead of answering the
cell. A shorter `timeoutMs` the cell chose stays the cell's own timeout.

### StandardFlows.tests

```ts
const tests: (
  services: Context.Context<
    ChildProcessSpawner.ChildProcessSpawner | Evaluator.Evaluator | TestRunner.TestRunner
  >,
  options?: { readonly callLimitMillis?: number | undefined }
) => FlowBinding.Source
```

`options.callLimitMillis` bounds one suite run as it bounds a `bash` command:
a given `timeoutMs` is lowered to it, and a run it stops fails the run with
`RunawayGuard.callLimitExceeded`. The host lowers the declared runner's own
`timeoutMs` to the bound as well.

The project's own test runner as one ordinary flow. A host that has no
runner binds `TestRunner.layerNoop` and the flow says so when it is called. The
`Evaluator` is what the flow attributes a non-zero exit with: Jev answers
whether the run failed about the code or about the command it was handed, so a
host binds an evaluator on a subscription seat, and a judge that does not
answer fails the call.

### StandardFlows.memory, StandardFlows.recallFlow, StandardFlows.JudgedRecallOutput

```ts
interface MemoryScope {
  readonly policy: WithMemory.Policy
  readonly provenance?: MemoryStore.Provenance | undefined
}

const hostWide: "host-wide"

const memory: (
  services: Context.Context<MemoryStore.MemoryStore | Recall.Recall>,
  scope: MemoryScope | typeof hostWide
) => FlowBinding.Source
const memory: (
  services: Context.Context<MemoryStore.MemoryStore | Recall.Recall>,
  judge: Context.Context<Evaluator.Evaluator>,
  scope: MemoryScope | typeof hostWide
) => FlowBinding.Source

const JudgedRecallOutput: Schema.Struct<{
  rows: typeof MemoryFlows.RecallOutput
  withheld: Schema.Array<Schema.Struct<{ key: Schema.String; digest: Schema.String; p: Schema.Number }>>
  unjudged: Schema.optional<Schema.Struct<{ reason: typeof AgentEvent.UnjudgedReason; detail: Schema.String }>>
}>
```

Durable memory as two ordinary flows: `remember` from
[`@smthrs/memory`](/api/memory), and `recall`. Given a `judge`, `recall` is
`recallFlow`, the memory recall filtered by `Relevance`: it asks `judge` which
rows the query does not need and returns the rest in `rows`. A row is withheld
only at `Relevance.withholdAt`, and is listed in `withheld` by key, digest and
probability. When Jev cannot answer, every row is kept and `unjudged` says
why. The reading is journaled into the calling run through
`AgentEvent.Journal`: its `decision-settled` rows and a `relevance-settled`
row with source `recall`, or its `decision-unjudged` row. Nothing recalled
asks nothing. Without a judge, `recall` answers the recalled rows.

Every composition names its scope. With `StandardFlows.hostWide`, a call
reaches any bank it names; a composition that names no scope binds nothing and
fails with `assembly_failed`. With a `MemoryScope`, both flows are bound
through `WithMemory.withMemory` and `Flows.handlersFor`: a bank outside
`policy.banks` fails with `invalid_namespace` before any I/O, a recall
naming no bank reads the policy namespace, and `recall: "none"` and
`retain: "never"` behave as the memory package defines them. `remember` still
requires a bank, so tell the model its bank (`<kind>-<id>`). `provenance` is
recorded on every remembered fact. The policy and provenance are the scope's
declaration identity, so give each run its own `provenance.runId` and keep it
across that run's resumes: a sealed recall recorded under one scope never
answers another. A policy that does not decode binds nothing, and composing
the catalog fails with `assembly_failed`.

### StandardFlows.clock

```ts
const clock: (
  services: Context.Context<
    (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | FlowRuntime.FlowInstance
  >,
  options?: { readonly maxSeconds?: number | undefined }
) => FlowBinding.Source
```

A durable wait as one ordinary flow, `wait`. The sleep is the engine's
`DurableClock`, so a replay does not re-wait. The clock's name is the call
identity, not the duration, so two waits of equal length in one cell stay
distinct. `maxSeconds` may only lower the ceiling: a non-finite or larger value
is clamped to `defaultMaxWaitSeconds`, and a value at or below zero means "no
waiting". A wait past the ceiling is refused with a catchable message naming
the host's ceiling. This is the one helper whose context is the engine; nothing
in `Agent` imports it.

### StandardFlows.waitFlow, StandardFlows.WaitInput, StandardFlows.WaitOutput, StandardFlows.defaultMaxWaitSeconds

```ts
const defaultMaxWaitSeconds = 3_600

const WaitInput = Schema.Struct({
  seconds: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.optional(Schema.String)
})

const WaitOutput = Schema.Struct({ waitedSeconds: Schema.Number })

const waitFlow: /* Flow "wait", effects tier "irreversible" */
```

The durable wait declaration and its schemas. One hour is the default ceiling:
long enough for an intentional backoff, short enough that a parked run remains
distinguishable from one that hung.

### StandardFlows.approval, StandardFlows.Asker, StandardFlows.askFlow, StandardFlows.askerNoop

```ts
interface Asker {
  readonly ask: (
    input: typeof AskInput.Type
  ) => Effect.Effect<typeof AskOutput.Type, HarnessError | ApprovalUnavailable>
}

const approval: (asker: Asker) => FlowBinding.Source
const askerNoop: () => Asker
```

Human approval as one ordinary flow, `ask`. The port is one method, because a
host with nobody to ask must refuse honestly rather than fake an answer:
`askerNoop` refuses with `ApprovalUnavailable`, which the cell may catch. A host
that wants the run to wait for a person fails with a `HarnessError` carrying a
`Permission.PermissionRequired`, or gates the call in `Agent.Options.authorize`.

### StandardFlows.AskInput, StandardFlows.AskOutput

```ts
const AskInput = Schema.Struct({
  question: Schema.String,
  options: Schema.optional(Schema.Array(Schema.String)),
  to: Schema.optional(Schema.Literals(["parent", "person"]))
})

const AskOutput = Schema.Struct({
  answer: Schema.String,
  approved: Schema.Boolean
})
```

`to` says who answers. `parent`, the default, is the agent that started this
one, escalating toward the person; `person` skips the agents. A host with no
agent above the run asks the person either way.

### StandardFlows.ApprovalUnavailable

```ts
class ApprovalUnavailable extends Schema.TaggedError<ApprovalUnavailable>()(
  "@smthrs/agent/StandardFlows/ApprovalUnavailable",
  { message: Schema.String }
)
```

A host that has nobody to ask. Separate from `HarnessError` on purpose: this is
a refusal the agent can see and route around, turned into an ordinary catchable
call failure.

### StandardFlows.coreSources

```ts
const coreSources: ReadonlyArray<string>
```

The source names of every helper above and of `ChildFlows.source`. A judged
run's run-start relevance reading never judges a flow bound by one of these
sources or by `Agent.Options.pinnedSources`.

## ChildFlows

Detached child agents as three ordinary flows. There is no `ctx.spawn`, no
`ctx.send`, and no `ctx.await`: a cell delegates the way it does anything else.
Attached children need nothing here; a dynamic or markdown flow called with
`ctx.call` already runs inside its own durable boundary.

### ChildFlows.source

```ts
const source: (children: Children) => FlowBinding.Source
```

Detached child lifecycle as three ordinary flows, bound over the injected
`Children` port: `agent/spawn`, `agent/send`, and `agent/await`, all at the
`irreversible` tier.

### ChildFlows.sourceName

```ts
const sourceName: "agent/children"
```

The name of the source `ChildFlows.source` returns.

### ChildFlows.Children

```ts
interface Children {
  readonly spawn: (input: typeof SpawnInput.Type) => Effect.Effect<typeof SpawnOutput.Type, HarnessError | ChildError>
  readonly send: (input: typeof SendInput.Type) => Effect.Effect<typeof SendOutput.Type, HarnessError | ChildError>
  readonly await: (input: typeof AwaitInput.Type) => Effect.Effect<typeof AwaitOutput.Type, HarnessError | ChildError>
}

const Children: Context.Service<Children, Children>
```

The narrow child-run port a host supplies. `EngineChildren` is the durable
implementation over an engine.

### ChildFlows.makeNoop

```ts
const makeNoop: (overrides?: Partial<Children>) => Children
```

A child port that refuses every operation with
`ChildError { code: "unsupported" }`, whose refusal the cell can see and route
around.

### ChildFlows.ChildError

```ts
class ChildError extends Schema.TaggedError<ChildError>()(
  "@smthrs/agent/ChildFlows/ChildError",
  {
    code: Schema.Literals(["unsupported", "not_found", "failed", "still_running"]),
    message: Schema.String,
    /** How long a `still_running` await waited, in milliseconds. */
    limitMillis: Schema.optional(Schema.Number)
  }
)
```

A child lifecycle refusal the agent can see. Separate from `HarnessError` on
purpose: an unsupported operation or a child that failed is data the cell may
catch, while a `HarnessError` is a park or an abort the cell must never
swallow.

### ChildFlows flow declarations and schemas

| Export                                   | Declaration                                                                                                                                                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spawnFlow`, `SpawnInput`, `SpawnOutput` | `agent/spawn`: start a child agent and return its id without waiting. Input `{ flow, input?, label? }`; the label is the child's identity within the run, so two concurrent children of one flow need two labels. Output `{ child }`. |
| `sendFlow`, `SendInput`, `SendOutput`    | `agent/send`: send a steering message to a running child. Input `{ child, message }`. Output `{ delivered }`.                                                                                                                         |
| `awaitFlow`, `AwaitInput`, `AwaitOutput` | `agent/await`: wait for a child to finish and return its output. Input `{ child }`. Output `{ child, output }`.                                                                                                                       |

## EngineChildren

The durable implementation of `ChildFlows.Children`: detached children as real
runs. It touches three services and no more: `FlowRuntime`, `RunStore`, and
`Control`.

### EngineChildren.make, EngineChildren.layer

```ts
const make: (
  options: Options
) => Effect.Effect<
  ChildFlows.Children,
  never,
  Control | (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | RunStore.RunStore
>

const layer: (
  options: Options
) => Layer.Layer<
  ChildFlows.Children,
  never,
  Control | (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | RunStore.RunStore
>
```

Builds or provides the durable child port:

- `spawn` starts the named flow as a run of its own, linked to the caller
  through the engine's parent-edge table and spawned with the result discarded,
  which records `onParentExit: "detach"` so the child outlives its parent. It
  answers once the child's run row exists. The start budget includes storage
  reads and interrupts stalled admission. Only omitted input defaults to `{}`;
  explicit `null` reaches the child's payload schema unchanged. Detached
  execution diagnostics are redacted before logging.
- `await` reads the child's settled result out of the run store, so it works
  from a different engine, a different process, and a later incarnation. It
  parks the caller on durable timers between checks inside a flow. A sealed
  invocation deadline survives replay, including process restart. Outside a
  flow, host collectors poll in memory. Runtime polling and state decoding
  failures are catchable `ChildError { code: "failed" }` failures.
- `send` steers the child through `Control.steer`, naming the message with the
  calling step's canonical key so a re-driven round delivers it once. The
  message carries a timestamp read inside a sealed step, so a re-drive submits
  the same bytes. `Accepted` and `AlreadyApplied` receipts answer
  `delivered: true`; every other receipt fails the call.

`await` and `send` are bound as tools whose `child` is a string the cell
writes, so both are restricted to the calling run's own children. A call made
inside a run may name only ids in that run's child namespace, `childExecutionId`
of its own execution id; anything else is `ChildError { code: "not_found" }`,
whether or not such a run exists. A call made outside any run is the host
collecting a child of its own over the run store and control plane it already
holds, and is not restricted.

### EngineChildren.Options

| Field          | Type                      | What it decides                                                                                                                                                     |
| -------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flows`        | `ReadonlyArray<Flow.Any>` | The flows a child may run, by `_tag`. Anything else is `ChildError { code: "not_found" }`. Registering the flow with the runtime is separate and still required.    |
| `pollInterval` | `Duration.Input`          | How long `await` waits before re-reading an unsettled child, and how long `spawn` waits between checks for the child's run row. Defaults to 250 ms.                 |
| `startTimeout` | `Duration.Input`          | How long `spawn` waits for the child's run row before reporting the child never started. Defaults to 30 seconds.                                                    |
| `awaitTimeout` | `Duration.Input`          | How long `await` polls an unsettled child before answering `ChildError { code: "still_running" }`, when the call names no `timeoutSeconds`. Defaults to 10 minutes. |

`spawn` owns its startup fiber until the row is confirmed. Timeout, store
failure, and cancellation interrupt and join it before returning failure.

A run store that cannot answer is `ChildError { code: "failed" }`, logged with
its cause, never `not_found` and never a defect.

### EngineChildren.childExecutionId

```ts
const childExecutionId: (parentExecutionId: string, label: string) => string
```

The execution id a labelled child runs under:
`child-v2:<parent length>:<parent><label length>:<label>`. Lengths count JavaScript
UTF-16 code units. Both components are delimited, including labels containing
`/child/`. Treat the returned id as opaque.
Derived rather than minted, so a parent that is re-driven spawns the same child
rather than a second one. A label names one flow and one input. `spawn` under a
label a child already holds answers that child when the flow and the input are
the same, and fails `failed` when either differs: the new work was not
started, and it needs a label of its own.

### EngineChildren.ChildState

```ts
const ChildState = Schema.Struct({
  flowName: Schema.String,
  payload: Schema.optionalKey(Schema.Unknown)
})
```

What this port reads out of a child run's state document. `flowName` is the
flow the child is running, because `FlowRuntime.poll` addresses an execution by
declaration and a cell only ever has the child's id. `payload` is the input the
child was admitted with, as the flow's identity snapshot, which `spawn` compares
to refuse a label that already names other work. A runtime that records no
`payload` is compared by flow name alone.

## CellPlugin

Cell-harness hooks hosted by the shared plugin kernel from
[`@smthrs/plugin`](/api/plugin). This module augments the kernel's open hook
catalog with four dispatch points and resolves a cell host's plugin list for
the harness target.

### The hooks

Registered on `FlowsHooks` by module augmentation:

| Hook               | Kind      | What it transforms                                                                                                                                                             |
| ------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cellRegistry`     | waterfall | The one registry used for disclosure and call resolution.                                                                                                                      |
| `cellFlows`        | waterfall | The executable flow bindings the host composes. The last handler's array is both the descriptors disclosed to the model and the implementations the boundary resolves against. |
| `cellMonitors`     | waterfall | The monitors the supervisor scores, after `Monitor.defaults()` and `supervisor.monitors`. The result is validated before the first frame.                                      |
| `cellModelRequest` | waterfall | A provider-neutral request, immediately before its sealed model step. A plugin may rewrite what is asked; it does not change how long the run waits for the answer.            |

### CellPlugin.hooks

```ts
const hooks: /* engineHooks plus the four cell waterfalls, frozen */
```

The runtime hook catalog supplied when the plugin kernel resolves for a cell
host.

### CellPlugin.make

```ts
const make: (
  input?: PluginInput<FlowsHooks>,
  config?: FlowsConfig
) => Effect.Effect<Kernel.Kernel<FlowsHooks>, PluginError>
```

Resolves a cell host's plugin list through the shared kernel, for the harness
target.

### CellPlugin.registry, CellPlugin.flows, CellPlugin.monitors, CellPlugin.modelRequest

```ts
const registry: (plugins: Plugins.Service<FlowsHooks>, initial: Registry.Registry) => ...
const flows: (plugins: Plugins.Service<FlowsHooks>, initial: ReadonlyArray<FlowBinding.Binding>) => ...
const monitors: (plugins: Plugins.Service<FlowsHooks>, initial: ReadonlyArray<Monitor.Monitor>) => ...
const modelRequest: (plugins: Plugins.Service<FlowsHooks>, initial: ModelRequest.ModelRequest) => ...
```

Run the four ordered waterfalls.

### CellPlugin.fromBindings

```ts
const fromBindings: (options: {
  readonly name: string
  readonly bindings: ReadonlyArray<FlowBinding.Binding>
  readonly enforce?: "pre" | "post" | undefined
  readonly apply?: Apply | undefined
}) => FlowsPlugin<FlowsHooks>
```

The one-liner for authoring a harness plugin that contributes executable flows.
Ordering, `apply` filtering, and the config waterfall are the kernel's,
unchanged; a plugin that needs to transform other plugins' flows writes the
`cellFlows` hook itself.

### CellPlugin.identity

```ts
const identity: (
  layers: ReadonlyArray<string>,
  plugins: Plugins.Service<FlowsHooks>,
  config: ResolvedConfig
) => Effect.Effect<string, PluginError>
```

Computes the order-sensitive identity of a resolved host composition, as
`flows/cell-composition/v1:<digest>`. Plugin and layer order can change request
and registry semantics, so the ordered declarations and resolved config are
folded into one digest inside the otherwise set-like layer material.

## SmithersPlugin

A cell plugin that teaches an agent Smithers itself. It uses the two
`CellPlugin` hooks above and adds no `ctx` global: a cell reaches its flows
with `ctx.call`, like every other capability.

```ts
import { SmithersPlugin } from "@smthrs/agent"

agent.run({ ...options, plugins: [SmithersPlugin.make(ports)] })
```

| Flow               | Needs `ports` | What it does                                                                       |
| ------------------ | ------------- | ---------------------------------------------------------------------------------- |
| `smithers.guide`   | no            | Returns `knowledge` for `{ topic?: "packages" \| "cli" \| "authoring" \| "all" }`. |
| `smithers.flows`   | yes           | Lists the project flows a model may start.                                         |
| `smithers.run`     | yes           | Requests a run `{ id, flow, input? }` and returns its receipt at once.             |
| `smithers.inspect` | yes           | Reads one run's status, steps, and result without waiting.                         |

### SmithersPlugin.make

```ts
const make: (ports?: Ports) => FlowsPlugin<FlowsHooks>
```

The plugin, named `smithers`, applied to the harness target. `cellFlows`
appends the flows above; a name already in the catalog fails catalog assembly
instead of being shadowed. `cellModelRequest` appends `brief` to the system
prompt once.

### SmithersPlugin.Ports

```ts
interface Ports {
  readonly list: () => unknown
  readonly run: (request: { id: string; flow: string; input?: { [key: string]: Schema.Json } }) => unknown
  readonly inspect: (id: string) => unknown
}
```

The host's own run path. Each port returns data or a promise of it; the flow
returns it as plain JSON. Ports retain their receiver. Thrown errors, rejected
promises, and serialization failures become opaque call failures; host exception
text never enters the model-visible result or the flow-call failure record.
The model chooses every `id` and `flow`, so the host scopes them: `inspect`
answers only runs this session may read, and `run` refuses flows that are not
model-invocable and routes the launch through the host's own approval.

### SmithersPlugin.knowledge, SmithersPlugin.brief, SmithersPlugin.guide

`knowledge` holds `packages`, `cli`, and `authoring` facts, each
`{ name, about }`. `brief` is the short system teaching and names every
top-level CLI verb in `knowledge.cli`, including `smthrs approvals`. `guide` is the
`smithers.guide` binding; `flows(ports?)` returns every binding `make`
contributes. `Topic` is the guide's topic schema and `name` is `"smithers"`.

## PromoteFlows

Saving a flow returns its written files even when registry refresh fails, with
an optional `warning` naming the failure code. A failed refresh logs and annotates
that code without including registry error text. Model descriptions are omitted
from span attributes; validated flow ids identify the save.

Turning the script the model just ran into a saved flow, as two ordinary flows.
For the walkthrough, see [Save the script a run wrote as a flow](./guides/promote-flows.md).

### PromoteFlows.source

```ts
const source: (
  services: Context.Context<CellHistory.CellHistory | FlowStore.FlowStore>,
  options?: Options
) => FlowBinding.Source
```

Promotion as two ordinary flows:

- `flows/show-script` hands the model its own turn back: the source of every
  cell it executed, in order, plus the rules a saved flow has to follow and the
  file skeleton to fill in. It reads the `CellHistory` the controller records
  into, so a host that keeps no history reports an empty script.
- `flows/write-flow` takes the three files that come back and writes them
  through a `FlowStore`. When a `Registry` is in context it is refreshed
  afterwards. Pass that same registry to `Agent.run`: a successful refresh
  makes the saved model-invocable flow visible and callable next frame. Each
  frame journals its descriptor snapshot for replay. The id is validated before
  the store is asked, so a bad id is never misread as "nowhere to save".

### PromoteFlows.Options

| Field           | Type     | What it decides                                     |
| --------------- | -------- | --------------------------------------------------- |
| `bestPractices` | `string` | Replaces the rules a saved flow has to follow.      |
| `template`      | `string` | Replaces the `flow.ts` skeleton the model fills in. |

### PromoteFlows.bestPractices, PromoteFlows.flowTemplate

The house rules and the `flow.ts` skeleton `flows/write-flow` expects back. A
host whose flows are laid out differently replaces both through `Options`.

### PromoteFlows flow declarations and schemas

| Export                                                                        | Declaration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `showScriptFlow`, `ShowScriptInput`, `ShowScriptOutput`                       | `flows/show-script`: return the source of every cell this turn has executed, plus the rules and the skeleton. Input `{ bestPractices? }` (extra guidance appended after the house rules). Output `{ cells, bestPractices, template }`.                                                                                                                                                                                                                                                                       |
| `writeFlowFlow`, `writeFlowCapabilities`, `WriteFlowInput`, `WriteFlowOutput` | `flows/write-flow`: write `flow.ts`, `flow.e2e.ts`, and the fixture under `.smithers/flows/<id>/`. Input `{ id, flowSource, testSource, fixtureJson }`; the description is declared in `flowSource`. Output `{ files, warning? }`, the root-relative paths written and a warning if the registry refresh failed after saving. Declares `writes: [".smithers/flows/**"]` and `capabilities: writeFlowCapabilities` (`["fs:write:/.smithers/flows/**"]`), so a run whose envelope lacks that write is refused. |

## FlowStore

Where a saved flow's files land: one contract a checkout, a browser host, and
a test all satisfy, so `PromoteFlows` never learns which one it is talking to.

### FlowStore.Service and FlowStore.FlowStore

```ts
interface Service {
  readonly write: (id: string, files: Record<string, string>) => Effect.Effect<WriteResult, FlowStoreError>
  readonly list: () => Effect.Effect<ReadonlyArray<SavedFlow>, FlowStoreError>
}

class FlowStore extends Context.Service<FlowStore, Service>()("@smthrs/agent/FlowStore")
```

`write` keys files by their root-relative paths and reports them back
unchanged. `list` answers every flow the store holds, by id.

### FlowStore.SavedFlow, FlowStore.WriteResult

```ts
interface SavedFlow {
  readonly id: string
  readonly files: ReadonlyArray<string>
}

interface WriteResult {
  readonly files: ReadonlyArray<string>
}
```

### FlowStore.makeFileSystem, FlowStore.layerFileSystem

```ts
const makeFileSystem: (fs: FileSystem.FileSystem, path: Path.Path, root: string) => Service
const layerFileSystem: (root: string) => Layer.Layer<FlowStore, never, FileSystem.FileSystem | Path.Path>
```

A store over a directory on the host filesystem. Before creating directories,
it validates every path with the injected `Path` service. Absolute paths,
paths that resolve outside the root (including Windows backslash traversal),
root directory targets, and overlapping file paths are refused. Symbolic links
below the root are refused with `FlowStoreError { code: "invalid_path" }`.

Writing requires the kernel's descriptor-relative, no-follow filesystem host
extension, or a genuinely isolated filesystem. Plain path-based hosts fail
with `unsupported`. Publication, backups, rollback and cleanup use a view
pinned to the root; concurrent replacement of a parent cannot redirect writes.
Cleanup failure retains staging, logs a warning, and preserves the original
publication result.

Writes to the same resolved root are serialized within this process, including
across store instances and saves of the same flow.
Each save stages all new files and copies of existing files in a temporary
directory inside the root. Each target is then replaced by an atomic rename.
A publication failure restores replaced files and removes newly published
files. Staging is cleaned on failure or interruption; interruption during
publication waits for the full set to be installed or restored. If rollback
also fails, the error reports the directory where recovery files are retained.

Individual renames are atomic. External readers can observe the file set
between renames. This does not provide crash recovery or coordinate writers
in other processes.
`PromoteFlows` writes `<root>/.smithers/flows/<id>/{flow.ts,flow.e2e.ts,fixtures/<id>.json}`.

### FlowStore.makeMemory, FlowStore.layerMemory

```ts
const makeMemory: (written?: Map<string, string>) => Service
const layerMemory: (written?: Map<string, string>) => Layer.Layer<FlowStore>
```

A store over an in-memory map, keyed by path. The map is the caller's, so a
test writes through the store and reads the bytes back without a filesystem.
Every key must be a file path under `.smithers/flows/<id>/` with no empty, `.`, or `..`
segment; otherwise the whole write fails with
`FlowStoreError { code: "invalid_path" }` before any key is stored.

### FlowStore.makeNoop, FlowStore.layerNoop

```ts
const makeNoop: (overrides?: Partial<Service>) => Service
const layerNoop: (overrides?: Partial<Service>) => Layer.Layer<FlowStore>
```

A store that saves nothing, refusing with
`FlowStoreError { code: "unsupported" }` and a message the model can read.

### FlowStore.validateId, FlowStore.idPattern

```ts
const idPattern = /^[a-z][a-z0-9-]*$/
const validateId: (id: string) => Effect.Effect<void, FlowStoreError>
```

Refuses an id no flow directory could be named. The store is the last place an
id is still text: every path a write builds comes from it, so the check runs
before any of them are built, and `../escape` is refused as a bad id rather
than caught as a surprising write outside the root.

### FlowStore.FlowStoreError, FlowStore.FlowStoreErrorCode

```ts
const FlowStoreErrorCode = Schema.Literals(["invalid_id", "invalid_path", "write_failed", "unsupported"])

class FlowStoreError extends Schema.TaggedError<FlowStoreError>()(
  "@smthrs/agent/FlowStore/FlowStoreError",
  { code: FlowStoreErrorCode, message: Schema.String, cause: Schema.optional(Schema.Unknown) }
)
```

Every message is written for the model that will read it back as a call
failure, because the cell that asked to save a flow is the only thing that can
correct the id or reissue the write.

## FlowEngineLike

The production `EngineLike` binding: the harness engine port executed on the
durable flow engine from [`@smthrs/engine`](/api/engine). Not to be confused
with the `FlowEngineLike` that [`@smthrs/testing`](/api/testing) exports, which
adapts the same engine to that library's conformance contract for engine
implementations; the two share a backing engine and nothing else. For the port
mapping and the key rules, see [The engine port](./concepts/engine-port.md).

### FlowEngineLike.make, FlowEngineLike.layer

```ts
const make: (
  options: Options
) => Effect.Effect<
  EngineLike.EngineLike,
  never,
  (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | FlowRuntime.FlowInstance | Budget.Budget | QuotaPolicy.QuotaClassifier
>

const layer: (options: Options) => Layer.Layer<EngineLike.EngineLike, never, ...>
```

Constructs or provides the durable harness engine port. `FlowInstance` is
per-execution, so this must be built inside a running flow body. The captured
services are supplied back to every activity, which is what keeps the port's
streams requirement-free the way `EngineLike` declares them.

The port implements `EngineLike.resolve`: it returns the request unchanged and
the `routeId` and `protocolId` of the `Route.PreparedRequest` its
`RouteResolver` prepares, which exists before any credential is signed on. A
request no route accepts resolves with no binding, and `sealStep` reports the
route's error. `Agent` wraps the port so `resolve` returns the request its
`cellModelRequest` plugins rewrote, and runs those plugins once per model
call.

### FlowEngineLike.Options

| Field              | Type                                              | What it decides                                                                                                                                                           |
| ------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`            | `Model.Model`                                     | The model sealed steps stream from. Required.                                                                                                                             |
| `route`            | `RouteResolver`                                   | Resolves the route one sealed request is prepared under. Required.                                                                                                        |
| `calls`            | `CallRunner`                                      | The cell loop's flow-call seam. Without one, a cell call is refused with a typed engine failure.                                                                          |
| `modelRetryPolicy` | `RetryPolicy.RetryPolicy`                         | The engine retry policy of every model step. Defaults to `defaultModelRetryPolicy`. It must bound `maxAttempts`, or `make` dies with a `RangeError`.                      |
| `layers`           | `ReadonlyArray<string>`                           | The resolved composition identity every durable key folds in: the layer set the host actually built, plus the resolved plugin list in resolution order.                   |
| `capabilities`     | `Readonly<Record<string, ReadonlyArray<string>>>` | The composition's complete effective authority, if the host knows it. Omitting it is the honest "unknown", and the engine pins every sealed key to the current execution. |

### FlowEngineLike.RouteResolver, FlowEngineLike.routeResolver

```ts
interface RouteResolver {
  readonly prepare: (
    request: ModelRequest.ModelRequest
  ) => Effect.Effect<Route.PreparedRequest, ModelError.ModelError>
}

const routeResolver: <Body, Frame, Event, State>(
  route: Route.Route<Body, Frame, Event, State>
) => RouteResolver
```

The port needs `Route.prepare` and nothing else, so a consumer can supply a
configured route, a router, or a recorded resolver in tests.

### FlowEngineLike.CallRunner, FlowEngineLike.WorkspaceCallRunner

```ts
interface CallRunner {
  readonly authorize?: (call: Cell.Call) => Effect.Effect<void, HarnessError.HarnessError>
  readonly run: (call: Cell.Call) => Effect.Effect<Cell.CallResult, HarnessError.HarnessError>
}

interface WorkspaceCallRunner {
  readonly authorize?: (call: Cell.Call) => Effect.Effect<void, HarnessError.HarnessError>
  readonly run: (
    call: Cell.Call
  ) => Effect.Effect<Cell.CallResult, HarnessError.HarnessError, WorkspaceSandbox.Workspace>
}
```

Executes one flow call issued from inside a running cell. The runner owns
lookup, decoding, attenuation, and placement; the port owns only durability.
`authorize` is checked before the durable boundary opens: an activity's outcome
is journaled, so a permission requirement raised from inside one would replay
forever and no later grant could unblock it. A `WorkspaceCallRunner` may also
touch the workspace it runs inside; a plain `CallRunner` satisfies it too.

### FlowEngineLike.CallReadings, FlowEngineLike.metered

```ts
class CallReadings extends Context.Service<CallReadings, {
  readonly admit: Effect.Effect<void, Evaluator.EvaluatorError>
  readonly paid: (usage: Evaluator.Usage) => Effect.Effect<void>
}>()("@smthrs/agent/FlowEngineLike/CallReadings")

const metered: <R>(
  services: Context.Context<R | Evaluator.Evaluator>
) => Context.Context<R | Evaluator.Evaluator>
```

A flow a cell calls may ask the host's judge itself (`jev`, memory relevance,
test failure attribution). The port provides `CallReadings` around each call,
and `metered` wraps the judge those flows are handed: each reading is admitted
with `Budget.admitReading`, failing `refused` without asking once the run's
budget is spent, and what it paid, taken or failed, is charged to the run
under the model it names when the call's execution ends, under a receipt of
that execution's own. A replayed call pays nothing again. Outside a call the
metered judge is the judge unchanged. `StandardFlows.jev`, `memory`, `tests`
and `Memory.binding` meter their judge already.

### FlowEngineLike.sandboxed

```ts
const sandboxed: (
  sandbox: WorkspaceSandbox.Service,
  runner: WorkspaceCallRunner,
  options?: { readonly layers?: ReadonlyArray<string> | undefined }
) => Effect.Effect<CallRunner, never, (EffectDigest.Digest | SecureRandom.SecureRandom)>
```

Runs every cell call inside an outer workspace transaction. A call's declared
effects are checked, not trusted: a call that reads or writes outside what the
cell chose comes back `Invalidated`, and the adapter turns that into a catchable
call failure with the speculative changes discarded. Materialization is
explicit, so a conflicting concurrent write is a typed refusal instead of a
lost update. It is a `CallRunner` decorator rather than an option on `make`, so
a host chooses the transaction boundary by composition.

Sandbox memo keys include `Action.CurrentCacheEnvironment` (effective layers
and authority). Without that environment they include the ambient flow execution
id; outside a runtime, an unknown environment disables sandbox memoization.
`make` explicitly
clears an inherited cache environment when `Options.capabilities` is omitted,
so undeclared authority cannot enable reuse between runs.

### FlowEngineLike.RecordedModelStep

```ts
const RecordedModelStep = Schema.Union([
  Schema.Array(ModelEvent.ModelEvent),
  Schema.Struct({
    events: Schema.Array(ModelEvent.ModelEvent),
    error: Schema.optional(ModelError.ModelError),
    correction: Schema.optional(Schema.Int)
  })
])
```

The durable outcome of one sealed model step. The array branch is the format
written before model-boundary retries existed and stays decodable so a parked
run can resume onto a newer package. New records use the object branch, so a
terminal typed model failure replays after the `retry` event of a call its
attempt re-issued, and the `correction` ordinal names which structured-output
correction the call belonged to. A record holds one engine attempt's calls:
an earlier attempt that failed was charged as it ended and is not in it.

### FlowEngineLike.Correction

```ts
const Correction: Context.Reference<number | undefined>
```

The correction ordinal the model calls made under it belong to. `AgentAction`
sets it around each rung of its ladder and the port stamps it onto the rung's
sealed record. It is deliberately not key material: the session already
distinguishes the rungs. Absent by default, which is the honest reading of a
model call made outside any ladder.

### FlowEngineLike model step policies

| Constant                  | Value                            | What it bounds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `defaultModelRetryPolicy` | 1 s doubling to 16 s, 6 attempts | The engine `RetryPolicy` of every model step, with `jitterRatio` 0.2. It retries only a `transport` failure and a `provider_internal` refusal, after the provider's `Retry-After` when it named one, and each attempt is one provider call whose number and spend survive a restart. A rate limit or a spent quota reaches the controller at once. The last attempt seals a transport failure as the step's value, so a replay answers it without a provider call; a `provider_internal` refusal still reaches the controller. |
| `defaultModelOverruns`    | 1                                | How many times one engine attempt re-issues a call its `modelCallMs` budget cut off, at once and with overrun teaching prepended. An overrun costs a whole armed ceiling, so it is never an engine retry: a second overrun is sealed as `call_timeout`.                                                                                                                                                                                                                                                                        |
| `defaultModelIdleMs`      | 300,000                          | How long a model stream may send nothing before it is cut off as `transport` and re-issued without teaching, at most `defaultModelOverruns` times. Armed only below the call's `modelCallMs` ceiling, and never when the request's `reasoningEffort` is `xhigh` or `max`: those calls are bounded by the ceiling alone.                                                                                                                                                                                                        |

### FlowEngineLike.workspaceRelative, FlowEngineLike.callBoundary, FlowEngineLike.callMaterial

```ts
const workspaceRelative: (path: string) => string
const callBoundary: (call: Cell.Call) => FileBoundary
const callMaterial: (call: Cell.Call, layers?: ReadonlyArray<string>) => KeyMaterial.KeyMaterial
```

The conversions between the agent-side declaration and the engine's file
boundary, and the workspace sandbox's content key over the declared call
material. `workspaceRelative` strips the leading `/`: the declaration's
"anywhere" (`/**`) and the boundary's "everything under the root" name the same
set. `callBoundary` maps a hermetic mode to a hard boundary. `callMaterial` is
the sandbox's separate content key, intentionally not equal to the durable
activity key, which nests effects under the body and includes the composition
digest.

## ModelPolicy

Vendor-neutral model selection policy enforced on an external agent session before any prompt turn is sent.

- `ModelPolicy`: schema constraining `model`, `allowedPrefixes`, and `deniedPrefixes`.
- `REFUSAL_REASONS`: `["missing_model", "denied_prefix", "not_allowed", "mismatch"]`.
- `ModelPolicyRefused`: tagged error (`modelId`, `reason`) raised when a session model violates the policy.
- `checkModel(policy, modelId)`: validates `modelId` against `policy`, failing closed with `ModelPolicyRefused`.

## ModelStep

One model call as a durable, sealed flow step. It runs inside a flow body,
dispatches the call as one action under a key derived from the request, and
records the provider's whole answer as that action's value, so a resumed
execution replays the record instead of calling the provider again.
`FlowEngineLike`'s `sealStep` dispatches through the same implementation. For
the walkthrough, see [A durable model call](./guides/durable-model-call.md).

### ModelStep.run

```ts
const run: (
  options: Options
) => Effect.Effect<
  Result,
  Failure,
  (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | FlowRuntime.FlowInstance
>
```

Calls the model once, as one step of the running flow.

- **Key.** A digest of the credential-free prepared request (route id,
  protocol, method, URL, public headers and canonical body bytes) together with
  the encoded `ModelRequest`, through `StepKey.fromKeyMaterial`. The step name
  is part of it; the credential is not. Without a declared cache environment
  the engine scopes it to the execution, so another execution with an
  identical request calls the provider itself.
- **Retries.** `retryPolicy` is the only thing that retries: each attempt
  makes one provider call, with a byte-identical body, and the route's
  `RequestExecutor` repeats nothing inside it (`RequestExecutor.Retries` is 0). A failure another
  attempt may clear fails the attempt without sealing it: a dropped connection,
  a body that ends without a settlement, `transport`, `provider_internal`,
  `rate_limited`, `quota_exceeded`, or HTTP 429, 503, 504 or 529. The policy
  waits the provider's `Retry-After` (`retryAfterMillis`) when it named one.
  Every other provider error is sealed as `Result.error`.
- **Liveness.** Each attempt, each streamed event and each chunk of bytes the
  provider sends, a keep-alive comment or ping included (`Model.Liveness`), is
  a heartbeat. An attempt silent for `heartbeatTimeoutMs` fails with
  `Action.AttemptTimedOut`, which `retryPolicy` retries.
- **Call timeout.** An attempt that runs past `callTimeoutMs` is cut off and
  sealed as a `call_timeout` error. Waiting doesn't shorten an answer, so it
  isn't retried.
- **At least once.** A call cut off mid-flight, by a dying process or an
  interrupted fiber, is made again when the execution resumes. The
  `agent_model_step_redispatches` counter counts each repeat.

It fails with the last refusal once `retryPolicy` gives up, with a permission
failure, with the route's `prepare` error, or with an `engine_failed`
`HarnessError` when the key cannot be derived.

### ModelStep.model

```ts
const model: (
  options: Omit<Options, "request" | "onEvent">
) => Effect.Effect<
  Model.Model,
  never,
  (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | FlowRuntime.FlowInstance
>
```

A `Model` whose every call is one `run` of the running flow, keyed, sealed and
replayed under `options.name`, for code that takes a `Model` and calls it
itself, such as `Evaluator.layerFromSeat`. Build it inside a step. Its stream
emits the recorded events once the step settles, not while the provider
answers; use `run` with `onEvent` to watch a call live. A refusal the step
sealed fails the stream after those events. A step failure fails it with the
same error, and a key that cannot be derived fails it as a `ModelError` whose
code is `unknown`. See [Judge with sealed calls](./guides/durable-model-call.md#judge-with-sealed-calls).

### ModelStep.Options

| Field                | Type                                                    | What it decides                                                                                                                                                                  |
| -------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`               | `string`                                                | The action name, such as `chat/answer/model`. Part of the key. Required.                                                                                                         |
| `request`            | `ModelRequest.ModelRequest`                             | The request. Required.                                                                                                                                                           |
| `model`              | `Model.Model`                                           | The model that streams the call, with its credential applied. Required.                                                                                                          |
| `route`              | `FlowEngineLike.RouteResolver`                          | The same route's credential-free preparation, which the key digests. `FlowEngineLike.routeResolver` builds one. Required.                                                        |
| `retryPolicy`        | `RetryPolicy.RetryPolicy`                               | Retries every failure the step does not seal. Defaults to `defaultRetryPolicy`.                                                                                                  |
| `heartbeatTimeoutMs` | `number`                                                | Milliseconds an attempt may go without an event or a byte. Zero disarms it. Defaults to `heartbeatTimeoutMsFor(request.params.reasoningEffort)`.                                 |
| `callTimeoutMs`      | `number`                                                | Milliseconds one provider call may take before it is sealed as `call_timeout`. Zero disarms it. Defaults to `callTimeoutMsFor(request.params.reasoningEffort)`.                  |
| `onEvent`            | `(event: ModelEvent.ModelEvent) => Effect.Effect<void>` | Receives each event while the call runs, and the recorded events on a replay. An attempt that follows a failed or cut-off one starts with a `retry` event. Runs inside the step. |

`model` and `route` must describe one configured route: a `route` that
disagrees with `model` keys the step on bytes the provider never receives.

### ModelStep.Result

```ts
interface Result {
  readonly events: ReadonlyArray<ModelEvent.ModelEvent>
  readonly error?: ModelError.ModelError | undefined
  readonly replayed: boolean
}
```

The provider's events as recorded, the provider refusal the step sealed if
there was one, and whether this run answered from the record.

### ModelStep.Failure

```ts
const Failure: Schema.Union<[
  typeof ModelError.ModelError,
  typeof Permission.PermissionRequired,
  typeof Permission.PermissionDenied,
  typeof Permission.GrantStoreError,
  typeof HarnessError.HarnessError
]>
```

Everything `run` fails with, as one encodable schema. A flow whose body calls
`run` can declare it as its error schema.

### ModelStep.defaultRetryPolicy

At most six attempts. The first retry waits 1 s and each next one twice the
last, with up to a fifth of each delay shaved off at random. A provider's
`Retry-After` replaces the delay, up to 30 s. Permission failures are never
retried. The bound counts attempts rather than wall-clock time, because a model
call's attempts run from milliseconds to its call timeout.

### ModelStep.heartbeatTimeoutMsFor, ModelStep.callTimeoutMsFor

```ts
const heartbeatTimeoutMsFor: (effort: ModelRequest.ReasoningEffort | undefined) => number
const callTimeoutMsFor: (effort: ModelRequest.ReasoningEffort | undefined) => number
```

The defaults for `heartbeatTimeoutMs` and `callTimeoutMs` at a reasoning
effort. A host that calls models in several roles passes its own values per
call, starting from these.

| Effort                   | `heartbeatTimeoutMsFor` | `callTimeoutMsFor` |
| ------------------------ | ----------------------- | ------------------ |
| `none`, `minimal`, `low` | 60 s                    | 300 s              |
| unset, `medium`          | 300 s                   | 300 s              |
| `high`                   | 300 s                   | 900 s              |
| `xhigh`, `max`           | 0 (no bound)            | 1,800 s            |

A model that reasons can stream nothing while it thinks. An unset effort takes
the provider's default, which reasons. At `xhigh` and `max` silence isn't
evidence of a stall, so the call timeout is the only bound. The call timeouts
are the agent loop's own (`CellTurn.modelCallMsFor`).

## Checkpointed

Running one cell call against a pinned tree instead of the live one.
`@smthrs/harness` decides whether a call may name a checkpoint; this module is
the other half, the `CallRunner` decorator that asks the store for that tree as
a directory, points the call at it, and gives the directory back when the call
ends.

### Checkpointed.decorate, Checkpointed.checkpointed, Checkpointed.unpinned

```ts
const decorate: (runner: FlowEngineLike.CallRunner) => Effect.Effect<FlowEngineLike.CallRunner>
const checkpointed: (store: Checkpoints.Checkpoints, runner: FlowEngineLike.CallRunner) => FlowEngineLike.CallRunner
const unpinned: (runner: FlowEngineLike.CallRunner) => FlowEngineLike.CallRunner
```

`decorate` wraps a runner with checkpoint materialization when the composition
has a `Checkpoints` store, and with `unpinned` when it does not. A composition
that pins nothing is still wrapped: a call carrying an `at` must never quietly
read the live tree instead, so `unpinned` refuses it with
`checkpoint_unavailable`. A store that cannot hand the tree back is also a
catchable `checkpoint_unavailable` refusal, not a failed run. When a store is configured,
unsupported flows and invalid reader paths are refused with `checkpoint_unsupported`
before any checkout, even if the store cannot materialize the named checkpoint.

### Checkpointed.unpinnedFact

```ts
const unpinnedFact: string
```

The system text `Agent.run` adds to a run whose composition has no
`Checkpoints` store. It says that `ctx.base`, `ctx.checkpoint()` and every
`at`-carrying call are refused, and that a baseline is taken by running the
check before the edit.

### Checkpointed.unsupported, Checkpointed.absolute, Checkpointed.outside

```ts
const unsupported: (flow: string) => Cell.CallResult
const absolute: (flow: string, path: string) => Cell.CallResult
const outside: (flow: string, path: string) => Cell.CallResult
```

The three `checkpoint_unsupported` refusals: a flow that names what it touches
rather than where it runs, an absolute path, and a path that climbs out of the
checkpoint with `..`. Each message names the remedy, because a refusal without
a next action costs the run a frame.

## WorkspaceObservation

Measuring the workspace a run is changing, so the loop's mutation accounting is
a fact about the tree rather than a claim a declaration made. `bash` is why it
exists: a spawned process writes wherever it likes and tells nobody.

### WorkspaceObservation.Observer

```ts
interface Observer {
  readonly observe: Effect.Effect<EngineLike.Observation, HarnessError>
}

const Observer: Context.Service<Observer, Observer>
```

The port `EngineLike.observe` is produced through. A service rather than an
option, because it is host equipment: whoever composed a workspace is the only
party that knows where its root is. A composition that provides none leaves the
loop on declared writes, and the journal says so.

### WorkspaceObservation.observe, WorkspaceObservation.make, WorkspaceObservation.layer

```ts
const observe: (
  fs: FileSystem.FileSystem,
  root: string,
  options?: Options
) => Effect.Effect<EngineLike.Observation>

const make: (fs: FileSystem.FileSystem, root: string, options?: Options) => Observer

const layer: (root: string, options?: Options) => Layer.Layer<Observer, never, FileSystem.FileSystem>
```

A pruned walk of the workspace root that folds every kept file's path, size,
and modification time into one digest. The listing is depth-first in sorted
order, so two measurements of an unchanged tree are byte-identical. Hand it the
host's own `FileSystem`, not the kernel-guarded one: the walk is stat-only,
never follows a symlink, and every path it builds starts from the root it was
constructed with, while a guarded filesystem bills one helper process per file.

### WorkspaceObservation.Host, WorkspaceObservation.observeHost, WorkspaceObservation.layerHost

```ts
type Measured =
  | { readonly _tag: "File"; readonly size: number; readonly modified: number }
  | { readonly _tag: "Directory" }
  | { readonly _tag: "Skipped" }
  | { readonly _tag: "Failed"; readonly method: string; readonly cause: PlatformError.PlatformError }

interface Host {
  readonly entries: (
    directory: string,
    keep: (name: string) => boolean
  ) => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly measured: Measured }>, PlatformError.PlatformError>
}

const fileSystemHost: (fs: FileSystem.FileSystem) => Host
const observeHost: (host: Host, root: string, options?: Options) => Effect.Effect<EngineLike.Observation>
const layerHost: (host: Host, root: string, options?: Options) => Layer.Layer<Observer>
```

The host operation the walk is built on: one directory, listed and measured in
one call, in any order. `observe` is `observeHost(fileSystemHost(fs), ...)`,
two `FileSystem` calls per entry. `NodeControl.layerObserver` composes a Node
host that reads entry types off the listing and measures a directory's files
with concurrent `lstat`s: 0.8 s instead of 5.4 s on a 50,000-file tree. Both
hosts produce the same digest for the same tree.

### WorkspaceObservation.Options

| Field            | Type                    | What it decides                                                                                                                                                                                          |
| ---------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prune`          | `ReadonlyArray<string>` | Directory names never descended into. Defaults to `defaultPrune`.                                                                                                                                        |
| `ignoreSuffixes` | `ReadonlyArray<string>` | Name suffixes left out of a measurement. Defaults to `defaultIgnoreSuffixes`.                                                                                                                            |
| `excludePaths`   | `ReadonlyArray<string>` | Exact root-relative paths to omit, using `/` separators. Excluding a directory also omits its descendants; similarly named paths elsewhere remain measured.                                              |
| `maxPaths`       | `number`                | The largest number of files one measurement covers. Defaults to 50,000. A walk that stops there reports `complete: false`, and the controller decides changed-ness from what the frame's calls declared. |

### WorkspaceObservation.defaultPrune, WorkspaceObservation.defaultIgnoreSuffixes

`defaultPrune` skips version-control internals, dependency trees, and the
caches Python, Node, Rust, and their test runners keep beside the sources:
`.git`, `.jj`, `.hg`, `.svn`, `.flows`, `node_modules`, `__pycache__`,
`.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`, `.nox`, `.venv`, `venv`,
`.eggs`, `.gradle`, `.turbo`, `.next`, `target`. `defaultIgnoreSuffixes` skips
compiled output: `.pyc`, `.pyo`, `.pyd`, `.so`, `.o`, `.a`, `.dylib`, `.class`,
`.egg-info`.

### WorkspaceObservation.layerNoop

```ts
const layerNoop: Layer.Layer<Observer>
```

Provides an observer that reports a failure rather than a measurement. This
exists so a host can prove the failing path; a composition that wants "measures
nothing" provides no observer at all.

## WorkspaceSandbox

The engine-store workspace transaction contract, re-exported from
[`@smthrs/engine-store`](/api/engine-store) so the harness and the engine stay
on one transaction seam. See that package's reference for the full surface.

## InMemoryWorkspaceSandbox

The deterministic in-memory implementation of the workspace sandbox.

### InMemoryWorkspaceSandbox.make

```ts
const make = WorkspaceSandbox.makeMemory
```

Creates the engine-store conformance sandbox over an in-memory host.
`InitialFiles`, `HostFile`, and `InMemoryWorkspaceSandbox` are type aliases for
the engine-store models.

## Memory

The context a task needs, as one ordinary sealed flow named `memory`. A cell
calls it like every other capability; there is no `ctx.memory`:

```js
const m = await ctx.call("memory", { task: "Fix the retry in the wiki citation check" })
console.log(m.context)
```

Selection shortlists candidates deterministically, asks Jev one boolean per
candidate, and packs the winners into one byte-stable fenced block. The block
enters a run as a call result in the append-only tail, or at frame 0 as
`Agent.Options.memory`, so the prompt-cache prefix and `cacheKey` never change.
See [Memory](./guides/memory.md) for the sources and thresholds.

### Memory.Input, Memory.Output, Memory.Item

| Field      | Type                                            | Meaning                                                           |
| ---------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| `task`     | `string`                                        | The task, in the run's own words.                                 |
| `query`    | `string?`                                       | A narrower question within the task.                              |
| `paths`    | `string[]?`                                     | Repository files or directories included without judging (seeds). |
| `sources`  | `("wiki" \| "repo" \| "commits" \| "facts")[]?` | Which sources to read; all when absent.                           |
| `maxBytes` | `number?`                                       | The block's size, 1024 to 65536 UTF-8 bytes; 32768 when absent.   |

`Output` is `{ context, digest, kept, omitted, cost, unjudged? }`. `kept` and
`omitted` list `Item`s (`kind`, `id`, `digest`, `bytes`, `p`, `decided`), never
text; `omitted` holds at most `maxOmitted` (64) ids, highest `p` first. A file
past `maxFilesPerDir` (64) or `maxFiles` (256) is omitted unread as `budget`
with `bytes` 0. `cost` is `{ jevRequests, jevMs, candidates }`. Named paths are
seeds only when `sources` holds `repo`, named commits only when it holds
`commits`.

### Memory.select

```ts
const select: (
  input: Memory.Input,
  options: Memory.Options
) => Effect.Effect<Memory.Selection, Memory.MemoryFailed, FileSystem | Path | ChildProcessSpawner>
```

Selects over `options.root`. `options.pages` replaces the wiki catalog,
`options.facts` reads remembered rows from named banks, and
`options.thresholds` replaces the repository's own (`Memory.thresholds(root)`:
`.smithers/memory-thresholds.json`, `MemoryCalibration.initial` when absent,
`thresholds_invalid` when it does not decode). The `Selection`
carries the output, the kept items with the text the block holds for each,
`needed` (every item that cleared its threshold before the byte budget), and
every Jev request. A Jev that is unreachable, times out or refuses with a 429
or a 5xx, or a host with no judge (reason `unconfigured`), leaves the seeds and
the recalled facts (`decided: "unjudged"`) with `unjudged` set, and
`Selection.unjudged` (`Memory.Unjudged`) adds the failed reading's
`classifier` and `items`; any other Jev failure fails
with `MemoryFailed` code `judge_failed`. A facts store failure is
`facts_failed`; a denied seed is `read_failed`, and a denied file or walked
directory is skipped. `MemoryFailed` is registered with `Fault`: `judge_failed`
is `dependency`, `facts_failed` and `read_failed` are `infra`, and
`thresholds_invalid` is `user`.

### Memory.flow, Memory.binding, Memory.source, Memory.plugin

`flow` is the `memory` declaration (`sealed`, requires `Memory.reads`,
`fs:read:/**`; a host opens with the workspace only under the same grant).
`binding(services, options)` binds it with the step key carrying
`Memory.version`, the root and the digest of `options.thresholds`
(`MemoryCalibration.initial` when absent), and journals a `decision-settled` row
per Jev request. `source(services, options)` is the flows source a host passes:
it reads the repository's thresholds when the calling run holds `Memory.reads`,
and otherwise pins `MemoryCalibration.initial` without reading the workspace.
Authorized malformed thresholds still fail assembly.
`plugin(services, options)` contributes the binding through
`CellPlugin.fromBindings`; pass it in `Agent.Options.plugins`.

### Memory.opening, Memory.declared

`opening(task, options)` runs the same selection packed to `openingMaxBytes`
(16 KiB) and returns `{ memory, selection, unjudged }`, where `memory` is the
`Agent.Options.memory` value: one row per kept item keyed `<kind>/<id>`, so the
run-start relevance reading can still withhold any row.

### Memory.needed, Memory.descend

The two `Judgement.perItem` readings, `memory/needed` and `memory/descend`,
each packed into requests of at most `Memory.maxStateBytes` (64 KiB).

### Memory.extractPaths, Memory.normalizePath

Repository-relative paths named in prose, the one implementation planning
also uses.

## MemoryCalibration

`Costs` requires finite, nonnegative values with a positive total. `Decided`
requires `tau` and reliability values in [0, 1]; a non-null reliability table
has exactly ten entries. `Current` is an Effect context reference defaulting to
`initial`. Hosts provide `Memory.thresholds(root)` to it so transcript mining
uses their fitted fact calibration.

The threshold math behind every `memory` decision. `tau(costs)` is the
cost-optimal threshold `extra / (miss + extra)`; `calibrated` maps a raw Jev
probability through a ten-bucket reliability table; `include` compares it with
the decision's `tau`. `fit` is a monotone (pool adjacent violators) reliability
fit, `bestTau` the least-cost threshold, and `refit` one weekly fit that refuses
under `minLabels` (200) labels or a move over `maxMove` (0.05). `initial` holds
the declared starting thresholds: 0.35 for pages, skills and files, 0.30 to
descend, 0.50 for commits and dependency pages, 0.70 to accept a mined fact.
`digest` joins every `memory` step key.

## MemoryMine

`judge` and `settle` read the fact setting from `MemoryCalibration.Current`.
`accepts(p, decided?)` also accepts an explicit setting, including its reliability
table; its default is the declared initial fact setting. Concurrent writes of
the same normalized fact return the first stored note, preserving its provenance.

A run's transcript, mined once at run end. `Agent.run` calls `settle` when
`supervisor.remember` is on and a bank is writable; the `memory/mine` file flow
calls `extract`, `judge` and `write` over a finished run's journal.

| Export                                | Does                                                                                                                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sentences(prose)`                    | Redacts the whole reply, removes every fenced block, then up to `paragraphLimit` (4) paragraphs, each clipped to `candidateChars` (400).                                                |
| `transcript()`, `add(into, row)`      | Folds one `Row` into candidates (settled replies) and decisions (drained user messages, each clipped to `decisionChars` (500)), distinct and redacted.                                  |
| `extract(rows)`                       | `add` over a whole journal in `seq` order; at most `candidateLimit` (64) candidates and `decisionLimit` (64) decisions.                                                                 |
| `reading`, `judge(task, candidates)`  | One `memory/mine` reading: `durable` and `issue` per candidate, each accepted when `accepts(p)` (τ 0.70).                                                                               |
| `write(store, { bank, runId, text })` | The one fact writer: redacted, keyed by `noteId(bank, text)`, `source:transcript`; a stored fact is kept as it is.                                                                      |
| `settle(input)`                       | The run-end reading as the `memory-mine` boundary; returns its `decision-settled` or `decision-unjudged` rows and a `supervisor-memory-failed` row per refused write or engine failure. |
| `decisionsDirectory`                  | `.smithers/wiki/decisions`: where `memory/mine` appends `<item>.md` and where the `memory` wiki source reads decisions pages.                                                           |

A Jev or engine failure writes nothing and never fails the run. A replayed run
is served the recorded reading.

## MemorySnapshotRecorder

The durable implementation of `@smthrs/memory`'s `SnapshotRecorder` port: it
translates a snapshot identity into an `EngineLike.record` boundary that holds
the snapshot's rows, so a memory snapshot a run takes is journaled and replays
with it.

### MemorySnapshotRecorder.make, MemorySnapshotRecorder.layer

```ts
const make: (engine: EngineLike.EngineLike) => SnapshotRecorder.Service
const layer: Layer.Layer<SnapshotRecorder.SnapshotRecorder, never, EngineLike.EngineLike>
```

Builds the memory recorder backed by a harness engine, or provides durable
opening-memory snapshots through the current harness engine. A recorder failure
is fatal rather than continued past: continuing with a live value would
recreate the replay divergence the adapter exists to prevent.

`SeatResolver.contextWindowResolver(service)` adapts a host resolver to the
harness's `contextWindowTokensFor(seat)` callback. The session and action
adapters use it when steering, so logical seats such as `reviewer` retain the
host's context budget. A refused seat becomes a typed harness assembly failure.

## ScriptedJudge

`import * as ScriptedJudge from "@smthrs/agent/ScriptedJudge"`

`layer` is an explicit offline completion fixture. It reads a claim's named
commands against `checksRun` and `lastCheck`, rejects commands absent from the
record, and refuses question sets other than `complete`, `overclaims`, and
`invented`. Its command syntax is deliberately limited; it is not a general
language judge or a production default. A whole host must dispatch its other
classifiers too; see [the whole-host fixture](https://github.com/smithersai/smithers/blob/main/.smithers/flows/test/fixtures/scripted-judge.ts).

`layerAll` answers every classifier the agent asks: completion, relevance,
compaction marks, seat routing, the supervisor and `memory/mine`, which accepts
nothing. Each answer is computed from
the state by the matching `answer.*` answerer, and `answererFor(ids)` picks one
by question ids. A question-id set no classifier asks fails `unreachable`.

## AgentRunner

The contract between a host whose flows hand work to an external agent and the
runner machine that runs it. It names no agent vendor: an `Agent` is a `name`,
the machine `labels` a runner must carry, an opaque `profile` only the runner
reads, `maxHours` (1 to `MAX_HOURS`, 12) and `restarts` (0 to `MAX_RESTARTS`, 5).

- `Task`: `{ agent, repository, base, system, prompt, limits }`. `base` is a full
  commit id; `limits` is `{ files, bytes }` for the change.
- `Job`: `{ key, claim, generation, task, deadline, leaseSeconds, reclaimed }`,
  what a runner claims. `reclaimed` marks a job handed back to a runner that
  restarted while holding it.
- `ClaimRequest` `{ profiles, free, running, waitSeconds, machine?, minQueuedSeconds? }` (`minQueuedSeconds`: an overflow runner takes only a job claimable that long),
  `ClaimResponse`, `HeartbeatRequest` `{ key, claim, delivered?, account?,
  cpuSeconds?, usage? }` (`delivered`: the steers the agent read),
  `HeartbeatResponse` `{ held, cancel, leaseSeconds, steers? }` (the steers it
  hasn't, oldest first, each a `Steer` `{ id, text }`),
  `SettleRequest` `{ key, claim, outcome, delivered? }`, `SettleResponse`, and `ROUTES` (`/api/runners/claim`,
  `/heartbeat`, `/settle`, `/events`). `Machine` `{ version?, load1?, diskFreeGb?, held? }` is
  what a claim says about the runner's machine (`held`, why it takes no job by its own admission rule); a heartbeat's `account` is the
  opaque label the runner's hook chose (written as a profile is), `cpuSeconds`
  the agent's process tree's CPU time, and `usage` what it reported so far. A
  host reads them for its fleet view and stall alerts.
- `Outcome`: `Done { changes, summary, usage }`, `Failed { reason }` with a code
  of `FAILURES` (`agent`, `refused`, `workspace`, `too_large`, `timeout`,
  `machine_lost`, `exhausted`), `Retryable { afterSeconds? }`, or
  `Cancelled { processTreeGone }`. `Usage` fields an agent doesn't report stay
  absent.
- `AgentJobs`: the host's job store port, `start(task, key)`, `status(key)`
  (`Running`, `Again` or `Ended`) and `cancel(key)`. A store that can't record an
  operation fails `AgentJobsUnavailable`, an `infra` fault the engine retries.
  The store owns the agent's hours and restarts.
- `parseKey(key)`: the `origin` and `generation` of `<origin>#g<n>`; throws
  `RangeError` for anything else.

## Transcript

What a runner sends its host of an external agent's session as it happens.

- `Event` `{ seq, at, kind, update }`: `seq` counts from 0 within one job
  generation, `at` is when the runner received it in epoch milliseconds, `kind`
  is the update's `sessionUpdate` or one of `KINDS` (`_smithers/turn`,
  `_smithers/end`, `_smithers/truncated`, `_smithers/steer`,
  `_smithers/cancel`).
- `EventsRequest` `{ key, claim, events }` and `EventsResponse` `{ next }`, the
  lowest `seq` the host lacks, posted to `AgentRunner.ROUTES.events`.
- `prepare(kind, update, scrub)`: none for a `DROPPED_KINDS` kind
  (`available_commands_update`, `config_option_update`); otherwise the update
  with every string scrubbed, as events of at most `MAX_EVENT_BYTES` (16 KiB):
  a long message chunk is split, any other long string cut, ending `CUT`.
- `scrubber(secrets)`: replaces each secret value of at least 4 characters,
  longest first, then every `SHAPES` match (API keys, bearer credentials, GitHub
  tokens, JWTs, email addresses), with `REDACTED`. It scrubs one string at a
  time and keeps nothing between calls, which is what a host scrubbing stored
  events needs.
- `streamScrubber(secrets)`: the same scrubber for one session's updates in
  order, which also scrubs a secret written across the chunks of a message.
  `prepare` given it holds back the end of each text chunk (at most `MAX_HELD`,
  4096 characters: the last run of credential characters, or the beginning of
  a secret value) until the next chunk of the same message completes or clears
  it. A chunk can therefore answer no event, and the first update that is not
  a chunk of the same message is preceded by one more chunk carrying what was
  held. Make one for each session; a runner's spool takes it wherever it takes
  a `scrubber`.
- A string other than a message's text that is longer than `MAX_EVENT_BYTES`
  characters is cut to that before it is scrubbed, dropping an ending a secret
  could still be open in.
- `MAX_BATCH_BYTES` (64 KiB a request) and `MAX_RUN_BYTES` (64 MiB a run).

## ExternalAgent

`ExternalAgent.make(tag, { payload, task })` declares a durable step an external
agent does on a runner: an `ExternalJob` from `@smthrs/flow` over
`AgentRunner.AgentJobs`. `call(payload)` runs it as a child execution, `flows`
lists its declarations for a host that resolves executions by tag, and
`toLayer()` implements it; `flows` lists its stop too, the run a cancellation of a
parked generation starts (`cancel:<key>`, `ExternalJob` in `@smthrs/flow`). It
probes from 2 seconds doubling to 30, has a
deadline of `TIMEOUT` (`MAX_HOURS` plus ten minutes), and replaces a retryable
generation up to `MAX_RESTARTS` times; the store ends a job sooner by its own
agent's settings.

The step answers `Result` `{ changes, summary, usage, generation }`, or fails
`AgentFailed { reason }` (a runner's code, or `cancelled`), `ExternalJobLost` or
`ExternalJobTimedOut`. It counts `smithers_external_agent_jobs` by agent and
outcome and traces `agent.external.<operation>` spans; neither carries the task.

## Acp

`Acp.make(transport, options)` is a client of one Agent Client Protocol agent.
`transport` is `{ incoming, send }`: the agent's stdout as a stream of lines,
and a function that writes one line to its stdin. `options.onUpdate` runs for
each `session/update` in order; `options.permission` answers permission
requests. `allow` picks `allow_once`, or `allow_always` when the request offers
nothing narrower; `reject` picks `reject_once` or `reject_always`. Unset, the
client grants one request at a time: it picks `allow_once` and never
`allow_always`, so a grant for the rest of the session needs an explicit
`allow`. Each answer is logged as `acp.permission` with the policy and the kind
chosen, never the request. The client offers the agent no file system and no
terminal, and answers any other request from the agent method-not-found.

The client has `initialize` (`{ protocolVersion, loadSession, steering }`),
`newSession(cwd)`, `loadSession(sessionId, cwd)`, `prompt(sessionId, text)`
(the turn's `StopReason`), `cancel(sessionId)`, and `steer(sessionId, text)`,
which hands a message to the turn in flight over `_session/steering` and answers
whether the agent took it in. Ask it only of an agent whose `initialize` said
`steering`; the agent's next update is the first sign it read the message. Failures are `AcpError`
with a `code` of `closed`, `protocol` or `remote` (and the JSON-RPC `rpcCode`),
never the agent's message. `messageText(update)` and `usage(update)` read an
`agent_message_chunk`'s text and a `usage_update`'s context and USD cost.
