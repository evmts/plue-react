import { Action, Interpreter } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { engine } from "../src/baseline.ts"
import { audit, handlers, Run } from "../src/flow.ts"
import { scenarios, thresholds } from "../src/protocol.ts"
import { runScenarios } from "../src/run.ts"
import { median, overhead, score } from "../src/score.ts"
import { write } from "../src/store.ts"

/** Runs the flow on a real durable engine; `work` runs between the read and the act. */
const drive = async (
  work: (directory: string) => void,
  body: (api: {
    readonly directory: string
    readonly artifacts: string
    readonly works: () => number
    readonly run: (id: string) => Effect.Effect<typeof Run.successSchema.Type, unknown, never>
  }) => Effect.Effect<void, unknown, never>
) => {
  const root = mkdtempSync(join(tmpdir(), "decision-flow-"))
  const directory = join(root, "decisions")
  const artifacts = join(root, "artifacts")
  let works = 0
  write(directory, { id: "0001", topic: "a", date: "2026-01-01", text: "SYNTHETIC old" })
  const stack = Layer.mergeAll(
    ...handlers({
      decisions: () => directory,
      artifacts,
      work: (_, text) =>
        Effect.sync(() => {
          works += 1
          work(directory)
          return text
        })
    }),
    Interpreter.layer(Run)
  ).pipe(Layer.provideMerge(Action.layerImplementations), Layer.provideMerge(engine(join(root, "engine.db"))))
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Layer.build(stack)
      yield* body({
        directory,
        artifacts,
        works: () => works,
        run: (id) =>
          Run.execute({ run: id, topic: "a", pinned: null }, { executionId: id }).pipe(Effect.provide(context))
      })
    })).pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
  )
}

const supersede = (directory: string) =>
  write(directory, { id: "0002", topic: "a", date: "2026-02-01", text: "SYNTHETIC new", supersedes: ["0001"] })

test("a decision superseded during the work withholds the write", () =>
  drive(supersede, ({ artifacts, run }) =>
    Effect.gen(function*() {
      const result = yield* run("one")
      assert.equal(result.acted, false)
      assert.equal(result.receipt?.decisionId, "0001")
      assert.deepEqual(result.standing, { status: "superseded", by: "0002" })
      assert.equal(existsSync(join(artifacts, "one.json")), false)
    })))

test("records that become unreadable during the work fail the run without a write", () =>
  drive((directory) => writeFileSync(join(directory, "0002.json"), "{"), ({ artifacts, run }) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(run("one"))
      assert.match(String((error as { message?: unknown }).message), /JSON/)
      assert.equal(existsSync(join(artifacts, "one.json")), false)
    })))

test("a replayed run keeps the receipt it recorded, and the audit judges it against today's records", () =>
  drive(() => {}, ({ artifacts, directory, run, works }) =>
    Effect.gen(function*() {
      const first = yield* run("one")
      assert.equal(first.acted, true)
      assert.deepEqual(audit({ artifacts, decisions: () => directory })[0]!.standing, { status: "current" })
      supersede(directory)
      assert.deepEqual(yield* run("one"), first)
      assert.equal(works(), 1)
      const [entry] = audit({ artifacts, decisions: () => directory })
      assert.deepEqual(entry!.receipt, first.receipt)
      assert.deepEqual(entry!.standing, { status: "superseded", by: "0002" })
      // A new run reads the new decision.
      assert.equal((yield* run("two")).receipt?.decisionId, "0002")
    })))

test("the twenty planned runs: receipts meet both rates and no cache read set does", { timeout: 120_000 }, async () => {
  const rows = await runScenarios(mkdtempSync(join(tmpdir(), "decision-pilot-")), scenarios)
  const { receipts, undeclared, record, directory } = score(rows)
  assert.equal(rows.length, 20)
  assert.deepEqual([receipts.affected, receipts.unaffected], [12, 8])
  assert.equal(receipts.affectedFlagged / receipts.affected, thresholds.affectedFlagged)
  assert.equal(receipts.unaffectedFlagged, 0)
  // Superseded before or during the run: caught before the write, not after it.
  for (const row of rows.filter((row) => row.affected)) assert.equal(row.acted, row.phase === "after", row.run)
  assert.equal(undeclared.affectedFlagged, 0)
  assert.deepEqual(record.missed, ["before-pinned-1", "before-pinned-2", "during-3", "during-4", "after-3", "after-4"])
  assert.deepEqual(directory.missed, ["before-pinned-1", "before-pinned-2"])
  assert.equal(directory.falselyFlagged.length, 4)
})

test("overhead is the median paired difference over the control median", () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 2, 3]), 2.5)
  const { extraMedianMs, fraction, extraMs95 } = overhead(
    Array.from({ length: 10 }, () => ({ withMs: 102, withoutMs: 100 }))
  )
  assert.deepEqual([extraMedianMs, fraction, ...extraMs95], [2, 0.02, 2, 2])
})
