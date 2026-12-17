import { expect, it } from "vitest"
import { stallSample } from "../../src/replay/Stall.vibe"
import fixture from "../fixtures/lifecycle.ts"

it("matches Lean on two readings spanning CPU loss, unknown trees, output and the stall deadline", () => {
  let index = 0
  for (const first of [undefined, 0, 8, 17, 18]) {
    const window = stallSample({ since: 0, spent: 8 }, 1000, 500, 0, first)
    if (!window) throw new Error("Stopped before the first deadline")
    for (const now of [999, 1000, 1001, 1100, 1499, 1500, 1501, 2000]) {
      for (const touched of [0, 1, 500, 501]) {
        for (const last of [undefined, 0, 9, 10, 11, 17, 18, 19, 23, 28]) {
          const next = stallSample(window, 1000, now, touched, last)
          const code = next === undefined ? 0 : 1 + 100 * next.since + (next.spent === undefined ? 0 : next.spent + 1)
          expect(code, JSON.stringify({ first, now, touched, last })).toBe(fixture.stall[index++])
        }
      }
    }
  }
  expect(fixture.stall).toHaveLength(index)
})
