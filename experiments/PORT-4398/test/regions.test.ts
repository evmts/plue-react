import { Effects } from "@smthrs/core"
import { FileSet } from "@smthrs/plan"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import * as Regions from "../src/Regions.ts"

const segment = fc.constantFrom("a", "b", "c")
const region = fc.array(segment, { maxLength: 3 })
const access: fc.Arbitrary<Regions.Access> = fc.record({
  reads: fc.array(region, { maxLength: 2 }),
  writes: fc.array(region, { maxLength: 2 }),
  late: fc.boolean(),
  commit: fc.integer({ min: 0, max: 9 }).map((n) => n === 0)
})

/** Everything each step must wait for, by comparing it with every earlier step. */
const pairwise = (accesses: ReadonlyArray<Regions.Access>) => {
  const reached: Array<Set<number>> = []
  accesses.forEach((later, index) => {
    const set = new Set<number>()
    accesses.slice(0, index).forEach((earlier, before) => {
      if (later.commit === true || Regions.conflicts(earlier, later)) {
        set.add(before)
        for (const each of reached[before]!) set.add(each)
      }
    })
    reached.push(set)
  })
  return reached
}

const sorted = (sets: ReadonlyArray<ReadonlySet<number>>) => sets.map((set) => [...set].sort((a, b) => a - b))

describe("order", () => {
  it("waits for exactly what comparing every pair would", async () => {
    await fc.assert(
      fc.property(fc.array(access, { maxLength: 40 }), (accesses) => {
        expect(sorted(Regions.closure(Regions.order(accesses)))).toEqual(sorted(pairwise(accesses)))
      }),
      { numRuns: 1_000 }
    )
  })

  it("asks at run time exactly when a step's regions are not known yet", async () => {
    await fc.assert(
      fc.property(fc.array(access, { maxLength: 12 }), (accesses) => {
        const { joins, waits } = Regions.order(accesses)
        const leaves = (id: number): ReadonlyArray<number> =>
          id < accesses.length ? [id] : joins[id - accesses.length]!.flatMap(leaves)
        waits.forEach((each, index) => {
          for (const { gated, on } of each) {
            const late = [index, ...leaves(on)].some((id) => accesses[id]!.late === true)
            if (!late) expect(gated).toBe(false)
          }
        })
      })
    )
  })

  it("keeps 1,000 writers and 40 readers of their tree to one edge each", () => {
    const { joins, waits } = Regions.order([
      ...Array.from({ length: 1_000 }, (_, n) => ({ reads: [], writes: [["out", `${n}`]] })),
      ...Array.from({ length: 40 }, () => ({ reads: [["out"]], writes: [] }))
    ])
    expect(waits.flat().length + joins.flat().length).toBe(1_040)
  })
})

describe("regionOf", () => {
  const writing = (path: string) =>
    Effects.make({ reads: [], writes: [path], mode: "hermetic", onConflict: "serialize", tier: "sealed" })
  const name = fc.constantFrom("a", "b", "A", "ab")
  const literal = fc.array(name, { minLength: 1, maxLength: 3 }).map((each) => each.join("/"))
  const pattern = fc.oneof(
    literal,
    literal.map((path) => `${path}/**`),
    literal.map((path) => `${path}*`),
    fc.constant("**"),
    fc.constant("/**")
  )

  it("never calls apart what the shipped overlap checks call overlapping", async () => {
    await fc.assert(
      fc.property(pattern, pattern, (a, b) => {
        const together = Regions.overlaps(Regions.regionOf(a), Regions.regionOf(b))
        if (Effects.overlaps(writing(a), writing(b)).length > 0) expect(together).toBe(true)
        // `FileSet` takes any two globs to overlap, so only pairs with a literal say anything.
        if (a.startsWith("/") || b.includes("*")) return
        const entry = a.includes("*") ? FileSet.Glob.make({ include: [a] }) : a
        if (FileSet.overlaps(entry, b)) expect(together).toBe(true)
      }),
      { numRuns: 2_000 }
    )
  })

  it("resolves the spellings of one path to one region", () => {
    const root = "/work/app"
    const same = ["src/a.ts", "./src/a.ts", "src/../src/a.ts", "src\\a.ts", "SRC/A.TS", "/work/app/src/a.ts"]
    expect(new Set(same.map((path) => Regions.regionOf(path, root).join("|"))).size).toBe(1)
  })

  it("treats a path it cannot place as the whole workspace", () => {
    for (const path of ["../other", "src/../../x", "/etc/hosts", "**", "/**", "."]) {
      expect(Regions.regionOf(path, "/work/app")).toEqual(["fs"])
    }
    expect(Regions.regionOf("/work/apple/x", "/work/app")).toEqual(["fs"])
  })

  it("widens a listing to what it lists, which exact paths do not", () => {
    expect(Effects.overlaps(writing("src"), writing("src/new.ts"))).toEqual([])
    expect(Regions.overlaps(Regions.regionOf("src"), Regions.regionOf("src/new.ts"))).toBe(true)
  })
})
