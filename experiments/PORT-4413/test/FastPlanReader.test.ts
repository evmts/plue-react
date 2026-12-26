/** The fast reader against the shipped one: the same plan, or the same refusal. */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import { StepKey } from "@smthrs/plan"
import * as Plan from "@smthrs/plan/Plan"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import * as FastPlanReader from "../src/baseline/FastPlanReader.ts"
import * as Generators from "./Generators.ts"
import { compile, draft, tamper, withCrypto, withHistory } from "./Harness.ts"

const numRuns = Number(process.env.FUZZ_RUNS ?? 250)

/** The fast reader, with a count of the reads it handed to the shipped store. */
const counted = Effect.gen(function*() {
  const store = yield* PlanStore.PlanStore
  const counts = { shipped: 0 }
  const reader = yield* Effect.provideService(FastPlanReader.make, PlanStore.PlanStore, {
    ...store,
    get: (planId) => Effect.suspend(() => (counts.shipped++, store.get(planId)))
  })
  return { counts, reader, store }
})

describe("FastPlanReader", () => {
  it("reads every honest plan itself and returns the shipped store's value", async () => {
    await fc.assert(
      fc.asyncProperty(Generators.steps(1, 14), Generators.steps(1, 3), async (before, growth) => {
        const compiled = await withCrypto(Effect.option(Effect.gen(function*() {
          const base = yield* compile("a", before)
          const late = growth.map((step) => draft({ ...step, id: `late.${step.id}`, from: ["n0"], after: [] }))
          return [base, yield* Plan.append(base, late)] as const
        })))
        fc.pre(Option.isSome(compiled))
        const [base, grown] = compiled.value
        await withHistory(Effect.gen(function*() {
          const { counts, reader, store } = yield* counted
          yield* store.record(base, 0)
          expect(yield* reader.get("a")).toEqual(yield* store.get("a"))
          yield* store.append(grown)
          expect(yield* reader.get("a")).toEqual(yield* store.get("a"))
          expect(counts.shipped).toBe(0)
        }))
      }),
      { numRuns }
    )
  })

  it("gives the shipped verdict on every damaged row", async () => {
    const verdicts = { accepted: 0, refused: 0 }
    const edit = fc.record({
      node: fc.nat(20),
      field: fc.constantFrom(
        "id", "kind", "key", "generation", "priority", "strategy", "runtime", "dependsOn", "conflicts", "effects",
        "material.body", "material.inputs", "material.layers", "material.capabilities", "material.kind",
        "material.effects", "extra"
      ),
      value: fc.oneof(fc.jsonValue({ maxDepth: 1 }), fc.constantFrom("agent", "lane", "n0", "compensable", 0, 1)),
      // Recomputing the key makes the edit one a hash check alone cannot see.
      rekey: fc.boolean()
    })
    await fc.assert(
      fc.asyncProperty(Generators.steps(2, 10), edit, async (before, { field, node: choice, rekey, value }) => {
        const compiled = await withCrypto(Effect.option(compile("a", before)))
        fc.pre(Option.isSome(compiled))
        await withHistory(Effect.gen(function*() {
          const { reader, store } = yield* counted
          yield* store.record(compiled.value, 0)
          const sql = yield* SqlClient.SqlClient
          const rows = yield* sql<{ node_id: string; node_json: string }>`
            SELECT node_id, node_json FROM flows_plan_nodes ORDER BY ordinal
          `
          const row = rows[choice % rows.length]!
          const node = JSON.parse(row.node_json) as Record<string, unknown>
          const path = field.split(".")
          const owner = path.length === 2 ? node[path[0]!] as Record<string, unknown> : node
          owner[path.at(-1)!] = value
          if (rekey) {
            const digests = Object.fromEntries(compiled.value.nodes.map((each) => [each.id, each.key]))
            // A malformed material has no key to recompute, and keeps its old one.
            const key = yield* Effect.exit(StepKey.planIdentity(node.material as Plan.PlanNode["material"], digests))
            if (Exit.isSuccess(key)) node.key = key.value
          }
          yield* tamper("UPDATE flows_plan_nodes SET node_json = ? WHERE node_id = ?", [JSON.stringify(node), row.node_id])
          const shipped = yield* Effect.exit(store.get("a"))
          const fast = yield* Effect.exit(reader.get("a"))
          expect(fast._tag).toBe(shipped._tag)
          if (shipped._tag === "Success") expect(fast).toEqual(shipped)
          verdicts[shipped._tag === "Success" ? "accepted" : "refused"]++
        }))
      }),
      { numRuns: numRuns * 2 }
    )
    console.log("damaged rows", JSON.stringify(verdicts))
    expect(verdicts.refused).toBeGreaterThan(verdicts.accepted)
    expect(verdicts.accepted).toBeGreaterThan(0)
  })

  it("refuses a forged annotation whose approval digest was recomputed to match", async () => {
    await withHistory(Effect.gen(function*() {
      const { reader, store } = yield* counted
      const plan = yield* compile("a", [{ id: "x", writes: ["out"] }, { id: "y", writes: ["out"] }])
      yield* store.record(plan, 0)
      const nodes = plan.nodes.map((node) => ({ ...node, conflicts: [] }))
      expect(nodes).not.toEqual(plan.nodes)
      const digest = yield* StepKey.content({
        body: { kind: "plan", planId: plan.planId, flow: plan.flow },
        inputs: { nodes: nodes.map(({ generation: _generation, material: _material, ...approved }) => approved) },
        layers: [],
        capabilities: {}
      })
      for (const node of nodes) {
        yield* tamper("UPDATE flows_plan_nodes SET node_json = ? WHERE node_id = ?", [JSON.stringify(node), node.id])
      }
      yield* tamper("UPDATE flows_plans SET base_digest = ?, digest = ?", [digest, digest])
      expect([(yield* Effect.flip(store.get("a"))).code, (yield* Effect.flip(reader.get("a"))).code])
        .toEqual(["decode_failed", "decode_failed"])
    }))
  })

  it("answers for an absent plan and an empty one as the shipped store does", async () => {
    await withHistory(Effect.gen(function*() {
      const { reader, store } = yield* counted
      expect(yield* reader.get("absent")).toEqual(Option.none())
      yield* store.record(yield* compile("empty", []), 0)
      expect(yield* reader.get("empty")).toEqual(yield* store.get("empty"))
    }))
  })
})
