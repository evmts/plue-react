import { Action } from "@smthrs/flow"
import { Bounded, Kanban } from "@smthrs/patterns"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { type Arm, arms, measure, memory } from "../bench/harness.ts"
import type { Card, Input } from "../bench/inputs.ts"
import { board, finishFirst } from "../src/board.ts"
import * as Capacity from "../src/capacity.ts"
import { lanes, rolling } from "../src/topology.ts"
import { run, seeded, Step, value } from "./run.ts"

const candidates = arms.filter((arm) => arm !== "today")

describe("every board settles as Kanban.make does", () => {
  it("over random boards with rejections", async () => {
    let rejections = 0
    for (let seed = 1; seed <= 10; seed += 1) {
      const next = seeded(seed)
      const columns = ["a", "b", "c", "d"].slice(0, 2 + next(3))
      const cards = Array.from({ length: 1 + next(9) }, (_, index): Card => ({
        id: `c${index}`,
        ms: columns.map(() => next(6)),
        ...(next(3) === 0 ? { reject: columns[next(columns.length)]! } : {})
      }))
      const input: Input = { name: `seed ${seed}`, columns, cards, width: 1 + next(4) }
      const today = await measure("today", input, memory)
      rejections += (today.value as Kanban.Board<unknown, unknown>).failed.length
      for (const arm of candidates) {
        const seen = await measure(arm, input, memory)
        assert.deepEqual(seen.value, today.value, `${arm}, seed ${seed}`)
        assert.equal(seen.calls, today.calls, `${arm}, seed ${seed}`)
        assert.ok(seen.peak <= input.width, `${arm}, seed ${seed} ran ${seen.peak} over ${input.width}`)
      }
    }
    assert.ok(rejections > 5)
  })

  it("with card ids that read as object members, and a tagged error", async () => {
    class Refused extends Schema.TaggedError<Refused>("test/Refused")("Refused", { why: Schema.String }) {}
    const Check = Action.make("test/check", {
      payload: { column: Schema.String, item: Schema.Unknown, previous: Schema.optional(Schema.Unknown) },
      success: Schema.Unknown,
      error: Refused
    })
    const options = {
      name: "test/board",
      columns: [{ name: "one", flow: Check as any }, { name: "two", flow: Check as any }],
      items: ["then", "toString", "constructor", "1", "a.b", "ok"].map((id) => ({ id }))
    }
    const settle = async (flow: any) =>
      JSON.parse(JSON.stringify(
        await Effect.runPromise(
          flow.execute({ input: null }, { executionId: "t" }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Capacity.layer(flow),
                Check.toLayer(({ column, item }: any) =>
                  item.id === "toString" && column === "two" ? Effect.fail(new Refused({ why: "no" })) : Effect.succeed(`${item.id}:${column}`)
                )
              ).pipe(Layer.provideMerge(Action.layerImplementations), Layer.provideMerge(memory)) as any
            ),
            Effect.scoped,
            Effect.provide(Logger.layer([]))
          ) as Effect.Effect<unknown>
        )
      ))
    const today = await settle(Kanban.make({ ...options, concurrency: 2 }))
    assert.deepEqual(today.failed, [{ id: "toString", column: "two", error: { _tag: "Refused", why: "no" } }])
    for (const bounded of [finishFirst({ calls: 2 }), (members: any) => lanes(members, 2), (members: any) => rolling(members, 2)]) {
      assert.deepEqual(await settle(board(options, bounded)), today)
    }
  })
})

describe("a board bounded by capacity", () => {
  const input: Input = {
    name: "one slow card",
    columns: ["a", "b"],
    cards: Array.from({ length: 8 }, (_, index) => ({ id: `c${index}`, ms: index === 0 ? [1000, 5] : [5, 5] })),
    width: 2
  }
  it("finishes cards while a slow one is still in its first column", async () => {
    // Read off the order of events, so a slow machine cannot change the answer.
    const finishedBeforeSlow = async (arm: Arm) => {
      const { ended } = await measure(arm, input, memory)
      return ended.slice(0, ended.indexOf("c0/a")).filter((key) => key.endsWith("/b")).length
    }
    assert.equal(await finishedBeforeSlow("today"), 0)
    assert.equal(await finishedBeforeSlow("capacity"), 7)
  })
  it("does not open a card while an open one could move", async () => {
    for (const width of [1, 2, 3, 4]) {
      const cards = Array.from({ length: 12 }, (_, index) => ({ id: `c${index}`, ms: [5 + (index * 7) % 11, 5, 5 + (index * 3) % 7] }))
      const seen = await measure("capacity", { name: "open cards", columns: ["a", "b", "c"], cards, width }, memory)
      assert.ok(seen.openPeak <= width, `${seen.openPeak} cards were open at width ${width}`)
    }
  })
})

describe("width drawn as edges", () => {
  it("settles as Bounded.all does and holds the bound", async () => {
    for (let seed = 1; seed <= 8; seed += 1) {
      const next = seeded(seed)
      const count = 1 + next(12), width = 1 + next(5)
      const members = () => Object.fromEntries(Array.from({ length: count }, (_, index) => [`m${index}`, Step.call({ id: `m${index}`, ms: (index * 5) % 9 })]))
      const today = value(await run(() => Bounded.all(members(), { concurrency: width }), { wired: "plain" }))
      for (const draw of [lanes, rolling]) {
        const seen = await run(() => draw(members(), width), { wired: "plain" })
        assert.deepEqual(value(seen), today, `${draw.name}, seed ${seed}`)
        assert.ok(seen.peak <= width, `${draw.name}, seed ${seed}`)
      }
    }
  })
})
