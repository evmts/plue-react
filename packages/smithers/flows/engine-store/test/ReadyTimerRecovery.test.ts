import { expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Flow } from "@smthrs/flow"
import { Jj } from "@smthrs/kernel"
import { Node } from "@smthrs/plan"
import { RunStore } from "@smthrs/run-store"
import { Clock, Effect, Layer, Logger, Option, Schema } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import * as DurableEngineState from "../src/DurableEngineState.ts"
import * as EngineStore from "../src/EngineStore.ts"
import * as StepBoundary from "../src/StepBoundary.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { withCrypto } from "./Sha256.ts"

const flow = Flow.make("ReadyTimerRecovery", { payload: {}, success: Schema.String, body: () => Node.succeed("done") })
// These flows have no filesystem effects; Jj is an unused required host port.
const jj = Layer.succeed(
  Jj.Jj,
  Jj.make({
    snapshot: () => Effect.die("unused"),
    restore: () => Effect.void,
    diff: () => Effect.succeed(""),
    workspaceAdd: () => Effect.void,
    workspaceForget: () => Effect.void,
    status: () => Effect.succeed("")
  })
)
const stores = Layer.mergeAll(TestStores.layerAt(":memory:"), StepBoundary.layerTest(), jj)
const tick = Effect.gen(function*() {
  yield* TestClock.adjust("1 second")
  for (let i = 0; i < 1000; i++) yield* Effect.yieldNow
})
const seed = (id: string, reason: string, wakeAt: number, completed: boolean, consumed = false) =>
  Effect.gen(function*() {
    const runs = yield* RunStore.RunStore
    const state = yield* DurableEngineState.DurableEngineState
    const owner = { hostId: "former", pid: 10000, nonce: id }
    const json = JSON.stringify({
      version: 1,
      flowName: flow._tag,
      payload: {},
      capabilityCeilings: [[]],
      result: { _tag: "Suspended", cause: null }
    })
    yield* runs.create(id, json)
    expect((yield* runs.claimAndOwn(id, yield* runs.get(id), owner, yield* Clock.currentTimeMillis))._tag).toBe(
      "Activated"
    )
    yield* state.park(id, { reason, wakeAt }, owner)
    expect((yield* runs.transitionOwned(id, owner, "suspended", json))._tag).toBe("Transitioned")
    if (completed) {
      const address = { flowName: flow._tag, executionId: id, deferredName: `clock-${id}` }
      yield* state.completeDeferred({ ...address, exit: { _tag: "Success", value: null }, completedAtMs: 0 })
      if (consumed) yield* state.consumeDeferred(address, 0)
    }
  })

/** Leaves a run's row breaking an invariant its reader checks, so the row itself does not decode. */
const damageRow = (id: string) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient
    yield* TestDatabase.checks(sql, false)
    yield* sql`UPDATE flows_runs SET owner_host_id = 'partial-owner' WHERE run_id = ${id}`
    yield* TestDatabase.checks(sql, true)
    expect((yield* Effect.flip((yield* RunStore.RunStore).get(id))).code).toBe("decode_failed")
  })

it.effect("#3408 revisits a ready timer after admission refuses its first wake, without resume or duplicate execution", () =>
  withCrypto(
    Effect.scoped(Effect.gen(function*() {
      yield* seed("ready", "timer", 0, true)
      let allowed = false, calls = 0
      const engine = yield* EngineStore.make({
        owner: { hostId: "replacement" },
        journalSource: "ready-timer",
        canExecute: () => Effect.succeed(allowed)
      })
      yield* engine.register(flow, () =>
        Effect.sync(() => {
          calls++
          return "done"
        }))
      yield* tick
      expect(calls).toBe(0)
      expect((yield* (yield* RunStore.RunStore).get("ready")).status).toBe("suspended")
      allowed = true
      yield* tick
      expect(calls).toBe(1)
      expect((yield* (yield* RunStore.RunStore).get("ready")).status).toBe("completed")
      expect(Option.getOrThrow(yield* engine.poll(flow, "ready"))._tag).toBe("Complete")
      yield* tick
      expect(calls).toBe(1)
    })).pipe(Effect.provide(stores))
  ))

it.effect("#3408 excludes future/uncompleted/consumed timers and ordinary event/released waits", () =>
  withCrypto(
    Effect.scoped(Effect.gen(function*() {
      let calls = 0
      const engine = yield* EngineStore.make({
        owner: { hostId: "replacement" },
        journalSource: "ready-timer-controls",
        canExecute: (row) => Effect.succeed(row.runId !== "released")
      })
      yield* engine.register(flow, () =>
        Effect.sync(() => {
          calls++
          return "done"
        }))
      yield* seed("future", "timer", 60_000, true)
      yield* seed("uncompleted", "timer", 0, false)
      yield* seed("consumed", "timer", 0, true, true)
      yield* seed("event", "event", 0, false)
      yield* seed("ready-event", "event", 0, true)
      yield* seed("released", "released", 0, true)
      yield* tick
      expect(calls).toBe(1)
      const runs = yield* RunStore.RunStore
      expect((yield* runs.get("ready-event")).status).toBe("completed")
      for (const id of ["future", "uncompleted", "consumed", "event", "released"]) {
        expect((yield* runs.get(id)).status).toBe("suspended")
      }
    })).pipe(Effect.provide(stores))
  ))

it.effect.each(["event", "timer"])(
  "a ready %s with incompatible run state does not block the next",
  (reason) =>
    withCrypto(
      Effect.scoped(Effect.gen(function*() {
        const engine = yield* EngineStore.make({
          owner: { hostId: "replacement" },
          journalSource: `ready-${reason}-recovery`
        })
        let calls = 0
        yield* engine.register(flow, () =>
          Effect.sync(() => {
            calls++
            return "done"
          }))
        // Both completions arrive after registration, without notifying the worker.
        yield* seed("a-incompatible", reason, 0, true)
        yield* seed("b-ready", reason, 0, true)
        const sql = yield* SqlClient
        yield* sql`UPDATE flows_runs SET state_json = '{}' WHERE run_id = 'a-incompatible'`
        yield* tick
        const runs = yield* RunStore.RunStore
        const state = yield* DurableEngineState.DurableEngineState
        expect((yield* runs.get("b-ready")).status).toBe("completed")
        expect((yield* runs.get("a-incompatible")).status).toBe("suspended")
        expect(yield* state.completedDeferreds(flow._tag, "a-incompatible")).toHaveLength(1)
        yield* tick
        expect(calls).toBe(1)
      })).pipe(Effect.provide(stores))
    )
)

it.effect("a full page of due timers this build cannot read costs the next one a single tick", () =>
  withCrypto(Effect.suspend(() => {
    const named = new Map<string, Set<string>>()
    const capture = Logger.make((entry) => {
      const line = JSON.stringify(Logger.formatStructured.log(entry))
      for (const message of ["smithers.journal.decode.failed", "skipping unreadable timer wait"]) {
        const id = /"runId":"([^"]+)"/.exec(line)?.[1]
        if (id !== undefined && line.includes(message)) named.set(message, (named.get(message) ?? new Set()).add(id))
      }
    })
    return Effect.scoped(Effect.gen(function*() {
      let calls = 0
      const engine = yield* EngineStore.make({ owner: { hostId: "replacement" }, journalSource: "ready-timer-page" })
      yield* engine.register(flow, () =>
        Effect.sync(() => {
          calls++
          return "done"
        }))
      // A sweep reads 64 rows a tick.
      const unreadable = Array.from({ length: 64 }, (_, index) => `a-${String(index).padStart(2, "0")}`)
      for (const id of unreadable) yield* seed(id, "timer", 0, true)
      yield* seed("b-ready", "timer", 0, true)
      const sql = yield* SqlClient
      yield* sql`UPDATE flows_runs SET state_json = '{"version":2}' WHERE run_id LIKE 'a-%'`
      yield* damageRow("a-63")
      yield* tick
      expect(calls).toBe(0)
      yield* tick
      expect(calls).toBe(1)
      expect((yield* (yield* RunStore.RunStore).get("b-ready")).status).toBe("completed")
      expect(
        yield* sql`SELECT status, count(*) AS runs FROM flows_runs WHERE run_id LIKE 'a-%' GROUP BY status`
      ).toEqual([{ status: "suspended", runs: 64 }])
      expect(yield* (yield* DurableEngineState.DurableEngineState).completedDeferreds(flow._tag)).toHaveLength(64)
      // Every run passed over is named, whichever part of it does not decode.
      expect([...named.get("smithers.journal.decode.failed")!].sort()).toEqual(unreadable.slice(0, 63))
      expect([...named.get("skipping unreadable timer wait")!]).toEqual(["a-63"])
    })).pipe(Effect.provide(stores), Effect.provide(Logger.layer([capture])))
  })))

it.effect("a parked run whose row is damaged does not fail the registration of its flow", () =>
  withCrypto(
    Effect.scoped(Effect.gen(function*() {
      yield* seed("a-damaged", "event", 0, true)
      yield* seed("b-ready", "event", 0, true)
      const sql = yield* SqlClient
      yield* damageRow("a-damaged")
      const engine = yield* EngineStore.make({ owner: { hostId: "replacement" }, journalSource: "damaged-row" })
      yield* engine.register(flow, () => Effect.succeed("done"))
      yield* tick
      expect(yield* sql`SELECT run_id AS id, status, owner_host_id AS owner FROM flows_runs ORDER BY run_id`).toEqual([
        { id: "a-damaged", status: "suspended", owner: "partial-owner" },
        { id: "b-ready", status: "completed", owner: null }
      ])
      expect(yield* (yield* DurableEngineState.DurableEngineState).completedDeferreds(flow._tag)).toHaveLength(1)
    })).pipe(Effect.provide(stores))
  ))
