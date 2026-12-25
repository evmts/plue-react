/**
 * `Flow.OnCancel` across hosts: the durable cleanup of a cancelled execution
 * is started by the engine, once, whichever host ends up closing the run.
 *
 * A flow declares it when its cancellation has to reach the outside world (an
 * external job to stop, a lease to give back). Losing it leaks that work and
 * running it twice, or for a run nobody cancelled, stops work that is wanted.
 * `CancelParked.test.ts` pins how a refused admission closes the run; these
 * cases pin that the admitted cleanup is actually driven.
 *
 * The oracle is outside the engine: `stops` is what the provider was asked to
 * do. No case executes, resumes or polls the cleanup, any of which would drive
 * it and hide a cleanup the engine only recorded. Every host opens the same
 * SQLite file with its own connection, services and owner identity.
 */
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Jj } from "@smthrs/kernel"
import { Node } from "@smthrs/plan"
import { RunStore } from "@smthrs/run-store"
import * as Clock from "effect/Clock"
import type * as Digest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { TestClock } from "effect/testing"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as DurableEngineState from "../src/DurableEngineState.ts"
import * as EngineStore from "../src/EngineStore.ts"
import * as StepBoundary from "../src/StepBoundary.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { withCrypto } from "./Sha256.ts"

// Stored as text and used as a number, so a cleanup handed the stored form, or
// one that never decoded it, asks for a job the provider does not have.
const payload = { job: Schema.NumberFromString }

const Begin = Action.make("OnCancelRecovery/Begin", { payload, success: Schema.String })
const Hold = Action.make("OnCancelRecovery/Hold", { payload, success: Schema.String })
const Stop = Action.make("OnCancelRecovery/Stop", { payload, success: Schema.String })

/** The durable cleanup: one step that asks the provider to stop the job. */
const Cleanup = Flow.make("OnCancelRecovery/Cleanup", {
  payload,
  success: Schema.String,
  body: Node.capture({}, ({ job }: { readonly job: number }) => Stop.call({ job }))
})

/** Finishes on its own. */
const Finishes = Flow.make("OnCancelRecovery/Finishes", {
  payload,
  success: Schema.String,
  body: Node.capture({}, ({ job }: { readonly job: number }) => Begin.call({ job }))
}).annotate(Flow.OnCancel, { flow: Cleanup, executionId: ({ job }) => `cancel:${job}` })

/** Is inside a step that never returns for as long as its host lives. */
const Holds = Flow.make("OnCancelRecovery/Holds", {
  payload,
  success: Schema.String,
  body: Node.capture({}, ({ job }: { readonly job: number }) => Hold.call({ job }))
}).annotate(Flow.OnCancel, { flow: Cleanup, executionId: ({ job }) => `cancel:${job}` })

/** Starts the job, then waits for an answer no case ever sends. */
const Waits = Flow.make("OnCancelRecovery/Waits", {
  payload,
  success: Schema.String,
  body: Node.capture(
    {},
    ({ job }: { readonly job: number }) =>
      Begin.call({ job }).pipe(Node.andThen(Flow.park({ reason: "approval", token: "answer" })))
  )
}).annotate(Flow.OnCancel, { flow: Cleanup, executionId: ({ job }) => `cancel:${job}` })

// No flow here touches the filesystem; the port is required and never used.
const jj = Layer.succeed(
  Jj.Jj,
  Jj.make({
    snapshot: () => Effect.succeed({ commitId: "on-cancel" as never, changeId: "on-cancel" as never }),
    restore: () => Effect.void,
    diff: () => Effect.succeed(""),
    workspaceAdd: () => Effect.void,
    workspaceForget: () => Effect.void,
    status: () => Effect.succeed("")
  })
)

/** Everything the outside world saw, across every host of one case. */
interface World {
  readonly filename: string
  readonly begun: Array<number>
  readonly stops: Array<number>
  /** Jobs whose holding step was interrupted under it. */
  readonly dropped: Array<number>
}

interface HostOptions {
  /** Loses the database at the write that would close this run `cancelled`. */
  readonly losesCancelOf?: string | undefined
  readonly onLost?: (() => void) | undefined
  /** Whether this host can renew its leases right now; it always can by default. */
  readonly renews?: (() => boolean) | undefined
}

const unavailable = Effect.fail(
  new RunStore.RunStoreError({
    code: "persistence_failed",
    method: "heartbeat",
    message: "database unavailable",
    cause: undefined
  })
)

/** One engine incarnation over the case's database, with every flow registered. */
const host = (world: World, hostId: string, options: HostOptions = {}) => {
  const stores = TestStores.layerAt(world.filename)
  const runs = Layer.effect(
    RunStore.RunStore,
    Effect.map(RunStore.RunStore, (store): RunStore.Service => ({
      ...store,
      heartbeat: (runId, owner, nowMs) =>
        options.renews?.() === false
          ? unavailable
          : store.heartbeat(runId, owner, nowMs),
      reconfirm: (runId, owner, nowMs) =>
        options.renews?.() === false
          ? unavailable
          : store.reconfirm(runId, owner, nowMs),
      transitionOwned: (runId, owner, toStatus, stateJson, guard) =>
        runId === options.losesCancelOf && toStatus === "cancelled"
          ? Effect.suspend(() => {
            options.onLost?.()
            return Effect.die(new Error("host lost its database"))
          })
          : store.transitionOwned(runId, owner, toStatus, stateJson, guard)
    }))
  )
  const engine = EngineStore.layer({
    owner: { hostId },
    journalSource: `on-cancel-${hostId}`,
    isAlive: () => Effect.succeed(false)
  }).pipe(
    Layer.provideMerge(runs),
    Layer.provideMerge(Layer.mergeAll(stores, StepBoundary.layerTest(), jj))
  )
  const steps = Layer.mergeAll(
    Begin.toLayer(({ job }) => Effect.sync(() => (world.begun.push(job), `begun:${job}`))),
    Hold.toLayer(({ job }) =>
      Effect.sync(() => world.begun.push(job)).pipe(
        Effect.andThen(Effect.never as Effect.Effect<string>),
        Effect.onInterrupt(() => Effect.sync(() => world.dropped.push(job)))
      )
    ),
    Stop.toLayer(({ job }) => Effect.sync(() => (world.stops.push(job), `stopped:${job}`)))
  )
  return Layer.mergeAll(
    Interpreter.layer(Waits),
    Interpreter.layer(Holds),
    Interpreter.layer(Finishes),
    Interpreter.layer(Cleanup)
  ).pipe(
    Layer.provideMerge(steps),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(engine)
  )
}

/** Runs `effect` on one host, which stops when the effect ends. */
const onHost = (...args: Parameters<typeof host>) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Layer.fresh(host(...args))), Effect.scoped)

const row = (runId: string) => Effect.flatMap(RunStore.RunStore, (store) => store.get(runId))

const settles = (runId: string, status: RunStore.RunStatus) =>
  TestDatabase.until(Effect.map(row(runId), (current) => current.status === status))

const absent = (runId: string) =>
  row(runId).pipe(
    Effect.as(false),
    Effect.catch((error) => error.code === "not_found_row" ? Effect.succeed(true) : Effect.fail(error))
  )

/** A control-only process's cancel: the durable request and nothing else. */
const requestCancel = (runId: string) =>
  Effect.gen(function*() {
    yield* (yield* RunStore.RunStore).requestCancel(runId, yield* Clock.currentTimeMillis)
  })

/** Admits a waiting execution and returns once it is parked with its job begun. */
const parkWaiting = (world: World, executionId: string, job: number) =>
  Effect.gen(function*() {
    const runtime = yield* FlowRuntime.FlowRuntime
    yield* runtime.execute(Waits, { executionId, payload: { job }, discard: true })
    yield* settles(executionId, "suspended")
    expect(world.begun).toEqual([job])
  })

/** Runs `body` with one clock across every host it opens, over a fresh database file. */
const scenario = async (
  body: (world: World) => Effect.Effect<void, unknown, Digest.Digest | SecureRandom.SecureRandom>
) => {
  const directory = await mkdtemp(join(tmpdir(), "on-cancel-"))
  try {
    await Effect.runPromise(
      withCrypto(
        body({ filename: join(directory, "engine.sqlite"), begun: [], stops: [], dropped: [] }).pipe(
          Effect.provide(TestClock.layer())
        )
      )
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe("a cancelled execution's durable cleanup", () => {
  it("is driven by the host that finds the cancelled run parked by a host that is gone", () =>
    scenario((world) =>
      Effect.gen(function*() {
        yield* parkWaiting(world, "parked", 1).pipe(onHost(world, "first"))
        yield* Effect.gen(function*() {
          yield* requestCancel("parked")
          yield* TestClock.adjust("1 second")
          yield* settles("parked", "cancelled")
          yield* settles("cancel:1", "completed")
          expect((yield* row("cancel:1")).parentRunId).toBeNull()
          expect(yield* (yield* DurableEngineState.DurableEngineState).runParents("cancel:1")).toEqual([])
          expect(JSON.parse((yield* row("parked")).stateJson).cancellation.run).toBe("cancel:1")
        }).pipe(onHost(world, "second"))
        expect(world.stops).toEqual([1])
        expect(world.begun).toEqual([1])
      })
    ))

  /**
   * The cleanup is admitted before the cancellation commits, so a host can die
   * between the two. `ranFirst` says how far the cleanup got before another
   * host closed the run: not at all, or to the end, driven by the pending
   * sweep of the host whose close kept failing.
   */
  it.each([{ ranFirst: false }, { ranFirst: true }])(
    "asks once when a host dies between admitting it and closing the run (already ran: $ranFirst)",
    ({ ranFirst }) =>
      scenario((world) =>
        Effect.gen(function*() {
          let losses = 0
          yield* Effect.gen(function*() {
            yield* parkWaiting(world, "torn", 2)
            yield* requestCancel("torn")
            yield* TestClock.adjust("1 second")
            yield* TestDatabase.until(Effect.sync(() => losses > 0))
            // The window under test: the cleanup is durable and the run is not closed.
            expect((yield* row("torn")).status).not.toBe("cancelled")
            expect((yield* row("cancel:2")).status).toBe("pending")
            expect(world.stops).toEqual([])
            if (ranFirst) {
              yield* TestClock.adjust("31 seconds")
              yield* settles("cancel:2", "completed")
              expect(world.stops).toEqual([2])
              expect((yield* row("torn")).status).not.toBe("cancelled")
            }
          }).pipe(onHost(world, "first", { losesCancelOf: "torn", onLost: () => losses++ }))

          yield* Effect.gen(function*() {
            // Past the dead host's lease, so its run can be taken over.
            yield* TestClock.adjust("31 seconds")
            yield* settles("torn", "cancelled")
            yield* settles("cancel:2", "completed")
            expect(JSON.parse((yield* row("torn")).stateJson).cancellation.run).toBe("cancel:2")
            // A later cancellation proves that the second host actually swept
            // the queue even when the first host had already completed cleanup.
            const runtime = yield* FlowRuntime.FlowRuntime
            yield* runtime.execute(Waits, { executionId: "witness", payload: { job: 6 }, discard: true })
            yield* settles("witness", "suspended")
            yield* requestCancel("witness")
            yield* TestClock.adjust("31 seconds")
            yield* settles("cancel:6", "completed")
            expect((yield* row("cancel:2")).status).toBe("completed")
          }).pipe(onHost(world, "second"))
          expect(world.stops).toEqual([2, 6])
          // Closing the run never re-entered its body.
          expect(world.begun).toEqual([2, 6])
        })
      )
  )

  it("starts cleanup once when two live hosts can sweep a parked cancellation", () =>
    scenario((world) =>
      Effect.gen(function*() {
        yield* Effect.gen(function*() {
          yield* parkWaiting(world, "shared", 7)
          // Both engines stay registered until the cleanup settles.
          yield* Effect.gen(function*() {
            yield* requestCancel("shared")
            yield* TestClock.adjust("1 second")
            yield* settles("shared", "cancelled")
            yield* settles("cancel:7", "completed")
            yield* TestClock.adjust("31 seconds")
          }).pipe(onHost(world, "second"))
        }).pipe(onHost(world, "first"))
        expect(world.stops).toEqual([7])
        expect(world.begun).toEqual([7])
      })
    ))

  it("does not start for a run whose live host lost its lease, and does once that run is cancelled", () =>
    scenario((world) =>
      Effect.gen(function*() {
        let renews = true
        yield* Effect.gen(function*() {
          const runtime = yield* FlowRuntime.FlowRuntime
          yield* runtime.execute(Holds, { executionId: "lapsed", payload: { job: 3 }, discard: true })
          yield* TestDatabase.until(Effect.sync(() => world.begun.length > 0))
          renews = false
          // The lease lapses, so the engine interrupts the step and releases the
          // run. Its flow is still registered here, so nothing but the missing
          // request separates this from a cancellation. The clock stops with the
          // lapse, before a sweep could drive the run again.
          yield* TestDatabase.until(Effect.suspend(() =>
            world.dropped.length > 0
              ? Effect.succeed(true)
              : Effect.as(TestClock.adjust("1 second"), false)
          ))
          yield* settles("lapsed", "suspended")
          const released = yield* row("lapsed")
          expect(released.cancelRequestedAtMs).toBeNull()
          expect(JSON.parse(released.stateJson)).not.toHaveProperty("cancellation")
          expect(yield* absent("cancel:3")).toBe(true)
          expect(world.stops).toEqual([])

          renews = true
          yield* requestCancel("lapsed")
          yield* TestClock.adjust("1 second")
          yield* settles("lapsed", "cancelled")
          yield* settles("cancel:3", "completed")
        }).pipe(onHost(world, "only", { renews: () => renews }))
        expect(world.stops).toEqual([3])
        expect(world.begun).toEqual([3])
        expect(world.dropped).toEqual([3])
      })
    ))

  it("does not start for a run that finished before its cancellation was asked for", () =>
    scenario((world) =>
      Effect.gen(function*() {
        yield* Effect.gen(function*() {
          const runtime = yield* FlowRuntime.FlowRuntime
          yield* runtime.execute(Finishes, { executionId: "finished", payload: { job: 4 }, discard: true })
          yield* settles("finished", "completed")
          yield* requestCancel("finished")
          yield* runtime.interrupt(Finishes, "finished")
          // A second run cancelled in the same sweeps proves they ran.
          yield* runtime.execute(Waits, { executionId: "witness", payload: { job: 5 }, discard: true })
          yield* settles("witness", "suspended")
          yield* requestCancel("witness")
          yield* TestClock.adjust("1 second")
          yield* settles("cancel:5", "completed")
          expect((yield* row("finished")).status).toBe("completed")
          expect(yield* absent("cancel:4")).toBe(true)
        }).pipe(onHost(world, "only"))
        expect(world.stops).toEqual([5])
      })
    ))
})
