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
