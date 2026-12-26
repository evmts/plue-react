import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as Plan from "@smthrs/plan/Plan"
import * as PlanDiff from "@smthrs/plan/PlanDiff"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import * as PlanHistory from "../src/PlanHistory.ts"
import {
  compile,
  draft,
  isQuiet,
  recordAll,
  type Services,
  type Step,
  uncaptured,
  versionOf,
  withHistory,
  withRecording
} from "./Harness.ts"

interface Tools {
  readonly history: PlanHistory.Service
  readonly sql: SqlClient.SqlClient
  readonly store: PlanStore.Service
}

const tools = Effect.all({ history: PlanHistory.PlanHistory, sql: SqlClient.SqlClient, store: PlanStore.PlanStore })
const using = <A, E>(scenario: (tools: Tools) => Effect.Effect<A, E, Services>) =>
  withHistory(Effect.flatMap(tools, scenario))
const recording = <A, E>(scenario: (tools: Tools) => Effect.Effect<A, E, Services>) =>
  withRecording(Effect.flatMap(tools, scenario))

/** Thirty steps in five chains, joined at the end. */
const chains = (edit: (step: Step) => Step = (step) => step): ReadonlyArray<Step> =>
  [
    ...Array.from({ length: 30 }, (_, index): Step => ({ id: `s${index}`, from: index < 5 ? [] : [`s${index - 5}`] })),
    { id: "join", from: ["s25", "s26", "s27", "s28", "s29"] }
  ].map(edit)

const changing = (id: string, change: Partial<Step>) =>
  chains((step) => step.id === id ? { ...step, ...change } : step)

/** The same work one level deeper: every id changes and every reference with it. */
const nested = chains((step) => ({
  id: `x.${step.id}`,
  body: { action: step.id },
  from: step.from!.map((id) => `x.${id}`)
}))

const compared = (before: ReadonlyArray<Step>, after: ReadonlyArray<Step>, explain: "edited" | "all" = "edited") =>
  using(({ history }) =>
    Effect.gen(function*() {
      const [from, to] = yield* recordAll([yield* compile("a", before), yield* compile("b", after)])
      return yield* history.compare(from!, to!, { explain })
    })
  )

const ids = (steps: ReadonlyArray<{ readonly id: string }>) => steps.map((step) => step.id)

describe("compare", () => {
  it("says a re-plan of the same work is identical without reading a node", async () => {
    const result = await compared(chains(), chains())
    expect(result).toMatchObject({ identical: true, unchanged: 31, read: { objects: 0, bytes: 0 } })
    expect(isQuiet(result)).toBe(true)
    expect(result.from.digest).not.toBe(result.to.digest)
  })

  it("separates the step somebody edited from the steps it re-keyed", async () => {
    const result = await compared(chains(), changing("s7", { body: "new" }))
    expect(result.edited).toMatchObject([{ id: "s7", changed: ["body"] }])
    expect(ids(result.cascaded)).toEqual(["s12", "s17", "s22", "s27", "join"])
    expect(result.cascaded.every((step) => step.changed === undefined)).toBe(true)
    expect(result).toMatchObject({ unchanged: 25, adjusted: [], reissued: [] })
  })

  it("attributes the cascade when asked", async () => {
    const result = await compared(chains(), changing("s7", { body: "new" }), "all")
    expect(result.cascaded.at(-1)).toMatchObject({ id: "join", changed: ["input[2]"] })
  })

  it("tells a function planned again from one that was rewritten", async () => {
    const plan = (source: string, planned: string) =>
      chains((step) => step.id === "s7" || step.id === "s12" ? { ...step, body: uncaptured(source, planned) } : step)
    const again = await compared(plan("a", "first"), plan("a", "second"))
    const rewritten = await compared(plan("a", "first"), plan("b", "second"))
    expect(again.reissued).toMatchObject([{ id: "s7", changed: ["body"] }, { id: "s12", changed: ["body", "input[0]"] }])
    expect(again.edited).toEqual([])
    expect(ids(again.cascaded)).toEqual(["s17", "s22", "s27", "join"])
    expect(ids(rewritten.edited)).toEqual(["s7", "s12"])
  })

  it("does not call a renamed input an edit", async () => {
    const result = await compared(chains(), [{ id: "first" }, ...nested])
    expect(result).toMatchObject({ added: ["first"], removed: [], edited: [], cascaded: [], adjusted: [], unchanged: 31 })
    expect(result.moved).toHaveLength(31)
    expect(result.moved[0]).toEqual({ id: "x.s0", from: "s0" })
    expect(result.reordered).toBe(false)
  })

  it("reports a removed step and its readers", async () => {
    const without = changing("join", { from: ["s26", "s27", "s28", "s29"] }).filter((step) => step.id !== "s25")
    const result = await compared(chains(), without)
    expect(result.removed).toEqual(["s25"])
    expect(result.edited).toMatchObject([{ id: "join" }])
  })

  it.each<[string, Partial<Step>, string]>([
    ["priority", { priority: 9 }, "priority"],
    ["conflict strategy", { conflict: "lane" }, "strategy"],
    ["layer order", { layers: ["b", "a"] }, "layers"]
  ])("names a changed %s, which no step key folds", async (_, change, field) => {
    const result = await compared(changing("s7", { layers: ["a", "b"] }), changing("s7", { layers: ["a", "b"], ...change }))
    expect(result.adjusted).toEqual([{ id: "s7", changed: [field] }])
    expect(result.unchanged).toBe(31)
  })

  it("names an ordering edge a new writer adds to an untouched step", async () => {
    const base = changing("s9", { reads: ["out/report"] })
    const result = await compared(base, [{ id: "writer", writes: ["out/report"] }, ...base])
    expect(result.added).toEqual(["writer"])
    expect(result.adjusted).toEqual([{ id: "s9", changed: ["dependsOn"] }])
  })

  it("reports a pure reorder", async () => {
    const independent = Array.from({ length: 12 }, (_, index): Step => ({ id: `n${index}` }))
    const result = await compared(independent, [...independent.slice(6), ...independent.slice(0, 6)])
    expect(result).toMatchObject({ reordered: true, unchanged: 12, added: [], removed: [], moved: [] })
  })

  it("refuses a receipt that names nothing", async () => {
    const absent = `receipt1_${"0".repeat(64)}`
    const errors = await using(({ history }) =>
      Effect.all([Effect.flip(history.compare(absent, absent)), Effect.flip(history.restore("receipt"))])
    )
    expect(errors.map((error) => error.code)).toEqual(["not_found", "not_found"])
  })
})

it("control: the shipped PlanDiff calls every node unchanged when the approval digest moved", async () => {
  const [before, after] = await using(() =>
    Effect.all([compile("same", chains()), compile("same", changing("s7", { priority: 9 }))])
  )
  expect(before.digest).not.toBe(after.digest)
  expect(PlanDiff.diff(before, after)).toMatchObject({ added: [], removed: [], rekeyed: [] })
})

describe("record", () => {
  it("writes only what no earlier plan holds", async () => {
    const written = await using(({ history }) =>
      Effect.forEach([chains(), chains(), changing("s29", { body: "new" })], (steps, index) =>
        Effect.flatMap(compile(`p${index}`, steps), (plan) =>
          history.record(plan, index)))
    )
    expect(written[1]).toMatchObject({ objects: 0, bytes: 0, version: { seq: 1, planId: "p1" } })
    expect(written[2]!.objects).toBeLessThan(written[0]!.objects / 2)
  })

  it("answers a repeat with the version it has, and refuses another plan in its place", async () => {
    const [first, again, conflict] = await using(({ history }) =>
      Effect.gen(function*() {
        const plan = yield* compile("a", chains())
        return [
          yield* history.record(plan, 1),
          yield* history.record(plan, 2),
          yield* Effect.flip(history.record(yield* compile("a", chains().slice(0, 9)), 3))
        ] as const
      })
    )
    expect(again).toEqual({ version: first.version, objects: 0, bytes: 0 })
    expect(conflict.code).toBe("conflict")
  })

  it("refuses an edited plan", async () => {
    const error = await using(({ history }) =>
      Effect.flatMap(compile("a", chains()), (plan) =>
        Effect.flip(history.record({ ...plan, nodes: plan.nodes.slice(1) }, 0)))
    )
    expect(error.code).toBe("invalid_plan")
  })

  it("restores the plan the shipped store returns", async () => {
    const { grown, restored, stored } = await recording(({ history, store }) =>
      Effect.gen(function*() {
        const base = yield* compile("a", [
          ...chains(),
          { id: "w1", writes: ["out/x"], inputs: [{ _tag: "Literal", value: undefined }] },
          { id: "w2", writes: ["out/x"], tier: "compensable" }
        ])
        yield* store.record(base, 0)
        const grown = yield* Plan.append(base, [draft({ id: "late", from: ["join"], writes: ["out/x"], reads: ["src"] })])
        yield* store.append(grown)
        return {
          grown,
          restored: yield* history.restore((yield* versionOf("a")).receipt),
          stored: Option.getOrThrow(yield* store.get("a"))
        }
      })
    )
    expect(restored).toEqual(stored)
    expect(restored.digest).toBe(grown.digest)
    expect(restored.nodes.at(-1)!.conflicts).toHaveLength(2)
  })

  it.each([
    "UPDATE flows_plan_history_objects SET bytes = x'00'",
    "DELETE FROM flows_plan_history_objects",
    "UPDATE flows_plan_history_versions SET seq = 9",
    "DELETE FROM flows_plan_history_versions"
  ])("keeps rows append-only: %s", async (statement) => {
    const exit = await using(({ sql }) =>
      Effect.gen(function*() {
        yield* recordAll([yield* compile("a", chains())])
        return yield* Effect.exit(sql.unsafe(statement))
      })
    )
    expect(exit._tag).toBe("Failure")
  })
})

describe("a flow's history", () => {
  const grow = ({ store }: Tools) =>
    Effect.gen(function*() {
      const base = yield* compile("a", chains())
      yield* store.record(base, 1)
      yield* store.append(yield* Plan.append(base, [draft({ id: "late", from: ["join"] })]))
      yield* store.record(yield* compile("b", changing("s2", { body: "v2" })), 2)
      yield* store.record(yield* compile("other", chains(), "example/Other"), 3)
      return base
    })

  it("lists generations newest first, by page", async () => {
    const { all, newer, older } = await recording((tools) =>
      Effect.gen(function*() {
        yield* grow(tools)
        const newer = yield* tools.history.versions("example/Build", { limit: 2 })
        return {
          all: yield* tools.history.versions("example/Build"),
          newer,
          older: yield* tools.history.versions("example/Build", { before: newer.at(-1)!.seq })
        }
      })
    )
    expect(all.map(({ generation, planId, seq }) => [seq, planId, generation])).toEqual([
      [2, "b", 0],
      [1, "a", 1],
      [0, "a", 0]
    ])
    expect([...newer, ...older]).toEqual(all)
  })

  it("finds what an approval pinned", async () => {
    const { absent, base, newest, pinned } = await recording((tools) =>
      Effect.gen(function*() {
        const base = yield* grow(tools)
        return {
          base,
          pinned: yield* tools.history.find({ digest: base.digest }),
          newest: yield* tools.history.find({ planId: "a" }),
          absent: yield* tools.history.find({ digest: "key1_absent" })
        }
      })
    )
    expect(Option.getOrThrow(pinned)).toMatchObject({ planId: "a", generation: 0, digest: base.digest })
    expect(Option.getOrThrow(newest)).toMatchObject({ generation: 1, baseDigest: base.digest })
    expect(Option.isNone(absent)).toBe(true)
  })

  const traced = (plans: ReadonlyArray<ReadonlyArray<Step>>, id: string) =>
    using(({ history }) =>
      Effect.gen(function*() {
        yield* recordAll(yield* Effect.forEach(plans, (steps, index) => compile(`p${index}`, steps)))
        return (yield* history.trace("example/Build", id)).changes
      })
    )

  it("tells the life of one step", async () => {
    const only = chains().filter((step) => step.id === "s0")
    const v2 = changing("s2", { body: "v2" })
    const plans = [
      only,
      chains(),
      chains(),
      v2,
      [...v2, { id: "extra" }],
      v2.map((step) => step.id === "s7" ? { ...step, priority: 3 } : step),
      only
    ]
    expect((await traced(plans, "s7")).map(({ changed, kind, version }) => [version.planId, kind, changed])).toEqual([
      ["p6", "removed", []],
      ["p5", "adjusted", ["priority"]],
      ["p3", "cascaded", ["input[0]"]],
      ["p1", "introduced", []]
    ])
    expect(await traced(plans, "never")).toEqual([])
  })

  it("follows a step through a rename", async () => {
    const changes = await traced([chains(), [{ id: "zero" }, ...nested]], "x.s7")
    expect(changes.map(({ id, kind }) => [kind, id])).toEqual([["moved", "x.s7"], ["introduced", "s7"]])
  })
})

describe("the recording store", () => {
  it("commits a plan and its history together or not at all", async () => {
    const outcome = await recording(({ sql, store }) =>
      Effect.gen(function*() {
        const writer = yield* DurableWriter.DurableWriter
        const plan = yield* compile("a", chains())
        yield* Effect.exit(writer.write(Effect.andThen(store.record(plan, 0), Effect.fail("host failure"))))
        const [rows] = yield* sql<{ left: number }>`
          SELECT (SELECT COUNT(*) FROM flows_plans) + (SELECT COUNT(*) FROM flows_plan_nodes)
            + (SELECT COUNT(*) FROM flows_plan_history_versions) + (SELECT COUNT(*) FROM flows_plan_history_objects) AS left
        `
        return { ...rows, retried: yield* store.record(plan, 0), version: yield* versionOf("a") }
      })
    )
    expect(outcome).toMatchObject({ left: 0, retried: { _tag: "Recorded" }, version: { seq: 0 } })
  })

  it("rolls the plan back when its history cannot be written", async () => {
    const outcome = await recording(({ sql, store }) =>
      Effect.gen(function*() {
        yield* sql`CREATE TRIGGER full BEFORE INSERT ON flows_plan_history_versions BEGIN SELECT RAISE(ABORT, 'disk'); END`
        const error = yield* Effect.flip(store.record(yield* compile("a", chains()), 0))
        return { code: error.code, stored: yield* store.get("a") }
      })
    )
    expect(outcome).toEqual({ code: "persistence_failed", stored: Option.none() })
  })

  it("keeps the store's own answers and adds no history for a refusal", async () => {
    const outcome = await recording(({ history, store }) =>
      Effect.gen(function*() {
        const plan = yield* compile("a", chains())
        const other = yield* compile("a", chains().slice(0, 4))
        return {
          first: yield* store.record(plan, 0),
          again: yield* store.record(plan, 0),
          conflict: yield* store.record(other, 0),
          invalid: (yield* Effect.flip(store.record({ ...plan, digest: other.digest }, 0))).message,
          versions: (yield* history.versions("example/Build")).length
        }
      })
    )
    expect(outcome).toMatchObject({
      first: { _tag: "Recorded" },
      again: { _tag: "ExistingSame" },
      conflict: { _tag: "Conflict" },
      invalid: expect.stringContaining("has base digest"),
      versions: 1
    })
  })
})
