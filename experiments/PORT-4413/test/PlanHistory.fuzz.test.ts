import { canonicalize } from "@smthrs/canonical"
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as Plan from "@smthrs/plan/Plan"
import * as PlanDiff from "@smthrs/plan/PlanDiff"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import * as PlanHistory from "../src/PlanHistory.ts"
import * as Generators from "./Generators.ts"
import { asPlanDiff, compile, draft, isQuiet, recordAll, withCrypto, withHistory, withRecording } from "./Harness.ts"

const numRuns = Number(process.env.FUZZ_RUNS ?? 250)

/** What the generated cases covered, so an empty pass cannot look like a pass. */
const seen = { compared: 0, edited: 0, cascaded: 0, reissued: 0, added: 0, removed: 0, adjusted: 0, moved: 0, reordered: 0, quiet: 0 }

describe("compare against the shipped PlanDiff", () => {
  it("agrees on every generated pair, and never stays quiet about a moved digest", async () => {
    await fc.assert(
      fc.asyncProperty(Generators.steps(1, 16), Generators.edits, async (before, changes) => {
        const after = Generators.apply(before, changes)
        const compiled = await withCrypto(Effect.option(Effect.all([
          compile("a", before),
          compile("b", after),
          compile("a", after)
        ])))
        // The generator can ask for a cycle or an empty plan; the compiler refuses those.
        fc.pre(Option.isSome(compiled))
        const [older, newer, renamed] = compiled.value
        const result = await withHistory(Effect.gen(function*() {
          const history = yield* PlanHistory.PlanHistory
          const [from, to] = yield* recordAll([older, newer])
          return yield* history.compare(from!, to!, { explain: "all" })
        }))
        expect(asPlanDiff(result, newer)).toEqual(PlanDiff.diff(older, newer))
        if (older.digest !== renamed.digest) expect(isQuiet(result)).toBe(false)
        else expect(result.adjusted.flatMap((step) => step.changed)).toEqual([])
        seen.compared++
        for (const field of ["edited", "cascaded", "reissued", "added", "removed", "adjusted", "moved"] as const) {
          if (result[field].length > 0) seen[field]++
        }
        if (result.reordered) seen.reordered++
        if (isQuiet(result)) seen.quiet++
      }),
      { numRuns }
    )
    console.log("fuzz coverage", JSON.stringify(seen))
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0)
  })
})

describe("restore against the shipped store", () => {
  it("returns every generation byte for byte", async () => {
    await fc.assert(
      fc.asyncProperty(Generators.steps(1, 12), Generators.steps(1, 4), async (before, growth) => {
        const compiled = await withCrypto(Effect.option(Effect.gen(function*() {
          const base = yield* compile("a", before)
          const late = growth.map((step) => draft({ ...step, id: `late.${step.id}`, from: ["n0"], after: [] }))
          return [base, yield* Plan.append(base, late)] as const
        })))
        fc.pre(Option.isSome(compiled))
        const [base, grown] = compiled.value
        const { restored, stored } = await withRecording(Effect.gen(function*() {
          const store = yield* PlanStore.PlanStore
          const history = yield* PlanHistory.PlanHistory
          yield* store.record(base, 0)
          const first = Option.getOrThrow(yield* store.get("a"))
          yield* store.append(grown)
          const versions = yield* history.versions("example/Build")
          return {
            stored: [Option.getOrThrow(yield* store.get("a")), first],
            restored: yield* Effect.forEach(versions, ({ receipt }) => history.restore(receipt))
          }
        }))
        expect(restored.map((plan) => canonicalize(plan))).toEqual(stored.map((plan) => canonicalize(plan)))
      }),
      { numRuns: Math.ceil(numRuns / 3) }
    )
  })
})

describe("trace against comparing every neighbouring pair", () => {
  it("reports the same changes in the same order", async () => {
    let changes = 0
    await fc.assert(
      fc.asyncProperty(
        Generators.steps(3, 12),
        fc.array(Generators.edits, { minLength: 1, maxLength: 5 }),
        fc.nat(20),
        async (first, revisions, choice) => {
          const lists = revisions.reduce<ReadonlyArray<ReturnType<typeof Generators.apply>>>(
            (all, change) => [...all, Generators.apply(all.at(-1)!, change)],
            [first]
          )
          const compiled = await withCrypto(
            Effect.option(Effect.forEach(lists, (list, index) => compile(`p${index}`, list)))
          )
          fc.pre(Option.isSome(compiled))
          const plans = compiled.value
          // Edits can remove every step, which leaves nothing to trace.
          fc.pre(plans.at(-1)!.nodes.length > 0)
          const target = plans.at(-1)!.nodes[choice % plans.at(-1)!.nodes.length]!.id
          const { pairs, traced } = await withHistory(Effect.gen(function*() {
            const history = yield* PlanHistory.PlanHistory
            const receipts = yield* recordAll(plans)
            return {
              traced: yield* history.trace("example/Build", target),
              pairs: yield* Effect.forEach(
                receipts.slice(1),
                (receipt, index) => history.compare(receipts[index]!, receipt, { explain: "all" })
              )
            }
          }))
          const expected: Array<readonly [string, string, string, ReadonlyArray<string>]> = []
          let id: string | undefined = target
          for (let index = pairs.length - 1; index >= 0 && id !== undefined; index--) {
            const pair = pairs[index]!
            const planId = pair.to.planId
            const at = (list: ReadonlyArray<{ readonly id: string; readonly changed?: ReadonlyArray<string> }>) =>
              list.find((step) => step.id === id)
            const kind = (["edited", "cascaded", "reissued", "adjusted", "moved"] as const).find((name) => at(pair[name]))
            if (pair.added.includes(id)) expected.push([planId, "introduced", id, []])
            else if (kind !== undefined) expected.push([planId, kind, id, at(pair[kind])!.changed ?? []])
            if (pair.added.includes(id)) id = undefined
            else id = pair.moved.find((step) => step.id === id)?.from ?? id
          }
          if (id !== undefined) expected.push(["p0", "introduced", id, []])
          expect(traced.changes.map((change) => [change.version.planId, change.kind, change.id, change.changed]))
            .toEqual(expected)
          changes += expected.length
        }
      ),
      { numRuns: Math.ceil(numRuns / 2) }
    )
    console.log("trace changes checked", changes)
  })
})
