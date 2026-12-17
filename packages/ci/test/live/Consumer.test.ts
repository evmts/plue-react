import { expect, expectTypeOf, it } from "vitest"
import { check, ReplayReport, Worktree } from "../../src/index.ts"

it("exposes the local tools and accepts a report without timing fields", () => {
  expectTypeOf(check).returns.toEqualTypeOf<Promise<number>>()
  expect(typeof check).toBe("function")
  expect(typeof Worktree.workspace).toBe("function")
  type Report = ReplayReport.ReplayReport
  type Legacy = Omit<Report, "comparison" | "replayElapsedMs">
  expectTypeOf<Legacy>().toExtend<Report>()
  expectTypeOf(ReplayReport.comparisonOf).toEqualTypeOf<(report: Report) => NonNullable<Report["comparison"]> | null>()
})
