/**
 * The durable half of {@link ChildFlows}: detached children as real runs.
 *
 * `ChildFlows` declares `agent/spawn`, `agent/send`, `agent/await`, and
 * `agent/cancel` and leaves the lifecycle behind the injected
 * {@link ChildFlows.Children} port, because nothing in a browser-safe package can honestly claim to persist a
 * detached run. This module is the implementation a host with a durable engine
 * supplies. Every operation is a durable one:
 *
 * - `spawn` starts a run of its own — a separate row, a separate claim, a
 *   separate journal — linked to the caller through the engine's parent-edge
 *   table. It is spawned with the result DISCARDED, which is what records
 *   `onParentExit: "detach"` on the child, so the child outlives the run that
 *   started it instead of being cancelled with it.
 * - `await` reads the child's settled result out of the run store, so it works
 *   from a different engine, a different process, and a later incarnation than
 *   the one that spawned it.
 * - `send` steers the child through the control plane, which admits a durable
 *   `human-steer` message the child drains at its next turn boundary.
 * - `cancel` stops the child through the same control plane, so the request
 *   is durable and reaches a child another process is driving.
 *
 * **What it is allowed to touch.** Three services and no more: the flow
 * runtime that starts and polls executions, the run store that says whether a
 * child exists, and the control plane that steers one. It reaches into no
 * engine internals — the engine's own state document is read through the one
 * public field `RunStore.RunRow.stateJson`, projected down to the single key
 * this port needs (see {@link ChildState}) — so the port composes over any
 * runtime that satisfies those three contracts rather than over one engine
 * implementation.
 *
 * **Whose children it reaches.** `await`, `send`, and `cancel` take the child id as a
 * plain string a cell writes, so a call made inside a run is restricted to
 * that run's own child namespace — the ids `childExecutionId` derives from its
 * execution id. Without that, the string was a selector over every run the host
 * could see, and a cell that learned another run's id read its result and
 * steered it. A call made from OUTSIDE any run is the host collecting a child
 * of its own, which is the cross-process path below and is not model-reachable:
 * such a caller composed this port and already holds the run store and the
 * control plane it reads and steers through.
 *
 * Inside a flow, `await` parks the caller on durable timers between checks.
 * Its journaled deadline survives replay, so resuming a parent cannot restart
 * the wait budget. Outside a flow, a host collector polls in memory.
 *
 * @since 0.1.0
 */

import { Control, type ControlError } from "@smthrs/control"
import { Action, DurableClock, Flow, FlowRuntime } from "@smthrs/flow"
import { Redaction } from "@smthrs/journal"
import { RunStore } from "@smthrs/run-store"
import * as Cause from "effect/Cause"
import * as EffectDigest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { ChildError } from "./ChildFlows.ts"
import * as ChildFlows from "./ChildFlows.ts"
import { truncated } from "./internal/Truncate.ts"

/**
 * Private workspace lease bound to one detached child execution.
 *
 * @category models
 * @since 0.1.0
 */
export interface ChildWorkspaceLease {
  readonly leaseId: string
  readonly root: string
  readonly backend: string
}

/**
 * Optional workspace lease port for isolating detached child runs in private
 * Copy-on-Write workspaces (such as SFS leases via `@smthrs/sandbox`).
 *
 * @category models
 * @since 0.1.0
 */
export interface ChildWorkspaceLeasePort {
  /** Reattach to the same immutable identity on replay, including completed runs. */
  readonly acquireForChild: (input: {
    readonly parentExecutionId: string
    readonly childExecutionId: string
    readonly flow: string
    readonly label: string
  }) => Effect.Effect<ChildWorkspaceLease, unknown>
  /** Idempotent. The host must also reap detached children never awaited by their parent. */
  readonly releaseForChild: (childExecutionId: string) => Effect.Effect<void, unknown>
}

/**
 * How a host wires detached children onto its engine.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options {
  /**
   * The flows a child may run, by `_tag`.
   *
   * This is the authority behind `ChildError { code: "not_found" }`: a name
   * that is not here names nothing this host can start, and saying so is
   * data the cell can route around. Registering the flow with the runtime is
   * separate and still required — this list is what the child lifecycle is
   * allowed to reach, not what the engine knows how to run.
   */
  readonly flows: ReadonlyArray<Flow.Any>
  /**
   * How long `await` waits before re-reading a child that has not settled,
   * and how long `spawn` waits between checks for the child's run row.
   *
   * Defaults to 250 ms.
   */
  readonly pollInterval?: Duration.Input | undefined
  /**
   * How long `spawn` waits for the child's run row to exist before reporting
   * that the child never started.
   *
   * `spawn` returns an id, so the id has to name something durable by the time
   * it does — otherwise a later `await` from another process would be waiting
   * on a run that was never created. Defaults to 30 seconds.
   */
  readonly startTimeout?: Duration.Input | undefined
  /**
   * How long `await` polls a child that has not settled before answering
   * `still_running`, when the call names no `timeoutSeconds`.
   *
   * A child parked on an approval nobody answers would otherwise hold the
   * parent's cell call in a poll loop forever. Defaults to 10 minutes.
   */
  readonly awaitTimeout?: Duration.Input | undefined
  /**
   * Optional private workspace lease port. When provided, `spawn` acquires an
   * isolated workspace lease keyed by the child execution ID before admitting
   * the child, injects `workspaceRoot`, `workspaceLeaseId`, and
   * `workspaceBackend` into object payloads (preserving caller-supplied fields),
   * releases newly acquired leases if admission fails, and `cancel` releases
   * the lease when cancellation stops the child.
   */
  readonly workspaceLease?: ChildWorkspaceLeasePort | undefined
}

/**
 * The execution id a labelled child of `parentExecutionId` runs under.
 *
 * Derived rather than minted, so a parent that is re-driven — a resume, a
 * reclaim, a replayed cell — spawns the SAME child rather than a second one:
 * the engine's create is idempotent on the execution id. The label is
 * therefore the child's identity within its parent, and two concurrent
 * children need two labels. A label names one flow and one input: `spawn`
 * refuses a label a child already holds when it is asked for another flow or
 * another input, since that request would otherwise be dropped and a later
 * `await` would answer with the first child's output.
 *
 * @category constructors
 * @since 0.1.0
 */
export const childExecutionId = (
  parentExecutionId: string,
  label: string
): string => `child-v2:${parentExecutionId.length}:${parentExecutionId}${label.length}:${label}`

/** Checks ancestry through the length-delimited parent component. */
const ownsChild = (parentExecutionId: string, child: string): boolean => {
  let current = child
  while (true) {
    const prefix = /^child-v2:(\d+):/.exec(current)
    if (prefix === null) return false
    const start = prefix[0].length
    const length = Number(prefix[1])
    const parent = current.slice(start, start + length)
    const label = /^(\d+):([\s\S]*)$/.exec(current.slice(start + length))
    if (label === null || childExecutionId(parent, label[2]!) !== current) return false
    if (parent === parentExecutionId) return true
    current = parent
  }
}

const notFound = (message: string): ChildError => new ChildError({ code: "not_found", message })

const failed = (message: string): ChildError => new ChildError({ code: "failed", message })

/**
 * The refusal a lifecycle call gets when it names a run outside its children.
 *
 * `not_found`, deliberately: a cell that asked for a run it does not own has no
 * business learning whether that run exists, and `not_found` is the code that
 * tells a cell to stop asking rather than to retry. The message names the shape
 * of an id this run CAN use, which is what a cell that mistyped a label needs,
 * and says nothing about the run it asked for.
 */
const unowned = (operation: string, parentExecutionId: string, child: string): ChildError =>
  notFound(
    `${operation} knows no child run ${child}. A child of this run is named ` +
      `${childExecutionId(parentExecutionId, "<label>")}, so that id belongs to another run.`
  )

/**
 * The largest rendered child cause returned to a cell.
 *
 * 2,048 characters preserve a useful typed error and its immediate context
 * without copying an unbounded engine stack into the cell transcript and its
 * durable call record. Redact the complete text before clipping it, so the
 * bound cannot cut a credential into an unrecognizable prefix.
 */
const maxChildFailureCauseCharacters = 2_048

const boundedCause = (cause: Cause.Cause<unknown>): string =>
  truncated(String(Redaction.redact(Cause.pretty(cause))), maxChildFailureCauseCharacters)

/**
 * The one thing this port reads out of a child run's state document.
 *
 * `RunStore` publishes a run's state as `RunRow.stateJson`, an opaque string
 * it neither writes nor interprets, and a runtime fills it with whatever it
 * needs to resume the run. `await` needs one key out of it: the name of the
 * flow the child is running, because `FlowRuntime.poll` addresses an
 * execution by declaration and a cell only ever has the child's id. `spawn`
 * reads that name and one more, the input the child was admitted with
 * (`payload`, the flow's identity snapshot of it), to refuse a label that
 * already names a child doing other work.
 *
 * Declared here, narrow, rather than imported from an engine: a projection
 * that names two fields is a dependency on those fields, which is the
 * smallest one that can answer the questions. Excess keys decode away, so a
 * runtime that records more than this — every runtime does — still satisfies
 * it, and one that records no `payload` is compared by flow name alone.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ChildState = Schema.Struct({
  flowName: Schema.String,
  payload: Schema.optionalKey(Schema.Unknown)
})

/** Whether two JSON values are the same value: object key order aside, as the engine compares a run's input. */
const sameJson = (left: unknown, right: unknown): boolean => {
  if (left === right) return true
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every((key) =>
      Object.hasOwn(right, key) &&
      sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
    )
}

const decodeChildState = Schema.decodeUnknownEffect(Schema.fromJsonString(ChildState))

/**
 * Renders a child's success value as the text `agent/await` answers with.
 *
 * A string child answers with its own text rather than with a quoted JSON
 * string, because the value is going into a model's context and the quotes
 * would be noise.
 */
const asText = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value ?? null)

/**
 * Builds the durable child port over this host's engine and run store.
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = (
  options: Options
): Effect.Effect<
  ChildFlows.Children,
  never,
  Control.Control | (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | RunStore.RunStore
> =>
  Effect.gen(function*() {
    const runtime = yield* FlowRuntime.FlowRuntime
    const store = yield* RunStore.RunStore
    const control = yield* Control.Control
    /**
     * Captured at construction, not required per call.
     *
     * `ChildFlows.Children` fixes every method's requirement channel at
     * `never`, so a service a method needs has to be resolved here. Hashing is
     * one: `send` names its message with the canonical step key, and that
     * derivation takes its digest from injected cryptography rather than a
     * global, so the port has to hold the service to be able to run it.
     */
    const crypto = yield* EffectDigest.Digest
    const random = yield* SecureRandom.SecureRandom
    const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? "250 millis")
    const startTimeout = Duration.fromInputUnsafe(options.startTimeout ?? "30 seconds")
    const awaitTimeout = Duration.fromInputUnsafe(options.awaitTimeout ?? "10 minutes")
    const declarations = new Map(options.flows.map((flow) => [flow._tag, flow]))

    /**
     * The child's run row, or nothing if no such run exists yet.
     *
     * Only `not_found_row` becomes "nothing". A store that cannot answer is a
     * typed `failed`, logged with its cause: reporting it as an absent child
     * would tell a cell its child never existed, which is a different and much
     * worse claim, and a transient store error (a busy database, an I/O
     * failure) is not a defect in the calling cell.
     */
    const rowOf = (executionId: string): Effect.Effect<Option.Option<RunStore.RunRow>, ChildError> =>
      store.get(executionId).pipe(
        Effect.map(Option.some),
        Effect.catch((error) =>
          error.code === "not_found_row"
            ? Effect.succeedNone
            : Effect.logWarning(`agent: the run store could not read child run ${executionId}`, {
              code: error.code,
              method: "get"
            }).pipe(
              Effect.andThen(Effect.fail(failed(`The run store could not read the child run ${executionId}.`)))
            )
        )
      )

    /**
     * The parent run this operation belongs to.
     *
     * Read from the ambient context rather than injected: a `Children` method
     * is invoked inside the flow body that called it, so the instance is
     * whatever run is executing. A call from outside any run has no parent to
     * link a child to and no identity to derive one's id from, which the
     * refusal says.
     */
    const parentInstance = (operation: string) =>
      Effect.serviceOption(FlowRuntime.FlowInstance).pipe(
        Effect.flatMap(Option.match({
          onNone: () =>
            Effect.fail(
              new ChildError({
                code: "unsupported",
                message: `${operation} needs a running flow to attach the child to, and none is executing.`
              })
            ),
          onSome: Effect.succeed
        }))
      )

    /**
     * Refuses a lifecycle call that names a run the caller did not start.
     *
     * `await` and `send` are reachable by a model: `ChildFlows.source` binds
     * them as tools whose `child` is a plain string the cell writes. Checking
     * only that the id names an existing row made that string a selector over
     * every run on the host, so a cell that learned another run's id read its
     * result and steered it. The ambient instance is the run this call is
     * executing inside — the same identity `spawn` derived the child's id from
     * — so comparing the two is the whole ownership question.
     *
     * A call from OUTSIDE any run is the host collecting a child of its own,
     * which is the documented cross-process path and is not model-reachable:
     * such a caller composed this port and already holds the run store and the
     * control plane the operations read and steer through, so refusing it
     * would take nothing away from anyone.
     */
    const ownedByCaller = (operation: string, child: string): Effect.Effect<void, ChildError> =>
      Effect.serviceOption(FlowRuntime.FlowInstance).pipe(
        Effect.flatMap(Option.match({
          onNone: () => Effect.void,
          onSome: (parent: FlowRuntime.FlowInstance["Service"]) =>
            ownsChild(parent.executionId, child)
              ? Effect.void
              : Effect.fail(unowned(operation, parent.executionId, child))
        }))
      )

    const declarationOf = (flowName: string, operation: string) => {
      const flow = declarations.get(flowName)
      return flow === undefined
        ? Effect.fail(notFound(`${operation} does not know the flow ${flowName}.`))
        : Effect.succeed(flow)
    }

    /**
     * Waits for the run row a forked spawn is creating, or for the start
     * attempt to end without one.
     *
     * The fiber is polled BEFORE the row on purpose. A row read that follows a
     * finished start attempt is final — nothing is left to write one — so an
     * absent row at that point means the runtime refused to start the flow and
     * created nothing. Reading in the other order would race a child that
     * settles the instant it starts and report a working child as missing.
     *
     * Every refusal here is `failed`, never `not_found`. `declarationOf` has
     * already proved the flow is one this port was given, so nothing about a
     * start that produced no row says the flow is absent. `not_found` belongs
     * to the one question it answers, "is there such a flow", and a cell that
     * reads it decides never to ask again; spending it on an engine that
     * declined to create a row told the cell to give up on a flow that exists.
     */
    const awaitStarted = (
      child: string,
      flow: Flow.Any,
      label: string,
      payload: unknown,
      fiber: Fiber.Fiber<unknown, unknown>
    ): Effect.Effect<void, ChildError> =>
      Effect.gen(function*() {
        const flowName = flow._tag
        const ended = yield* Effect.sync(() => fiber.pollUnsafe())
        const row = yield* rowOf(child)
        if (Option.isSome(row)) return yield* sameChild(row.value, child, flow, label, payload)
        if (ended !== undefined) {
          if (Exit.isFailure(ended)) {
            return yield* Effect.fail(
              failed(
                `agent/spawn could not start ${flowName}, so the child run ${child} was never created.\n` +
                  boundedCause(ended.cause)
              )
            )
          }
          return yield* Effect.fail(
            failed(
              `agent/spawn could not start ${flowName}: this host's runtime answered without creating ` +
                `the child run ${child}. The flow is declared here, so this is the runtime's refusal ` +
                `to run it rather than a missing flow.`
            )
          )
        }
        yield* Effect.sleep(pollInterval)
        return yield* awaitStarted(child, flow, label, payload, fiber)
      })

    /**
     * Refuses a label that an earlier child already holds for another flow or
     * another input.
     *
     * The row a start finds can be one this call created or one an earlier
     * `spawn` under the same label did, and the engine joins a start to an
     * existing run without running anything. Answering the id then is right
     * for a re-driven parent asking for the child it spawned before, and
     * wrong for a cell asking for different work: its input would be dropped
     * and `await` would answer with the first child's output. The two are
     * told apart the way the engine tells them: by the flow's name and by
     * the input's identity snapshot, which the row holds as `payload`.
     *
     * A state document this port cannot read, or one with no `payload`, is
     * let through: `await` reports the first, and a runtime that records no
     * input gives nothing to compare.
     */
    const sameChild = (
      row: RunStore.RunRow,
      child: string,
      flow: Flow.Any,
      label: string,
      payload: unknown
    ): Effect.Effect<void, ChildError> =>
      Effect.gen(function*() {
        const state = yield* decodeChildState(row.stateJson).pipe(Effect.option)
        if (Option.isNone(state)) return
        const refuse = (what: string) =>
          Effect.fail(
            failed(
              `agent/spawn refused the label ${JSON.stringify(label)}: the child run ${child} already holds it ` +
                `with a different ${what}, so this ${flow._tag} was not started. Spawn it under a label of its own.`
            )
          )
        if (state.value.flowName !== flow._tag) return yield* refuse("flow")
        if (!("payload" in state.value)) return
        const asked = yield* (Flow.payloadSnapshot(flow.payloadSchema, payload) as Effect.Effect<
          Schema.Json,
          Schema.SchemaError
        >).pipe(Effect.option)
        // An input the flow's schema refuses is not the input the child was admitted with.
        if (Option.isNone(asked) || !sameJson(state.value.payload, asked.value)) return yield* refuse("input")
      })

    const spawn: ChildFlows.Children["spawn"] = (input) =>
      Effect.gen(function*() {
        const parent = yield* parentInstance("agent/spawn")
        const flow = yield* declarationOf(input.flow, "agent/spawn")
        const label = input.label ?? input.flow
        const child = childExecutionId(parent.executionId, label)
        const rawPayload = input.input === undefined ? {} : input.input
        let alreadyExists = false
        let lease: ChildWorkspaceLease | undefined
        let payload: unknown = rawPayload
        if (options.workspaceLease !== undefined) {
          if (typeof rawPayload !== "object" || rawPayload === null || Array.isArray(rawPayload)) {
            return yield* Effect.fail(failed("A workspace-backed child requires an object payload."))
          }
          alreadyExists = Option.isSome(
            yield* rowOf(child).pipe(
              Effect.timeoutOrElse({
                duration: startTimeout,
                orElse: () => Effect.fail(failed(`The child run ${child} was not created within its start budget.`))
              })
            )
          )
          lease = yield* options.workspaceLease
            .acquireForChild({
              parentExecutionId: parent.executionId,
              childExecutionId: child,
              flow: flow._tag,
              label
            })
            .pipe(
              Effect.mapError((cause) =>
                failed(
                  `agent/spawn could not acquire a workspace lease for child run ${child}: ${
                    cause instanceof Error ? cause.message : String(cause)
                  }`
                )
              )
            )
          payload = {
            ...(rawPayload as Record<string, unknown>),
            workspaceRoot: lease.root,
            workspaceLeaseId: lease.leaseId,
            workspaceBackend: lease.backend
          }
        }
        // Detached on purpose, and detached in the durable sense: `discard`
        // is what the engine records as the child's `onParentExit` policy, so
        // this child survives its parent's completion instead of being
        // cancelled with it.
        //
        // Fork admission so the start budget and cancellation cleanup can
        // observe a submission that has not returned yet. Discarded execute
        // admits and schedules the child without waiting for its outcome.
        // The durable run row, rather than the fiber, owns the child's lifetime;
        // answer its id only after that row exists.
        // Acquire the fiber with an atomic cleanup registration. It belongs
        // to this start attempt until admission succeeds; every failed exit,
        // including defects and interruption, interrupts and joins it.
        yield* Effect.acquireUseRelease(
          Effect.forkDetach(
            // `Flow.Any` erases the payload and result schemas the typed
            // signature reads its requirements from, so the declaration is
            // passed opaquely: this port addresses flows by NAME, and the name
            // is all a cell ever has. What the schemas would have given is
            // checked where it matters — the engine encodes the payload against
            // the real declaration it registered.
            (runtime.execute(flow as never, {
              executionId: child,
              payload,
              discard: true
            }) as Effect.Effect<unknown, unknown>).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning(
                  `agent: detached child ${child} ended abnormally`,
                  Redaction.redactDiagnostic(Cause.pretty(cause))
                )
              )
            )
          ),
          (fiber) =>
            awaitStarted(child, flow, label, payload, fiber).pipe(
              Effect.timeoutOrElse({
                duration: startTimeout,
                orElse: () => Effect.fail(failed(`The child run ${child} was not created within its start budget.`))
              })
            ),
          (fiber, exit) =>
            Exit.isFailure(exit)
              ? Fiber.interrupt(fiber).pipe(
                Effect.andThen(
                  !alreadyExists && lease !== undefined && options.workspaceLease !== undefined
                    ? options.workspaceLease.releaseForChild(child).pipe(Effect.ignore)
                    : Effect.void
                )
              )
              : Effect.void
        )
        return { child }
      })

    /** The settled outcome of a child, or nothing while it is still going. */
    const outcomeOf = (
      child: string
    ): Effect.Effect<Option.Option<typeof ChildFlows.AwaitOutput.Type>, ChildError> =>
      Effect.gen(function*() {
        const row = yield* rowOf(child)
        if (Option.isNone(row)) {
          return yield* Effect.fail(notFound(`agent/await knows no child run ${child}.`))
        }
        if (row.value.status === "cancelled") {
          return yield* Effect.fail(failed(`The child run ${child} was cancelled.`))
        }
        const state = yield* decodeChildState(row.value.stateJson).pipe(
          Effect.mapError(() => failed(`The child run ${child} has unreadable state.`))
        )
        const flow = yield* declarationOf(state.flowName, "agent/await")
        const result = yield* (runtime.poll(flow as never, child) as Effect.Effect<
          Option.Option<Flow.Result<unknown, unknown>>,
          unknown
        >).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("agent: child polling failed", Redaction.redactDiagnostic(cause))
          ),
          Effect.mapError(() => failed(`The runtime could not poll the child run ${child}.`))
        )
        // Nothing recorded yet: the round has not settled even once.
        if (Option.isNone(result)) return Option.none()
        const settled = result.value
        // A parked round records its suspension on the row, so this is the
        // ordinary "still going" answer for a child waiting on a deferred, a
        // timer, or an approval. Look again.
        if (settled._tag === "Suspended") return Option.none()
        if (settled._tag === "Handoff") {
          // The round continued its lineage under a NEW execution id. This id
          // will never hold a value, and an await that kept polling it would
          // wait forever, so say so instead.
          return yield* Effect.fail(
            failed(`The child run ${child} handed its lineage to ${settled.flow} and holds no value.`)
          )
        }
        if (options.workspaceLease !== undefined) {
          yield* options.workspaceLease.releaseForChild(child).pipe(Effect.ignore)
        }
        if (settled.exit._tag === "Failure") {
          return yield* Effect.fail(
            failed(`The child run ${child} failed.\n${boundedCause(settled.exit.cause)}`)
          )
        }
        return Option.some({ child, output: asText(settled.exit.value) })
      })

    const awaitChild: ChildFlows.Children["await"] = (input) =>
      Effect.gen(function*() {
        yield* ownedByCaller("agent/await", input.child)
        const timeout = input.timeoutSeconds === undefined ? awaitTimeout : Duration.seconds(input.timeoutSeconds)
        const expired = () =>
          Effect.fail(
            new ChildError({
              code: "still_running",
              message: `The child run ${input.child} is still running after ${
                Duration.format(timeout)
              }; await it again to keep waiting.`,
              limitMillis: Duration.toMillis(timeout)
            })
          )
        const parent = yield* Effect.serviceOption(FlowRuntime.FlowInstance)
        if (Option.isNone(parent)) {
          const attempt: Effect.Effect<typeof ChildFlows.AwaitOutput.Type, ChildError> = Effect.flatMap(
            outcomeOf(input.child),
            Option.match({
              onNone: () => Effect.sleep(pollInterval).pipe(Effect.andThen(Effect.suspend(() => attempt))),
              onSome: Effect.succeed
            })
          )
          return yield* Effect.timeoutOrElse(attempt, { duration: timeout, orElse: expired })
        }
        const dispatch = yield* Action.CurrentInvocationKey
        const key = yield* Action.idempotencyKey(
          "agent/await",
          dispatch === undefined ? undefined : { parentScope: dispatch }
        ).pipe(
          Effect.provideService(EffectDigest.Digest, crypto),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(FlowRuntime.FlowInstance, parent.value)
        )
        // This is an invocation deadline, not a fresh timeout on every drive.
        const deadline = yield* Action.make({
          name: "agent/await/deadline",
          tier: "sealed",
          idempotencyKey: key,
          success: Schema.Number,
          execute: Effect.clockWith((clock) =>
            Effect.map(clock.currentTimeMillis, (now) => now + Duration.toMillis(timeout))
          )
        }).pipe(
          Effect.provideService(FlowRuntime.FlowRuntime, runtime),
          Effect.provideService(EffectDigest.Digest, crypto),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(FlowRuntime.FlowInstance, parent.value)
        )
        // Each check parks on the clock of its poll slot: the interval since the
        // journaled start that the check falls in. A re-drive derives its slot
        // from the time, so it reads the child once and arms one clock instead
        // of replaying every earlier check and clock before reaching its own.
        const started = deadline - Duration.toMillis(timeout)
        const interval = Duration.toMillis(pollInterval)
        let nextSlot = 0
        while (true) {
          const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
          const remaining = deadline - now
          // A drive at or past the deadline still reads the child once: it may
          // have settled during the last poll interval or while the host was down.
          if (remaining <= 0) {
            const last = yield* outcomeOf(input.child)
            return Option.isSome(last) ? last.value : yield* expired()
          }
          const outcome = yield* outcomeOf(input.child).pipe(
            Effect.timeoutOrElse({ duration: remaining, orElse: expired })
          )
          if (Option.isSome(outcome)) return outcome.value
          // A zero interval re-reads at once, without a clock or a park.
          if (interval === 0) continue
          // A clock that fired early leaves the time inside its own slot, so
          // the next check moves past it rather than waking on it again.
          const slot = Math.max(nextSlot, Math.floor((now - started) / interval))
          nextSlot = slot + 1
          const checked = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
          yield* DurableClock.sleep({
            name: `${key}/${slot}`,
            duration: Math.max(0, Math.min(started + nextSlot * interval, deadline) - checked),
            inMemoryThreshold: 0
          }).pipe(
            Effect.provideService(FlowRuntime.FlowRuntime, runtime),
            Effect.provideService(EffectDigest.Digest, crypto),
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.provideService(FlowRuntime.FlowInstance, parent.value)
          )
        }
      })

    const send: ChildFlows.Children["send"] = (input) =>
      Effect.gen(function*() {
        const parent = yield* parentInstance("agent/send")
        if (!ownsChild(parent.executionId, input.child)) {
          return yield* Effect.fail(unowned("agent/send", parent.executionId, input.child))
        }
        const row = yield* rowOf(input.child)
        if (Option.isNone(row)) {
          return yield* Effect.fail(notFound(`agent/send knows no child run ${input.child}.`))
        }
        // The canonical step key of this call site, not a counter and not a
        // digest of what was said. `Action.idempotencyKey` folds the parent's
        // execution id, the allocation scope, and the scope's replay-ordered
        // ordinal into one string, which is the same identity the engine gives
        // any other internal durable operation: a re-driven round that reaches
        // this send again derives the same key and the control plane admits it
        // once, while the NEXT send in the same scope gets the next ordinal and
        // is delivered as its own message. A counter held in this port's memory
        // could do neither — it restarts at 1 in the process that resumes the
        // parent.
        //
        // The scope is the enclosing dispatch, because the ordinal counter is
        // rebuilt at zero on every drive and only advances when a send's code
        // actually RUNS. A send inside a durable step is skipped on the drive
        // that replays that step's recorded outcome, so a run-global counter
        // handed the ordinal that step's send took to the next live send, and
        // the control plane deduplicated the live message away while `send`
        // still answered `delivered`. Keyed by the dispatch, a replayed step's
        // sends and a later live send number in different scopes and cannot
        // collide, while a re-driven dispatch re-derives its own keys — the
        // engine allocates the same invocation key on every dispatch of a
        // node, replays included.
        //
        // A send with no dispatch around it — one written straight into a flow
        // body — falls back to the run-level scope, which is correct there: a
        // body re-runs from the top on every drive, so its sends re-derive
        // their own ordinals in order. Only a step the engine replays instead
        // of running can skip one, and such a step always has a key.
        const dispatch = yield* Action.CurrentInvocationKey
        const messageId = yield* Action.idempotencyKey(
          "agent/send",
          dispatch === undefined ? undefined : { parentScope: dispatch }
        ).pipe(
          Effect.provideService(FlowRuntime.FlowInstance, parent),
          Effect.provideService(EffectDigest.Digest, crypto),
          Effect.provideService(SecureRandom.SecureRandom, random)
        )
        // The clock is read inside a SEALED step, so the message a re-drive
        // submits is byte-identical to the one the first drive submitted.
        // The control plane fingerprints the whole steer input and answers
        // `Conflict` when a key arrives carrying different material, so a
        // wall-clock reading taken here on every drive made the SECOND
        // submission of one message look like a different message under a
        // used key. Recorded once and replayed, the stamp is still the real
        // instant the send ran; it just stops moving underneath its own
        // identity. The steer itself is deliberately left outside the step:
        // the control plane is the authority on whether this message was
        // already applied, and a sealed steer would replay a recorded
        // `delivered` without ever asking it.
        const stampedAt = yield* Action.make({
          name: "agent/send",
          tier: "sealed",
          idempotencyKey: messageId,
          success: Schema.Number,
          execute: Effect.clockWith((clock) => clock.currentTimeMillis)
        }).pipe(
          Effect.provideService(FlowRuntime.FlowInstance, parent),
          Effect.provideService(FlowRuntime.FlowRuntime, runtime),
          Effect.provideService(EffectDigest.Digest, crypto),
          Effect.provideService(SecureRandom.SecureRandom, random)
        )
        const receipt = yield* control.steer({
          runId: input.child,
          message: {
            messageId,
            runId: input.child,
            body: input.message,
            principal: { id: parent.executionId, kind: "flow", stampedAt },
            createdAt: stampedAt
          },
          idempotencyKey: messageId
        }).pipe(
          Effect.mapError((cause: ControlError.ControlError) =>
            cause._tag === "/control/RunNotFound"
              ? notFound(`agent/send knows no child run ${input.child}.`)
              : failed(`agent/send could not steer ${input.child}: ${cause._tag}`)
          )
        )
        // The receipt is the answer, not a formality. `Accepted` admitted the
        // message and `AlreadyApplied` recognised the one this same step
        // submitted before, so both mean the child has it exactly once.
        // Everything else means it does NOT, and reporting `delivered` for
        // those hid a real message loss behind a success: a `Conflict` says
        // the key already carries different material, which is a collision no
        // retry can resolve, and a `Terminal` says the child ended before the
        // message could reach it.
        switch (receipt._tag) {
          case "Accepted":
          case "AlreadyApplied":
            return { delivered: true }
          case "Conflict":
            return yield* Effect.fail(
              failed(
                `agent/send could not steer ${input.child}: the message key ${messageId} already carries a ` +
                  `different message (${receipt.message}).`
              )
            )
          case "Terminal":
            return yield* Effect.fail(
              failed(`agent/send could not steer ${input.child}: the child run is ${receipt.status}.`)
            )
          default:
            return yield* Effect.fail(
              failed(`agent/send could not steer ${input.child}: the control plane answered ${receipt._tag}.`)
            )
        }
      })

    const cancel: NonNullable<ChildFlows.Children["cancel"]> = (input) =>
      Effect.gen(function*() {
        const parent = yield* parentInstance("agent/cancel")
        if (!ownsChild(parent.executionId, input.child)) {
          return yield* Effect.fail(unowned("agent/cancel", parent.executionId, input.child))
        }
        const row = yield* rowOf(input.child)
        if (Option.isNone(row)) {
          return yield* Effect.fail(notFound(`agent/cancel knows no child run ${input.child}.`))
        }
        // The call site's step key, scoped like `send`'s, so a re-driven
        // round that reaches this cancel again asks the control plane under
        // the key it used the first time.
        const dispatch = yield* Action.CurrentInvocationKey
        const key = yield* Action.idempotencyKey(
          "agent/cancel",
          dispatch === undefined ? undefined : { parentScope: dispatch }
        ).pipe(
          Effect.provideService(FlowRuntime.FlowInstance, parent),
          Effect.provideService(EffectDigest.Digest, crypto),
          Effect.provideService(SecureRandom.SecureRandom, random)
        )
        // The control plane leaves the principal's clock out of its
        // idempotency fingerprint, so a live reading here cannot turn a
        // re-driven cancel into a `Conflict`.
        const stampedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
        const receipt = yield* control.cancel({
          runId: input.child,
          idempotencyKey: key,
          // Omitted rather than `undefined`: the control plane decodes its
          // input strictly and answers `InvalidInput` to an explicit
          // `reason: undefined`, which refused every cancel without a reason.
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          principal: { id: parent.executionId, kind: "flow", stampedAt }
        }).pipe(
          Effect.mapError((cause: ControlError.ControlError) =>
            cause._tag === "/control/RunNotFound"
              ? notFound(`agent/cancel knows no child run ${input.child}.`)
              : failed(`agent/cancel could not cancel ${input.child}: ${cause._tag}`)
          )
        )
        const releaseWorkspace = options.workspaceLease === undefined
          ? Effect.void
          : options.workspaceLease.releaseForChild(input.child).pipe(Effect.ignore)
        switch (receipt._tag) {
          case "Accepted":
          case "AlreadyApplied":
            yield* releaseWorkspace
            return { child: input.child, cancelled: true, status: "cancelled" }
          case "Terminal": {
            // The control plane answers `Terminal` both for a child that had
            // settled before this call and for one this call just finished
            // cancelling: a cancel that interrupts the child to completion
            // reports the run's new terminal status, not `Accepted`. The row
            // read above tells them apart. A child this call
            // read not yet cancelled and is `cancelled` now was stopped by
            // this request.
            const cancelled = receipt.status === "cancelled" && row.value.status !== "cancelled"
            if (cancelled) yield* releaseWorkspace
            return {
              child: input.child,
              cancelled,
              status: receipt.status
            }
          }
          default:
            return yield* Effect.fail(
              failed(`agent/cancel could not cancel ${input.child}: the control plane answered ${receipt._tag}.`)
            )
        }
      })

    return ChildFlows.Children.of({ spawn, send, await: awaitChild, cancel })
  })

/**
 * Provides {@link ChildFlows.Children} over this host's durable engine.
 *
 * @category layers
 * @since 0.1.0
 */
export const layer = (
  options: Options
): Layer.Layer<
  ChildFlows.Children,
  never,
  Control.Control | (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | RunStore.RunStore
> => Layer.effect(ChildFlows.Children)(make(options))
