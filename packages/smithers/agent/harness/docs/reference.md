---
title: "Module and export inventory"
description: "Every public module of @smthrs/harness and every export it publishes, one table per module."
---

This page lists every public module and the exports it publishes, one table
per module. Behavior, signatures, and error semantics for each module are in
the [API reference](./api.md); this page is the lookup table.

The root barrel `@smthrs/harness` exposes 37 namespaces.
`QuickJSSandbox` and `QuickJSWorkerd` are imported only from their platform
subpaths, `@smthrs/harness/QuickJSSandbox` and `@smthrs/harness/QuickJSWorkerd`.
The same applies to `@smthrs/harness/ZembedSandbox` and `@smthrs/harness/ZembedWorkerd`.
Every root namespace is also importable as `@smthrs/harness/<Module>`, except
`DoneText`, `QuickJSVariant`, `QuickJSLifecycle` and `RealmFlow`, which are on
the root only.

| Module | Public exports | Description |
| --- | --- | --- |
| `HarnessError` | `HarnessErrorCode`, `HarnessError` | Stable failures reported at the harness translation boundary. |
| `AgentEvent` | `Observer`, `Journal`, `RelevanceKind`, `CompactionMark`, `CompactionPin`, `CompactionCause`, `MonitorKind`, `Stance`, `Suppression`, `UnjudgedReason`, `DisciplineArmed`, `TurnOpened`, `ModelRequested`, `ModelSelected`, `SeatFailedOver`, `ModelParked`, `ModelUnparked`, `ModelDelta`, `ModelRetried`, `ModelSettled`, `ModelFailed`, `CellProduced`, `CellRejectedInFrame`, `CellCallStarted`, `CellCallSettled`, `CellPrinted`, `CellSettled`, `TransitionApplied`, `ReadOnlyDemandIssued`, `ReadOnlyDemanded`, `RepeatDemanded`, `NarrowedDemanded`, `UnmovedDemanded`, `UnresolvedDemanded`, `FailedCallDemanded`, `OutputDemanded`, `UnobservedDemanded`, `NarrowOnlyDemanded`, `ClaimDemanded`, `DecisionAnswer`, `decisionAnswers`, `DecisionSettled`, `SupervisorSettled`, `SupervisorUnjudged`, `DecisionUnjudged`, `RelevanceSettled`, `RelevanceRestored`, `SeatPanel`, `SeatRouted`, `SupervisorMemoryFailed`, `SufficiencyObserved`, `VacuousVerificationObserved`, `MutationObserved`, `CheckpointMinted`, `Suspended`, `CompactionSettled`, `SteeringDrained`, `TurnClosed`, `PermissionRequired`, `Aborted`, `Resolved`, `AgentEvent`, `eventType` | Serializable events emitted by harness adapters. |
| `Plan` | `Child`, `Batch`, `ChildResult`, `ChildProgress`, `ChildSettled`, `SpliceEvent` | Local structural plan nodes used at the harness-to-engine boundary. |
| `EngineLike` | `SuspendReasonCode`, `SuspendReason`, `SealedModelStep`, `BoundaryIdentity`, `DurableSchema`, `RecordBoundary`, `Paid`, `SpendPurpose`, `SpendReading`, `Spend`, `FailedTimings`, `Observation`, `Snapshot`, `Binding`, `Resolved`, `CaptureRequest`, `EngineLike`, `make`, `callSubject`, `TimedOut`, `Guard`, `layer`, `resolve`, `makeNoop`, `layerNoop` | Narrow engine port consumed by the built-in harness. |
| `Tokens` | `Count`, `Segment`, `Accounting`, `Estimator`, `estimate`, `count`, `combine` | Deterministic token accounting for context windows. |
| `ContextWindow` | `TypeId`, `SegmentKind`, `SegmentZone`, `Content`, `Mark`, `ContextWindowErrorCode`, `ContextWindowError`, `Segment`, `ContextWindow`, `SegmentInput`, `MakeOptions`, `makeSegment`, `make`, `empty`, `appendTurn`, `prefixDigest`, `compactMarked`, `compactPrefix`, `compact`, `render` | The immutable, provider-neutral context assembled for one model request. |
| `Transcript` | `journalVersion`, `controlEventPrefix`, `ControlEventType`, `validateJournal`, `decodeClaude`, `decodeCodex`, `ExternalDecoded`, `ExternalEntry` | Journal compatibility validation and external transcript decoders. |
| `Compaction` | `summaryInstruction`, `summaryTurn`, `InvalidStep`, `Summarizer`, `CompactionStep`, `TokenAccounting`, `shouldCompact`, `judgedAbove`, `consultsJudge`, `selectPrefix`, `declare`, `summaryRequest`, `apply` | Declarations for sealed transcript-summary steps. |
| `Steering` | `Delivery`, `SteerInsert`, `QueueInsert`, `Insert`, `SeatChange`, `ThinkingChange`, `Item`, `Queue`, `Drain`, `BoundaryInput`, `DrainRecord`, `drainRecord`, `empty`, `enqueue`, `drainAtClose`, `Source`, `SourceInput`, `make`, `makeNoop`, `layer`, `layerNoop`, `timeLeft`, `withTimeLeft` | Turn-boundary steering values and their source contract. |
| `Notifications` | `Options`, `text`, `precedence`, `make`, `layer`, `layerForExecution` | Adapter from the durable notification queue to harness turn boundaries. |
| `Cell` | `Language`, `Source`, `digestOf`, `source`, `Continue`, `Complete`, `Park`, `Transition`, `renderText`, `RejectionCode`, `Settled`, `Raised`, `Rejected`, `Outcome`, `FlowProjection`, `project`, `CallFailureCode`, `defaultCallFailureCode`, `FailureKind`, `failureKind`, `Failures`, `callFailureHint`, `TreeEpoch`, `LiveTree`, `CallIdentity`, `declarationDigest`, `Call`, `callOf`, `displayDescriptor`, `baseCheckpoint`, `checkpoint`, `checkpointOf`, `CallResult`, `CallSuccess`, `CallFailure`, `CallResultVariant`, `decodeCallResult`, `decodeOutcome`, `decodeTransition`, `callFailure`, `Extracted`, `extract` | The cell contract. |
| `Sandbox` | `SandboxErrorCode`, `SandboxError`, `Invocation`, `Mint`, `Minter`, `mintUnavailable`, `Handler`, `Limits`, `EvaluationLimits`, `Capabilities`, `defaultLimits`, `minimumSteps`, `minimumTimeMs`, `minimumMemoryBytes`, `printFrameBytes`, `printRetainedBytes`, `printStatementFloor`, `withDefaults`, `evaluationLimits`, `Intent`, `replTransition`, `RealmEvaluation`, `FrameBoundary`, `RealmFrame`, `Realm`, `RealmOptions`, `Sandbox`, `make`, `layer`, `makeNoop`, `layerNoop`, `realmUnsupported`, `callTimedOut`, `callLimit`, `compile`, `PendingCall`, `driveCell`, `raisedOutcome` | The deterministic script sandbox port. |
| `CellTurn` | `defaultMaxFrames`, `defaultReadOnlyFrames`, `defaultModelCallMs`, `modelCallMsFor`, `defaultRepeatFrames`, `defaultNarrowingDemands`, `defaultUnmovedDemands`, `defaultUnresolvedDemands`, `defaultClaimDemands`, `defaultRevalidations`, `defaultMaxCheckpoints`, `State`, `Input`, `OutputCheck`, `MemoryRow`, `Memory`, `memorySegment`, `instructionsSegment`, `make`, `Environment`, `Profile`, `workspacePlugin`, `teach`, `run` | The cell-first controller. |
| `DoneText` | `project` | The answer text of a reply that is still streaming. |
| `CellHistory` | `ExecutedCell`, `Service`, `CellHistory`, `make`, `makeCells`, `makeNoop`, `layer`, `layerCells`, `layerNoop` | The source of every cell the current turn executed. |
| `CellCalls` | `Implementation`, `Prompt`, `PromptRunner`, `Options`, `Resolver`, `make` | Registry-backed resolution for the flow calls a cell makes. |
| `FlowBinding` | `Declared`, `DescriptorOptions`, `descriptorOf`, `Binding`, `Options`, `decodeInput`, `make`, `provide`, `Source`, `source`, `Catalog`, `empty`, `catalogResult`, `catalog`, `registry` | The executable-flow binding contract. |
| `StructuredOutput` | `StructuredOutputFailureCode`, `OutputIssueCode`, `OutputIssue`, `StructuredOutputFailure`, `maxIssues`, `jsonSchema`, `digest`, `instructions`, `issuesDigest`, `correction`, `lastBalanced`, `candidates`, `decode` | Turning one agent's final text into a value the declared output schema accepts, or into a typed failure. |
| `TruncatedOutput` | `flagSuffix`, `droppedSuffix`, `flagKey`, `minimumBytes`, `retained`, `Capture`, `Reuse`, `captures`, `reuse`, `refusal`, `retain`, `Ledger` | The truncation ledger: which bytes this run was handed as a fragment. |
| `CallLedger` | `bound`, `width`, `members`, `depth`, `distinct`, `resultWidth`, `Entry`, `Ledger`, `subject`, `sole`, `target`, `digest`, `payload`, `Settlement`, `entry`, `settled`, `remember`, `render` | The call ledger: what this run has already asked, rendered every frame. |
| `NarrowedCheck` | `retained`, `maxTerms`, `labelWidth`, `label`, `targeting`, `names`, `lex`, `terms`, `conditions`, `Check`, `Narrowing`, `check`, `narrows`, `find`, `demand`, `Only`, `findOnly`, `demandOnly`, `remember`, `Ledger` | The narrowing ledger: which checks this run has run, and over which tree. |
| `CellValidation` | `Validation`, `normalize`, `validate` | Cell validation at the boundary. |
| `UnmovedTree` | `Unmoved`, `find`, `demand` | The completion with nothing behind it. |
| `FailedCall` | `cap`, `heading`, `stated`, `Failure`, `reason`, `inspects`, `find`, `demand`, `state` | The completion its own cell wrote before a call in it failed. |
| `UnresolvedFailure` | `exitStatusKey`, `failed`, `exitStatus`, `passed`, `Displaced`, `revisits`, `find`, `demand` | The failing check a completion stepped around. |
| `CompletionClaim` | `outputBytes`, `proseBytes`, `disprovenAt`, `overclaimedAt`, `unsupportedAt`, `inventedAt`, `Check`, `Ran`, `leafBytes`, `resultBytes`, `receipt`, `Reported`, `Settled`, `record`, `checksRunLimit`, `Evidence`, `classifier`, `sentenceLimit`, `sentences`, `passages`, `sentenceMarker`, `sentenceOf`, `sentenceClassifier`, `Probabilities`, `Reading`, `find`, `unrecorded`, `newest`, `UnjudgedReason`, `unjudged`, `refusedBytes`, `refused`, `refusedIn`, `unproven`, `read`, `demand`, `quote`, `prose` | The completion nothing in the record contradicts. |
| `Judgement` | `Unjudged`, `unconfigured`, `Asked`, `Read`, `measured`, `read`, `maxStateBytes`, `ItemQuestions`, `ItemAnswers`, `PerItemOptions`, `ItemState`, `ItemsRead`, `PerItem`, `perItem`, `decision`, `unjudgedEvent`, `Recorded`, `recorded`, `emitRecorded`, `taskBytes`, `task` | The one way this package asks Jev a question. |
| `Intake` | `withheldPlaceholder`, `ignoreConfidence`, `injectionProbability`, `maximumStateBytes`, `maximumStates`, `Source`, `State`, `classifier`, `Text`, `texts`, `redact`, `Answer`, `Screening`, `Coverage`, `Screened`, `Unscreened`, `screen` | What an agent is shown of an inbound repository event's author text. |
| `Relevance` | `Kind`, `Item`, `Context`, `withholdAt`, `itemBytes`, `reader`, `Verdict`, `Reading`, `judge`, `settled`, `flowItem`, `Document`, `Chunk`, `chunks`, `render` | What a run is shown of the human-provided items it could be shown. |
| `Supervisor` | `frameBytes`, `recentFrames`, `recalledLimit`, `closeGraceMs`, `thrashingAt`, `offTargetAt`, `suspectAt`, `contextAt`, `Level`, `levels`, `Help`, `emotions`, `Emotion`, `Frame`, `Signals`, `Recalled`, `skillLimit`, `skillBytes`, `calledLimit`, `Skill`, `skill`, `Snapshot`, `monitorPrefix`, `MonitorQuestions`, `classifierFor`, `classifier`, `Reading`, `read`, `Memory`, `MemoryFailure`, `memoryNone`, `triggers`, `Triggerable`, `Trigger`, `triggered`, `contextTriggers`, `ContextTrigger`, `crosses`, `compacting`, `nudge`, `recalledInsert`, `head`, `tail`, `prose` | The reading Jev takes of a run while it is still running. |
| `Monitor` | `Kind`, `Common`, `Questioned`, `Derived`, `Monitor`, `Budget`, `Input`, `budgets`, `idPattern`, `questionId`, `make`, `InvalidMonitor`, `validate`, `lint`, `paranoidText`, `carefulText`, `stepBackText`, `clarifyText`, `moods`, `defaults`, `skillText`, `skills`, `useJevText`, `useJev`, `questions`, `Row`, `Candidate`, `Evaluation`, `evaluate`, `Entry`, `Ledger`, `fresh`, `Gated`, `gate` | What one supervisor reading can put in front of the run, and when. |
| `Sufficiency` | `retained`, `Failure`, `Ledger`, `remember`, `Sufficient`, `find`, `unanswered`, `observation` | The evidence that is already complete. |
| `VariablesPanel` | `bound`, `Binding`, `Stamp`, `Ledger`, `stamp`, `render` | The variables panel: what the realm holds, stated every frame. |
| `QuickJSSandbox` *(subpath)* | `cacheSuccessful`, `layerVariant`, `loadModule`, `Variant`, `VariantService`, `layerVariantLive`, `ComputeClockService`, `ComputeClock`, `layerClockLive`, `makeWithVariant`, `makeWithClock`, `make`, `layerWithVariant`, `layer` | The QuickJS-WASM sandbox binding. |
| `QuickJSLifecycle` | `stackBytes`, `prelude`, `abandon`, `isQuarantined`, `interruptBudget`, `utf8Length` | Portable lifecycle primitives shared by cell and presentation realms. Security policy remains with each consumer: these helpers neither install a host bridge nor harden presentation objects. |
| `RealmFlow` | `Request`, `Receipt`, `Input`, `Result`, `agentAction`, `AgentPayload`, `RealmFlowError`, `version`, `step`, `layerDefaultVariant` | Fresh, bounded execution of pinned Flow.make modules. Action requests, agent steps included, cross the realm as data; the caller journals their outcomes. |
| `ExternalTranscript` | `AgentKind`, `EditedFile`, `Part`, `Entry`, `ExternalTranscriptErrorCode`, `ExternalTranscriptError`, `codexReleases`, `CodexState`, `CodexCall`, `codexStart`, `Decoded`, `Refused`, `decodeCodex`, `claudeReleases`, `ClaudeCall`, `ClaudeState`, `claudeStart`, `decodeClaude` | The conversations of agents a person runs beside Smithers, decoded from the agent's own transcript file into ordered, read-only entries (mvp.md M-38, ui-components.md T-UI-07 S2). |
| `QuickJSVariant` | `cacheSuccessful`, `VariantService`, `Variant`, `layerVariant`, `loadModule`, `compiledModule` | The QuickJS build a host names, and its compiled WebAssembly module. |
| `QuickJSWorkerd` *(subpath)* | `variantFrom`, `variant` | The QuickJS build on Cloudflare's workerd, for a Worker or Durable Object that runs an agent's cells. |
| `ZembedSandbox` *(subpath)* | `makeWithModule`, `makeFromAsset`, `make`, `layer` | Persistent zembed sessions for agent cells. |
| `ZembedWorkerd` *(subpath)* | `layerFrom`, `layer` | The compiled zembed module for a Cloudflare Worker. |

## HarnessError

`import * as HarnessError from "@smthrs/harness/HarnessError"`

Stable failures reported at the harness translation boundary.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `HarnessErrorCode` | const | models | Stable harness failure codes. |
| `HarnessError` | class | errors | A failure while translating a recorded agent turn. |

## AgentEvent

`import * as AgentEvent from "@smthrs/harness/AgentEvent"`

Serializable events emitted by harness adapters.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Observer` | const | services | Observes an event before the controller advances or parks. |
| `Journal` | const | services | Journals an event into the run whose cell called the current flow. |
| `RelevanceKind` | const | models | The kind of a human-provided item a relevance reading may withhold. |
| `CompactionMark` | const | models | What a compaction reading did with one replaced message. |
| `CompactionPin` | const | models | The invariant that kept a message from being removed, whatever it was marked. |
| `CompactionCause` | const | models | Why a compaction ran: the context `budget` was crossed, or a drained supervisor reading found a context above `Compaction.judgedAbove` tokens carrying `outdated_context` or `irrelevant_context`. |
| `MonitorKind` | const | models | What a supervisor monitor watches for. |
| `Stance` | const | models | The static stance a run's monitors deliver under. |
| `Suppression` | const | models | Why a crossed monitor was not delivered. |
| `UnjudgedReason` | const | models | Why a reading could not be judged: `unconfigured`, `interrupted`, or the transport's own error code. |
| `DisciplineArmed` | class | events | The loop discipline a run was armed with, journaled once when it starts. |
| `TurnOpened` | class | events | The serializable snapshot fixed when a turn opens. |
| `ModelRequested` | class | events | What one model call was asked, written before the call is made. |
| `ModelSelected` | class | events | The host selected the seat that will receive this capacity attempt. |
| `SeatFailedOver` | class | events | A capacity refusal moved the current frame to another seat. |
| `ModelParked` | class | events | All configured model seats are cooling until this instant. |
| `ModelUnparked` | class | events | A parked model frame may issue a new request. |
| `ModelDelta` | class | events | One provider-neutral model progress event. |
| `ModelRetried` | class | events | A transport-only model retry taken before the sealed step settled. |
| `ModelSettled` | class | events | The complete recorded model settlement and usage. |
| `ModelFailed` | class | events | A model call that began and did not settle: it failed, or the run was interrupted inside it. |
| `CellProduced` | class | events | The cell source recovered from one model settlement. |
| `CellRejectedInFrame` | class | events | One reply the boundary parse refused, answered inside the frame it arrived in rather than by ending the frame. |
| `CellCallStarted` | class | events | One flow call opened from inside a running cell. |
| `CellCallSettled` | class | events | One settled flow call made from inside a running cell. |
| `CellPrinted` | class | events | What one REPL cell printed, as the next model turn will read it. |
| `CellSettled` | class | events | The outcome of executing one cell, whether it settled, threw, or was rejected before it ran. |
| `TransitionApplied` | class | events | The durable transition the controller applied after a cell settled. |
| `ReadOnlyDemandIssued` | class | events | The controller issuing a read-cap intervention to the next frame. |
| `ReadOnlyDemanded` | class | events | The outcome of the frame immediately following a read-cap intervention. |
| `RepeatDemanded` | class | events | The controller telling a run it has stopped learning anything. |
| `NarrowedDemanded` | class | events | The controller refusing one completion whose evidence was narrowed. |
| `UnmovedDemanded` | class | events | The controller refusing one completion with no change behind it. |
| `UnresolvedDemanded` | class | events | The controller refusing one completion that stepped around a failing check. |
| `FailedCallDemanded` | class | events | The controller handing back a completion its own cell wrote before a call in that cell failed. |
| `OutputDemanded` | class | events | The controller handing back a completion whose output does not fit the shape the host declared for it. |
| `UnobservedDemanded` | class | events | The controller handing back a completion its own cell wrote before reading the calls it made. |
| `NarrowOnlyDemanded` | class | events | The controller refusing one completion that holds a single reading. |
| `ClaimDemanded` | class | events | What Jev read off one completion claim, whether or not it braked. |
| `DecisionAnswer` | const | models | One classifier answer as `decision-settled` journals it, tagged by kind. |
| `decisionAnswers` | const | conversions | The answers of one evaluation in the shape `DecisionSettled` carries. |
| `DecisionSettled` | class | events | One decision a classifier made, with everything a reader needs to make it again: the state it read, the questions it was asked, and what it answered. |
| `SupervisorSettled` | class | events | What Jev read off one frame of a running run, whether or not it nudged. |
| `SupervisorUnjudged` | class | events | A supervisor snapshot nobody could judge, and why. |
| `DecisionUnjudged` | class | events | A Jev reading that could not be judged, outside the supervisor. |
| `RelevanceSettled` | class | events | Which human-provided items a relevance reading kept and which it withheld. |
| `RelevanceRestored` | class | events | A withheld flow restored because the run called it by name. |
| `SeatPanel` | const | schemas | A panel a routed run fans out to: each member seat, with the backups it fails over to, answers the task, and `merger` merges their answers. |
| `SeatRouted` | class | events | The seat a run with no declared model was routed to, and who chose it. |
| `SupervisorMemoryFailed` | class | events | A memory read or write the store refused: a supervisor recall, or a run-end transcript write. |
| `SufficiencyObserved` | class | events | The controller telling a run that its own evidence is complete. |
| `VacuousVerificationObserved` | class | events | Decode-only legacy observation retained for stored journals. |
| `MutationObserved` | class | events | What one frame did to the workspace, and how the controller knows. |
| `CheckpointMinted` | class | events | One tree this run pinned, and the store's own name for it. |
| `Suspended` | class | events | The durable reason a cell execution parked. |
| `CompactionSettled` | class | events | A sealed compaction summary and the prefix it replaces. |
| `SteeringDrained` | class | events | Steering messages drained at a turn boundary. |
| `TurnClosed` | class | events | The terminal decision made at a turn boundary. |
| `PermissionRequired` | class | events | A permission request reported for engine-owned suspension and resolution. |
| `Aborted` | class | events | A normalized harness abort. |
| `Resolved` | class | events | The final assistant message produced by the harness. |
| `AgentEvent` | const | events | All normalized events emitted by a harness adapter. |
| `eventType` | const | events | The journal event type of every member of `AgentEvent`, by tag. |

## Plan

`import * as Plan from "@smthrs/harness/Plan"`

Local structural plan nodes used at the harness-to-engine boundary. These
values project the canonical registry metadata defined by `@smthrs/registry`'s
`Descriptor` and consumed at the splice boundary described in
[concepts](./concepts.md#child-plans-and-the-splice-boundary). Source order is
retained only for result correlation; graph dependencies are the sole
sequencing signal.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Child` | class | models | One flow invocation elaborated from a model tool call. |
| `Batch` | class | models | The children passed through to the engine. |
| `ChildResult` | class | models | A settled child outcome suitable for transcript projection. |
| `ChildProgress` | class | models | One harness-owned progress update emitted while a child call is executing. |
| `ChildSettled` | class | models | One settled child result in the streaming splice protocol. |
| `SpliceEvent` | const | models | Streaming output of one engine splice. |

## EngineLike

`import * as EngineLike from "@smthrs/harness/EngineLike"`

Narrow engine port consumed by the built-in harness. Governing contracts:
[durable cell loop](./concepts.md#durable-cell-loop),
[child plans and the splice boundary](./concepts.md#child-plans-and-the-splice-boundary),
and [step keys and the model layer](./concepts.md#step-keys-and-the-model-layer).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `SuspendReasonCode` | const | models | Stable reasons for parking a harness turn at a safe boundary. |
| `SuspendReason` | class | models | A serializable request to park the current engine frame. |
| `SealedModelStep` | interface | models | A sealed model request and the complete digest-free material declared by the harness. |
| `BoundaryIdentity` | interface | models | The durable identity of one journaled controller boundary. |
| `DurableSchema` | type | models | A durable store must be able to encode a value when recording it and decode it during replay without asking for services. |
| `RecordBoundary` | interface | models | One nondeterministic read the controller must perform exactly once per run. |
| `Paid` | interface | models | One model's share of what a recorded boundary paid. |
| `SpendPurpose` | type | models | What a paid engine call is for: `frame` (the agent's own model call), `compaction` (a compaction's summary call), `judge` (a supervisor reading), `marks` (compaction marks), `claim` (a completion check), `relevance` (a relevance reading, at run start or over recalled memory) and `reading` (an evaluator reading a cell's own flow call asked for). |
| `SpendReading` | interface | models | One metered reading inside a boundary that pays for readings of more than one purpose. |
| `Spend` | interface | models | What the controller says the engine call it is making is for. |
| `FailedTimings` | const | services | Where a host reports the wire timing of a model try that failed. |
| `Observation` | class | models | One measurement of the workspace the run is changing. |
| `Snapshot` | class | models | One pinned tree the run can come back to. |
| `Binding` | class | models | The names of the route one model request resolves to. |
| `Resolved` | interface | models | What one model request resolves to on its way out of the host. |
| `CaptureRequest` | interface | models | A request to pin the workspace as it stands right now. |
| `EngineLike` | interface | services | The engine operations required by harness translation. |
| `make` | const | constructors | Constructs an engine port from an implementation. |
| `callSubject` | const | constructors | The subject of one cell call: its session, frame and settled boundary. A host keys what the guard decided for a call (how many times the operator chose Continue) by the subject the controller admits it under. |
| `TimedOut` | interface | models | One operation that ran past its time limit, as the controller reports it to . |
| `Guard` | interface | models | A host's runaway guard for tool-call and cell timeouts; see . |
| `layer` | const | layers | Provides an engine port implementation. |
| `resolve` | const | conversions | What one request resolves to on this engine. |
| `makeNoop` | const | constructors | Constructs an unavailable engine stub, optionally overriding operations. |
| `layerNoop` | const | layers | Provides an unavailable engine stub. |

## Tokens

`import * as Tokens from "@smthrs/harness/Tokens"`

Deterministic token accounting for context windows.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Count` | class | models | A token count, and whether it was estimated locally or reported by a provider. |
| `Segment` | class | models | One segment's contribution to the accounting, keyed by its content digest so an unchanged segment keeps its count across turns. |
| `Accounting` | class | models | The token totals of a whole context window, split by cache zone and broken down per segment. |
| `Estimator` | type | models | A deterministic local approximation, not provider billing data. |
| `estimate` | const | constructors | Estimates tokens using four characters per token, with code punctuation and newline density accounting for the typically shorter tokens in source text. |
| `count` | const | constructors | Counts the tokens of `text`, defaulting to `estimate`. |
| `combine` | const | combinators | Sums per-segment counts into one `Accounting`. |

## ContextWindow

`import * as ContextWindow from "@smthrs/harness/ContextWindow"`

The immutable, provider-neutral context assembled for one model request. Every
value it exposes is frozen, so a runtime mutation throws in strict mode instead
of silently invalidating the cached digest. Governing design:
[context window](./concepts.md#context-window).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `TypeId` | const | type | The brand a `ContextWindow` carries so a structurally similar object cannot pass for one. |
| `SegmentKind` | const | models | What a segment holds. |
| `SegmentZone` | const | models | Where a segment sits relative to the cache breakpoint. |
| `Content` | const | models | The parts a segment may hold. |
| `Mark` | const | models | What a compaction does with one prefix segment: keep, squash, or remove. |
| `ContextWindowErrorCode` | const | models | The failure vocabulary of a context window operation. |
| `ContextWindowError` | class | errors | Stable failure returned for an invalid public compaction prefix. |
| `Segment` | class | models | A stable, typed slice of the model-visible context. |
| `ContextWindow` | class | models | One assembled, immutable model context. |
| `SegmentInput` | interface | models | A segment before its digest and token count are computed. |
| `MakeOptions` | interface | models | The declaration `make` takes. |
| `makeSegment` | const | constructors | Creates one segment, computing its identity and estimated token count. |
| `make` | const | constructors | Constructs a window from already-derived values. |
| `empty` | const | constructors | Constructs an empty context window for a model. |
| `appendTurn` | const | combinators | Appends one settled assistant message. |
| `prefixDigest` | const | conversions | Computes the declared identity of an exact compactable prefix. |
| `compactMarked` | const | combinators | Compacts an exact compactable prefix by its marks, one per prefix segment. |
| `compactPrefix` | const | combinators | Replaces an exact compactable prefix while retaining every suffix segment. |
| `compact` | const | combinators | Replaces the compactable transcript prefix with a summary segment. |
| `render` | const | conversions | Renders this provider-neutral value into a model request. |

## Transcript

`import * as Transcript from "@smthrs/harness/Transcript"`

Journal compatibility validation and external transcript decoders. The transcript grows: what
the model saw is what it said plus what the harness answered, in journal order.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `journalVersion` | const | constants | Journal and model-key format after summaries became user context. |
| `controlEventPrefix` | const | constants | The event-type namespace a session journals its controller events under. |
| `ControlEventType` | type | models | An event type under `controlEventPrefix`. |
| `validateJournal` | const | validation | Refuses history whose replay could address different sealed model steps. |
| `decodeClaude` | const | decoding | Decode the next chunk of a Claude Code session transcript. Pass `claudeStart` with the first chunk and the returned state with each following one; any partition of the same bytes yields the same entries. |
| `decodeCodex` | const | decoding | Decode the next chunk of a Codex rollout. Pass `codexStart` with the first chunk and the returned state with each following one; any partition of the same bytes yields the same entries. |
| `ExternalDecoded` | interface | models | A decoded chunk: the entries it completed and the state to pass with the next chunk. |
| `ExternalEntry` | const | models | One read-only entry of an external conversation, in source order. |

## Compaction

`import * as Compaction from "@smthrs/harness/Compaction"`

Declarations for sealed transcript-summary steps.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `summaryInstruction` | const | constants | Stable instruction for sealed summary steps. |
| `summaryTurn` | const | constants | The final user turn of every summary request. |
| `InvalidStep` | class | errors | A compaction declaration cannot be applied to the supplied context window. |
| `Summarizer` | interface | models | A serializable identity for the summarizer used by a compaction step. |
| `CompactionStep` | interface | models | The sealed declaration consumed by the engine to request one summary. |
| `TokenAccounting` | interface | models | The token accounting accepted by the compaction policy. |
| `shouldCompact` | const | predicates | Returns whether the model context has crossed its reserved compaction threshold. |
| `judgedAbove` | const | constants | The context size, in tokens, above which a judged run's judge is consulted about compaction: 200,000, whatever the model's window (#3809). |
| `consultsJudge` | const | predicates | Whether the judge is consulted about compacting a context of `total` tokens: only above `judgedAbove`. |
| `selectPrefix` | const | operations | Selects the longest compactable prefix while preserving a whole recent suffix. |
| `declare` | const | constructors | Declares a compaction step without invoking a model or selecting a trigger. |
| `summaryRequest` | const | operations | Builds the model request input for a compaction step. |
| `apply` | const | operations | Applies a recorded summary to a projected context window. |

## Steering

`import * as Steering from "@smthrs/harness/Steering"`

Turn-boundary steering values and their source contract. Governing design:
[notification queue](./concepts.md#notification-queue).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Delivery` | type | models | The boundary at which a transcript insertion may be promoted. |
| `SteerInsert` | interface | models | A transcript insertion promoted at the next turn boundary. |
| `QueueInsert` | interface | models | A transcript insertion promoted only when the run would otherwise go idle. |
| `Insert` | type | models | A transcript insertion admitted for a future turn. |
| `SeatChange` | interface | models | A model-seat change that applies only after the current turn closes. |
| `ThinkingChange` | interface | models | A thinking-level change that applies only after the current turn closes. |
| `Item` | type | models | A serializable steering event. |
| `Queue` | interface | models | An immutable, FIFO queue of steering events. |
| `Drain` | interface | models | The values promoted when a turn reaches its close boundary. |
| `BoundaryInput` | interface | models | The boundary a drain is being attempted at, and whether the run would go idle if nothing were delivered. |
| `DrainRecord` | const | schemas | The journaled record of one turn-boundary drain. |
| `drainRecord` | const | conversions | Projects a `Drain` into its journaled record. |
| `empty` | const | constructors | Creates an empty immutable steering queue. |
| `enqueue` | const | operations | Appends an item without mutating the prior queue. |
| `drainAtClose` | const | operations | Drains only items admitted at or before the turn's fixed cutoff. |
| `Source` | interface | services | Source of a serializable steering-queue snapshot. |
| `SourceInput` | interface | models | The methods `make` needs to build a `Source`. |
| `make` | const | constructors | Constructs a steering source service. |
| `makeNoop` | const | constructors | Creates a source that always returns an empty queue. |
| `layer` | const | layers | Provides a steering source as a layer. |
| `layerNoop` | const | layers | Provides an empty steering source as a layer. |
| `timeLeft` | const | conversions | What a run with `budgetMs` to work in is told when `leftMs` of it is left, in whole minutes rounded down. |
| `withTimeLeft` | const | combinators | `source`, with the time a run has left as a note () at each boundary the run continues through, so an agent with a deadline can pace itself: `startedAt` is when its `budgetMs` began, by the `Clock`. |

## Notifications

`import * as Notifications from "@smthrs/harness/Notifications"`

Adapter from the durable notification queue to harness turn boundaries.
Governing contract: [notification queue](./concepts.md#notification-queue).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Options` | interface | models | Which run and lineage this steering source draws notifications for. |
| `text` | const | rendering | What a model reads for one notification: a header naming it, who sent it, from where and their attribution, then for anything but a system event, then its words. An agent outside Smithers, such as one on a runner, gets the same text. |
| `precedence` | const | constants | How a person's message reads to the model: what they said while the run worked is newer than the task the run was given, so where the two conflict the model follows the message. Without it a model weighs a steer like any earlier line and keeps to the task's "change nothing else". A system event is a fact, not an instruction, and gets none. |
| `make` | const | constructors | Captures the journal-backed queue as the harness steering source for one run lineage. |
| `layer` | const | layers | Provides `Source` backed by the durable notification queue for one run lineage. |
| `layerForExecution` | const | layers | Provides backed by the durable notification queue for whichever flow execution is draining it. |

## Cell

`import * as Cell from "@smthrs/harness/Cell"`

The cell contract. This module owns the serializable half of the frame: the
cell source the model emits, the transition the cell settled, the typed
outcomes a cell may settle with, and the identity carried by every flow call
made inside one. Nothing here executes anything. Governing designs:
[durable cell loop](./concepts.md#durable-cell-loop),
[repl realm](./concepts.md#repl-realm), and
[agent cell context](./concepts.md#agent-cell-context).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Language` | const | models | The source language a cell is written in. |
| `Source` | class | models | One unit of agent-authored source and its stable content digest. |
| `digestOf` | const | constructors | Computes the stable digest of cell source. |
| `source` | const | constructors | Constructs cell source with its computed digest. |
| `Continue` | class | models | The cell's turn ended without settling the run. |
| `Complete` | class | models | The cell declares the task finished and supplies its final output. |
| `Park` | class | models | The cell asks the controller to park the run durably. |
| `Transition` | const | models | The serializable decision one cell returns. |
| `renderText` | const | conversions | Renders a projected value as the text one context entry carries. |
| `RejectionCode` | const | models | Stable reasons a cell failed to produce a transition. |
| `Settled` | class | models | The cell ran and returned a well-formed transition. |
| `Raised` | class | models | The cell ran and threw. |
| `Rejected` | class | models | The cell never ran, or ran and returned something that is not a transition. |
| `Outcome` | const | models | Everything one cell evaluation may settle with. |
| `FlowProjection` | class | models | The read-only projection of one callable flow handed to a cell. |
| `project` | const | conversions | Projects a discovered descriptor into the cell-visible catalog entry. |
| `CallFailureCode` | const | models | Why one flow call failed, as a closed set a cell may branch on. |
| `defaultCallFailureCode` | const | constants | The code a failure carries when nothing classified it. |
| `FailureKind` | interface | models | Public classification of a handler failure. |
| `failureKind` | const | conversions | The of one handler failure, read without trusting it: only explicitly allowlisted public identifiers pass. Throwing accessors disclose nothing. With no allowlist, every failure stays opaque. |
| `Failures` | const | services | Where a flow binding reports the of a handler failure. The controller provides it around each flow call and journals what arrives on that call's settlement; outside a call it does nothing. It tells the cell nothing: the call result is unchanged. |
| `callFailureHint` | const | constants | The one action that recovers each failure class, stated to the cell. |
| `TreeEpoch` | const, type | models | Which version of the live tree a sealed call reads; see `Call.epoch`. |
| `LiveTree` | type | models | The tree a frame's sealed readings stand on: a measured digest, or the run and frame. |
| `CallIdentity` | class | models | The complete identity of one flow call made inside one cell. |
| `declarationDigest` | const | constructors | Computes the declaration digest folded into a call identity. |
| `Call` | class | models | One flow call requested from inside a cell. |
| `callOf` | const | constructors | Builds the call one resolved declaration and one cell invocation make. |
| `displayDescriptor` | const | projections | The display projection one recorded call carries for whoever reads it back. |
| `baseCheckpoint` | const | constants | The id naming the tree a run opened on, pinned for free and always present. |
| `checkpoint` | const | constructors | Builds the handle a cell holds for one checkpoint. |
| `checkpointOf` | const | conversions | Reads the checkpoint id out of whatever a cell passed as `at`. |
| `CallResult` | class | models | The settled outcome of one flow call. |
| `CallSuccess` | const | schemas | A successful call result; it cannot carry a failure code. |
| `CallFailure` | const | schemas | A failed call result; an absent code means `flow_failed`. |
| `CallResultVariant` | const, type | schemas | The discriminated call result at a decoded persistence or host boundary. |
| `decodeCallResult` | const | decoders | Decodes a host or persisted result before the cell can observe it. |
| `decodeOutcome` | const | decoders | Refuses contradictory or incomplete recorded evaluation outcomes. |
| `decodeTransition` | const | decoders | Refuses contradictory or incomplete recorded transitions. |
| `callFailure` | const | conversions | The failure envelope a cell observes when a flow call does not succeed. |
| `Extracted` | interface | models | One reply's cell program, and how many fenced blocks it was written in. |
| `extract` | const | conversions | Extracts the cell program one model settlement emitted. |

## Sandbox

`import * as Sandbox from "@smthrs/harness/Sandbox"`

The deterministic script sandbox port. A cell runs behind this port, which
grants exactly one effectful primitive, flow invocation against the
capability-narrowed catalog the run was given, and returns a serializable
`Outcome`. The port opens a `Realm`, and a realm is the whole surface: it is
acquired once per run and every cell of that run is evaluated in it.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `SandboxErrorCode` | const | models | Stable failures raised by a sandbox binding itself, as opposed to failures of the cell it was asked to run. |
| `SandboxError` | class | errors | A failure of the sandbox binding. |
| `Invocation` | interface | models | One flow invocation requested from inside a running cell. |
| `Mint` | interface | models | One request to pin the workspace, issued from inside a running cell. |
| `Minter` | type | models | Pins the workspace on behalf of a running cell. |
| `mintUnavailable` | const | constructors | The refusal a binding answers `ctx.checkpoint()` with when the caller wired no minter. |
| `Handler` | type | models | Resolves one invocation on behalf of a running cell. |
| `Limits` | interface | models | Execution limits for one cell evaluation. |
| `EvaluationLimits` | type | models | Per-frame overrides of a realm's opening limits. |
| `Capabilities` | interface | models | Which limits a binding can actually enforce. |
| `defaultLimits` | const | constants | The execution ceilings a cell runs under when the caller declares none. |
| `minimumSteps` | const | constants | Smallest interpreter-step budget a binding can enter a realm under. |
| `minimumTimeMs` | const | constants | Smallest wall-clock budget, in milliseconds, a binding can enter a realm under. |
| `minimumMemoryBytes` | const | constants | Smallest heap ceiling the QuickJS binding can initialize and tear down safely. |
| `printFrameBytes` | const | constants | How many UTF-8 bytes of one frame's whole print buffer reach the next model turn. |
| `printRetainedBytes` | const | constants | How many UTF-8 bytes of one frame's print buffer the host keeps while the cell still runs. |
| `printStatementFloor` | const | constants | The smallest UTF-8-byte share of `printFrameBytes` one print statement is given. |
| `withDefaults` | const | constructors | Fills omitted ceilings from `defaultLimits` for limits a binding can enforce. |
| `evaluationLimits` | const | constructors | Merges and validates one frame's limits without changing the realm defaults. |
| `Intent` | type | models | What a REPL cell asked the controller to do. |
| `replTransition` | const | constructors | Builds the durable transition one cell settled. |
| `RealmEvaluation` | interface | models | One cell evaluated inside a realm that outlives it. |
| `FrameBoundary` | const | schemas | The bridge frontier at a frame limit. |
| `RealmFrame` | interface | models | Everything one REPL frame produced. |
| `Realm` | interface | services | A JavaScript realm that persists across the cells of one run. |
| `RealmOptions` | interface | models | What a realm is opened with, which is everything that is fixed for the run. |
| `Sandbox` | interface | services | The deterministic script sandbox. |
| `make` | const | constructors | Constructs a sandbox from an implementation. |
| `layer` | const | layers | Provides a sandbox implementation. |
| `makeNoop` | const | constructors | Constructs an unavailable sandbox stub, optionally overriding operations. |
| `layerNoop` | const | layers | Provides an unavailable sandbox stub. |
| `realmUnsupported` | const | constructors | Refuses a run on a binding that has no persistent realm. |
| `callTimedOut` | const | constructors | Settles one overrunning flow call as a resolved failure. |
| `callLimit` | const | constructors | The wall-clock ceiling one call runs under, in milliseconds. |
| `compile` | const | conversions | Erases type-only syntax from a cell without evaluating or resolving modules. |
| `PendingCall` | interface | models | A queued call awaiting resolution by a binding's driver. |
| `driveCell` | const | constructors | Drives one externally compiled cell to settlement. |
| `raisedOutcome` | const | conversions | Projects a thrown value into a stable serializable cell outcome. |

## CellTurn

`import * as CellTurn from "@smthrs/harness/CellTurn"`

The cell-first controller. One frame is: seal a model step, recover the cell
from the settlement, run it in the sandbox, resolve each of its flow calls as
its own keyed durable boundary, then apply the transition it returned.
Governing design: [durable cell loop](./concepts.md#durable-cell-loop).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `defaultMaxFrames` | const | constants | Default number of frames one admitted task may spend. |
| `defaultReadOnlyFrames` | const | constants | Default number of consecutive read-only frames a task run may spend. |
| `defaultModelCallMs` | const | constants | Default wall-clock milliseconds one model call may spend. |
| `modelCallMsFor` | const | constants | The absolute ceiling one model call gets at a given reasoning effort. |
| `defaultRepeatFrames` | const | constants | Default number of consecutive repeat-observation frames a run may spend. |
| `defaultNarrowingDemands` | const | constants | Default number of completions a run may have bounced for narrowed evidence. |
| `defaultUnmovedDemands` | const | constants | Default number of completions a run may have bounced for an unmoved tree. |
| `defaultUnresolvedDemands` | const | constants | Default number of completions a run may have bounced for a failing check it replaced rather than answered. |
| `defaultClaimDemands` | const | constants | Default number of frames a run is given to prove a claim its own record does not support. |
| `defaultRevalidations` | const | constants | Default number of times one frame may answer its own unparseable cell. |
| `defaultMaxCheckpoints` | const | constants | Default number of trees one run may pin with `ctx.checkpoint()`. |
| `State` | class | models | The serializable state carried across cell frames. |
| `Input` | interface | models | Runtime declarations used to interpret serializable controller state. |
| `OutputCheck` | interface | models | A host's check of a completion's output. |
| `MemoryRow` | interface | models | One opening memory row: `key` is its relevance id. |
| `Memory` | interface | models | Opening memory as the host declared it: its rows, the digest the opening window declares, and how the host renders rows. |
| `memorySegment` | const | constructors | The prefix segment that carries opening memory under its declared digest. |
| `instructionsSegment` | const | constructors | The prefix segment that carries human-provided instruction files, every chunk not withheld kept. |
| `make` | const | constructors | Constructs an initial controller state. |
| `Environment` | type | models | Host-measured container facts accepted by `teach`. |
| `Profile` | type | models | The contract profile `teach` renders: `workspace`, the default, or `conversation`. |
| `workspacePlugin` | const | constructors | The VibeLang plugin for workspace-v1 source outside a model fence. |
| `teach` | const | constructors | Prepends the cell contract and the callable-flow catalog to a context window. |
| `run` | const | streams | Runs the cell loop until it completes, parks, or exhausts its budget. |

## DoneText

`import { DoneText } from "@smthrs/harness"`

(on the root only, with no subpath)

The answer text of a reply that is still streaming: the decoded prefix of the
literal a cell passes to `ctx.done`, for display before the run settles.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `project` | const | projections | The decoded prefix of the string or template literal passed to the last `ctx.done(` in a reply's cell blocks, or `Option.none()`. |

## CellHistory

`import * as CellHistory from "@smthrs/harness/CellHistory"`

The source of every cell the current turn executed. The service is optional: a
host that offers no way to save a flow binds nothing and the controller records
nothing; `layerNoop` states the same answer explicitly.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `ExecutedCell` | interface | models | One cell the current turn executed. |
| `Service` | interface | models | Records and reports the current turn's executed cells. |
| `CellHistory` | class | services | Service tag for the current turn's executed cells. |
| `make` | const | constructors | Constructs a history that records what the controller executes. |
| `makeCells` | const | constructors | Constructs a history over a fixed cell list. |
| `makeNoop` | const | constructors | Constructs a history that records nothing, optionally overriding operations. |
| `layer` | const | layers | Provides a history that records what the controller executes. |
| `layerCells` | const | layers | Provides a history over a fixed cell list. |
| `layerNoop` | const | layers | Provides a history that records nothing. |

## CellCalls

`import * as CellCalls from "@smthrs/harness/CellCalls"`

Registry-backed resolution for the flow calls a cell makes. Governing designs:
[durable cell loop](./concepts.md#durable-cell-loop) and
[flow registry](./concepts.md#flow-registry).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Implementation` | type | models | One module-backed flow, implemented by the host that discovered it. |
| `Prompt` | interface | models | One discovered markdown flow, rendered against the call's arguments. |
| `PromptRunner` | type | models | Runs a rendered markdown flow. |
| `Options` | interface | models | The collaborators registry-backed resolution needs. |
| `Resolver` | interface | models | Resolves one cell call to the registered flow that answers it. |
| `make` | const | constructors | Constructs registry-backed call resolution. |

## FlowBinding

`import * as FlowBinding from "@smthrs/harness/FlowBinding"`

The executable-flow binding contract. Governing designs:
[durable cell loop](./concepts.md#durable-cell-loop) and
[flow registry](./concepts.md#flow-registry).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Declared` | interface | models | The declaration half of a binding. |
| `DescriptorOptions` | interface | models | The metadata a projected descriptor needs that a flow declaration does not carry. |
| `descriptorOf` | const | conversions | Projects an ordinary flow declaration into a registry descriptor. |
| `Binding` | interface | models | One flow declaration and the code that runs it. |
| `Options` | interface | models | Everything one executable binding declares. |
| `decodeInput` | const | decoding | The decoder a binding runs on cell input before its handler, exactly. |
| `make` | const | constructors | Binds one flow declaration to its runtime implementation. |
| `provide` | const | combinators | Supplies a binding's remaining requirements from a context the host built. |
| `Source` | interface | models | A named producer of executable bindings. |
| `source` | const | constructors | Constructs a source over a fixed binding list. |
| `Catalog` | interface | models | The deterministic composition of every executable binding a host resolved. |
| `empty` | const | constructors | The empty catalog. |
| `catalogResult` | const | constructors | Composes bindings into a catalog, refusing duplicate names. |
| `catalog` | const | constructors | Resolves ordered sources into one catalog. |
| `registry` | const | constructors | Discloses a catalog's descriptors through an existing registry. |

## StructuredOutput

`import * as StructuredOutput from "@smthrs/harness/StructuredOutput"`

Turning one agent's final text into a value the declared output schema accepts,
or into a typed failure. Governing design:
[structured output](./concepts.md#structured-output).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `StructuredOutputFailureCode` | const | models | Stable reasons a structured-output boundary failed. |
| `OutputIssueCode` | const | models | Stable reasons an individual structured-output issue was reported. |
| `OutputIssue` | class | models | One bounded issue raised while decoding structured output. |
| `StructuredOutputFailure` | class | errors | The terminal failure of one structured-output boundary. |
| `maxIssues` | const | constants | The most validation issues a failure or a correction prompt carries. |
| `jsonSchema` | const | conversions | The JSON Schema document for a declared output schema. |
| `digest` | const | identity | The canonical digest of a declared output schema. |
| `instructions` | const | prompts | The system teaching that tells a run what its final `output` must be. |
| `issuesDigest` | const | identity | The digest of one failure's rendered validation issues. |
| `correction` | const | prompts | The correction teaching appended when a candidate failed to decode. |
| `lastBalanced` | const | extraction | The balanced JSON container whose matching close ends last. |
| `candidates` | const | extraction | The candidates offered to the decoder, in the declared recovery order. |
| `decode` | const | decoding | Decodes one agent answer with the declared output schema. |

## TruncatedOutput

`import * as TruncatedOutput from "@smthrs/harness/TruncatedOutput"`

The truncation ledger: which bytes this run was handed as a fragment. A write
of bytes a call already reported as truncated is refused rather than warned
about, because there is no case in which writing a known fragment over a file
is what the caller meant.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `flagSuffix` | const | constants | The suffix a flow flags one named payload's truncation with. |
| `droppedSuffix` | const | constants | The suffix a flow states one named payload's discarded byte count with. |
| `flagKey` | const | constants | The bare flag a single-payload flow declares its truncation with. |
| `minimumBytes` | const | constants | Smallest payload, in UTF-8 bytes, the ledger records or refuses. |
| `retained` | const | constants | How many *distinct* captures one run carries forward. |
| `Capture` | class | models | One payload a flow returned after cutting it. |
| `Reuse` | interface | models | One input field found to carry the exact bytes of an earlier capture. |
| `captures` | const | conversions | Reads every truncated payload one settled call result declares. |
| `reuse` | const | conversions | Finds the first input field that carries an earlier capture verbatim. |
| `refusal` | const | constructors | States why a call carrying a known fragment was refused. |
| `retain` | const | conversions | Bounds the ledger to the `retained` most recent distinct captures. |
| `Ledger` | const | schemas | The ledger schema carried in controller state. |

## CallLedger

`import * as CallLedger from "@smthrs/harness/CallLedger"`

The call ledger: what this run has already asked, rendered every frame. It
carries no payloads: a line says `stdout=4096b`, never the four kilobytes.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `bound` | const | constants | How many settled calls the rendered ledger carries, newest last. |
| `width` | const | constants | How much of one call's subject or result digest a line may quote. |
| `members` | const | constants | How many members of a result object the digest may name. |
| `depth` | const | constants | How many levels below a result's own the digest descends. |
| `distinct` | const | constants | How many distinct values one leaf may report before the rest are counted. |
| `resultWidth` | const | constants | How much of one call's result digest a line may quote. |
| `Entry` | class | models | One settled call, as one line of the run's history. |
| `Ledger` | const | models | The run's settled calls, oldest first and bounded to `bound`. |
| `subject` | const | conversions | What one call was about. |
| `sole` | const | conversions | The one target an input names, or nothing when it names none or several. |
| `target` | const | conversions | The first term of a value that names a target, or nothing. |
| `digest` | const | conversions | The one-line structural digest of what a call returned. |
| `payload` | const | conversions | The bytes one call carried into the tree. |
| `Settlement` | interface | models | One settled call, as the controller observed it. |
| `entry` | const | constructors | Records one settled call. |
| `settled` | const | conversions | How many calls this run has settled, given a ledger some of whose lines have aged out. |
| `remember` | const | combinators | Folds one frame's settled calls into the run's ledger, newest last. |
| `render` | const | conversions | Renders the ledger for the state section, or nothing when there is no call to list. |

## NarrowedCheck

`import * as NarrowedCheck from "@smthrs/harness/NarrowedCheck"`

The narrowing ledger: which checks this run has run, and over which tree. A
check is only evidence for the tree it ran over.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `retained` | const | constants | How many distinct checks one run carries forward. |
| `maxTerms` | const | constants | Most distinct terms one recorded check may carry. |
| `labelWidth` | const | constants | How many UTF-8 bytes of a check's input the demand may quote back. |
| `label` | const | conversions | An input as its label quotes it: canonical JSON, the longest string member last. |
| `targeting` | const | predicates | Whether a term names a target rather than a condition. |
| `names` | const | predicates | Whether a term names a target a reader would recognise as one. |
| `lex` | const | conversions | The terms of one call input in the order the canonical document states them. |
| `terms` | const | conversions | The distinct terms of one call input, sorted. |
| `conditions` | const | conversions | The terms of one call input that could be conditions its author added. |
| `Check` | class | models | One check this run has run, and the tree it ran over. |
| `Narrowing` | interface | models | A check this frame ran, paired with the broader one it stands in for. |
| `check` | const | constructors | Records one settled call as a check, unless its input is a payload. |
| `narrows` | const | predicates | Whether one call's terms are a strict narrowing of another's. |
| `find` | const | conversions | Finds the broadest check a completing frame narrowed and did not re-run. |
| `demand` | const | constructors | States which check a completion is standing on, and which one it is missing. |
| `Only` | interface | models | The reading a completion stands on, when the run holds no other reading of what it names. |
| `findOnly` | const | conversions | Finds a completion standing on the run's only reading of its own subjects. |
| `demandOnly` | const | constructors | States that the completion has one reading of its subjects, and asks for the other one. |
| `remember` | const | conversions | Folds this frame's checks into the run's ledger, newest last and bounded. |
| `Ledger` | const | schemas | The ledger schema carried in controller state. |

## CellValidation

`import * as CellValidation from "@smthrs/harness/CellValidation"`

Cell validation at the boundary. Nothing here executes anything, and nothing
here is a gate: the only outcome it can produce is a rejection the model is
asked to fix in this frame.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Validation` | type | models | Either compiled source or a rejection, never both. |
| `normalize` | const | conversions | Rewrites a cell's top-level declarations so a persistent realm can re-run it. |
| `validate` | const | conversions | Parses one cell and reports everything the parse can decide. |

## UnmovedTree

`import * as UnmovedTree from "@smthrs/harness/UnmovedTree"`

The completion with nothing behind it.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Unmoved` | interface | models | A completion taken over the tree the run was handed. |
| `find` | const | conversions | Whether a completing frame is finishing on the tree the run started with. |
| `demand` | const | constructors | States that the tree never moved, and names the two answers that end it. |

## FailedCall

`import * as FailedCall from "@smthrs/harness/FailedCall"`

The completion its own cell wrote before a call in it failed.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `cap` | const | constants | How many completions one run may have handed back for a failed call. |
| `heading` | const | constants | The heading of the demand. |
| `stated` | const | constants | The line `state` appends a failure under. |
| `Failure` | interface | models | One call a completing frame settled as a failure. |
| `reason` | const | conversions | The flow's own words for why a call failed, without the harness's prefix. |
| `inspects` | const | predicates | Whether a cell's source reads a call envelope's `ok` or `error`. |
| `find` | const | constructors | The failed calls a completion was written before, oldest first. |
| `demand` | const | conversions | The demand a completion over failed calls is handed back with. |
| `state` | const | conversions | The answer a completion stands on when it could not be handed back. |

## UnresolvedFailure

`import * as UnresolvedFailure from "@smthrs/harness/UnresolvedFailure"`

The failing check a completion stepped around.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `exitStatusKey` | const | identifiers | The reserved key a flow reports its subject's exit status under. |
| `failed` | const | predicates | Whether a settled call's result reports a failing exit status. |
| `exitStatus` | const | getters | The exit status a settled call's result reports about its subject. |
| `passed` | const | predicates | Whether a settled call's result reports a passing exit status. |
| `Displaced` | interface | models | A failing check, paired with the reading the run took in its place. |
| `revisits` | const | predicates | Whether a later check asks about the same subject as an earlier one. |
| `find` | const | conversions | Finds the failing check a completion replaced rather than answered. |
| `demand` | const | constructors | States which reading failed, which one replaced it, and what ends it. |

## CompletionClaim

`import * as CompletionClaim from "@smthrs/harness/CompletionClaim"`

The completion nothing in the record contradicts.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `outputBytes` | const | constants | The most of one check's result the brake sends, in UTF-8 bytes. |
| `proseBytes` | const | constants | The most of the task and the claim the brake sends, in UTF-8 bytes each. |
| `disprovenAt` | const | constants | At or below this probability of "complete", the claim is handed back. |
| `overclaimedAt` | const | constants | At or above this probability of "overclaims", the claim is handed back. |
| `unsupportedAt` | const | constants | At or above this probability of "invented", the claim is handed back. |
| `inventedAt` | const | constants | At or above this probability of "invented", the claim ends the run. |
| `Check` | const | models | The last check the completing frame ran, with its verbatim result. |
| `Ran` | const | models | One command this run ran, the tail of what it reported, and what it reported before when that differed. |
| `leafBytes` | const | constants | The most of one string in a listed check's result `receipt` keeps, newest kept. |
| `resultBytes` | const | constants | The most of one listed check's whole result `receipt` keeps. |
| `receipt` | const | conversions | What `Evidence.checksRun` says a check reported: each string's tail, the whole bounded. |
| `Reported` | const | schemas | The ledger `record` keeps in controller state, and what `Evidence.checksRun` sends. |
| `Settled` | interface | models | One settled call as `record` reads it. |
| `record` | const | combinators | Folds one frame's calls into the commands this run ran, writes included, with the outcome each reported before it changed. |
| `checksRunLimit` | const | constants | The most checks `Evidence.checksRun` lists, newest kept. |
| `Evidence` | const | schemas | Everything the brake sends, and the whole of it. |
| `classifier` | const | classifiers | The one classifier this brake asks, declared once. |
| `sentenceLimit` | const | constants | The most parts `sentences` splits one claim into. |
| `sentences` | const | conversions | A claim split into its sentences, at most `sentenceLimit` parts. |
| `passages` | const | conversions | A claim cut into passages of at most `proseBytes` each, in order. |
| `sentenceMarker` | const | constants | What precedes the sentence in each `sentenceClassifier` question. |
| `sentenceOf` | const | conversions | The sentence one `sentenceClassifier` question asks about. |
| `sentenceClassifier` | const | classifiers | The `invented` question asked of each sentence of a claim, in one request. |
| `Probabilities` | interface | models | The three probabilities one evaluation came back with. |
| `Reading` | interface | models | One reading, and what asking for it cost. |
| `find` | const | conversions | Whether one reading asks anything of the completion at all. |
| `unrecorded` | const | predicates | Whether a reading is the one this brake ends a run over. |
| `newest` | const | conversions | The newest `outputBytes` of a check's result, stating what it dropped. |
| `UnjudgedReason` | type | models | Why one completion went unjudged. |
| `unjudged` | const | constructors | The failure an unjudged completion ends the turn with. |
| `refusedBytes` | const | constants | The most of the refused completion the failure carries, in UTF-8 bytes. |
| `refused` | const | conversions | The refused completion as the failure quotes it, bounded by `refusedBytes`. |
| `refusedIn` | const | conversions | The completion a refusal's message quotes, as `refused` bounded it. |
| `unproven` | const | constructors | The failure an unrecorded claim ends the run with. |
| `read` | const | conversions | Asks Jev about one completion, or says nothing at all. |
| `demand` | const | constructors | States what the record does not record, and names the two ways out. |
| `quote` | const | conversions | The canonical JSON of a value, which is how this brake quotes one. |
| `prose` | const | conversions | The head of a prose field, bounded by `proseBytes`. |

## Judgement

`import * as Judgement from "@smthrs/harness/Judgement"`

The one way this package asks Jev a question.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Unjudged` | interface | models | Why a reading could not be judged, in words safe to journal. |
| `unconfigured` | const | constants | The failure of a reading on a host that binds no `Evaluator`. |
| `Asked` | interface | models | What one request asked and what came back, as `DecisionSettled` carries it. |
| `Read` | interface | models | One reading: the decoded answers and the record of asking. |
| `measured` | const | constructors | Asks through the bound `Evaluator`, keeping usage, confidence, the state as sent and latency. |
| `read` | const | constructors | Asks like `measured`, and fails as `Unjudged` whenever no answer could be obtained. |
| `maxStateBytes` | const | constants | The largest state one reading sends, in UTF-8 bytes of its JSON. |
| `ItemQuestions` | type | models | The questions `perItem` asks about each item, built per index. |
| `ItemAnswers` | type | models | The answers `perItem` reads for one item. |
| `PerItemOptions` | interface | models | What `perItem` declares. |
| `ItemState` | interface | models | The state of one `perItem` request. |
| `ItemsRead` | interface | models | One per-item reading: answers in input order and every request's record. |
| `PerItem` | interface | models | A declared per-item reading. |
| `perItem` | const | constructors | Declares one set of questions asked about each of many items. |
| `decision` | const | conversions | The `decision-settled` row for one request. |
| `unjudgedEvent` | const | conversions | The `decision-unjudged` row for a reading that failed. |
| `Recorded` | interface, const | models, schemas | What one recorded reading holds, and its durable schema. |
| `recorded` | const | constructors | Takes one reading inside a run as a durable boundary. |
| `emitRecorded` | const | conversions | Journals a recorded reading: its decisions in order, then its unjudged row. |
| `taskBytes` | const | constants | The most of a run's task one reading carries, in UTF-8 bytes. |
| `task` | const | conversions | The task as a reading carries it, both ends kept. |

## Intake

`import * as Intake from "@smthrs/harness/Intake"`

What an agent is shown of an inbound repository event's author text.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `withheldPlaceholder` | const | constants | What replaces a text the screen withheld. |
| `ignoreConfidence` | const | constants | How sure the `kind` answer must be before a spam or irrelevant event is ignored. |
| `injectionProbability` | const | constants | How probable the `injection` answer must be before a text is withheld. |
| `maximumStateBytes` | const | constants | The most UTF-8 bytes one JSON-encoded state may take. |
| `maximumStates` | const | constants | The most texts one event may carry into one screen. |
| `Source` | const | schemas | Which part of an event a text is. |
| `State` | const, type | schemas, models | One text of an inbound event, as the classifier sees it. |
| `classifier` | const | constructors | The one classifier, `intake/event`, every inbound text is judged by. |
| `Text` | interface | models | One text of an event: its state and where in the payload it is. |
| `texts` | const | constructors | The texts of a GitHub-shaped event payload. |
| `redact` | const | conversions | The payload with the named texts replaced by the placeholder. |
| `Answer` | const, type | schemas, models | Jev's answers about one text. |
| `Screening` | const, type | schemas, models | What one screen decided. |
| `Coverage` | const, type | schemas, models | What a screen read: every text's id, encoded size, and whether Jev answered it. |
| `Screened` | interface | models | A screened event. |
| `Unscreened` | class | errors | The screen could not answer every text, so no model may read the event. |
| `screen` | const | constructors | Screens one event's texts with Jev, in one batch. |

## Relevance

`import * as Relevance from "@smthrs/harness/Relevance"`

What a run is shown of the human-provided items it could be shown.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Kind` | const, type | models | What an item is. |
| `Item` | const, type | schemas, models | One human-provided item a run could be shown. |
| `Context` | const, type | schemas, models | What every reading is told beside its items. |
| `withholdAt` | const | constants | The probability of "unnecessary" at or above which an item is withheld. |
| `itemBytes` | const | constants | The most of one item's text a reading carries, in UTF-8 bytes. |
| `reader` | const | constructors | The reading: one question per item, `unnecessary_${index}`. |
| `Verdict` | interface | models | Jev's verdict on one item. |
| `Reading` | interface | models | One reading: a verdict per item in input order, and the record of asking. |
| `judge` | const | constructors | Asks Jev which of the items the run does not need. |
| `settled` | const | conversions | The `relevance-settled` row for a reading: ids and digests, never text. |
| `flowItem` | const | constructors | A catalog entry as an item: a `skill` when its body is markdown, else a `flow`. |
| `Document` | const, type | schemas, models | One human-provided instruction file. |
| `Chunk` | interface | models | One piece of an instruction file, as `chunks` splits it. |
| `chunks` | const | constructors | Splits instruction files into the chunks a reading judges, in order. |
| `render` | const | conversions | The project-instructions block of every chunk not withheld. |

## Supervisor

`import * as Supervisor from "@smthrs/harness/Supervisor"`

The reading Jev takes of a run while it is still running.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `frameBytes` | const | constants | The most of one frame's cell, prose or prints the snapshot carries, in UTF-8 bytes. |
| `recentFrames` | const | constants | How many of the newest frames a snapshot carries. |
| `recalledLimit` | const | constants | The most rows one reading recalls from `Memory`. |
| `closeGraceMs` | const | constants | How long a run that ends with a reading in flight waits for it to settle and journal, in milliseconds. |
| `thrashingAt` | const | constants | At or above this probability of `thrashing`, the reading crosses. |
| `offTargetAt` | const | constants | At or below this probability of `on_target`, the reading crosses. |
| `suspectAt` | const | constants | At or above this probability of `suspect`, the reading crosses. |
| `contextAt` | const | constants | At or above this probability of `outdated_context` or `irrelevant_context`, a judged run whose context is above `Compaction.judgedAbove` tokens compacts at its next frame. |
| `Level` | const | schemas | The three rungs every operational-state question is scored on. |
| `levels` | const | constants | The rungs as the score question declares them, in order. |
| `Help` | const | schemas | The one word a person is shown about a run. |
| `emotions` | const | constants | The five operational states, in the order they are asked and journaled. |
| `Emotion` | type | models | One of `emotions`. |
| `Frame` | const | schemas | One recent frame as the snapshot carries it. |
| `Signals` | const | schemas | The counts the deterministic controls keep, handed over as they stand. |
| `Recalled` | const | schemas | One row recalled from memory. |
| `skillLimit` | const | constants | The most skills one snapshot offers. |
| `skillBytes` | const | constants | The most of one skill's description a snapshot carries, in UTF-8 bytes. |
| `calledLimit` | const | constants | The most distinct flow names a snapshot's `called` carries. |
| `Skill` | const, type | schemas, models | One skill the run could read and has neither called nor read. |
| `skill` | const | constructors | One skill as a snapshot offers it: its description's head, wrapped as untrusted data. |
| `Snapshot` | const | schemas | Everything one supervisor reading is a reading of. |
| `monitorPrefix` | const | constants | The prefix of every question a monitor adds to a reading. |
| `MonitorQuestions` | type | models | The questions a snapshot's monitors add, by `monitor_<id>`. |
| `classifierFor` | const | classifiers | The classifier for a snapshot with these monitor questions. |
| `classifier` | const | classifiers | The classifier over a bare snapshot: the fixed questions and no monitor booleans. |
| `Reading` | interface | models | What one evaluation came back with, decoded, each monitor's probability among it. |
| `read` | const | conversions | Asks Jev about one snapshot and its monitor questions; fails, typed, whenever an answer could not be obtained. |
| `Memory` | const | services | The memory a supervisor reads rows from, and the run-end transcript miner writes accepted facts to. |
| `MemoryFailure` | interface | models | What a `Memory` fails with: the store's own account, safe to journal. |
| `memoryNone` | const | constructors | A memory with nothing behind it. |
| `triggers` | const | constants | The five triggers a reading fires, by name, each with the inequality that fires it. |
| `Triggerable` | type | models | The fields of a `Reading` the triggers read. |
| `Trigger` | type | models | One of `triggers`. |
| `triggered` | const | conversions | The triggers one reading fires, in declaration order. |
| `contextTriggers` | const | constants | The triggers that compact the run's context instead of nudging it. |
| `ContextTrigger` | type | models | One of `contextTriggers`. |
| `crosses` | const | conversions | Whether one reading crosses: any trigger but a context one fires. |
| `compacting` | const | conversions | The context triggers one reading fires, in declaration order: why a judged run that is sent this reading compacts at its next frame. |
| `nudge` | const | conversions | The nudge a crossed reading puts in front of the run, naming its evidence. |
| `recalledInsert` | const | conversions | Renders one recalled row as the run reads it. |
| `head` | const | conversions | The head of a frame's cell or prose, bounded by `frameBytes`. |
| `tail` | const | conversions | The newest `frameBytes` of a frame's prints. |
| `prose` | const | conversions | What the model wrote around its cell: the reply with every fenced cell removed. |

## Monitor

`import * as Monitor from "@smthrs/harness/Monitor"`

What one supervisor reading can put in front of the run, and when.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Kind` | type | models | What a monitor watches for. |
| `Common` | interface | models | The fields every monitor declares. |
| `Questioned` | interface | models | A monitor that adds one boolean question to the supervisor's Jev call. |
| `Derived` | interface | models | A monitor scored from answers the supervisor already asks. |
| `Monitor` | type | models | One declared monitor. |
| `Budget` | type | models | The fields `make` fills from `budgets`. |
| `Input` | type | models | A monitor as declared, with its budget optional. |
| `budgets` | const | constants | The budget each kind starts from. |
| `idPattern` | const | constants | The ids a monitor may take. |
| `questionId` | const | conversions | The classifier question id of one monitor. |
| `make` | const | constructors | Declares one monitor, filling any budget field from its kind's `budgets`. |
| `InvalidMonitor` | class | errors | A monitor declaration that cannot be run. |
| `validate` | const | validation | Admits a set of monitors, or names the first one that cannot be run. |
| `lint` | const | constructors | The supervisor's own nudge as a monitor. |
| `paranoidText` | const | constants | What the `paranoid` monitor says. |
| `carefulText` | const | constants | What the `careful` monitor says. |
| `stepBackText` | const | constants | What the `step_back` monitor says. |
| `clarifyText` | const | constants | What the `clarify` monitor says. |
| `moods` | const | constructors | Stance monitors over the emotions and help the supervisor already reads. |
| `defaults` | const | constructors | The built-in monitors: `lint` then `moods`. |
| `skillText` | const | conversions | What the skill monitor for one skill says. |
| `skills` | const | constructors | One monitor per skill the snapshot offers, asking whether reading it now would help. |
| `useJevText` | const | constants | What the `use_jev` monitor says. |
| `useJev` | const | constructors | The lint that nudges a run judging printed items by hand toward one `jev` call. |
| `questions` | const | conversions | The questions one snapshot adds to the supervisor's call. |
| `Row` | interface | models | One monitor's value in one reading. |
| `Candidate` | interface | models | A crossed monitor's message, rendered against the reading it crossed on. |
| `Evaluation` | interface | models | What one reading says about every monitor. |
| `evaluate` | const | conversions | Scores every monitor against one reading. |
| `Entry` | const, type | schemas, models | One monitor's durable delivery state. |
| `Ledger` | const, type | schemas, models | Every monitor's delivery state, by monitor id. |
| `fresh` | const | constants | The state of a monitor with no entry. |
| `Gated` | interface | models | What one drain delivers and withholds. |
| `gate` | const | conversions | Decides, at the steering drain, which one crossed monitor is delivered. |

## Sufficiency

`import * as Sufficiency from "@smthrs/harness/Sufficiency"`

The evidence that is already complete.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `retained` | const | constants | How many distinct failing checks one run carries forward. |
| `Failure` | class | models | One check that reported a failure, and where the run was when it did. |
| `Ledger` | const | schemas | The failing checks this run carries, oldest first and bounded. |
| `remember` | const | combinators | Records one frame's failing checks against the epoch it ran in. |
| `Sufficient` | interface | models | A failure this run has answered, and the check that answered it. |
| `find` | const | conversions | Finds a failing-before, passing-after pair this frame has completed. |
| `unanswered` | const | conversions | The remembered failures that no passing check has answered yet. |
| `observation` | const | constructors | States that the run holds both halves of its own evidence. |

## VariablesPanel

`import * as VariablesPanel from "@smthrs/harness/VariablesPanel"`

The variables panel: what the realm holds, stated every frame.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `bound` | const | constants | How many names the panel prints before it starts counting instead. |
| `Binding` | class | models | One name the realm holds, with the cheap facts a probe can read off it. |
| `Stamp` | class | models | One name the realm holds, with the frames that first and last bound it. |
| `Ledger` | const | models | Every name the realm holds, with the frames that bound it. |
| `stamp` | const | combinators | Re-stamps the panel against the bindings a frame closed on. |
| `render` | const | conversions | Renders the panel for one frame's prompt. |

## QuickJSSandbox

`import * as QuickJSSandbox from "@smthrs/harness/QuickJSSandbox"`

(not
re-exported from the root)

The QuickJS-WASM sandbox binding. The cell runs inside a QuickJS interpreter
compiled to WebAssembly, a genuinely separate JavaScript realm with no
reference to the host's globals, prototypes, or module loader. The same
single-file variant runs unmodified on Node and in a browser. Which QuickJS
build is compiled is a seam: a host whose runtime forbids compiling WebAssembly
from bytes, such as Cloudflare's workerd, provides `Variant` instead and names
a build whose module came from its toolchain.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `cacheSuccessful` | const | constructors | Caches only a successful asynchronous load; a rejection may be retried. |
| `layerVariant` | const | layers | Provides a build the host names. |
| `loadModule` | const | constructors | Loads a QuickJS module through the sandbox's typed failure boundary. |
| `Variant` | class | services | The QuickJS build the sandbox compiles. |
| `VariantService` | interface | models | The QuickJS build the sandbox compiles. |
| `layerVariantLive` | const | layers | Provides the single-file build, which Node and a browser both compile. |
| `ComputeClockService` | interface | models | Synchronous monotonic-enough clock required by QuickJS's interrupt callback. |
| `ComputeClock` | class | services | Synchronous monotonic-enough clock required by QuickJS's interrupt callback. |
| `layerClockLive` | const | layers | Provides the browser-safe host clock behind the QuickJS clock seam. |
| `makeWithVariant` | const | constructors | Constructs the QuickJS sandbox over the build the host names, compiling the WebAssembly module once. |
| `makeWithClock` | const | constructors | Constructs the QuickJS sandbox over the single-file build. |
| `make` | const | constructors | Constructs the QuickJS sandbox with the live clock layer. |
| `layerWithVariant` | const | layers | Provides the QuickJS sandbox over the build the host names. |
| `layer` | const | layers | Provides the QuickJS sandbox over the single-file build. |

## QuickJSLifecycle

`import { QuickJSLifecycle } from "@smthrs/harness"`

Portable primitives shared by the cell sandbox and presentation realm:
`stackBytes`, `prelude(additionalGlobals)`, `interruptBudget(now)`,
`utf8Length(text)`, `abandon(module)` and `isQuarantined(module)`.
The interrupt budget exposes `arm(ms, polls)`, `pause(ms)` and `poll()`;
`poll()` preserves the first `"time"` or `"steps"` crossing until rearmed.
Quarantine is shared by compiled module identity and permits at most one
abandoned runtime. These utilities install no host bridge or object hardening;
each consumer retains its security policy.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `stackBytes` | const | models | Keep the interpreter under the host stack: each QuickJS byte costs roughly three host bytes. A host overflow leaves an unsafe, undisposable runtime. |
| `prelude` | const | constructors | Deterministic globals removed by both consumers. Presentation also removes weak references; the harness retains its own persistent-realm policy. |
| `abandon` | const | mutations | Refuse further allocations after one runtime becomes unsafe to dispose. Shared across every consumer and service using the same compiled module. |
| `isQuarantined` | const | predicates | Whether the module may allocate another runtime. |
| `interruptBudget` | const | constructors | A resettable synchronous interrupt deadline and poll budget. Paused host calls refund compute time, while each consumer keeps its total wall clock. |
| `utf8Length` | const | conversions | UTF-8 length without allocating an encoded buffer. Lone surrogates count as the three-byte replacement character, matching TextEncoder. |

## RealmFlow

`import { RealmFlow } from "@smthrs/harness"`

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `Request` | interface | models | `{ _tag: "Action"; key: string; name: string; payload: unknown }`, addressed by the canonical interpreter node. |
| `Receipt` | interface | models | Extends Request with `outcome`: Success carrying `value`, or Failure carrying `error`. Immutable host-journaled progress. |
| `Input` | interface | models | Pinned `source`, `expectedTag`, decoded `payload`, `allowedActions`, optional prior `receipts`. |
| `Result` | type | models | Request, or `{ _tag: "Complete"; value: unknown }` after success-schema validation. |
| `agentAction` | constant | constants | `"@smthrs/agent/AgentAction"`; offer it in allowedActions to admit agent steps. |
| `AgentPayload` | schema | models | `{ step: string; seat: string; prompt: string }`; the host owns the model and limits. |
| `RealmFlowError` | tagged error | models | Sanitized `code`: invalid_source, execution_failed, limit_exceeded, runtime_failed, forbidden_import, action_not_allowed. Source and values stay out of diagnostics. |
| `version` | constant | identity | Digest of the pinned compiler/runtime inputs used to identify realm semantics. |
| `step` | function | execution | `(input: Input) => Effect<Result, RealmFlowError, QuickJSVariant.Variant>`; a fresh bounded realm runs the actual SDK interpreter. The host journals each returned action before invoking step again. |
| `layerDefaultVariant` | layer | models | The default single-file QuickJS variant, required by step. |

## ExternalTranscript

`import * as ExternalTranscript from "@smthrs/harness/ExternalTranscript"`

The conversations of agents a person runs beside Smithers, decoded from the agent's own transcript file into ordered, read-only entries (mvp.md M-38, ui-components.md T-UI-07 S2).

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `AgentKind` | const | models | The agents whose transcripts decode here. |
| `EditedFile` | const | models | One edited file as the agent reported it: its path, the kind of change and the unified diff. |
| `Part` | const | models | What one entry says. Tool parts keep the agent's correlation id; edits keep the path and the reported outcome; a body the agent encrypted is a placeholder in its place, never dropped. |
| `Entry` | const | models | One read-only entry of an external conversation, in source order. |
| `ExternalTranscriptErrorCode` | const | errors | Why a transcript did not decode. |
| `ExternalTranscriptError` | class | errors | A transcript this module refuses to read, with the line it stopped at. |
| `codexReleases` | const | constants | The Codex CLI releases whose rollout shape this module reads, by `major.minor`. |
| `CodexState` | interface | models | What a Codex decode remembers between chunks. |
| `CodexCall` | interface | models | A Codex code-mode request waiting for its output: the tool's name and the script it was given. |
| `codexStart` | const | constructors | The state before the first byte. |
| `Decoded` | interface | models | A decoded chunk: the entries it completed and the state to pass with the next chunk. |
| `Refused` | type | errors | A decoding error with the entries already read and the decoder state at the failure. |
| `decodeCodex` | const | decoding | Decode the next chunk of a Codex rollout. Pass `codexStart` with the first chunk and the returned state with each following one; any partition of the same bytes yields the same entries. |
| `claudeReleases` | const | constants | The Claude Code release lines whose transcript shape this module reads, by `major.minor`. |
| `ClaudeCall` | interface | models | A Claude Code tool call waiting for its result: the tool's name, its input and when the agent asked. |
| `ClaudeState` | interface | models | What a Claude Code decode remembers between chunks. |
| `claudeStart` | const | constructors | The state before the first byte. |
| `decodeClaude` | const | decoding | Decode the next chunk of a Claude Code session transcript. Pass `claudeStart` with the first chunk and the returned state with each following one; any partition of the same bytes yields the same entries. |

## QuickJSVariant

`import { QuickJSVariant } from "@smthrs/harness"`

The QuickJS build a host names, and its compiled WebAssembly module.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `cacheSuccessful` | const | constructors | Caches only a successful asynchronous load; a rejection may be retried. |
| `VariantService` | interface | models | The QuickJS build a realm compiles. |
| `Variant` | class | services | The QuickJS build a realm compiles. |
| `layerVariant` | const | layers | Provides a build the host names. |
| `loadModule` | const | constructors | Loads a QuickJS module through the sandbox's typed failure boundary. |
| `compiledModule` | const | constructors | The module for the build the host names, compiled on first use and shared by every realm over the same variant. A failed compile is retried on the next use. |

## QuickJSWorkerd

`import * as QuickJSWorkerd from "@smthrs/harness/QuickJSWorkerd"`

The QuickJS build on Cloudflare's workerd, for a Worker or Durable Object that runs an agent's cells.

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `variantFrom` | const | layers | The separate-file build over the compiled module `load` gives. A load that fails is the sandbox failing to build, `SandboxError` with code `runtime_failed`, and is tried again the next time the layer is built. |
| `variant` | const | layers | The build on workerd: the `.wasm` module the Worker's bundle carries. |

## ZembedSandbox

`import * as ZembedSandbox from "@smthrs/harness/ZembedSandbox"`

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `makeWithModule` | const | constructors | Creates a sandbox with an optional precompiled WebAssembly module. |
| `makeFromAsset` | const | constructors | Fetches and compiles the browser host's trusted WebAssembly asset. |
| `make` | const | constructors | Loads the default image when the host selects zembed. |
| `layer` | const | layers | Provides the sandbox to every realm in the scope. |

## ZembedWorkerd

`import * as ZembedWorkerd from "@smthrs/harness/ZembedWorkerd"`

| Export | Kind | Category | Summary |
| --- | --- | --- | --- |
| `layerFrom` | const | layers | Creates the sandbox from the compiled module returned by the supplied loader. |
| `layer` | const | layers | Uses the WebAssembly module bundled by the Worker toolchain. |
