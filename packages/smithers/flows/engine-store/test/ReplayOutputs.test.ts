import { describe, expect, it } from "@effect/vitest"
import { Journal } from "@smthrs/journal"
import { AttemptStore, RunStore } from "@smthrs/run-store"
import * as Effect from "effect/Effect"
import * as JournalRecords from "../src/internal/JournalRecords.ts"
import * as ReplayOutputs from "../src/internal/ReplayOutputs.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { activate, owner } from "./CachePolicyFixtures.ts"
import { withCrypto } from "./Sha256.ts"

const files = { outputs: [{ path: "out", digest: "d".repeat(64), content: "aGk=" }] }
const evidence = { declaredOutputs: files, diffIdentity: "diff" }
const row = (runId: string, stepKeyDigest: string): AttemptStore.Attempt => ({
  runId,
  stepKeyDigest,
  attempt: 1,
  state: "succeeded",
  startedAtMs: 1,
  finishedAtMs: 1,
  meta: { tier: "sealed", boundary: evidence }
})

const finish = (runId: string, stepKeyDigest: string) =>
  Effect.gen(function*() {
    const journal = yield* Journal.Journal
    yield* journal.emitDurable(
      JournalRecords.attemptFinished({
        runId,
        lineageId: runId,
        sourceId: stepKeyDigest
      }, { runId, stepKeyDigest, attempt: 1, state: "succeeded" }),
      owner
    )
  })

describe("replayed file ownership", () => {
  it.effect("does not infer sole ownership from an incomplete point-read journal", () =>
    withCrypto(
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const attempts = yield* AttemptStore.AttemptStore
        const runs = yield* RunStore.RunStore
        const runId = "incomplete"
        yield* activate(runId)
        const first = row(runId, "a")
        const last = row(runId, "b")
        yield* attempts.put(first, owner)
        yield* attempts.put(last, owner)
        yield* finish(runId, "a")
        for (const store of [attempts, { ...attempts, listRun: undefined }]) {
          const owners = yield* ReplayOutputs.read(store, journal, runs, runId)
          for (const writer of [first, last]) {
            expect(ReplayOutputs.select(owners, writer, evidence).declaredOutputs).toEqual({ outputs: [] })
          }
        }
      }).pipe(Effect.provide(TestStores.layer()))
    ))

  it.effect("withholds files without failing replay when point-read history is unavailable", () =>
    withCrypto(
      Effect.gen(function*() {
        const attempts = yield* AttemptStore.AttemptStore
        const runs = yield* RunStore.RunStore
        const runId = "unavailable"
        yield* activate(runId)
        const writer = row(runId, "a")
        yield* attempts.put(writer, owner)
        const owners = yield* ReplayOutputs.read({ ...attempts, listRun: undefined }, Journal.makeNoop(), runs, runId)
        expect(ReplayOutputs.select(owners, writer, evidence).declaredOutputs).toEqual({ outputs: [] })
      }).pipe(Effect.provide(TestStores.layer()))
    ))

  it.effect("uses the source's completion order for copied attempts before a retry writes its journal", () =>
    withCrypto(
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const attempts = yield* AttemptStore.AttemptStore
        const runs = yield* RunStore.RunStore
        yield* activate("source")
        yield* finish("source", "z")
        yield* finish("source", "a")
        yield* finish("source", "pruned")
        const runId = "retry"
        yield* runs.create(
          runId,
          JSON.stringify({
            version: 1,
            flowName: "retry",
            payload: {},
            retryFrom: { source: "source", boundaries: [] }
          })
        )
        yield* runs.claimAndOwn(runId, yield* runs.get(runId), owner, 1)
        const first = row(runId, "z")
        const last = row(runId, "a")
        yield* attempts.put(first, owner)
        yield* attempts.put(last, owner)
        // The local journal is still missing the second finish.
        yield* finish(runId, "z")
        const whole = yield* ReplayOutputs.read(attempts, journal, runs, runId)
        const points = yield* ReplayOutputs.read({ ...attempts, listRun: undefined }, journal, runs, runId)
        expect(points).toBeUndefined()
        const failing = {
          ...attempts,
          listRun: () =>
            Effect.fail(
              new AttemptStore.AttemptStoreError({
                code: "unknown",
                method: "listRun",
                message: "read failed"
              })
            )
        }
        expect(yield* ReplayOutputs.read(failing, journal, runs, runId)).toBeUndefined()
        expect(ReplayOutputs.select(whole, first, evidence).declaredOutputs).toEqual({ outputs: [] })
        expect(ReplayOutputs.select(whole, last, evidence).declaredOutputs).toEqual(files)
      }).pipe(Effect.provide(TestStores.layer()))
    ))

  it.effect("stops at the retried step and declines ambiguous restoration if that step is unknown", () =>
    withCrypto(
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const runs = yield* RunStore.RunStore
        yield* activate("source")
        yield* finish("source", "z")
        yield* finish("source", "a")
        yield* finish("source", "restart")
        yield* journal.emitDurable(
          JournalRecords.nodeSettled(
            { runId: "source", lineageId: "source", sourceId: "node" },
            { nodeId: "restart", outcome: "built", attempts: 1, stepKeyDigests: ["restart"] }
          ),
          owner
        )
        for (const step of ["restart", "missing"]) {
          yield* runs.create(
            step,
            JSON.stringify({
              version: 1,
              flowName: "retry",
              payload: {},
              retryFrom: { source: "source", step, boundaries: [] }
            })
          )
          const first = row(step, "z")
          const last = row(step, "a")
          const owners = yield* ReplayOutputs.index([first, last], journal, runs, step)
          expect(ReplayOutputs.select(owners, first, evidence).declaredOutputs).toEqual({ outputs: [] })
          expect(ReplayOutputs.select(owners, last, evidence).declaredOutputs)
            .toEqual(step === "restart" ? files : { outputs: [] })
          const ambiguous = yield* ReplayOutputs.index([last, row(step, "restart")], journal, runs, step)
          expect(ReplayOutputs.select(ambiguous, last, evidence).declaredOutputs).toEqual({ outputs: [] })
        }
      }).pipe(Effect.provide(TestStores.layer()))
    ))

  it.effect("leaves conflicting paths alone without ordering evidence and ignores failed attempts", () =>
    withCrypto(
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const runs = yield* RunStore.RunStore
        const runId = "missing"
        yield* activate(runId)
        const first = row(runId, "a")
        const last = row(runId, "z")
        const unknown = yield* ReplayOutputs.index([first, last], journal, runs, runId)
        expect(ReplayOutputs.select(unknown, first, evidence).declaredOutputs).toEqual({ outputs: [] })
        expect(ReplayOutputs.select(unknown, last, evidence).declaredOutputs).toEqual({ outputs: [] })
        const single = yield* ReplayOutputs.index(
          [first, { ...last, state: "failed" }, { ...row(runId, "opaque"), meta: {} }],
          journal,
          runs,
          runId
        )
        expect(ReplayOutputs.select(single, first, evidence)).toBe(evidence)
        const unavailable = yield* ReplayOutputs.index([first, last], Journal.makeNoop(), runs, runId)
        expect(unavailable).toEqual(unknown)
      }).pipe(Effect.provide(TestStores.layer()))
    ))
})
