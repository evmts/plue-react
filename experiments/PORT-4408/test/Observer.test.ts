import { canonicalize } from "@smthrs/canonical"
import type { Json } from "@smthrs/canonical/BoundedJson"
import * as fc from "fast-check"
import { inspect } from "node:util"
import { describe, expect, it } from "vitest"
import { observe } from "../src/Observer.ts"
import { project, type Shape } from "../src/Shape.ts"
import * as Programs from "./programs.ts"

const reads = (document: Json, body: (view: any) => unknown): Shape => {
  const observation = observe(document)
  body(observation.view)
  return observation.finish()
}

const input = { items: [{ id: 1, tag: "x" }, { id: 2, tag: "y" }], note: "n", when: null }

describe("what each way of reading records", () => {
  const table: ReadonlyArray<readonly [string, (view: any) => unknown, Shape]> = [
    ["nothing", () => 0, [0, []]],
    ["a scalar", (view) => view.note, [0, [["note", 1]]]],
    ["a missing member", (view) => view.gone, [0, [["gone", 1]]]],
    ["that a member is an array, and no more", (view) => view.items && 1, [0, [["items", [0, []]]]]],
    ["`in`", (view) => "note" in view, [0, [["note", 0]]]],
    ["hasOwn", (view) => Object.hasOwn(view, "gone"), [0, [["gone", 0]]]],
    ["a length", (view) => view.items.length, [0, [["items", [1, []]]]]],
    ["member names", (view) => Object.keys(view), [1, []]],
    ["the same member of each element", (view) => view.items.map((item: any) => item.id), [0, [[
      "items",
      [2, [0, [["id", 1]]]]
    ]]]],
    ["one element by index", (view) => view.items[1].tag, [0, [["items", [0, [["1", [0, [["tag", 1]]]]]]]]]],
    ["serializing a part", (view) => JSON.stringify(view.items), [0, [["items", 1]]]],
    ["serializing everything", (view) => JSON.stringify(view), 1],
    ["printing a part", (view) => inspect(view.items), [0, [["items", 1]]]],
    ["spreading", (view) => ({ ...view }), [1, [["items", [0, []]], ["note", 1], ["when", 1]]]],
    ["a property descriptor's getter", (view) => Object.getOwnPropertyDescriptor(view, "note")!.get!(), [0, [[
      "note",
      1
    ]]]]
  ]
  it.each(table)("%s", (_, body, shape) => {
    expect(reads(input, body)).toEqual(shape)
  })
})

describe("the view", () => {
  it("prints, serializes and compares as the document does", () => {
    const { view } = observe(input) as { view: typeof input }
    expect(inspect(view)).toBe(inspect(input))
    expect(JSON.stringify(view)).toBe(JSON.stringify(input))
    expect(view.items).toBe(view.items)
    expect(Array.isArray(view.items)).toBe(true)
  })

  it("refuses writes, clones it cannot see, and reads after the step settled", () => {
    const { finish, view } = observe(input) as { finish: () => Shape; view: any }
    expect(() => view.items.sort()).toThrow("read-only")
    expect(() => {
      view.note = "m"
    }).toThrow("read-only")
    expect(() => {
      delete view.note
    }).toThrow("read-only")
    expect(() => structuredClone(view)).toThrow()
    const { items } = view
    finish()
    expect(() => items[0]).toThrow("after its step settled")
    expect(() => inspect(items)).toThrow("after its step settled")
  })
})

/** Counts reuses that a fresh run would have contradicted, with a shape changed by `weaken`. */
const trial = async (numRuns: number, weaken: (shape: Shape, document: Json) => Shape) => {
  const counts = { trials: 0, edits: 0, reusable: 0, reused: 0, wrong: 0 }
  await fc.assert(
    fc.property(
      Programs.document,
      Programs.program,
      fc.array(fc.nat(20), { minLength: 1, maxLength: 4 }),
      Programs.document,
      fc.boolean(),
      (before, steps, path, replacement, remove) => {
        const after = Programs.edited(before, path, replacement, remove)
        const observation = observe(before)
        const recorded = Programs.run(steps, observation.view)
        const shape = weaken(observation.finish(), before)
        counts.trials++
        // The view is transparent: the body answers as it does over the document.
        expect(recorded).toBe(Programs.run(steps, before))
        if (canonicalize(before) === canonicalize(after)) return
        counts.edits++
        const answer = Programs.run(steps, after)
        if (answer === recorded) counts.reusable++
        if (canonicalize(project(shape, before)) !== canonicalize(project(shape, after))) return
        counts.reused++
        if (answer !== recorded) counts.wrong++
      }
    ),
    { numRuns, seed: 4408 }
  )
  return counts
}

/** Rebuilds a shape, letting `change` drop or replace each part. */
const rewrite = (
  shape: Shape,
  value: Json | undefined,
  change: (shape: Shape, value: Json | undefined) => Shape | undefined
): Shape | undefined => {
  const at = (key: string) =>
    typeof value === "object" && value !== null && Object.hasOwn(value, key)
      ? (value as { readonly [key: string]: Json })[key]
      : undefined
  const inner: Shape = typeof shape === "number" || shape[0] === 2 ? shape : [
    shape[0],
    shape[1].flatMap(([key, each]) => {
      const next = rewrite(each, at(key), change)
      return next === undefined ? [] : [[key, next] as const]
    })
  ]
  return change(inner, value)
}

describe("reuse under edits", () => {
  it("never answers with a result a fresh run would contradict", async () => {
    const counts = await trial(Number(process.env.TRIALS ?? 8_000), (shape) => shape)
    console.log("sound", counts)
    expect(counts.wrong).toBe(0)
    expect(counts.reused).toBeGreaterThan(500)
  }, 60_000)

  // Each control forgets one kind of read. If the trial above could not catch a
  // wrong reuse, these would pass it too.
  const controls: ReadonlyArray<readonly [string, (shape: Shape, value: Json | undefined) => Shape | undefined]> = [
    ["missing members", (shape, value) => value === undefined ? undefined : shape],
    ["presence tests", (shape) => shape === 0 ? undefined : shape],
    ["member names and lengths", (shape) => typeof shape !== "number" && shape[0] === 1 ? [0, shape[1]] : shape],
    [
      "that a container was there",
      (shape) => typeof shape !== "number" && shape[0] === 0 && shape[1].length === 0 ? undefined : shape
    ]
  ]
  it.each(controls)("control: forgetting %s is caught", async (name, change) => {
    const counts = await trial(3_000, (shape, document) => rewrite(shape, document, change) ?? [0, []])
    console.log(`forgetting ${name}`, counts)
    expect(counts.wrong).toBeGreaterThan(0)
  }, 60_000)
})
