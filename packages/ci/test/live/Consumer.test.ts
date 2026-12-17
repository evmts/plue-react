import { expect, expectTypeOf, it } from "vitest"
import { check, hostedFiles, hostedJobs, hostedWorkflow, ReplayReport, reproduce, Worktree } from "../../src/index.ts"

it("exposes the local tools and accepts a report without timing fields", () => {
  expectTypeOf(check).returns.toEqualTypeOf<Promise<number>>()
  expect(typeof check).toBe("function")
  expect(typeof Worktree.workspace).toBe("function")
  type Report = ReplayReport.ReplayReport
  type Legacy = Omit<Report, "comparison" | "replayElapsedMs">
  expectTypeOf<Legacy>().toExtend<Report>()
  expectTypeOf(ReplayReport.comparisonOf).toEqualTypeOf<(report: Report) => NonNullable<Report["comparison"]> | null>()
})

it("exposes reproduction and hosted planning through the public CI entry point", () => {
  expectTypeOf(reproduce).toEqualTypeOf<typeof check>()
  expect(typeof reproduce).toBe("function")
  const input = {
    workspace: false,
    packageJson: JSON.stringify({ scripts: { test: "node --test" } }),
    files: ["package.json"]
  }
  expect(hostedJobs(input).map((job) => job.name)).toEqual(["test"])
  expect(hostedFiles(input)).toContainEqual({ path: ".smithers/workflows/ci.ts", content: hostedWorkflow(input) })
})
