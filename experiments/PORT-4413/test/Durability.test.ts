/** Two connections on one file, and a process killed in the middle of its writes. */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as PlanHistory from "../src/PlanHistory.ts"
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import { compile, recordingAt, shortRuns, type Step } from "./Harness.ts"

const databaseIn = (name: string) => join(mkdtempSync(join(tmpdir(), "plan-history-")), `${name}.db`)

const steps = (edit: number): ReadonlyArray<Step> =>
  Array.from({ length: 20 }, (_, index) => ({ id: `s${index}`, body: index === edit ? "edited" : { action: index } }))

const over = <A, E>(
  filename: string,
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof recordingAt>>>
) => Effect.runPromise(effect.pipe(Effect.provide(recordingAt(filename)), shortRuns, Effect.scoped))

describe("one file", () => {
  it("gives two connections racing on one flow a history with no gap and no loss", async () => {
    const filename = databaseIn("race")
    await over(filename, Effect.void)
    const racer = (name: string) =>
      over(filename, Effect.gen(function*() {
        const store = yield* PlanStore.PlanStore
        for (let index = 0; index < 12; index++) {
          yield* store.record(yield* compile(`${name}-${index}`, steps(index)), index)
        }
      }))
    await Promise.all([racer("left"), racer("right")])
    const { restored, versions } = await over(filename, Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const all = yield* history.versions("example/Build")
      return { versions: all, restored: yield* Effect.forEach(all, ({ receipt }) => history.restore(receipt)) }
    }))
    expect(versions.map((version) => version.seq)).toEqual(Array.from({ length: 24 }, (_, index) => 23 - index))
    expect(new Set(versions.map((version) => version.planId)).size).toBe(24)
    expect(restored.map((plan) => plan.digest)).toEqual(versions.map((version) => version.digest))
  })

  it("keeps the plan table and the history in step through repeated kills", async () => {
    const filename = databaseIn("kill")
    let killed = 0
    for (let round = 0; round < 5; round++) {
      const child = spawn(process.execPath, [new URL("./KillWriter.ts", import.meta.url).pathname, filename, `r${round}`], {
        stdio: ["ignore", "pipe", "inherit"]
      })
      await once(child.stdout, "data")
      await new Promise((resolve) => setTimeout(resolve, 40 + round * 37))
      child.kill("SIGKILL")
      const [, signal] = await once(child, "exit")
      if (signal === "SIGKILL") killed++
    }
    const outcome = await over(filename, Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const store = yield* PlanStore.PlanStore
      const sql = yield* SqlClient.SqlClient
      const plans = yield* sql<{ plan_id: string }>`SELECT plan_id FROM flows_plans ORDER BY plan_id`
      const versions = yield* history.versions("example/Build", { limit: 10_000 })
      const recent = versions.slice(0, 5)
      return {
        plans: plans.map((plan) => plan.plan_id),
        recorded: versions.map((version) => version.planId).sort(),
        verified: yield* Effect.forEach(recent, (version) => Effect.andThen(store.get(version.planId), history.restore(version.receipt))),
        recent
      }
    }))
    console.log("killed", killed, "writers;", outcome.plans.length, "plans survived, each with its history")
    expect(killed).toBe(5)
    expect(outcome.plans.length).toBeGreaterThan(5)
    expect(outcome.recorded).toEqual(outcome.plans)
    expect(outcome.verified.map((plan) => plan.digest)).toEqual(outcome.recent.map((version) => version.digest))
  })
})
