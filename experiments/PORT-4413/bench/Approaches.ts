/**
 * One reviewer's question, asked of each approach over the same file.
 *
 * - **shipped**: `PlanStore.get` twice and `PlanDiff.diff`, exactly as published.
 * - **faster**: the same tables and diff behind `FastPlanReader`.
 * - **history**: `PlanHistory`, with every cascaded step attributed so that it
 *   returns no less than `PlanDiff` does.
 */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import type * as Plan from "@smthrs/plan/Plan"
import * as PlanDiff from "@smthrs/plan/PlanDiff"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as FastPlanReader from "../src/baseline/FastPlanReader.ts"
import * as PlanHistory from "../src/PlanHistory.ts"

export type Get = PlanStore.Service["get"]

export const reader = (approach: "shipped" | "faster") =>
  approach === "shipped"
    ? Effect.map(PlanStore.PlanStore, (store): Get => store.get)
    : Effect.map(FastPlanReader.make, ({ get }): Get => get)

const read = (get: Get, planId: string) => Effect.map(get(planId), Option.getOrThrow)

export const diffStored = (get: Get, from: string, to: string) =>
  Effect.gen(function*() {
    const [before, after] = [yield* read(get, from), yield* read(get, to)]
    return { after, diff: PlanDiff.diff(before, after) }
  })

export const compareHistory = (from: string, to: string, explain: "edited" | "all" = "all") =>
  Effect.gen(function*() {
    const history = yield* PlanHistory.PlanHistory
    const receipt = (planId: string) =>
      Effect.map(history.find({ planId }), (found) => Option.getOrThrow(found).receipt)
    return yield* history.compare(yield* receipt(from), yield* receipt(to), { explain })
  })

/** The versions at which one step's key moved, newest first, by reading every plan of a known list. */
export const traceStored = (get: Get, planIds: ReadonlyArray<string>, nodeId: string) =>
  Effect.gen(function*() {
    const moved: Array<string> = []
    let after: Plan.Plan | undefined
    for (const planId of planIds) {
      const before = yield* read(get, planId)
      if (after !== undefined && PlanDiff.diff(before, after).rekeyed.some((step) => step.id === nodeId)) {
        moved.push(after.planId)
      }
      after = before
    }
    return moved
  })

export const traceHistory = (flow: string, nodeId: string, limit: number) =>
  Effect.gen(function*() {
    const history = yield* PlanHistory.PlanHistory
    const { changes, read } = yield* history.trace(flow, nodeId, { limit })
    return {
      moved: changes.filter((change) => change.kind !== "introduced").map((change) => change.version.planId),
      read
    }
  })
