/**
 * Resuming a crashed run whose cancellation was already requested (#5475).
 *
 * The control plane and the engine keep their run rows in two files, as the
 * shipped CLI does. The driver that takes over a run with a cancel request
 * cancels the engine row without entering the flow body, so no executor writes
 * the control row: `Control.resume` has to, or a watch never ends.
 */
import { Journal, JournalEvent } from "@smthrs/journal"
import { type Ownership, RunStore } from "@smthrs/run-store"
import { Clock, ConfigProvider, Context, Deferred, Effect, Fiber, Layer, Logger, Schedule, Stream } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { Control } from "../src/Control.ts"
import { PersistenceError } from "../src/ControlError.ts"
import * as ControlExecutor from "../src/ControlExecutor.ts"
import { ControlRuntime } from "../src/ControlRuntime.ts"
import * as SqlControlRuntime from "../src/SqlControlRuntime.ts"
import { durable, fileBundle } from "./DurableStack.ts"

const directory = mkdtempSync(join(tmpdir(), "control-resume-cancellation-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const ownerOf = (pid: number): Ownership.OwnerId => ({ hostId: "one-host", pid, nonce: `process-${pid}` })
const crashed = ownerOf(101)
const operator = ownerOf(202)
const resumer = ownerOf(303)
const peer = ownerOf(404)

const files = (name: string) => ({
  control: join(directory, `${name}-control.sqlite`),
  engine: join(directory, `${name}-engine.sqlite`)
})

const openEngine = (file: string) =>
  Effect.map(Layer.build(fileBundle(file)), (services) => Context.get(services, RunStore.RunStore))

/** An executor over the engine's own database that records any request to drive a run. */
const engineExecutor = (
  engine: RunStore.Service,
  driven: Array<string>,
  beforeRead: () => Effect.Effect<void, PersistenceError> = () => Effect.void
) =>
  ControlExecutor.makeNoop({
    launch: () =>
      Effect.sync(() => {
        driven.push("launch")
        return "accepted" as const
      }),
    resumeRun: () =>
      Effect.sync(() => {
        driven.push("resumeRun")
        return "resuming" as const
      }),
    readExecution: (runId) =>
      Effect.gen(function*() {
        yield* beforeRead()
        const { status } = yield* engine.get(runId).pipe(Effect.orDie)
        return { _tag: "Observed" as const, status: status === "cancelled" ? status : "running" as const }
      }),
    requestCancel: ({ runId }) =>
      Effect.gen(function*() {
        const outcome = yield* engine.requestCancel(runId, yield* Clock.currentTimeMillis).pipe(Effect.orDie)
        expect(outcome._tag).toBe("CancelRequested")
        return "recorded" as const
      })
  })

/** What a successor driver does with a requested cancel: take the row over and settle it. */
const cancelInEngine = (engine: RunStore.Service, runId: string, driver: Ownership.OwnerId) =>
  Effect.gen(function*() {
    const row = yield* engine.get(runId)
    expect(row.cancelRequestedAtMs).not.toBeNull()
    const checkedAtMs = yield* Clock.currentTimeMillis
    expect(
      yield* engine.claimAndOwn(
        runId,
        { status: row.status, owner: row.owner, heartbeatAtMs: row.heartbeatAtMs },
        driver,
        checkedAtMs,
        { expectedOwner: crashed, checkedAtMs, kind: "same-host-pid-dead" }
      )
    ).toEqual({ _tag: "Activated" })
    expect(yield* engine.transitionOwned(runId, driver, "cancelled")).toEqual({ _tag: "Transitioned" })
  }).pipe(Effect.orDie)

const run = <A, E>(body: Effect.Effect<A, E, never>): Promise<A> =>
  Effect.runPromise(body.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ SMITHERS_CONTROL_WATCH_INTERVAL: "5 millis" })
    ),
    Effect.orDie
  ))

const cancelledEvents = (runId: string) =>
  Effect.gen(function*() {
    const journal = yield* Journal.Journal
    const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 100 })
    return page.entries.filter((entry) => entry.eventType === "control.run.cancelled").length
  })

/** A run whose driver died mid-step, then a cancel from a process that does not own it. */
const crashThenCancel = (file: ReturnType<typeof files>): Promise<string> =>
  run(Effect.gen(function*() {
    const runId = yield* Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      const id = yield* Effect.gen(function*() {
        const runtime = yield* ControlRuntime
        const { card } = yield* runtime.plan({ flowId: "system/test", input: {} })
        const token = yield* runtime.lookupApproval(card.approval.target)
        yield* runtime.resolveApproval(token, "approved", yield* runtime.stampPrincipal())
        const launched = yield* runtime.launch(card.planId, card.digest, card.envelope)
        if (launched._tag !== "Started") return yield* Effect.die("expected launch")
        const started = launched.run.runId
        yield* runtime.writeStatus(started, yield* runtime.claimFence(started), "running")
        return started
      }).pipe(Effect.provide(durable({ database: fileBundle(file.control), owner: crashed })))
      yield* engine.create(id, JSON.stringify({ version: 1, flowName: "system/test", payload: {} }))
      const row = yield* engine.get(id)
      expect(
        yield* engine.claimAndOwn(
          id,
          { status: row.status, owner: row.owner, heartbeatAtMs: row.heartbeatAtMs },
          crashed,
          yield* Clock.currentTimeMillis
        )
      ).toEqual({ _tag: "Activated" })
      return id
    }))
    yield* Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      yield* Effect.gen(function*() {
        const control = yield* Control
        expect(yield* control.cancel({ runId, idempotencyKey: `cancel:${runId}` })).toMatchObject({ _tag: "Accepted" })
        // The request is durable, and the control row still names the dead owner.
        expect((yield* (yield* ControlRuntime).getRun(runId)).status).toBe("running")
        expect(yield* cancelledEvents(runId)).toBe(0)
      }).pipe(Effect.provide(durable({
        database: fileBundle(file.control),
        owner: operator,
        executor: engineExecutor(engine, [])
      })))
    }))
    return runId
  }))

describe("resuming a crashed run with a requested cancellation", () => {
  it.each([false, true])(
    "ends the watch once the engine cancels the run (one failed engine read=%s)",
    async (unreadable) => {
      const file = files(`watch-${unreadable}`)
      const runId = await crashThenCancel(file)
      const driven: Array<string> = []
      await run(Effect.scoped(Effect.gen(function*() {
        const engine = yield* openEngine(file.engine)
        const refused = yield* Deferred.make<void>()
        let failNext = false
        const executor = engineExecutor(engine, driven, () =>
          Effect.suspend(() => {
            if (!failNext) return Effect.void
            failNext = false
            return Effect.andThen(
              Deferred.succeed(refused, undefined),
              Effect.fail(new PersistenceError({ operation: "read engine execution", message: "engine unavailable" }))
            )
          }))
        yield* Effect.gen(function*() {
          const control = yield* Control
          const runtime = yield* ControlRuntime
          const watching = yield* control.watch({ runId }).pipe(
            Stream.filter((event) => event.kind === "control.run.cancelled"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild({ startImmediately: true })
          )
          expect(yield* control.resume({ runId, idempotencyKey: "resume:crashed" })).toMatchObject({ _tag: "Accepted" })
          // The engine still says running, so nothing may settle the run yet.
          expect((yield* runtime.getRun(runId)).status).toBe("accepted")
          if (unreadable) {
            failNext = true
            yield* Deferred.await(refused)
          }
          yield* cancelInEngine(engine, runId, resumer)

          expect(Array.from(yield* Fiber.join(watching))).toMatchObject([{ kind: "control.run.cancelled", runId }])
          expect((yield* runtime.getRun(runId)).status).toBe("cancelled")
          // Settled once, and a second resume only reports it.
          expect(yield* control.resume({ runId, idempotencyKey: "resume:again" }))
            .toEqual({ _tag: "Terminal", runId, status: "cancelled" })
          expect(yield* cancelledEvents(runId)).toBe(1)
          expect(driven).toEqual([])
        }).pipe(Effect.provide(durable({
          database: fileBundle(file.control),
          owner: resumer,
          isAlive: (owner) => Effect.succeed(owner.pid !== crashed.pid),
          executor
        })))
      })))
    }
  )

  it.each(["completed", "cancelled"] as const)("stops reading the engine after %s", async (status) => {
    const file = files("stop-" + status)
    const runId = await crashThenCancel(file)
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      let reads = 0
      const executor = engineExecutor(engine, [], () =>
        Effect.sync(() => {
          reads++
        }))
      yield* Effect.gen(function*() {
        const control = yield* Control
        const runtime = yield* ControlRuntime
        yield* control.resume({ runId, idempotencyKey: "resume:stop" })
        const initial = reads
        // Observe an actual follower tick before checking that polling ceases.
        yield* Effect.repeat(Effect.sync(() => reads), {
          until: (count) => count > initial,
          schedule: Schedule.spaced("5 millis")
        })
        if (status === "completed") {
          yield* runtime.writeStatus(runId, yield* runtime.claimFence(runId), "completed")
        } else {
          yield* cancelInEngine(engine, runId, resumer)
          yield* Effect.repeat(cancelledEvents(runId), {
            until: (count) => count > 0,
            schedule: Schedule.spaced("5 millis")
          })
        }
        // The inventory used by a caller following this id must agree with
        // the durable control row, even after the engine overlay is gone.
        const page = yield* runtime.queryRuns({ limit: 2, filters: { runIds: [runId, "missing"] } })
        expect(page.items).toMatchObject([{ runId, status }])
        expect((yield* runtime.getRun(runId)).status).toBe(status)
        expect((yield* Effect.flip(runtime.claimFence(runId)))._tag).toBe("/control/ClaimLost")
        // Allow a read already in flight to return. Keep this layer open for
        // ten more polling intervals so closing it cannot hide a leak.
        yield* Effect.sleep("20 millis")
        const settled = reads
        yield* Effect.sleep("50 millis")
        expect(reads).toBe(settled)
        expect(yield* cancelledEvents(runId)).toBe(status === "cancelled" ? 1 : 0)
      }).pipe(Effect.provide(durable({
        database: fileBundle(file.control),
        owner: resumer,
        isAlive: (owner) => Effect.succeed(owner.pid !== crashed.pid),
        executor
      })))
    })))
  })

  it("ends the follower on a lost claim even when this owner later takes it back", async () => {
    const file = files("reclaimed")
    const runId = await crashThenCancel(file)
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      let reads = 0
      const executor = engineExecutor(engine, [], () =>
        Effect.sync(() => {
          reads++
        }))
      yield* Effect.gen(function*() {
        const control = yield* Control
        const runtime = yield* ControlRuntime
        const other = yield* SqlControlRuntime.make({ owner: peer, isAlive: () => Effect.succeed(false) })
        yield* control.resume({ runId, idempotencyKey: "resume:reclaim" })
        const initial = reads
        yield* Effect.repeat(Effect.sync(() => reads), {
          until: (count) => count > initial,
          schedule: Schedule.spaced("5 millis")
        })
        yield* other.resume(runId)
        expect((yield* Effect.flip(runtime.claimFence(runId)))._tag).toBe("/control/ClaimLost")
        yield* Effect.sleep("50 millis")
        // Taking the row back through the runtime starts no new follower.
        yield* runtime.resume(runId)
        expect(JSON.parse(yield* runtime.claimFence(runId))).toMatchObject({ pid: resumer.pid })
        const settled = reads
        yield* Effect.sleep("50 millis")
        expect(reads).toBe(settled)
        expect(yield* cancelledEvents(runId)).toBe(0)
      }).pipe(Effect.provide(durable({
        database: fileBundle(file.control),
        owner: resumer,
        isAlive: () => Effect.succeed(false),
        executor
      })))
    })))
  })

  it("settles a cancellation first observed inside the resume mutation", async () => {
    const file = files("inside")
    const runId = await crashThenCancel(file)
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      let reads = 0
      const executor = engineExecutor(
        engine,
        [],
        () => Effect.suspend(() => ++reads === 2 ? cancelInEngine(engine, runId, resumer) : Effect.void)
      )
      yield* Effect.gen(function*() {
        const control = yield* Control
        const input = { runId, idempotencyKey: "resume:inside" }
        expect(yield* control.resume(input)).toMatchObject({ _tag: "Terminal", status: "cancelled" })
        expect(reads).toBe(2)
        expect((yield* (yield* ControlRuntime).getRun(runId)).status).toBe("cancelled")
        expect(yield* control.resume(input)).toMatchObject({ _tag: "Terminal", status: "cancelled" })
        expect(yield* cancelledEvents(runId)).toBe(1)
      }).pipe(Effect.provide(durable({
        database: fileBundle(file.control),
        owner: resumer,
        isAlive: (owner) => Effect.succeed(owner.pid !== crashed.pid),
        executor
      })))
    })))
  })

  it("replaces an unfinished follower when a fresh resume regains ownership", async () => {
    const file = files("reattach")
    const runId = await crashThenCancel(file)
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      const reading = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      let hold = false
      const executor = engineExecutor(engine, [], () =>
        Effect.suspend(() => {
          if (!hold) return Effect.void
          hold = false
          return Effect.andThen(Deferred.succeed(reading, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
          )
        }))
      yield* Effect.gen(function*() {
        const control = yield* Control
        const runtime = yield* ControlRuntime
        const other = yield* SqlControlRuntime.make({ owner: peer, isAlive: () => Effect.succeed(false) })
        yield* control.resume({ runId, idempotencyKey: "resume:first" })
        hold = true
        yield* Deferred.await(reading)
        yield* other.resume(runId)
        expect((yield* Effect.flip(runtime.claimFence(runId)))._tag).toBe("/control/ClaimLost")
        yield* control.resume({ runId, idempotencyKey: "resume:second" })
        yield* Deferred.await(interrupted)
        yield* cancelInEngine(engine, runId, resumer)
        yield* Effect.repeat(cancelledEvents(runId), {
          until: (count) => count > 0,
          schedule: Schedule.spaced("5 millis")
        })
        expect((yield* runtime.getRun(runId)).status).toBe("cancelled")
        expect(yield* cancelledEvents(runId)).toBe(1)
      }).pipe(Effect.provide(durable({
        database: fileBundle(file.control),
        owner: resumer,
        isAlive: () => Effect.succeed(false),
        executor
      })))
    })))
  })

  it("restores a lost follower when the same owner replays its committed claim", async () => {
    const file = files("replay")
    const runId = await crashThenCancel(file)
    const input = { runId, idempotencyKey: "resume:lost-follower" }
    const plane = () => ({
      database: fileBundle(file.control),
      owner: resumer,
      isAlive: (owner: Ownership.OwnerId) => Effect.succeed(owner.pid !== crashed.pid)
    })
    // End the first scope after the claim commits, before the engine settles.
    // Its receipt and owner survive, but no in-process follower does.
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      const receipt = yield* Effect.flatMap(Control, (control) => control.resume(input)).pipe(
        Effect.provide(durable({ ...plane(), executor: engineExecutor(engine, []) }))
      )
      expect(receipt._tag).toBe("Accepted")
    })))
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      yield* Effect.gen(function*() {
        const control = yield* Control
        const replay = yield* control.resume(input)
        expect(replay._tag).toBe("AlreadyApplied")
        yield* cancelInEngine(engine, runId, resumer)
        yield* Effect.repeat(cancelledEvents(runId), {
          until: (count) => count > 0,
          schedule: Schedule.spaced("10 millis")
        })
        expect((yield* (yield* ControlRuntime).getRun(runId)).status).toBe("cancelled")
        expect(yield* cancelledEvents(runId)).toBe(1)
      }).pipe(Effect.provide(durable({ ...plane(), executor: engineExecutor(engine, []) })))
    })))
  })

  it("settles the control row when the engine cancelled the run before the resume", async () => {
    const file = files("before")
    const runId = await crashThenCancel(file)
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      yield* cancelInEngine(engine, runId, resumer)
      yield* Effect.gen(function*() {
        const control = yield* Control
        expect(yield* control.resume({ runId, idempotencyKey: "resume:late" }))
          .toEqual({ _tag: "Terminal", runId, status: "cancelled" })
        expect((yield* (yield* ControlRuntime).getRun(runId)).status).toBe("cancelled")
        expect(yield* cancelledEvents(runId)).toBe(1)
      }).pipe(Effect.provide(durable({
        database: fileBundle(file.control),
        owner: resumer,
        isAlive: (owner) => Effect.succeed(owner.pid !== crashed.pid),
        executor: engineExecutor(engine, [])
      })))
    })))
  })

  it("leaves the control row to a live peer that takes it between the read and the write", async () => {
    const file = files("peer")
    const runId = await crashThenCancel(file)
    await run(Effect.scoped(Effect.gen(function*() {
      const engine = yield* openEngine(file.engine)
      const refused = yield* Deferred.make<void>()
      const reading = yield* Deferred.make<void>()
      const taken = yield* Deferred.make<void>()
      let takeOver = false
      const executor = engineExecutor(engine, [], () =>
        Effect.suspend(() => {
          if (!takeOver) return Effect.void
          takeOver = false
          return Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(taken))
        }))
      yield* Effect.gen(function*() {
        const control = yield* Control
        const runtime = yield* ControlRuntime
        // A second control runtime shares the store, with its own process identity.
        const other = yield* SqlControlRuntime.make({ owner: peer, isAlive: () => Effect.succeed(false) })
        expect(yield* control.resume({ runId, idempotencyKey: "resume:raced" })).toMatchObject({ _tag: "Accepted" })
        takeOver = true
        yield* Deferred.await(reading)
        yield* cancelInEngine(engine, runId, peer)
        yield* other.resume(runId)
        yield* Deferred.succeed(taken, undefined)
        yield* Deferred.await(refused)

        const stored = yield* runtime.getRun(runId)
        expect(stored.status).toBe("accepted")
        expect(JSON.parse(stored.ownerId!)).toMatchObject({ pid: peer.pid })
        expect(yield* cancelledEvents(runId)).toBe(0)
        // The peer's own fence still settles the run.
        expect((yield* other.writeStatus(runId, yield* other.claimFence(runId), "cancelled")).status).toBe("cancelled")
      }).pipe(
        Effect.provide(durable({
          database: fileBundle(file.control),
          owner: resumer,
          isAlive: (owner) => Effect.succeed(owner.pid !== crashed.pid),
          executor
        })),
        Effect.provide(Logger.layer([Logger.map(Logger.formatStructured, (entry) => {
          if (JSON.stringify(entry.message).includes("could not be reconciled onto the control row")) {
            Deferred.doneUnsafe(refused, Effect.void)
          }
        })], { mergeWithExisting: false }))
      )
    })))
  })
})
