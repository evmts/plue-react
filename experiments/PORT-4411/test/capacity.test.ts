import { WaitFor } from "@smthrs/flow"
import { Bounded } from "@smthrs/patterns"
import { Node } from "@smthrs/plan"
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { finishFirst } from "../src/board.ts"
import { within } from "../src/capacity.ts"
import { Child, Review, run, seeded, Step, value } from "./run.ts"

const step = (id: string, ms = 5, fail = false) => Step.call({ id, ms, fail })
const flat = (count: number, ms: (index: number) => number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`m${index}`, step(`m${index}`, ms(index))]))

describe("within", () => {
  it("settles with the record Bounded.all settles with, and never exceeds the bound", async () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const next = seeded(seed)
      const count = 1 + next(14), width = 1 + next(5)
      const lengths = Array.from({ length: count }, () => next(12))
      const today = await run(() => Bounded.all(flat(count, (index) => lengths[index]!), { concurrency: width }), { wired: "plain" })
      const open = await run(() => within({ calls: width }, Node.all(flat(count, (index) => lengths[index]!))))
      assert.deepEqual(value(open), value(today), `seed ${seed}`)
      assert.deepEqual([...open.started].sort(), [...today.started].sort(), `seed ${seed}`)
      assert.ok(open.peak <= width, `seed ${seed} ran ${open.peak} over ${width}`)
    }
  })

  it("fills every seat while work is waiting", async () => {
    const seen = await run(() => within({ calls: 3 }, Node.all(flat(12, () => 8))))
    assert.equal(seen.peak, 3)
  })

  it("lets work start behind a slow call that a batch would wait for", async () => {
    const lengths = (index: number) => index === 0 ? 1500 : 5
    const before = (log: ReadonlyArray<readonly [string, string]>) =>
      log.slice(0, log.findIndex(([edge, id]) => edge === "end" && id === "m0")).filter(([edge]) => edge === "start").length
    const today = await run(() => Bounded.all(flat(8, lengths), { concurrency: 2 }), { wired: "plain" })
    const open = await run(() => within({ calls: 2 }, Node.all(flat(8, lengths))))
    assert.equal(before(today.log), 2)
    assert.equal(before(open.log), 8)
  })

  it("bounds the calls inside composite members", async () => {
    const seen = await run(() =>
      within({ calls: 2 }, Node.all(Object.fromEntries(
        Array.from({ length: 6 }, (_, index) => [
          `m${index}`,
          Node.catch(
            Node.bindPlanned(step(`a${index}`, 6, index === 4), (after) => Step.call({ id: `b${index}`, ms: 6, after })),
            { onFailure: (error) => Node.succeed({ gaveUp: error }) as Node.Any }
          )
        ])
      ) as any))
    )
    assert.equal(seen.peak, 2)
    assert.deepEqual(value(seen).m4, { gaveUp: "a4" })
    assert.equal(seen.started.length, 11)
  })

  it("bounds every call of a randomly nested plan, and settles as the open plan does", async () => {
    let composites = 0
    for (let seed = 100; seed < 130; seed += 1) {
      const build = () => {
        const next = seeded(seed)
        let made = 0
        const leaf = (fail = false) => step(`n${made++}`, next(6), fail)
        const grow = (depth: number): Node.Any => {
          const pick = depth === 0 ? 0 : next(7)
          if (pick > 0) composites += 1
          switch (pick) {
            case 1:
              return Node.andThen(grow(depth - 1), grow(depth - 1))
            case 2:
              return Node.bindPlanned(leaf(), (after) => Step.call({ id: `n${made++}`, ms: next(6), after }))
            case 3:
              return Node.all(Object.fromEntries(Array.from({ length: 1 + next(4) }, (_, index) => [`k${index}`, grow(depth - 1)])))
            case 4: // The recovery arm runs, and makes calls of its own.
              return Node.catch(leaf(true), { onFailure: () => grow(depth - 1) })
            case 5:
              return Node.branch(leaf(), { if: (id: string) => id.length > 2, then: () => grow(depth - 1), else: () => grow(depth - 1) })
            case 6:
              return Node.map(grow(depth - 1), (settled: unknown) => ({ settled }))
            default:
              return leaf()
          }
        }
        return Node.all(Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`top${index}`, grow(3)])))
      }
      const width = 1 + seed % 3
      const free = await run(build, { wired: "plain" })
      const seen = await run(() => within({ calls: width }, build()))
      assert.deepEqual(value(seen), value(free), `seed ${seed}`)
      assert.deepEqual([...seen.started].sort(), [...free.started].sort(), `seed ${seed}`)
      assert.ok(seen.peak <= width, `seed ${seed} ran ${seen.peak} over ${width}`)
    }
    assert.ok(composites > 200)
  })

  it("bounds the calls a recovery makes", async () => {
    const seen = await run(() =>
      within({ calls: 1 }, Node.all(Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [`m${index}`, Node.catch(step(`try${index}`, 1, true), { onFailure: () => step(`again${index}`, 10) })])
      )))
    )
    assert.equal(seen.started.length, 8)
    assert.equal(seen.peak, 1)
  })

  it("keeps a narrower bound for some actions inside the wider one", async () => {
    let live = 0, peak = 0
    const seen = await run(() =>
      within({ calls: 4, agents: 1, agentActions: [Review.name] }, Node.all(Object.fromEntries(
        Array.from({ length: 10 }, (_, index) => [`m${index}`, index % 2 === 0 ? Review.call({ id: `r${index}`, ms: 8 }) : step(`s${index}`, 8)])
      )))
    )
    for (const [edge, id] of seen.log) {
      if (!id.startsWith("r")) continue
      live += edge === "start" ? 1 : -1
      peak = Math.max(peak, live)
    }
    assert.equal(peak, 1)
    assert.ok(seen.peak >= 2 && seen.peak <= 4)
  })

  it("fails as Bounded.all fails, and starts nothing after the failure", async () => {
    const members = () => ({ ...flat(2, () => 600), bad: step("bad", 5, true), ...{ late0: step("late0"), late1: step("late1") } })
    const today = await run(() => Bounded.all(members(), { concurrency: 3 }), { wired: "plain" })
    const open = await run(() => within({ calls: 3 }, Node.all(members())))
    assert.match(open.failure, /bad/)
    assert.match(today.failure, /bad/)
    assert.deepEqual([...open.started].sort(), ["bad", "m0", "m1"])
    assert.deepEqual([...today.started].sort(), ["bad", "m0", "m1"])
  })

  it("gives back the place of a race loser that never got a seat, and of one that did", async () => {
    const seen = await run(() =>
      within({ calls: 2 }, Node.all({
        first: Node.race({ quick: step("quick", 5), slow: step("slow", 400), queued: step("queued", 400) }),
        ...flat(6, () => 5)
      } as any))
    )
    value(seen)
    assert.deepEqual(seen.started.filter((id) => id.startsWith("m")).length, 6)
    assert.ok(!seen.log.some(([edge, id]) => edge === "end" && id === "slow"))
    assert.ok(seen.peak <= 2)
  })

  it("loses no seat however races are cut short", async () => {
    let cut = 0
    for (let seed = 1; seed <= 25; seed += 1) {
      const next = seeded(seed)
      const width = 2 + next(3)
      const races = Object.fromEntries(Array.from({ length: 6 }, (_, race) => [
        `r${race}`,
        Node.race(Object.fromEntries(Array.from({ length: 2 + next(3) }, (_, entry) => [`e${entry}`, step(`r${race}e${entry}`, next(4))])))
      ]))
      const seen = await run(() =>
        within({ calls: width }, Node.andThen(Node.all(races as any), Node.all(Object.fromEntries(
          Array.from({ length: width }, (_, index) => [`last${index}`, step(`last${index}`, 25)])
        ))))
      )
      value(seen)
      assert.ok(seen.peak <= width, `seed ${seed} ran ${seen.peak} over ${width}`)
      // Every seat is still there: the last calls all run together.
      const tail = seen.log.filter(([, id]) => id.startsWith("last")).slice(0, width).map(([edge]) => edge)
      assert.deepEqual(tail, tail.map(() => "start"), `seed ${seed}`)
      cut += seen.log.filter(([edge]) => edge === "cut").length
    }
    assert.ok(cut > 20, `only ${cut} calls were cut short`)
  })

  it("leaves calls outside the bound alone", async () => {
    const seen = await run(() => Node.andThen(within({ calls: 1 }, Node.all(flat(3, () => 5))), Node.all({ x: step("x", 20), y: step("y", 20), z: step("z", 20) })))
    assert.equal(seen.peak, 3)
    assert.deepEqual(seen.log.slice(0, 6).map(([edge]) => edge), ["start", "end", "start", "end", "start", "end"])
  })

  it("lowers the bound on the host without touching the plan, and never raises it", async () => {
    const node = () => within({ calls: 4 }, Node.all(flat(10, () => 6)))
    assert.equal((await run(node, { layer: { atMost: { calls: 2 } } })).peak, 2)
    assert.equal((await run(node, { layer: { atMost: { calls: 9 } } })).peak, 4)
  })

  it("does not let a parked wait starve the work beside it", async () => {
    const seen = await run(() =>
      within({ calls: 1 }, Node.race({ wait: WaitFor.action.call({ name: "never" }) as Node.Any, work: step("work", 5) }))
    )
    assert.equal(value(seen), "work")
  })
})

describe("refusals, all before any call starts", () => {
  const refused = async (node: () => Node.Any, pattern: RegExp, wired: "capacity" | "plain" = "capacity") => {
    const seen = await run(node, { wired })
    assert.match(seen.failure, pattern)
    assert.deepEqual(seen.started, [])
  }
  it("a run wired without the capacity layer", () =>
    refused(() => within({ calls: 2 }, Node.all(flat(4, () => 1))), /capacity\/open/, "plain"))
  it("a bound inside a bound", () =>
    refused(() => within({ calls: 4 }, Node.all({ inner: within({ calls: 2 }, step("a")), b: step("b") })), /two bounds/))
  it("a separate run inside a bound", () =>
    refused(() => within({ calls: 4 }, Node.all({ child: (Child as any).child({ id: "c" }) })), /separate run/))
  it("a bound the plan computes", () =>
    refused(() => Node.bindPlanned(Node.succeed(3), (calls) => within({ calls: calls as any }, step("a"))), /positive safe integer/))
  it("a bound that is not a positive whole number", () => {
    for (const calls of [0, -1, 1.5, Number.NaN]) assert.throws(() => within({ calls }, step("a")), RangeError)
  })
})

describe("the checks themselves", () => {
  it("see a bound that is one too wide, and a missing one", async () => {
    assert.equal((await run(() => within({ calls: 5 }, Node.all(flat(12, () => 8))))).peak, 5)
    assert.equal((await run(() => Node.all(flat(12, () => 8)))).peak, 12)
  })
  it("see priority: the last member goes first when it is ranked first", async () => {
    const members = () => ({ a: step("a"), b: step("b"), c: Node.priority(step("c"), 9) })
    assert.deepEqual((await run(() => within({ calls: 1 }, Node.all(members())))).started, ["c", "a", "b"])
    assert.deepEqual((await run(() => finishFirst({ calls: 1 })({ a: step("a"), b: step("b"), c: step("c") }))).started, ["a", "b", "c"])
  })
})
