/**
 * Recovery around a parked run this build cannot read, because a newer build
 * wrote its saved state or its row is damaged. The cost must be that run's own
 * resume: registration, a host's report over every flow, and the heartbeat's
 * ready lanes all go on to the runs after it. The run itself is never driven,
 * rewritten or settled, so a build that reads it resumes it later.
 *
 * Over a real store on disk (and PostgreSQL in the storage matrix), across
 * engines that come and go as a host restarting over its own database does.
 */
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Journal } from "@smthrs/journal"
import { Jj } from "@smthrs/kernel"
import { Ownership, RunStore } from "@smthrs/run-store"
import * as Cause from "effect/Cause"
import type * as EffectDigest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as DurableEngineState from "../src/DurableEngineState.ts"
import * as EngineStore from "../src/EngineStore.ts"
import * as StepBoundary from "../src/StepBoundary.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { opaqueHandlerBody } from "./fixtures/OpaqueHandlerBody.ts"
import * as PersistentDatabase from "./fixtures/PersistentDatabase.ts"
import { withCrypto } from "./Sha256.ts"

// No step here touches a workspace; Jj is only the host port the engine requires.
const jj = Layer.succeed(
  Jj.Jj,
  Jj.make({
    snapshot: () => Effect.succeed({ commitId: "unreadable" as never, changeId: "unreadable" as never }),
    restore: () => Effect.void,
    diff: () => Effect.succeed(""),
    workspaceAdd: () => Effect.void,
    workspaceForget: () => Effect.void,
    status: () => Effect.succeed("")
  })
)

let directory: string
let filename: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "unreadable-run-"))
  filename = PersistentDatabase.filename(join(directory, "engine.sqlite"))
})
afterEach(async () => {
  await PersistentDatabase.remove(filename)
  await rm(directory, { recursive: true, force: true })
})

const gate = DurableDeferred.make("approval", { success: Schema.String })
const flowOf = (tag: string) => Flow.make(tag, { payload: {}, success: Schema.String, body: opaqueHandlerBody })
const Approval = flowOf("UnreadableRunRecovery/Approval")
const Other = flowOf("UnreadableRunRecovery/Other")

/** How many times each execution got past its gate. */
type Passed = Map<string, number>

/** One host incarnation over the store on disk, serving `flows`, each of which waits on the gate and answers it. */
const host = (
  hostId: string,
  flows: ReadonlyArray<ReturnType<typeof flowOf>>,
  passed: Passed,
  options: { readonly deferRecovery?: boolean; readonly sweep?: EngineStore.Sweep } = {}
) =>
  Layer.effectDiscard(Effect.gen(function*() {
    const runtime = yield* FlowRuntime.FlowRuntime
    for (const flow of flows) {
      yield* runtime.register(flow, (_, executionId) =>
        Effect.map(DurableDeferred.await(gate), (answer) => {
          passed.set(executionId, (passed.get(executionId) ?? 0) + 1)
          return answer
        }))
    }
  })).pipe(
    Layer.provideMerge(
      EngineStore.layer({
        owner: { hostId },
        journalSource: `${hostId}-engine`,
        isAlive: () => Effect.succeed(false),
        ...options
      }).pipe(
        Layer.provideMerge(Layer.mergeAll(TestStores.layerAt(filename), StepBoundary.layerUnsupported, jj))
      )
    )
  )

const run = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | TestClock.TestClock | EffectDigest.Digest | SecureRandom.SecureRandom>
) => Effect.runPromise(withCrypto(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer()))))

const statusOf = (executionId: string) =>
  Effect.flatMap(RunStore.RunStore, (runs) => Effect.map(runs.get(executionId), (row) => row.status))

/** Everything durable about one run: its row, its completions and its journal. */
const evidence = (executionId: string) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient
    const journal = yield* Journal.Journal
    yield* journal.flush
    return JSON.stringify({
      row: yield* sql`SELECT * FROM flows_runs WHERE run_id = ${executionId}`,
      completions: yield* sql`SELECT * FROM flows_deferred_completions WHERE execution_id = ${executionId}`,
      entries: (yield* journal.entries({ runId: executionId as never, limit: 100 })).entries.map((entry) =>
        entry.eventType
      )
    })
  })

const writeState = (executionId: string, stateJson: string) =>
  Effect.flatMap(
    SqlClient,
    (sql) => sql`UPDATE flows_runs SET state_json = ${stateJson} WHERE run_id = ${executionId}`
  )

const runs = [["a-unreadable", Approval], ["b-readable", Approval], ["c-other", Other]] as const

/**
 * Parks a run of each flow on its gate, answers every gate from a process
 * that serves no flow, then leaves `a-unreadable` as `damage` makes it.
 * Answers the state it had.
 */
const parkAndAnswer = (passed: Passed, damage: (state: Record<string, unknown>) => unknown) =>
  Effect.gen(function*() {
    yield* Effect.scoped(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        for (const [executionId, flow] of runs) {
          yield* runtime.execute(flow, { executionId, payload: {}, discard: true })
          yield* TestDatabase.until(Effect.map(statusOf(executionId), (status) => status === "suspended"))
        }
      }).pipe(Effect.provide(host("first", [Approval, Other], passed)))
    )
    return yield* Effect.scoped(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        for (const [executionId, flow] of runs) {
          yield* runtime.deferredDone(gate, {
            flowName: flow._tag,
            executionId,
            deferredName: gate.name,
            exit: Exit.succeed("approved")
          })
        }
        const { stateJson } = yield* (yield* RunStore.RunStore).get("a-unreadable")
        yield* writeState("a-unreadable", JSON.stringify(damage(JSON.parse(stateJson))))
        return stateJson
      }).pipe(Effect.provide(host("control", [], passed)))
    )
  })

const newerVersion = (state: Record<string, unknown>) => ({ ...state, version: 2 })
/** A literal this build does not know, as a policy a newer build added would be. */
const newerPolicy = (state: Record<string, unknown>) => ({ ...state, onParentExit: "adopt" })
const emptied = () => ({})

describe("a parked run this build cannot read", () => {
  it.each([
    ["as each flow registers", false, "a newer version", newerVersion],
    ["as each flow registers", false, "an unknown literal", newerPolicy],
    ["as each flow registers", false, "no fields", emptied],
    ["in the host's one report", true, "a newer version", newerVersion]
  ])(
    "costs only its own resume when completions recover %s (deferred: %s, %s)",
    (_when, deferRecovery, _what, damage) =>
      run(Effect.gen(function*() {
        const passed: Passed = new Map()
        const warnings: Array<string> = []
        const capture = Logger.make((entry) => {
          const line = Logger.formatStructured.log(entry)
          if (line.message instanceof Array && line.message[0] === "engine-store.recovery.unreadable-run") {
            warnings.push(`${line.level} ${JSON.stringify(line.annotations)}`)
          }
        })
        const readable = yield* parkAndAnswer(passed, damage)

        // This build restarts over the store.
        yield* Effect.scoped(
          Effect.gen(function*() {
            const before = yield* evidence("a-unreadable")
            const runtime = yield* FlowRuntime.FlowRuntime
            yield* (yield* EngineStore.Driver).reportRecovery
            for (const executionId of ["b-readable", "c-other"]) {
              yield* TestDatabase.until(Effect.map(statusOf(executionId), (status) => status === "completed"))
            }
            // Several heartbeats later it still has not been driven or changed.
            for (let beat = 0; beat < 3; beat++) yield* TestClock.adjust(Ownership.heartbeatInterval)

            // Asking for it by name is still refused, and changes nothing either.
            const resumed = yield* Effect.exit(runtime.resume(Approval, "a-unreadable"))
            expect(Exit.isFailure(resumed) && Cause.squash(resumed.cause)).toMatchObject({ _tag: "JournalDecodeError" })
            expect(yield* evidence("a-unreadable")).toBe(before)
          }).pipe(
            Effect.provide(host("restarted", [Approval, Other], passed, { deferRecovery })),
            Effect.provide(Logger.layer([capture]))
          )
        )
        expect([...passed].sort()).toEqual([["b-readable", 1], ["c-other", 1]])
        expect(warnings).toEqual([
          `WARN ${JSON.stringify({ flow: Approval._tag, executionId: "a-unreadable", deferredName: gate.name })}`
        ])

        // A build that reads the state takes the run up where it was left.
        yield* Effect.scoped(
          writeState("a-unreadable", readable).pipe(Effect.provide(TestStores.layerAt(filename)))
        )
        yield* Effect.scoped(
          TestDatabase.until(Effect.map(statusOf("a-unreadable"), (status) => status === "completed")).pipe(
            Effect.provide(host("compatible", [Approval, Other], passed))
          )
        )
        expect([...passed].sort()).toEqual([["a-unreadable", 1], ["b-readable", 1], ["c-other", 1]])
      }))
  )

  it("refuses to be driven by a host that drives one execution, and keeps its completion", () =>
    run(Effect.gen(function*() {
      const passed: Passed = new Map()
      yield* parkAndAnswer(passed, newerVersion)
      yield* Effect.scoped(
        Effect.gen(function*() {
          const before = yield* evidence("a-unreadable")
          const driven = yield* Effect.exit(
            EngineStore.drive(Approval, { executionId: "a-unreadable", payload: {} })
          )
          expect(Exit.isFailure(driven) && Cause.squash(driven.cause)).toMatchObject({ _tag: "JournalDecodeError" })
          expect(yield* evidence("a-unreadable")).toBe(before)
        }).pipe(Effect.provide(
          host("hosted", [Approval], passed, { sweep: { host: "a-unreadable", flow: Approval._tag } })
        ))
      )
      expect([...passed]).toEqual([])
    })))

  it("tells whoever completes one of its deferreds, and keeps the completion", () =>
    run(Effect.gen(function*() {
      const passed: Passed = new Map()
      yield* parkAndAnswer(passed, newerVersion)
      yield* Effect.scoped(
        Effect.gen(function*() {
          const runtime = yield* FlowRuntime.FlowRuntime
          const state = yield* DurableEngineState.DurableEngineState
          const second = { flowName: Approval._tag, executionId: "a-unreadable", deferredName: "second" }
          const delivered = yield* Effect.exit(
            runtime.deferredDone(DurableDeferred.make("second", { success: Schema.String }), {
              ...second,
              exit: Exit.succeed("late")
            })
          )
          expect(Exit.isFailure(delivered) && Cause.squash(delivered.cause)).toMatchObject({
            _tag: "JournalDecodeError"
          })
          expect((yield* state.completedDeferreds(Approval._tag, "a-unreadable")).map((row) => row.deferredName))
            .toEqual([gate.name, "second"])
        }).pipe(Effect.provide(host("control", [], passed)))
      )
    })))
})
