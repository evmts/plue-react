/**
 * A volatile, in-memory implementation of the flow runtime port.
 *
 * @since 0.1.0
 */

import { sortCollections } from "@smthrs/canonical"
import * as CapabilitySet from "@smthrs/capability/CapabilitySet"
import { type DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { ExecutionIdentityConflict } from "@smthrs/flow/FlowRuntime"
import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberMap from "effect/FiberMap"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as RpcSerialization from "effect/rpc/RpcSerialization"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { bindHostCeiling, joinable, requestedAuthority } from "./Authority.ts"
import type { Encoded } from "./Encoded.ts"
import { makeInstance } from "./FlowInstance.ts"
import { makeUnsafe } from "./make.ts"
import { makeMemoryActions } from "./MemoryActions.ts"
import type * as Round from "./Round.ts"
import { roundMismatch } from "./RoundIdentity.ts"
import { FlowNotRegistered } from "./Trampoline.ts"

export { ExecutionIdentityConflict } from "@smthrs/flow/FlowRuntime"

/**
 * The refusal of a join whose caller's capability ceiling does not cover the
 * one the execution was admitted with. Both drivers raise the same value.
 *
 * @category errors
 * @since 1.0.0
 */
export const capabilityConflict = (
  executionId: string,
  status: ExecutionIdentityConflict["status"] = "unknown"
): ExecutionIdentityConflict =>
  new ExecutionIdentityConflict({
    executionId,
    status,
    field: "capabilities",
    expected: "a capability ceiling covering the one the execution was admitted with",
    actual: "a capability ceiling that does not cover it",
    message: `execution ${executionId} was admitted under authority this caller's capability ceiling ` +
      "does not cover; it cannot be joined under this one"
  })

type Port = FlowRuntime.FlowRuntime["Service"]
type Instance = FlowRuntime.FlowInstance["Service"]
type Result = Flow.Result<unknown, unknown>
type Status = ExecutionIdentityConflict["status"]
type ExecuteOptions = Parameters<Encoded["execute"]>[1]
type DeferredDone = Parameters<Encoded["deferredDone"]>[0]
type DeferredDoneIfWaiting = Parameters<NonNullable<Encoded["deferredDoneIfWaiting"]>>[0]

/** One registration of a flow's handler, serving until its scope closes. */
interface Registration {
  readonly flow: Flow.Any
  readonly execute: (
    payload: object,
    executionId: string
  ) => Effect.Effect<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>
  /** False once the registration's scope began to close: its handler starts no more bodies. */
  open: boolean
  /**
   * The body fibers running this handler now, with each one's round
   * instance. Closing the registration stops them, so no handler code runs
   * after its scope is gone.
   */
  readonly bodies: Map<Fiber.Fiber<unknown, unknown>, Instance>
}

/** One admitted execution and the round fiber currently driving it. */
interface ExecutionState {
  readonly capabilityCeilings: CapabilitySet.CapabilitySet["groups"]
  readonly payload: unknown
  readonly rootExecutionId: Round.RootExecutionId
  readonly round: ExecuteOptions["round"]
  terminal: boolean
  instance: Instance
  fiber: Fiber.Fiber<Result> | undefined
  /**
   * The fiber the flow body actually runs in: `Flow.intoResult` forks the
   * body as a child of the round fiber, and a normal `interrupt` targets
   * this child so the round fiber survives to CONVERT the interruption
   * into the recorded cancellation instead of dying on it.
   */
  bodyFiber: Fiber.Fiber<unknown, unknown> | undefined
  /**
   * The deferreds the current round read without a result: the waits it can
   * park on. A clock the run arms but never awaits, such as its deadline, is
   * not among them.
   */
  readonly awaited: Set<string>
  /** The deferred results and clock timers recorded for this execution, by {@link deferredId}. */
  readonly deferreds: Set<string>
}

/**
 * How many settled top-level lineages an in-memory engine keeps answering
 * for: a repeated `execute` joins one and a `poll` reads one. Past it the
 * engine forgets the lineage settled longest ago, with every child it owned,
 * so a long-lived layer holds live work plus this many results, not every
 * payload and action result it ever produced. A forgotten execution id is
 * unknown again: `poll` fails `FlowExecutionNotFound` and `execute` runs it
 * anew.
 *
 * @category constants
 * @since 1.0.0
 */
export const settledLineageRetention = 1024

/** The admission lock of one execution id, alive while anyone holds or awaits it. */
interface Lock {
  readonly semaphore: Semaphore.Semaphore
  users: number
}

/** Everything one in-memory engine holds. */
interface Memory {
  /** The layer's scope: a completed child's re-drive of its parent forks here. */
  readonly scope: Scope.Scope
  /** The port this engine answers as, which every body it drives is given. */
  readonly engine: () => Port
  /** The serializer action results are stored with, read once when the layer is built. */
  readonly serialization: RpcSerialization.RpcSerialization["Service"]
  /**
   * Registrations by tag. They stack: the last still-open one serves, and a
   * closed inner registration is spliced back out so the outer one serves
   * again, the same restore `make.register`'s declaration table performs.
   */
  readonly flows: Map<string, Array<Registration>>
  readonly executions: Map<string, ExecutionState>
  /**
   * Payload constructors and identity codecs may suspend, so admission and
   * drive installation are serialized per id; the body and other ids are not.
   */
  readonly executionLocks: Map<string, Lock>
  /**
   * In-process wakes for callers parked on the suspension backoff sleep.
   * Edge-triggered and miss-tolerant like engine-store's WakeBus: a wake
   * completes the deferred the current subscribers await and drops it, so the
   * next subscription starts a fresh one and polling stays the fallback for a
   * wake that landed before the subscription.
   */
  readonly wakes: Map<string, Deferred.Deferred<void>>
  /**
   * Trampoline membership, keyed by root execution id rather than the journal
   * lineage on an instance, so a cancellation survives the gap before the
   * next round exists.
   */
  readonly rounds: Map<Round.RootExecutionId, Set<string>>
  readonly cancelledLineages: Set<Round.RootExecutionId>
  /**
   * Every child execution request records an edge, including a fan-in that
   * joins an existing execution. This mirrors the durable engine's edge
   * table: keeping only the original parent would miss second-parent
   * cycles and let the participants join one another forever.
   */
  readonly parents: Map<string, Set<string>>
  readonly children: Map<string, Set<string>>
  readonly actions: ReturnType<typeof makeMemoryActions>
  /** Only suspended rounds leave a flow scope open after their driver settles. */
  readonly retained: Set<Instance>
  readonly deferredResults: Map<string, Exit.Exit<any, any>>
  /**
   * Deferred results and clocks addressed to an execution id not admitted
   * yet, oldest id first. `install` hands them to the execution.
   */
  readonly earlyDeferreds: Map<string, Set<string>>
  /**
   * Top-level lineages that settled, oldest first: the ones
   * {@link settledLineageRetention} bounds.
   */
  readonly settledLineages: Set<Round.RootExecutionId>
  readonly clocks: FiberMap.FiberMap<string>
  /**
   * Executions a resume found with a live round, since that round was driven.
   * A completion recorded then is one the round may park without reading, so
   * only a re-drive can deliver it; a root follower polls, while a child
   * watcher re-drives it after the live round parks.
   */
  readonly missedWakes: Set<string>
}

const makeMemory = (
  scope: Scope.Scope,
  clocks: FiberMap.FiberMap<string>,
  engine: () => Port,
  serialization: RpcSerialization.RpcSerialization["Service"]
): Memory => ({
  scope,
  engine,
  serialization,
  flows: new Map(),
  executions: new Map(),
  executionLocks: new Map(),
  wakes: new Map(),
  rounds: new Map(),
  cancelledLineages: new Set(),
  parents: new Map(),
  children: new Map(),
  actions: makeMemoryActions(serialization),
  retained: new Set(),
  deferredResults: new Map(),
  earlyDeferreds: new Map(),
  settledLineages: new Set(),
  clocks,
  missedWakes: new Set()
})

const exitStatus = (exit: Exit.Exit<unknown, unknown>): Status => {
  if (Exit.isSuccess(exit)) return "completed"
  return Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failed"
}

const executionStatus = (state: ExecutionState): Status => {
  const exit = state.fiber?.pollUnsafe()
  if (exit === undefined) return "running"
  if (Exit.isFailure(exit)) return exitStatus(exit)
  const result = exit.value
  if (result._tag === "Suspended") return "suspended"
  if (result._tag === "Handoff") return "completed"
  return exitStatus(result.exit)
}

/**
 * A round fiber that settled `Suspended` is the only state a re-drive or a
 * conditional completion continues from. A live round is still running, and
 * every other settlement — an answer, a hand-off to the next round, or a
 * Failure exit from a defect that escaped capture — is terminal, so acting on
 * it would re-run the body's effects.
 */
const settledSuspended = (state: ExecutionState): boolean => {
  const exit = state.fiber?.pollUnsafe()
  return exit !== undefined && Exit.isSuccess(exit) && exit.value._tag === "Suspended"
}

/** The execution `executionId` names, when it is one of `flow`'s. */
const executionOf = (memory: Memory, flow: Flow.Any, executionId: string): ExecutionState | undefined => {
  const state = memory.executions.get(executionId)
  return state?.instance.flow._tag === flow._tag ? state : undefined
}

/** A delayed wake or cancellation must never act on a replacement using the same id. */
const withCurrentExecution = (
  memory: Memory,
  executionId: string,
  expected: ExecutionState | undefined,
  run: (state: ExecutionState) => Effect.Effect<void>
) =>
  Effect.suspend(() => {
    const state = memory.executions.get(executionId)
    if (state === undefined || (expected !== undefined && expected !== state)) return Effect.void
    return run(state)
  })

/**
 * Refuses a poll or resume of an execution of `flow` whose caller's
 * authority does not cover the authority `state` was admitted with.
 */
const authorize = (flow: Flow.Any, state: ExecutionState, executionId: string): Effect.Effect<void> =>
  Effect.flatMap(requestedAuthority(flow), (requested) =>
    joinable(state.capabilityCeilings, requested)
      ? Effect.void
      : Effect.die(capabilityConflict(executionId, executionStatus(state))))

/** Runs `effect` holding the admission lock of `executionId`. */
const withExecutionLock = <A, E, R>(memory: Memory, executionId: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lock = memory.executionLocks.get(executionId) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
      memory.executionLocks.set(executionId, lock)
      lock.users++
      return lock
    }),
    (lock) => lock.semaphore.withPermit(effect),
    // Count waiters as well as holders: cancelling one waiter must not
    // replace the semaphore underneath another. Rejected ids retain none.
    (lock) =>
      Effect.suspend(() => {
        if (--lock.users === 0) memory.executionLocks.delete(executionId)
        return trimSettled(memory)
      })
  )

/** Wakes every caller parked on `executionId`'s suspension backoff. */
const wake = (memory: Memory, executionId: string): void => {
  const pending = memory.wakes.get(executionId)
  if (pending === undefined) return
  memory.wakes.delete(executionId)
  Deferred.doneUnsafe(pending, Exit.void)
}

/** The path from `parent` up through its ancestors to `child`, when one exists. */
const ancestorPath = (
  parents: Map<string, Set<string>>,
  child: string,
  parent: string
): ReadonlyArray<string> | undefined => {
  const pending: Array<readonly [string, ReadonlyArray<string>]> = [[parent, [parent]]]
  const visited = new Set<string>()
  while (pending.length > 0) {
    const [current, path] = pending.shift()!
    if (current === child) return path
    if (visited.has(current)) continue
    visited.add(current)
    for (const ancestor of parents.get(current) ?? []) pending.push([ancestor, [...path, ancestor]])
  }
  return undefined
}

const addEdge = (edges: Map<string, Set<string>>, from: string, to: string): void => {
  const linked = edges.get(from) ?? new Set<string>()
  linked.add(to)
  edges.set(from, linked)
}

/** Validates and records an ownership edge without an asynchronous publication gap. */
const linkParent = (memory: Memory, child: string, parent: string): FlowRuntime.FlowCycleDetected | undefined => {
  const path = ancestorPath(memory.parents, child, parent)
  if (path !== undefined) {
    return new FlowRuntime.FlowCycleDetected({ code: "flow_cycle_detected", path: [...path].reverse() })
  }
  // An owner this engine does not hold owns nothing here. A follower of a
  // forgotten lineage can still ask on its behalf, and an edge to it would
  // keep the child from ever being counted as settled.
  if (!memory.executions.has(parent)) return undefined
  const existing = memory.executions.get(child)
  if (existing) memory.settledLineages.delete(existing.rootExecutionId)
  addEdge(memory.parents, child, parent)
  addEdge(memory.children, parent, child)
  return undefined
}

const parentCancelled = (memory: Memory, parent: Instance): boolean => {
  const state = memory.executions.get(parent.executionId)
  return parent.interrupted || state?.instance.interrupted === true ||
    (state !== undefined && memory.cancelledLineages.has(state.rootExecutionId))
}

/**
 * Marks `state` and its lineage cancelled. Answers the lineage's rounds the
 * first time the lineage is reached, and nothing after.
 */
const cancelState = (
  memory: Memory,
  state: ExecutionState,
  visitedLineages: Set<Round.RootExecutionId>
): Iterable<string> => {
  state.instance.interrupted = true
  const root = state.rootExecutionId
  memory.cancelledLineages.add(root)
  if (visitedLineages.has(root)) return []
  visitedLineages.add(root)
  return memory.rounds.get(root)!
}

/**
 * Marks `executionId`, every round of each lineage it reaches, and every
 * child below them cancelled, and answers each execution it reached. All
 * intent is published synchronously before any interrupt or re-drive is
 * sent, so a body that admits another child during cleanup inherits it.
 */
const requestCancellation = (memory: Memory, admitted: ExecutionState): ReadonlyArray<ExecutionState> => {
  const executionId = admitted.instance.executionId
  const pending = [executionId]
  const seen = new Set(pending)
  const visitedLineages = new Set<Round.RootExecutionId>()
  const admit = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    pending.push(id)
  }
  for (let index = 0; index < pending.length; index++) {
    const id = pending[index]!
    // Ownership edges and round membership are published only with their execution.
    const state = memory.executions.get(id)!
    const rounds = cancelState(memory, state, visitedLineages)
    for (const round of rounds) admit(round)
    for (const child of memory.children.get(id) ?? []) admit(child)
  }
  // Keep the actual generation. Delivery can yield while another owner
  // retires the tree and a fresh submission reuses one of its ids.
  return pending.map((id) => memory.executions.get(id)!)
}

/**
 * Rebuilds one payload through the flow's own payload schema.
 *
 * The engine stores a rebuilt copy and rebuilds again for every drive, so
 * neither the caller that submitted the payload nor a handler that mutated
 * the value it received can reach the value a later drive runs on. The
 * schema constructor is the copier because it is the only description of
 * the payload the engine has: it rebuilds each struct, array, and record
 * it declares, and it hands back by reference the values it declares
 * opaque, such as a `Schema.declare` reference to a live object. Copying
 * through `Schema.toCodecJson` instead, as this did until 2026-09-01,
 * demanded a JSON representation of every member and so refused any
 * payload holding a declared reference. No `smithers-build` payload holds one
 * since VIP-44 (its skills installation passes data, not target references),
 * but a memory engine still runs payloads that do. The constructor also
 * belongs to the schema object itself, so a flow authored against a second
 * `effect` instance is rebuilt by the instance that owns it.
 *
 * The copy is made from the value with every `Set` and `Map` sorted
 * (`sortCollections`), the order `Flow.payloadSnapshot` hashes and stores, so
 * a body sees exactly what its identity covers (VIP-44).
 */
const snapshot = (flow: Flow.Any, value: unknown): Effect.Effect<unknown> =>
  Effect.orDie(flow.payloadSchema.makeEffect(sortCollections(value)))

const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Whether two objects are arrays of one length, or both plain objects. */
const sameContainer = (left: object, right: object): boolean => {
  const leftArray = Array.isArray(left)
  if (leftArray !== Array.isArray(right)) return false
  if (leftArray) return left.length === (right as Array<unknown>).length
  return isPlainObject(left) && isPlainObject(right)
}

const sameEntries = (left: object, right: object, depth: number): boolean => {
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every((key) =>
    Object.hasOwn(right, key) &&
    sameShape((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], depth - 1)
  )
}

/**
 * Structural identity, with a conservative bound for memory-only payloads.
 * Plain objects and arrays are structural even when declared opaque; other
 * references only match themselves. Bounds cycles and deep inputs.
 */
const sameShape = (left: unknown, right: unknown, depth: number): boolean => {
  if (Object.is(left, right) || (left === 0 && right === 0)) return true
  if (depth === 0) return false
  if (typeof left !== "object" || left === null) return false
  if (typeof right !== "object" || right === null) return false
  try {
    return sameContainer(left, right) && sameEntries(left, right, depth)
  } catch {
    return false
  }
}

const samePayload = (flow: Flow.Any, left: unknown, right: unknown): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    // A declared live reference need not have a JSON codec. Codec
    // construction itself can throw, so include it in the fallback.
    const encoded = yield* Effect.exit(Effect.suspend(() =>
      Effect.zip(
        Flow.payloadSnapshot(flow.payloadSchema, left),
        Flow.payloadSnapshot(flow.payloadSchema, right)
      ) as Effect.Effect<[Schema.Json, Schema.Json], Schema.SchemaError>
    ))
    return Exit.isSuccess(encoded)
      // JSON snapshots are acyclic; only the opaque fallback needs a depth bound.
      ? sameShape(encoded.value[0], encoded.value[1], Infinity)
      : sameShape(left, right, 64)
  })

/**
 * Answers a recorded settlement under `flow`'s schemas. Memory stores decoded
 * values, so it validates the Type side: a transform such as NumberFromString
 * must not decode an already-decoded number.
 */
const settlement = (state: ExecutionState, flow: Flow.Any, result: Result): Effect.Effect<Result> =>
  Flow.Result({
    success: Schema.toType(flow.successSchema),
    error: Schema.toType(flow.errorSchema)
  }).makeEffect(result).pipe(
    Effect.catch(() => Effect.die(settlementConflict(state, flow, state.instance.executionId))),
    Effect.map((checked) => {
      if (
        result._tag !== "Complete" || Exit.isSuccess(result.exit) ||
        checked._tag !== "Complete" || Exit.isSuccess(checked.exit)
      ) return checked
      // Schema.Cause validates each reason in order, rebuilding Fail and Die.
      // Pair those validated values with their original annotations.
      const reasons = Arr.zipWith(
        checked.exit.cause.reasons,
        result.exit.cause.reasons,
        (reason, original) => reason.annotate(Cause.reasonAnnotations(original))
      )
      return new Flow.Complete({
        exit: Exit.failCause(Cause.fromReasons(reasons))
      })
    })
  )

const settlementConflict = (state: ExecutionState, flow: Flow.Any, executionId: string) =>
  new ExecutionIdentityConflict({
    executionId,
    status: executionStatus(state),
    field: "flow",
    expected: "schemas compatible with the recorded settlement",
    actual: flow._tag,
    message: `execution ${executionId} has a settlement incompatible with the schemas of flow ${flow._tag}`
  })

/**
 * Runs as the forked body fiber's first instruction: it hands `interrupt`
 * the fiber the body runs in, and it answers a cancellation that landed
 * BEFORE the body started — the flag is already set, so the body
 * self-interrupts instead of dispatching work whose cancellation was
 * requested.
 */
const startBody = (
  state: ExecutionState,
  instance: Instance,
  body: Effect.Effect<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>
) =>
  Effect.withFiber<unknown, unknown, FlowRuntime.FlowInstance | FlowRuntime.FlowRuntime>((fiber) => {
    state.bodyFiber = fiber
    return instance.interrupted ? Effect.interrupt : body
  })

/** Ends a cancelled round's body interrupted, never parked. */
const interruptCancelled = (instance: Instance) => {
  if (!instance.interrupted) return Effect.void
  instance.suspended = false
  return Effect.withFiber((fiber) => Effect.interruptible(Fiber.interrupt(fiber)))
}

const expired = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect instanceof Flow.DeadlineExceeded)

/** Explicit cancellation and the lineage deadline both outrank SuspendOnFailure. */
const settlePark = (memory: Memory, instance: Instance, result: Result): Effect.Effect<Result> => {
  if (result._tag !== "Suspended") return Effect.succeed(result)
  const cause = instance.interrupted ? Cause.interrupt() : instance.cause
  if (cause === undefined || (!instance.interrupted && !expired(cause))) {
    // A cancellation driver forked during shutdown may never start. Only
    // closing the scope itself can discharge the layer's cleanup obligation.
    memory.retained.add(instance)
    return Scope.addFinalizer(
      instance.scope,
      Effect.sync(() => {
        memory.retained.delete(instance)
      })
    ).pipe(Effect.as(result))
  }
  instance.suspended = false
  const exit = Exit.failCause(cause)
  return Effect.as(Scope.close(instance.scope, exit), new Flow.Complete({ exit }))
}

/** A replay or shutdown releases resources. Only a requested cancellation rolls back. */
const releaseRetained = (instance: Instance) =>
  Effect.suspend(() => Scope.close(instance.scope, instance.interrupted ? Exit.interrupt() : Exit.void)).pipe(
    // The previous round is already retired. Its finalizer may itself be
    // interrupted during shutdown. Report other failures without replacing
    // the result of the new round.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("A parked flow finalizer failed during release")
    )
  )

/** Publish expiry before cancelling descendants, including late admissions. */
const endExpiredLineage = (memory: Memory, state: ExecutionState, exit: Exit.Exit<Result>) => {
  const outcome = Exit.isFailure(exit) ? exit : exit.value._tag === "Complete" ? exit.value.exit : undefined
  if (!outcome || Exit.isSuccess(outcome) || !expired(outcome.cause)) return Effect.void
  memory.cancelledLineages.add(state.rootExecutionId)
  const rounds = [...memory.rounds.get(state.rootExecutionId)!]
  const linked = new Set(rounds.flatMap((round) => [...(memory.children.get(round) ?? [])]))
  const children = [...linked].map((id) => memory.executions.get(id)!)
  return Effect.forEach(children, (child) => interruptExecution(memory, child), { discard: true })
}

/** A parked owner must follow its child's handoff or observe its terminal failure. */
const redriveParent = (memory: Memory, state: ExecutionState) => {
  // Capture all owners before the first fork can yield to retention.
  const wakes = Array.from(
    memory.parents.get(state.instance.executionId) ?? [],
    (parent) => resume(memory, parent, memory.executions.get(parent))
  )
  return Effect.forEach(wakes, (signal) => Effect.forkIn(signal, memory.scope), { discard: true })
}

/** Whether a round has an answer no drive will replace: anything but a live or parked round. */
const settledForGood = (state: ExecutionState): boolean => {
  const exit = state.fiber?.pollUnsafe()
  return exit !== undefined && !(Exit.isSuccess(exit) && exit.value._tag === "Suspended")
}

/** Detach all members and ownership edges synchronously before stopping timers. */
const forgetLineage = (memory: Memory, root: Round.RootExecutionId, clocks: Array<string>) => {
  const pending = [root]
  while (pending.length > 0) {
    const lineage = pending.pop()!
    const members = [...(memory.rounds.get(lineage) ?? [])]
    if (members.length === 0 || members.some((id) => memory.parents.has(id))) continue
    const states = members.map((id) => memory.executions.get(id)!)
    // An ordinary handoff still needs its successor. An exhausted one is terminal.
    if (!states.some((state) => state.terminal)) continue
    if (members.some((id) => memory.executionLocks.has(id)) || !states.every(settledForGood)) {
      // This can also be a child that just lost its last owner. Reconsider
      // it when the admission lock is released, even if validation failed.
      memory.settledLineages.add(lineage)
      continue
    }
    memory.rounds.delete(lineage)
    memory.cancelledLineages.delete(lineage)
    memory.settledLineages.delete(lineage)
    for (const state of states) {
      const id = state.instance.executionId
      wake(memory, id)
      memory.executions.delete(id)
      memory.missedWakes.delete(id)
      memory.actions.forget(id)
      for (const deferred of state.deferreds) {
        memory.deferredResults.delete(deferred)
        if (FiberMap.hasUnsafe(memory.clocks, deferred)) clocks.push(deferred)
      }
      for (const child of memory.children.get(id) ?? []) {
        const parents = memory.parents.get(child)!
        parents.delete(id)
        if (parents.size === 0) {
          memory.parents.delete(child)
          pending.push(memory.executions.get(child)!.rootExecutionId)
        }
      }
      memory.children.delete(id)
    }
  }
}

const trimSettled = (memory: Memory) => {
  if (memory.settledLineages.size <= settledLineageRetention) return Effect.void
  const clocks: Array<string> = []
  for (const oldest of memory.settledLineages) {
    if (memory.settledLineages.size <= settledLineageRetention) break
    forgetLineage(memory, oldest, clocks)
  }
  return Effect.forEach(clocks, (id) => FiberMap.remove(memory.clocks, id), { discard: true })
}

/** Count an unowned lineage only when no successor remains to be dispatched. */
const retireSettled = (memory: Memory, state: ExecutionState, exit: Exit.Exit<Result>) =>
  Effect.suspend(() => {
    const root = state.rootExecutionId
    if (Exit.isSuccess(exit)) {
      if (exit.value._tag === "Suspended") return Effect.void
      if (exit.value._tag === "Handoff") {
        const budget = memory.executions.get(root)?.instance.flow.maxRounds
        if (budget === undefined || state.round.ordinal + 1 < budget) return Effect.void
      }
    }
    state.terminal = true
    if ([...memory.rounds.get(root)!].some((id) => memory.parents.has(id))) return Effect.void
    memory.settledLineages.delete(root)
    memory.settledLineages.add(root)
    return trimSettled(memory)
  })

/**
 * Runs `entry`'s handler as one round's body, listed among the bodies the
 * registration's close stops. A registration that already began closing
 * starts no body: the round parks for the next registration.
 */
const serve = (state: ExecutionState, entry: Registration, instance: Instance) =>
  Effect.withFiber((fiber) => {
    if (!entry.open) return Flow.suspend(instance)
    entry.bodies.set(fiber, instance)
    return snapshot(instance.flow, state.payload).pipe(
      // A replacement can have the same tag and a different decoded input.
      Effect.flatMap((payload) =>
        entry.flow === instance.flow ? Effect.succeed(payload) : snapshot(entry.flow, payload)
      ),
      Effect.flatMap((payload) => entry.execute(payload as object, instance.executionId)),
      Effect.ensuring(Effect.sync(() => entry.bodies.delete(fiber)))
    )
  })

/**
 * A wake, handover and cancellation can all be waiting for one live round.
 * Only the first may drive its suspension. A later watcher must not replay
 * a new round that has already reached a different wait.
 */
const resumeAfterPark = (memory: Memory, state: ExecutionState, round: Fiber.Fiber<unknown, unknown>) =>
  Fiber.await(round).pipe(
    Effect.flatMap((exit) =>
      Exit.isSuccess(exit) && Flow.isResult(exit.value) && exit.value._tag === "Suspended"
        ? resume(memory, state.instance.executionId, state, round)
        : Effect.void
    ),
    Effect.forkIn(memory.scope),
    Effect.asVoid
  )

/**
 * Forks one round of `state` in the engine's scope: the body runs on a fresh
 * copy of the payload, under the execution's admitted ceilings, with this
 * engine and the round's instance provided. Cancellation needs no handler.
 * The round's lifetime is the engine's, not its registration's: a closing
 * registration parks the rounds it serves, and `resumeAfterPark` drives them again,
 * so their callers follow the execution instead of seeing an interruption.
 */
const drive = (
  memory: Memory,
  state: ExecutionState,
  entry: Registration | undefined,
  instance: Instance,
  previous: Instance
) =>
  (entry === undefined ? Effect.interrupt : serve(state, entry, instance)).pipe(
    CapabilitySet.attenuateGroups(state.capabilityCeilings),
    (body) => startBody(state, instance, body),
    Effect.onExit(() => interruptCancelled(instance)),
    Flow.intoResult,
    Effect.flatMap((result) => settlePark(memory, instance, result)),
    (round) => instance === previous ? round : Effect.andThen(releaseRetained(previous), round),
    Effect.uninterruptible,
    Effect.provideService(FlowRuntime.FlowInstance, instance),
    Effect.provideService(FlowRuntime.FlowRuntime, memory.engine()),
    Effect.onExit((exit) =>
      Effect.gen(function*() {
        yield* endExpiredLineage(memory, state, exit)
        if (Exit.isFailure(exit) || exit.value._tag !== "Suspended") yield* redriveParent(memory, state)
        wake(memory, state.instance.executionId)
        if (entry?.open === false && Exit.isSuccess(exit) && exit.value._tag === "Suspended") {
          yield* Effect.withFiber((round) => resumeAfterPark(memory, state, round))
        }
        yield* retireSettled(memory, state, exit)
      })
    ),
    Effect.forkIn(memory.scope)
  )

// Untraced because resume recursively drives suspended executions.
const resumeUnlocked = Effect.fnUntraced(function*(
  memory: Memory,
  executionId: string,
  state: ExecutionState,
  admittedEntry?: Registration
): Effect.fn.Return<void> {
  wake(memory, executionId)
  // Only the first drive and a suspended round are driven. A root's
  // follower handles a wake that lands while its round runs on its next
  // elapsed poll. A child has no polling follower, so retain one watcher
  // to deliver that wake after the live child round parks.
  if (state.fiber !== undefined && !settledSuspended(state)) {
    if (state.fiber.pollUnsafe() === undefined && !memory.missedWakes.has(executionId)) {
      memory.missedWakes.add(executionId)
      if (memory.parents.has(executionId)) {
        yield* resumeAfterPark(memory, state, state.fiber)
      }
    }
    return
  }
  // The latest still-open registration serves every drive, so a re-drive
  // after an inner scoped registration of the tag closed follows the outer
  // one exactly as `make.register`'s declaration table does. With every
  // registration closed the execution stays parked for a process that
  // registers the flow again, the posture the durable driver takes for a run
  // that wakes where its flow is unknown. A cancelled run needs no handler
  // to settle its interruption and close the flow scope.
  const entry = admittedEntry ?? memory.flows.get(state.instance.flow._tag)?.at(-1)
  if (entry === undefined && !state.instance.interrupted) return
  const previous = state.instance
  // Cancellation never re-enters the handler. Let intoResult close the
  // retained scope with the interrupted exit on the original instance.
  const instance = state.fiber === undefined || previous.interrupted
    ? previous
    : makeInstance(previous.flow, previous.executionId, previous.lineageDeadline)
  state.bodyFiber = undefined
  state.instance = instance
  state.awaited.clear()
  memory.missedWakes.delete(executionId)
  state.fiber = yield* drive(memory, state, entry, instance, previous)
})

/** Drives `executionId` under its admission lock, unless another drive replaced its round meanwhile. */
const resume = (
  memory: Memory,
  executionId: string,
  expected?: ExecutionState,
  round?: Fiber.Fiber<unknown, unknown>
): Effect.Effect<void> =>
  withCurrentExecution(memory, executionId, expected, (state) => {
    const previous = round ?? state.fiber
    return withExecutionLock(
      memory,
      executionId,
      Effect.suspend(() =>
        memory.executions.get(executionId) === state && state.fiber === previous
          ? resumeUnlocked(memory, executionId, state)
          : Effect.void
      )
    )
  })

/**
 * Interrupts a LIVE round's body fiber rather than the round fiber: the
 * round fiber then converts it into the recorded cancellation — `Complete`
 * with an interrupt cause, after the body's finalizers ran — where
 * interrupting the round fiber itself would leave `poll` dying on a bare
 * interrupt exit. Delivery is a send, not an await: the contract is a
 * cancellation REQUEST, and a body pinned in an uninterruptible region
 * settles on its own time with the request already recorded. A round fiber
 * that has not started yet has no body fiber; its body observes the flag and
 * self-interrupts on start.
 */
const interruptBody = (state: ExecutionState) => {
  const body = state.bodyFiber
  if (body === undefined) return Effect.void
  return Effect.withFiber((fiber) => Effect.sync(() => body.interruptUnsafe(fiber.id)))
}

/** Cancels an execution and everything it owns, re-driving parked rounds to settle. */
const interruptExecution = (memory: Memory, admitted: ExecutionState): Effect.Effect<void> =>
  withCurrentExecution(
    memory,
    admitted.instance.executionId,
    admitted,
    (current) =>
      Effect.forEach(requestCancellation(memory, current), (state) => {
        const round = state.fiber
        // If publication yielded before installing the driver, its first
        // instruction will see the flag. Resume waits for the admission lock.
        if (round === undefined || round.pollUnsafe() !== undefined) {
          return resume(memory, state.instance.executionId, state)
        }
        // The body may already have returned a park when the request arrived.
        return Effect.andThen(interruptBody(state), resumeAfterPark(memory, state, round))
      }, { discard: true })
  )

const registrationMissing = (flow: Flow.Any) =>
  new FlowNotRegistered({ flowName: flow._tag, message: `Flow ${flow._tag} is not registered` })

/**
 * An execution id names one run of one flow declaration and one rebuilt
 * payload snapshot. A reused id may join only when both identities match,
 * exactly as the durable driver's `ensureCreatedRun` does. The id is
 * caller-supplied identity, so a multi-tenant server must namespace it
 * before requests share an engine.
 */
const refuseForeignFlow = (state: ExecutionState, flow: Flow.Any, executionId: string) => {
  const owner = state.instance.flow._tag
  if (owner === flow._tag) return Effect.void
  return Effect.die(
    new ExecutionIdentityConflict({
      executionId,
      status: executionStatus(state),
      field: "flow",
      expected: owner,
      actual: flow._tag,
      message: `execution ${executionId} already belongs to flow ${owner}; it cannot be reused for flow ${flow._tag}`
    })
  )
}

const payloadConflict = (state: ExecutionState, executionId: string) =>
  new ExecutionIdentityConflict({
    executionId,
    status: executionStatus(state),
    field: "payload",
    expected: "the payload the execution was admitted with",
    actual: "a different payload",
    message: `execution ${executionId} was started with a different input; choose a new executionId to run this input`
  })

/**
 * Refuses a join that carries another payload, or authority that does not
 * cover the admitted one: a join answers the result the run's admitted
 * authority produced.
 */
const refuseJoin = Effect.fnUntraced(function*(
  state: ExecutionState,
  flow: Flow.Any,
  options: ExecuteOptions,
  requested: CapabilitySet.CapabilitySet["groups"]
) {
  const mismatch = roundMismatch(state.round, options.round)
  if (mismatch !== undefined) {
    return yield* Effect.die(
      new ExecutionIdentityConflict({
        executionId: options.executionId,
        status: executionStatus(state),
        ...mismatch,
        message: `execution ${options.executionId} has a different trampoline ${mismatch.field}`
      })
    )
  }
  const payload = yield* snapshot(flow, options.payload)
  if (!(yield* samePayload(flow, state.payload, payload))) {
    return yield* Effect.die(payloadConflict(state, options.executionId))
  }
  if (!joinable(state.capabilityCeilings, requested)) {
    return yield* Effect.die(capabilityConflict(options.executionId, executionStatus(state)))
  }
})

/** Publishes an admitted execution and installs its driver in one step. */
const publish = (memory: Memory, executionId: string, state: ExecutionState, parent?: Instance) =>
  Effect.uninterruptible(Effect.suspend(() => {
    const entry = memory.flows.get(state.instance.flow._tag)?.at(-1)
    if (entry === undefined) return Effect.die(registrationMissing(state.instance.flow))
    if (parent !== undefined) {
      const error = linkParent(memory, executionId, parent.executionId)
      if (error !== undefined) return Effect.fail(error)
    }
    // A refused admission owns no lineage. Check for late cancellation
    // only after validation, in the same turn that publishes the child.
    state.instance.interrupted = memory.cancelledLineages.has(state.rootExecutionId) ||
      (parent !== undefined && parentCancelled(memory, parent))
    if (state.instance.interrupted) memory.cancelledLineages.add(state.rootExecutionId)
    memory.executions.set(executionId, state)
    // Completions and clocks that arrived before this admission are its own from here on.
    for (const id of memory.earlyDeferreds.get(executionId) ?? []) state.deferreds.add(id)
    memory.earlyDeferreds.delete(executionId)
    const members = memory.rounds.get(state.rootExecutionId) ?? new Set<string>()
    members.add(executionId)
    memory.rounds.set(state.rootExecutionId, members)
    return resumeUnlocked(memory, executionId, state, entry)
  }))

/**
 * Admits a new execution. It inherits a cancellation already requested for
 * its lineage or its parent, and it stores a rebuilt payload that never
 * crosses into user code: every drive rebuilds its own copy, so caller and
 * handler mutation cannot alter a replay.
 */
const install = Effect.fnUntraced(function*(
  memory: Memory,
  flow: Flow.Any,
  options: ExecuteOptions,
  requested: CapabilitySet.CapabilitySet["groups"]
) {
  const payload = yield* snapshot(flow, options.payload)
  const state: ExecutionState = {
    payload,
    capabilityCeilings: requested,
    instance: makeInstance(flow, options.executionId, options.lineageDeadline),
    rootExecutionId: options.round.rootExecutionId,
    fiber: undefined,
    bodyFiber: undefined,
    awaited: new Set(),
    deferreds: new Set(),
    terminal: false,
    round: options.round
  }
  // All asynchronous payload rebuilding now belongs to the driver, inside
  // `Flow.intoResult`.
  yield* publish(memory, options.executionId, state, options.parent)
  return state
})

/**
 * Admits the execution `options` names, or joins the one already admitted
 * under its id. Joining is also child admission: an existing independent run
 * must not escape an already-cancelled parent's ownership edge, so the join
 * reports that its run must be cancelled.
 */
const admit = Effect.fnUntraced(function*(memory: Memory, flow: Flow.Any, options: ExecuteOptions) {
  if (memory.flows.get(flow._tag)?.at(-1) === undefined) return yield* Effect.die(registrationMissing(flow))
  const existing = memory.executions.get(options.executionId)
  if (existing !== undefined) yield* refuseForeignFlow(existing, flow, options.executionId)
  const requested = yield* requestedAuthority(flow)
  if (existing === undefined) return { state: yield* install(memory, flow, options, requested), cancelJoined: false }
  yield* refuseJoin(existing, flow, options, requested)
  if (options.parent === undefined) return { state: existing, cancelJoined: false }
  // The admission lock pins every member of this lineage through validation
  // and edge publication. Use the locked id just as a fresh admission does.
  const error = linkParent(memory, options.executionId, options.parent.executionId)
  if (error !== undefined) return yield* Effect.fail(error)
  return { state: existing, cancelJoined: parentCancelled(memory, options.parent) }
})

// Untraced because execution recursively invokes child flows.
const execute = Effect.fnUntraced(function*(memory: Memory, flow: Flow.Any, options: ExecuteOptions) {
  const admitted = yield* withExecutionLock(memory, options.executionId, admit(memory, flow, options))
  // Delivered after releasing this id's admission lock: cancellation can
  // re-drive a parked child and acquires the same lock. The join already
  // checked authority. Cancel exactly that local execution, even if the
  // caller's placement changes before delivery.
  if (admitted.cancelJoined) yield* interruptExecution(memory, admitted.state)
  if (options.discard) return
  return (yield* settlement(admitted.state, flow, yield* Fiber.join(admitted.state.fiber!))) as any
})

/**
 * Stacks a registration under its flow's tag until its scope closes. Closing
 * splices it out first, then stops every body its handler is running: each
 * round parks unless it is being cancelled, and `resumeAfterPark` drives it again on
 * the latest still-open registration. Untraced because registration feeds
 * back into the in-memory engine.
 */
const register = Effect.fnUntraced(function*(
  memory: Memory,
  flow: Flow.Any,
  execute: Registration["execute"]
) {
  const registration: Registration = { flow, execute, open: true, bodies: new Map() }
  const entries = memory.flows.get(flow._tag) ?? []
  memory.flows.set(flow._tag, entries)
  entries.push(registration)
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      registration.open = false
      entries.splice(entries.indexOf(registration), 1)
      if (entries.length === 0) memory.flows.delete(flow._tag)
      return Effect.forEach([...registration.bodies], ([body, instance]) => {
        // A cancellation already requested still ends the execution cancelled.
        if (!instance.interrupted) instance.suspended = true
        return Fiber.interrupt(body)
      }, { concurrency: "unbounded", discard: true })
    })
  )
})

const interrupt = (memory: Memory, flow: Flow.Any, executionId: string) =>
  Effect.suspend(() => {
    const state = executionOf(memory, flow, executionId)
    if (state === undefined) return Effect.void
    return Effect.andThen(authorize(flow, state, executionId), interruptExecution(memory, state))
  })

// Untraced because interruption is coordinated from recursive execution.
const interruptUnsafe = Effect.fnUntraced(function*(memory: Memory, flow: Flow.Any, executionId: string) {
  const admitted = executionOf(memory, flow, executionId)
  if (admitted === undefined) return
  yield* authorize(flow, admitted, executionId)
  yield* withCurrentExecution(
    memory,
    executionId,
    admitted,
    (current) =>
      Effect.forEach(requestCancellation(memory, current), (state) => {
        const target = state.instance.executionId
        return state.fiber === undefined || settledSuspended(state)
          ? resume(memory, target, state)
          : Fiber.interrupt(state.fiber)
      }, { concurrency: "unbounded", discard: true })
  )
})

/**
 * Drives an execution of this declaration that the caller's authority
 * covers; an unknown or foreign id drives nothing.
 */
const resumeAuthorized = (memory: Memory, flow: Flow.Any, executionId: string) =>
  Effect.suspend(() => {
    const state = executionOf(memory, flow, executionId)
    if (state === undefined) return Effect.void
    return Effect.andThen(authorize(flow, state, executionId), resume(memory, executionId, state))
  })

/** Whether the parked round awaits a `DurableClock` timer this engine holds for it, still waiting to fire. */
const awaitsPendingClock = (memory: Memory, state: ExecutionState): boolean => {
  const { executionId, flow } = state.instance
  for (const deferredName of state.awaited) {
    if (FiberMap.hasUnsafe(memory.clocks, deferredId(flow._tag, executionId, deferredName))) return true
  }
  return false
}

/**
 * A follower's elapsed poll (`{ poll: true }`). As the durable engine does, it
 * leaves a round that awaits a timer this engine holds to that timer, unless
 * a completion may have landed while the round was live. A timer armed
 * without awaiting it, such as its deadline, leaves the poll to re-drive
 * the run.
 */
const pollResume = (memory: Memory, flow: Flow.Any, executionId: string) =>
  Effect.suspend(() => {
    const state = executionOf(memory, flow, executionId)
    const waitsOnItsTimer = state !== undefined && settledSuspended(state) && !state.instance.interrupted &&
      !memory.missedWakes.has(executionId) && awaitsPendingClock(memory, state)
    return waitsOnItsTimer ? authorize(flow, state, executionId) : resumeAuthorized(memory, flow, executionId)
  })

const resumeSignal = (memory: Memory, executionId: string) =>
  Effect.suspend(() => {
    const pending = memory.wakes.get(executionId) ?? Deferred.makeUnsafe<void>()
    memory.wakes.set(executionId, pending)
    return Deferred.await(pending)
  })

/** A round's settlement, once its fiber has one. */
const settledResult = (flow: Flow.Any, state: ExecutionState) => {
  const exit = state.fiber?.pollUnsafe()
  if (!exit) return Effect.succeedNone
  if (Exit.isFailure(exit)) {
    // The unsafe path interrupts the round itself, outside Flow.intoResult.
    // Preserve its whole cause, including any failed interruption cleanup.
    return Cause.hasInterrupts(exit.cause)
      ? Effect.succeedSome(new Flow.Complete({ exit }))
      : Effect.failCause(exit.cause)
  }
  return Effect.map(settlement(state, flow, exit.value), Option.some)
}

/**
 * The settlement of an execution of `flow`. An unknown execution is a typed
 * failure, not `Option.none`: `none` is reserved for a known run that has
 * not settled yet. A run owned by another declaration has no settled result
 * from this flow's view; `none` matches the durable driver's posture and
 * avoids presenting another flow's encoded result under this one.
 */
const poll = (
  memory: Memory,
  flow: Flow.Any,
  executionId: string
): Effect.Effect<Option.Option<Result>, FlowRuntime.FlowExecutionNotFound> =>
  Effect.suspend(() => {
    const state = memory.executions.get(executionId)
    if (state === undefined) {
      return Effect.fail(new FlowRuntime.FlowExecutionNotFound({ code: "execution_not_found", executionId }))
    }
    if (state.instance.flow._tag !== flow._tag) return Effect.succeedNone
    return Effect.andThen(
      authorize(flow, state, executionId),
      Effect.suspend(() => settledResult(flow, state))
    )
  })

const deferredId = (flowName: string, executionId: string, deferredName: string) =>
  JSON.stringify([flowName, executionId, deferredName])

// Untraced because deferred polling is a flow scheduler hot path.
const deferredResult = Effect.fnUntraced(function*(memory: Memory, deferred: DurableDeferred.Any) {
  const instance = yield* FlowRuntime.FlowInstance
  const result = Option.fromNullishOr(
    memory.deferredResults.get(deferredId(instance.flow._tag, instance.executionId, deferred.name))
  )
  if (Option.isNone(result)) memory.executions.get(instance.executionId)?.awaited.add(deferred.name)
  return result
})

const deferredConflict = (execution: ExecutionState, options: DeferredDone) => {
  const owner = execution.instance.flow._tag
  return new ExecutionIdentityConflict({
    executionId: options.executionId,
    status: executionStatus(execution),
    field: "flow",
    expected: owner,
    actual: options.flowName,
    message: `execution ${options.executionId} belongs to flow ${owner}; ` +
      `a deferred for ${options.flowName} cannot complete it`
  })
}

/**
 * Lists a deferred result or clock under the execution it is addressed to.
 * A completion may land before its run is admitted, so an id with no
 * execution yet is listed apart until `install` adopts it. That list holds at
 * most {@link settledLineageRetention} execution ids: past it the one waiting
 * longest loses its results and timers, as if they had never been sent.
 */
const trackDeferred = (memory: Memory, executionId: string, id: string) =>
  Effect.suspend(() => {
    const state = memory.executions.get(executionId)
    if (state !== undefined) {
      state.deferreds.add(id)
      return Effect.void
    }
    const early = memory.earlyDeferreds.get(executionId) ?? new Set<string>()
    early.add(id)
    memory.earlyDeferreds.set(executionId, early)
    if (memory.earlyDeferreds.size <= settledLineageRetention) return Effect.void
    const [oldest, dropped] = memory.earlyDeferreds.entries().next().value!
    memory.earlyDeferreds.delete(oldest)
    return Effect.forEach(dropped, (expired) => {
      memory.deferredResults.delete(expired)
      return FiberMap.remove(memory.clocks, expired)
    }, { discard: true })
  })

const deferredDone = (memory: Memory, options: DeferredDone) =>
  Effect.suspend(() => {
    const execution = memory.executions.get(options.executionId)
    if (execution !== undefined && execution.instance.flow._tag !== options.flowName) {
      return Effect.die(deferredConflict(execution, options))
    }
    const id = deferredId(options.flowName, options.executionId, options.deferredName)
    if (memory.deferredResults.has(id)) return Effect.void
    memory.deferredResults.set(id, options.exit)
    return Effect.andThen(
      trackDeferred(memory, options.executionId, id),
      resume(memory, options.executionId, execution)
    )
  })

/**
 * Whether `execution` is parked on the wait `options` names. The annotation
 * counts only while the round that made it is parked: a running body has no
 * wait to complete yet, and an annotation left behind by a completed or
 * cancelled round names a wait that no longer exists. The durable store
 * answers the same way because its waiting row is written when a round parks.
 */
const parkedOn = (
  execution: ExecutionState | undefined,
  options: DeferredDoneIfWaiting
): execution is ExecutionState => {
  if (execution === undefined || execution.instance.flow._tag !== options.flowName) return false
  if (!settledSuspended(execution)) return false
  const waiting = execution.instance.waiting
  return waiting?.reason === options.reason && waiting.token === options.token
}

const deferredDoneIfWaiting = (
  memory: Memory,
  options: DeferredDoneIfWaiting
): Effect.Effect<FlowRuntime.DeferredDoneIfWaitingOutcome> =>
  Effect.suspend(() => {
    const execution = memory.executions.get(options.executionId)
    if (!parkedOn(execution, options)) return Effect.succeed("NotWaiting" as const)
    const id = deferredId(options.flowName, options.executionId, options.deferredName)
    const outcome = memory.deferredResults.has(id) ? "Existing" as const : "Completed" as const
    if (outcome === "Completed") {
      memory.deferredResults.set(id, options.exit)
      execution.deferreds.add(id)
    }
    return resume(memory, options.executionId, execution).pipe(Effect.as(outcome))
  })

/** Completes a clock's deferred once its duration elapses, with one timer per clock. */
const scheduleClock = (memory: Memory, flow: Flow.Any, options: Parameters<Encoded["scheduleClock"]>[1]) =>
  // Listed with the execution, so forgetting it also stops a timer that has not fired.
  Effect.andThen(
    trackDeferred(
      memory,
      options.executionId,
      deferredId(flow._tag, options.executionId, options.clock.deferred.name)
    ),
    armClock(memory, flow, options)
  )

const armClock = (memory: Memory, flow: Flow.Any, options: Parameters<Encoded["scheduleClock"]>[1]) =>
  memory.engine().deferredDone(options.clock.deferred, {
    flowName: flow._tag,
    executionId: options.executionId,
    deferredName: options.clock.deferred.name,
    exit: Exit.void
  }).pipe(
    Effect.delay(options.clock.duration),
    // Keyed like the deferred it completes, so a parked round's awaited
    // deferred names the timer that wakes it.
    FiberMap.run(memory.clocks, deferredId(flow._tag, options.executionId, options.clock.deferred.name), {
      onlyIfMissing: true
    }),
    Effect.asVoid
  )

/** The driver `makeUnsafe` adapts: every member answers from `memory`. */
const adapter = (memory: Memory): Encoded => ({
  serialization: memory.serialization,
  register: (flow, execute) => register(memory, flow, execute),
  execute: (flow, options) => execute(memory, flow, options),
  interrupt: (flow, executionId) => interrupt(memory, flow, executionId),
  interruptUnsafe: (flow, executionId) => interruptUnsafe(memory, flow, executionId),
  resume: (flow, executionId, options) =>
    options?.poll === true ? pollResume(memory, flow, executionId) : resumeAuthorized(memory, flow, executionId),
  resumeSignal: (_flow, executionId) => resumeSignal(memory, executionId),
  ...memory.actions.hooks,
  poll: (flow, executionId) => poll(memory, flow, executionId),
  deferredResult: (deferred) => deferredResult(memory, deferred),
  deferredDone: (options) => deferredDone(memory, options),
  deferredDoneIfWaiting: (options) => deferredDoneIfWaiting(memory, options),
  scheduleClock: (flow, options) => scheduleClock(memory, flow, options)
})

/**
 * Layer that provides an in-memory `FlowRuntime`.
 *
 * **When to use**
 *
 * Use to run tests and local development flows where durability is not
 * needed.
 *
 * **Gotchas**
 *
 * This layer keeps state only in memory and is not suitable for production
 * flows that require durability.
 *
 * It answers for the 1,024 top-level runs settled most recently and forgets
 * older ones with their children, action results, deferred results, and
 * clocks: a forgotten execution id is unknown to `poll` and runs anew on
 * `execute`. Live and parked runs are never forgotten.
 *
 * The capability ceiling current where the layer is built is the engine's
 * host ceiling: every execution it admits records it, and every join, poll,
 * and resume is compared under it.
 *
 * @category layers
 * @since 0.1.0
 */
export const layerMemory: Layer.Layer<FlowRuntime.FlowRuntime> = Layer.effect(FlowRuntime.FlowRuntime)(
  Effect.gen(function*() {
    const scope = yield* Effect.scope
    // The ceiling this engine is built under bounds every admission, join,
    // poll, and resume it answers, whatever context later calls it.
    const host = yield* CapabilitySet.current
    // Results never leave memory, so any serializer can store them (VIP-44).
    const serialization = Option.getOrElse(
      yield* Effect.serviceOption(RpcSerialization.RpcSerialization),
      () => RpcSerialization.json
    )
    const memory = makeMemory(scope, yield* FiberMap.make<string>(), () => engine, serialization)
    yield* Effect.addFinalizer(() => Effect.forEach([...memory.retained], releaseRetained, { discard: true }))
    const engine: Port = bindHostCeiling(host, makeUnsafe(adapter(memory)))
    return engine
  })
)
