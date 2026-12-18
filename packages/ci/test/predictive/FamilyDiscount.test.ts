import { expect, it } from "vitest"
import { discountFamilies } from "../../src/predictive/FamilyDiscount.ts"
import { HistoryIndex } from "../../src/predictive/Features.ts"

const item = (target: string, density: number, mandatory = false) => ({
  candidate: { target },
  schedulingDensity: density,
  dagDensity: density,
  mandatory
})

it("freezes cross-family discounts after optional pick 64 and carries sibling ranks into the tail", () => {
  const history = new HistoryIndex()
  const recordPair = (commit: string, targets: Array<string>) => {
    for (const target of targets) {
      history.observe({
        commit,
        at: 1000,
        target,
        project: "pkg",
        files: ["src/x.ts"],
        attempts: [false],
        failed: true,
        flaky: false,
        durationMs: 500,
        graphDistance: 1
      })
    }
  }
  recordPair("earlier", ["a-1", "b"])
  recordPair("later", ["c", "d"])
  const boundary = [
    item("mandatory", 10, true),
    item("a-2", 0.9),
    item("a-1", 0.9),
    item("b", 0.7),
    item("c", 0.8),
    item("d", 0.6),
    item("other-node-22", 0.4),
    item("other-node-20", 0.4)
  ]
  const prefix = Array.from({ length: 63 }, (_, i) => item("pkg" + i + ":test", 1))
  discountFamilies([...prefix, ...boundary], history)
  // a-1 wins the tie at 64 and discounts b. c wins at 65 and cannot discount d.
  expect(boundary.map((entry) => entry.dagDensity)).toEqual([
    10,
    0.45,
    0.9,
    0.7 * (1 - 1 / 6),
    0.8,
    0.6,
    0.2,
    0.4
  ])
})

// Reference the original global scan independently of how production groups
// the tail. The fixture supplies known family identities before adding axes.
it.each([0, 1, 63, 64, 65, 66, 500])("matches global greedy scores for %i optional targets", (size) => {
  let seed = 1218
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  const history = new HistoryIndex()
  const entries = Array.from({ length: size }, (_, i) => {
    const family = i % 3 === 0 ? "large" : "pkg" + (next() % 17)
    const target = family + ":test-node-" + (next() % 5 + 18)
    if (i % 7 === 0) {
      history.observe({
        commit: "prior",
        at: 1000,
        target,
        project: family,
        files: ["src/x.ts"],
        attempts: [false],
        failed: true,
        flaky: false,
        durationMs: 500,
        graphDistance: 1
      })
    }
    return { family, target, density: (next() % 9) / 10, alpha: 0, expected: 0 }
  })
  const actual = entries.map(({ target, density }) => item(target, density))
  const guard = item("large:test-node-24", 2, true)
  discountFamilies([guard, ...actual], history)
  const remaining = new Set(entries)
  const counts = new Map<string, number>()
  for (let step = 0; step < size; step++) {
    let best: typeof entries[number] | undefined
    let highest = -1
    for (const entry of remaining) {
      const score = (entry.density / (1 + (counts.get(entry.family) ?? 0))) * (1 - entry.alpha)
      if (best === undefined || score > highest || (score === highest && entry.target < best.target)) {
        best = entry
        highest = score
      }
    }
    const chosen = best!
    remaining.delete(chosen)
    chosen.expected = highest
    counts.set(chosen.family, (counts.get(chosen.family) ?? 0) + 1)
    if (step >= 64) continue
    for (const entry of remaining) {
      if (entry.family !== chosen.family) {
        entry.alpha = Math.max(entry.alpha, history.coFailureDiscount(chosen.target, entry.target))
      }
    }
  }
  expect(guard.dagDensity).toBe(2)
  expect(actual.map((entry) => entry.dagDensity)).toEqual(entries.map((entry) => entry.expected))
})
