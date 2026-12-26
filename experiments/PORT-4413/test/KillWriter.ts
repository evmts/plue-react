/** Records plans until killed. `Durability.test.ts` starts it and kills it. */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as Effect from "effect/Effect"
import { compile, recordingAt, shortRuns } from "./Harness.ts"

const [filename, prefix] = process.argv.slice(2) as [string, string]

await Effect.runPromise(
  Effect.gen(function*() {
    const store = yield* PlanStore.PlanStore
    const plans = yield* Effect.forEach(Array.from({ length: 80 }, (_, index) => index), (index) =>
      compile(`${prefix}-${index}`, [{ id: "a", body: index }, { id: "b", from: ["a"] }, { id: "c", body: { prefix } }]))
    console.log("ready")
    for (const plan of plans) yield* store.record(plan, 0)
    yield* Effect.never
  }).pipe(Effect.provide(recordingAt(filename)), shortRuns, Effect.scoped)
)
