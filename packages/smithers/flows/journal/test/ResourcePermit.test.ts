import { describe, expect, it } from "@effect/vitest"
import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type * as Statement from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import * as Consensus from "../src/Consensus.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlConsensus from "../src/SqlConsensus.ts"

const owner = { hostId: "host", pid: 101, nonce: "first" }
const other = { ...owner, pid: 202, nonce: "second" }
const dead = () => Effect.succeed(false)
const alive = () => Effect.succeed(true)
const sql = SqlConsensus.layer.pipe(Layer.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer)))

const implementations = [["local", Consensus.layerLocal], ["SQL", sql]] as const

for (const [name, layer] of implementations) {
  describe(`${name} resource permits`, () => {
    it.effect("releases on failure and interruption; cancelled waiters never run", () =>
      Effect.gen(function*() {
        const service = yield* Consensus.Consensus
        const entered = yield* Deferred.make<void>()
        const holder = yield* service.withPermit(
          "resource",
          owner,
          alive,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        let ran = false
        const waiter = yield* service.withPermit(
          "resource",
          other,
          alive,
          Effect.sync(() => {
            ran = true
          })
        )
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Fiber.interrupt(waiter)
        expect(ran).toBe(false)
        yield* Fiber.interrupt(holder)
        expect(ran).toBe(false)
        const failed = yield* Effect.exit(service.withPermit("resource", other, alive, Effect.fail("failed")))
        expect(Exit.isFailure(failed)).toBe(true)
        const interrupted = yield* Effect.exit(service.withPermit("resource", other, alive, Effect.interrupt))
        expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true)
        expect(yield* service.withPermit("resource", owner, alive, Effect.succeed("reacquired"))).toBe("reacquired")
        expect(ran).toBe(false)
      }).pipe(Effect.provide(layer)))

    it.effect("rechecks an expired same-host lease after the owner renews during the probe", () =>
      Effect.gen(function*() {
        const service = yield* Consensus.Consensus
        const stamp = yield* Clock.currentTimeMillis
        yield* service.claim("renewing", owner, stamp)
        yield* service.activate("renewing", owner, stamp, stamp)
        yield* TestClock.adjust("31 seconds")
        const probing = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const attempted = yield* Deferred.make<Consensus.ClaimOutcome>()
        const waiter = yield* Consensus.resourcePermit(
          {
            ...service,
            steal: (...args) => service.steal(...args).pipe(Effect.tap((result) => Deferred.succeed(attempted, result)))
          },
          () => Effect.succeed({ owner: { id: owner, grantedAtMs: stamp, heartbeatAtMs: stamp }, claim: undefined }),
          "renewing",
          other,
          (_, context) =>
            Deferred.succeed(probing, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.as(context.heartbeatAtMs! >= context.nowMs - Duration.toMillis(Consensus.heartbeatStaleAfter))
            ),
          Effect.die("entered while the owner was live")
        ).pipe(Effect.forkChild)
        yield* Deferred.await(probing)
        const now = yield* Clock.currentTimeMillis
        expect((yield* service.reconfirm("renewing", owner, now))._tag).toBe("Renewed")
        yield* Deferred.succeed(resume, undefined)
        expect(yield* Deferred.await(attempted)).toEqual({ _tag: "Rejected", reason: "owner_live" })
        yield* Fiber.interrupt(waiter)
        yield* service.guard("renewing", owner)
      }).pipe(Effect.provide(layer)))

    it.effect("takes a fresh same-host lease after a negative pid probe", () =>
      Effect.gen(function*() {
        const service = yield* Consensus.Consensus
        const now = yield* Clock.currentTimeMillis
        yield* service.claim("dead-pid", owner, now)
        yield* service.activate("dead-pid", owner, now, now)
        yield* service.withPermit("dead-pid", other, dead, service.guard("dead-pid", other))
      }).pipe(Effect.provide(layer)))

    for (const stalled of ["read", "probe"] as const) {
      it.effect(`interrupts a waiter during a stalled ${stalled} without releasing the holder`, () =>
        Effect.gen(function*() {
          const service = yield* Consensus.Consensus
          const now = yield* Clock.currentTimeMillis
          yield* service.claim("busy", owner, now)
          yield* service.activate("busy", owner, now, now)
          const started = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const block = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          const body = Effect.die("entered")
          const attempt = stalled === "probe"
            ? service.withPermit("busy", other, () => Effect.as(block, true), body)
            : Consensus.resourcePermit(service, () => Effect.as(block, undefined), "busy", other, alive, body)
          const waiter = yield* Effect.forkChild(attempt)
          yield* Deferred.await(started)
          const cancelling = yield* Fiber.interrupt(waiter).pipe(Effect.forkChild)
          yield* TestClock.adjust("1 second")
          const exit = waiter.pollUnsafe()
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(cancelling)
          expect(exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          yield* service.guard("busy", owner)
        }).pipe(Effect.provide(layer)))
    }

    it.effect("keeps stale live owners excluded while unrelated keys proceed", () =>
      Effect.gen(function*() {
        const service = yield* Consensus.Consensus
        const stamp = yield* Clock.currentTimeMillis
        const grant = yield* service.claim("live", owner, stamp)
        if (grant._tag !== "Claimed") throw new Error("expected grant")
        yield* service.activate("live", owner, grant.grantedAtMs, stamp)
        yield* TestClock.adjust("31 seconds")
        let ran = false
        const waiter = yield* service.withPermit(
          "live",
          other,
          alive,
          Effect.sync(() => {
            ran = true
          })
        )
          .pipe(Effect.forkChild)
        yield* TestClock.adjust("100 millis")
        expect(ran).toBe(false)
        expect(yield* service.withPermit("independent", other, alive, Effect.succeed("parallel"))).toBe("parallel")
        yield* service.release("live", owner)
        yield* TestClock.adjust("100 millis")
        yield* Fiber.join(waiter)
        expect(ran).toBe(true)
      }).pipe(Effect.provide(layer)))

    it.effect("recovers a dead claimant and dead owner through the existing lease lifecycle", () =>
      Effect.gen(function*() {
        const service = yield* Consensus.Consensus
        const now = yield* Clock.currentTimeMillis
        const grant = yield* service.claim("claimed", owner, now)
        expect(grant._tag).toBe("Claimed")
        yield* TestClock.adjust("31 seconds")
        const recovered = yield* service.withPermit("claimed", other, dead, Effect.succeed("claim recovered"))
          .pipe(Effect.forkChild)
        // SQL may finish after a clock jump and only then schedule the
        // permit's retry. Keep advancing until that retry really completes.
        for (let turn = 0; turn < 1000 && recovered.pollUnsafe() === undefined; turn++) {
          yield* TestClock.adjust("50 millis")
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))
        }
        expect(recovered.pollUnsafe()).toBeDefined()
        expect(yield* Fiber.join(recovered)).toBe("claim recovered")
        const stamp = yield* Clock.currentTimeMillis
        const held = yield* service.claim("owned", owner, stamp)
        if (held._tag !== "Claimed") throw new Error("expected grant")
        yield* service.activate("owned", owner, held.grantedAtMs, stamp)
        yield* TestClock.adjust("31 seconds")
        expect(yield* service.withPermit("owned", other, dead, Effect.succeed("owner recovered"))).toBe(
          "owner recovered"
        )
      }).pipe(Effect.provide(layer)))
  })
}

// Each live test builds its own layer. Overlap the real lease intervals while
// keeping the TestClock cases above sequential.
describe.concurrent("resource permit renewal", () => {
  for (const [name, layer] of implementations) {
    it.live(`${name} renews through long work and interrupts it when the resource fence is lost`, () =>
      Effect.gen(function*() {
        const service = yield* Consensus.Consensus
        const entered = yield* Deferred.make<void>()
        const work = yield* service.withPermit(
          "resource",
          owner,
          alive,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        yield* Effect.sleep("35 seconds")
        // Healthy heartbeats kept the original owner in place across expiry.
        const now = yield* Clock.currentTimeMillis
        expect(
          yield* service.steal("resource", other, now, {
            expectedOwner: owner,
            checkedAtMs: now,
            kind: "lease-expired"
          })
        ).toMatchObject({ _tag: "Rejected" })
        yield* service.release("resource", owner)
        yield* Effect.sleep("1 second")
        const result = yield* Fiber.await(work)
        expect(Exit.isFailure(result)).toBe(true)
        expect(yield* service.withPermit("resource", other, alive, Effect.succeed("successor"))).toBe("successor")
      }).pipe(Effect.provide(layer)))
  }
})

for (const stalled of ["read", "claim", "activate"] as const) {
  it.effect(`never starts with an expired heartbeat after a slow ${stalled}`, () =>
    Effect.gen(function*() {
      const local = yield* Consensus.makeLocal
      const started = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const entered = yield* Deferred.make<void>()
      const pause = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume)))
      const strategy: Consensus.Service = {
        ...local,
        claim: (...args) => local.claim(...args).pipe(Effect.tap(() => stalled === "claim" ? pause : Effect.void)),
        activate: (...args) =>
          local.activate(...args).pipe(Effect.tap(() => stalled === "activate" ? pause : Effect.void))
      }
      const body = yield* Consensus.resourcePermit(
        strategy,
        () => stalled === "read" ? Effect.as(pause, undefined) : Effect.succeed(undefined),
        "slow",
        owner,
        alive,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
      ).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* TestClock.adjust("31 seconds")
      yield* Deferred.succeed(resume, undefined)
      yield* TestClock.adjust("100 millis")
      expect(yield* Deferred.isDone(entered)).toBe(true)
      const now = yield* Clock.currentTimeMillis
      expect(
        yield* local.steal("slow", other, now, {
          expectedOwner: owner,
          checkedAtMs: now,
          kind: "lease-expired"
        })
      ).toMatchObject({ _tag: "Rejected", reason: "owner_live" })
      yield* Fiber.interrupt(body)
    }))
}

it.effect("refuses resource work when consensus is unavailable", () =>
  Effect.gen(function*() {
    let ran = false
    const failure = yield* Effect.flip(
      Consensus.makeNoop().withPermit(
        "resource",
        owner,
        alive,
        Effect.sync(() => {
          ran = true
        })
      )
    )
    expect(failure.code).toBe("persistence_failed")
    expect(ran).toBe(false)
  }))

for (const outcome of ["lost", "failed"] as const) {
  it.effect(`releases a resource claim when activation ${outcome}`, () =>
    Effect.gen(function*() {
      let releases = 0
      let ran = false
      const failure = new Consensus.ConsensusError({ code: "persistence_failed", message: "activation failed" })
      const strategy = Consensus.makeNoop({
        claim: () => Effect.succeed({ _tag: "Claimed", grantedAtMs: 0 }),
        activate: () => outcome === "lost" ? Effect.succeed({ _tag: "Lost" }) : Effect.fail(failure),
        release: () =>
          Effect.sync(() => {
            releases++
          })
      })
      const work = Consensus.resourcePermit(
        strategy,
        () => Effect.succeed(undefined),
        "resource",
        owner,
        alive,
        Effect.sync(() => {
          ran = true
        })
      )
      if (outcome === "failed") {
        expect(yield* Effect.flip(work)).toBe(failure)
      } else {
        const fiber = yield* Effect.forkChild(work)
        yield* Effect.yieldNow
        yield* Fiber.interrupt(fiber)
      }
      expect(releases).toBe(1)
      expect(ran).toBe(false)
    }))
}

it.effect("waits when a peer wins the SQL claim after an empty lease read", () =>
  Effect.gen(function*() {
    const service = yield* SqlConsensus.make
    const writer = yield* DurableWriter.DurableWriter
    const requested = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const attempted = yield* Deferred.make<void>()
    // Pause the contender after its read but before its first write transaction.
    const contender = yield* SqlConsensus.make.pipe(Effect.provideService(DurableWriter.DurableWriter, {
      write: (body, options) =>
        Deferred.succeed(requested, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.andThen(writer.write(body, options)),
          Effect.tap(() => Deferred.succeed(attempted, undefined))
        )
    }))
    const key = "claim-race"
    const work = yield* contender.withPermit(
      key,
      other,
      alive,
      service.guard(key, other).pipe(Effect.as("entered"))
    ).pipe(Effect.forkChild)
    yield* Deferred.await(requested)
    yield* Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      const grant = yield* service.claim(key, owner, now)
      if (grant._tag !== "Claimed") throw new Error("peer did not win the claim")
      expect((yield* service.activate(key, owner, grant.grantedAtMs, now))._tag).toBe("Activated")
    }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)))
    yield* Deferred.await(attempted)
    yield* service.guard(key, owner)
    expect(work.pollUnsafe()).toBeUndefined()
    yield* service.release(key, owner)
    yield* TestClock.adjust("49 millis")
    expect(work.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("1 millis")
    expect(yield* Fiber.join(work)).toBe("entered")
    expect((yield* Effect.flip(service.guard(key, other))).code).toBe("fence_lost")
  }).pipe(Effect.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer))))

it.effect("retries when the SQL resource owner releases before the lease read", () =>
  Effect.gen(function*() {
    const base = yield* Effect.service(SqlClient.SqlClient)
    const service = yield* SqlConsensus.make
    const now = yield* Clock.currentTimeMillis
    yield* service.claim("vanishing", owner, now)
    yield* service.activate("vanishing", owner, now, now)
    let released = false
    const client = new Proxy(base, {
      apply(target, receiver, args) {
        const statement = Reflect.apply(target, receiver, args) as Statement.Statement<unknown>
        if (released || !statement.compile().at(0)?.includes("SELECT * FROM flows_consensus_leases")) return statement
        released = true
        return service.release("vanishing", owner).pipe(Effect.andThen(statement))
      }
    }) as SqlClient.SqlClient
    const contender = yield* SqlConsensus.make.pipe(Effect.provideService(SqlClient.SqlClient, client))
    const work = yield* Effect.forkChild(contender.withPermit("vanishing", other, alive, Effect.succeed("entered")))
    for (let turn = 0; turn < 1000 && work.pollUnsafe() === undefined; turn++) {
      yield* TestClock.adjust("50 millis")
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))
    }
    expect(work.pollUnsafe()).toBeDefined()
    expect(yield* Fiber.join(work)).toBe("entered")
    expect(released).toBe(true)
  }).pipe(Effect.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer))))

it.effect("budgets renewals that real SQL work blocks by the write tolerance", () =>
  Effect.gen(function*() {
    const service = yield* Consensus.Consensus
    const writer = yield* DurableWriter.DurableWriter
    const entered = yield* Deferred.make<void>()
    const work = yield* service.withPermit(
      "blocked-pulse",
      owner,
      alive,
      writer.write(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
    ).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(entered)
    const start = yield* Clock.currentTimeMillis
    const toleranceMs = Duration.toMillis(Consensus.heartbeatWriteTolerance)
    // SQL renewals schedule their timeouts after real I/O, so advance the
    // clock in small steps and let each step's work settle.
    const advanceUntil = (doneAtMs: number) =>
      Effect.gen(function*() {
        while (work.pollUnsafe() === undefined && (yield* Clock.currentTimeMillis) < doneAtMs) {
          yield* TestClock.adjust("100 millis")
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))
        }
      })
    yield* advanceUntil(start + toleranceMs - 100)
    // Every renewal timed out behind the blocked writer, but the lease is
    // still inside its budget, so the work keeps running.
    expect(work.pollUnsafe()).toBeUndefined()
    yield* advanceUntil(start + toleranceMs + 2 * Duration.toMillis(Consensus.heartbeatInterval))
    expect(work.pollUnsafe()).toBeDefined()
    const failure = yield* Fiber.join(work)
    expect(failure.code).toBe("persistence_failed")
    expect(failure.cause).toMatchObject({ _tag: "TimeoutError" })
    expect(yield* service.withPermit("blocked-pulse", other, alive, Effect.succeed("released"))).toBe("released")
  }).pipe(Effect.provide(SqlConsensus.layer.pipe(
    Layer.provideMerge(Layer.provideMerge(Migrations.layer, TestDatabase.layer))
  ))))

const storageFailure = new Consensus.ConsensusError({ code: "persistence_failed", message: "writer busy" })

/** A local strategy whose renewals follow `script` by call number, then renew normally. */
const scripted = (script: (call: number) => "slow" | "fail" | "fenced" | "lost" | "renew") =>
  Effect.gen(function*() {
    const local = yield* Consensus.makeLocal
    let calls = 0
    const strategy: Omit<Consensus.Service, "withPermit"> = {
      ...local,
      reconfirm: (key, holder, nowMs) => {
        const step = script(++calls)
        if (step === "fail") return Effect.fail(storageFailure)
        if (step === "fenced") return Effect.fail(Consensus.fenceLost(key, holder))
        if (step === "lost") return Effect.succeed({ _tag: "Lost" } as const)
        const renew = local.reconfirm(key, holder, nowMs)
        return step === "slow" ? Effect.sleep("1200 millis").pipe(Effect.andThen(renew)) : renew
      }
    }
    return strategy
  })

const hold = (strategy: Omit<Consensus.Service, "withPermit">) =>
  Effect.gen(function*() {
    const entered = yield* Deferred.make<void>()
    let interrupted = false
    const work = yield* Consensus.resourcePermit(
      strategy,
      () => Effect.succeed(undefined),
      "resource",
      owner,
      alive,
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          })
        )
      )
    ).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(entered)
    return { work, interrupted: () => interrupted }
  })

it.effect("keeps resource work running through a slow renewal and transient storage errors", () =>
  Effect.gen(function*() {
    // Renewal 2 outlasts one interval; renewals 3 to 10 fail; later ones renew.
    const strategy = yield* scripted((call) => call === 2 ? "slow" : call >= 3 && call <= 10 ? "fail" : "renew")
    const { interrupted, work } = yield* hold(strategy)
    yield* TestClock.adjust("40 seconds")
    expect(work.pollUnsafe()).toBeUndefined()
    expect(interrupted()).toBe(false)
    yield* Fiber.interrupt(work)
  }))

it.effect("interrupts resource work with persistence_failed once renewals miss for the write tolerance", () =>
  Effect.gen(function*() {
    const strategy = yield* scripted((call) => call === 1 ? "renew" : "fail")
    const { interrupted, work } = yield* hold(strategy)
    const intervalMs = Duration.toMillis(Consensus.heartbeatInterval)
    const toleranceMs = Duration.toMillis(Consensus.heartbeatWriteTolerance)
    // The budget runs from the last confirmed renewal, one interval in.
    yield* TestClock.adjust(intervalMs + toleranceMs - 1)
    expect(work.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust(1)
    const failure = yield* Fiber.join(work)
    expect(failure).toMatchObject({ code: "persistence_failed", cause: storageFailure })
    expect(interrupted()).toBe(true)
  }))

for (const step of ["lost", "fenced"] as const) {
  it.effect(`interrupts resource work with fence_lost at the first renewal ${step} after a miss`, () =>
    Effect.gen(function*() {
      const strategy = yield* scripted((call) => call === 1 ? "fail" : step)
      const { interrupted, work } = yield* hold(strategy)
      yield* TestClock.adjust(Consensus.heartbeatInterval)
      expect(work.pollUnsafe()).toBeUndefined()
      // The second renewal reports the loss; nothing is retried after it.
      yield* TestClock.adjust(Consensus.heartbeatInterval)
      expect(work.pollUnsafe()).toBeDefined()
      expect(yield* Fiber.join(work)).toMatchObject({ code: "fence_lost" })
      expect(interrupted()).toBe(true)
    }))
}

it.effect("waits for a held SQLite resource without requesting write access", () =>
  Effect.gen(function*() {
    const service = yield* Consensus.Consensus
    const client = yield* SqlClient.SqlClient
    const now = yield* Clock.currentTimeMillis
    const grant = yield* service.claim("read-wait", owner, now)
    if (grant._tag !== "Claimed") throw new Error("expected grant")
    yield* service.activate("read-wait", owner, grant.grantedAtMs, now)
    yield* client`PRAGMA query_only = ON`
    const waiter = yield* service.withPermit("read-wait", other, alive, Effect.succeed("acquired"))
      .pipe(Effect.forkChild)
    yield* TestClock.adjust("100 millis")
    expect(waiter.pollUnsafe()).toBeUndefined()
    yield* client`PRAGMA query_only = OFF`
    yield* service.release("read-wait", owner)
    yield* TestClock.adjust("100 millis")
    expect(yield* Fiber.join(waiter)).toBe("acquired")
  }).pipe(Effect.provide(SqlConsensus.layer.pipe(
    Layer.provideMerge(Layer.provideMerge(Migrations.layer, TestDatabase.sqliteLayer))
  ))))

it.effect("keeps the work's result when the release fails, and logs it", () =>
  Effect.gen(function*() {
    const local = yield* Consensus.makeLocal
    const messages: Array<unknown> = []
    const strategy: Omit<Consensus.Service, "withPermit"> = { ...local, release: () => Effect.fail(storageFailure) }
    const permit = <A, E>(work: Effect.Effect<A, E>) =>
      Consensus.resourcePermit(strategy, () => Effect.succeed(undefined), "resource", owner, alive, work).pipe(
        Effect.provide(Logger.layer([Logger.make((options) => {
          messages.push(options.message)
        })]))
      )
    // The guarded work succeeded: a storage blip on release is not a defect.
    expect(yield* Effect.exit(permit(Effect.succeed(1)))).toStrictEqual(Exit.succeed(1))
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages[0])).toContain("resource permit release failed")
  }))

it.effect("keeps the work's typed failure when the release fails too", () =>
  Effect.gen(function*() {
    const local = yield* Consensus.makeLocal
    const strategy: Omit<Consensus.Service, "withPermit"> = { ...local, release: () => Effect.die("storage gone") }
    const exit = yield* Effect.exit(
      Consensus.resourcePermit(
        strategy,
        () => Effect.succeed(undefined),
        "other-resource",
        owner,
        alive,
        Effect.fail("failed" as const)
      )
    )
    expect(exit).toStrictEqual(Exit.fail("failed"))
  }))

it.effect("backs the contended permit poll off to one read per heartbeat interval", () =>
  Effect.gen(function*() {
    const local = yield* Consensus.makeLocal
    const now = yield* Clock.currentTimeMillis
    const grant = yield* local.claim("contended", owner, now)
    if (grant._tag !== "Claimed") throw new Error("expected grant")
    yield* local.activate("contended", owner, grant.grantedAtMs, now)
    let reads = 0
    const waiter = yield* Consensus.resourcePermit(
      local,
      () =>
        Effect.sync(() => {
          reads++
          return { owner: { id: owner, grantedAtMs: grant.grantedAtMs, heartbeatAtMs: now }, claim: undefined }
        }),
      "contended",
      other,
      alive,
      Effect.succeed("entered")
    ).pipe(Effect.forkChild)
    yield* TestClock.adjust("10 seconds")
    // 0, 50, 150, 350, 750 and 1550 ms, then once a second: 2550 to 9550 ms.
    expect(reads).toBe(14)
    expect(waiter.pollUnsafe()).toBeUndefined()
    yield* Fiber.interrupt(waiter)
  }))
