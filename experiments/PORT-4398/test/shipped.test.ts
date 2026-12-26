/** Weave over tools and jobs the repository ships, unchanged. */
import { AgentFiles } from "@smthrs/agent"
import { describe, expect, it } from "vitest"
import { oneByOne, together } from "../bench/Arms.ts"
import { alone, inOrder, lanes, listed, measure, minutes, shipped } from "../bench/factory.ts"
import { refactor } from "../demo/refactor.ts"
import * as Weave from "../src/Weave.ts"

describe("@smthrs/std on real files", () => {
  const index = (modules: ReadonlyArray<string>) =>
    [...modules.map((module) => `export * from "./${module}.ts"`), "// end\n"].join("\n")

  it("edits as if one by one, using the effects std already declares", async () => {
    const { flow, modules, ...woven } = await refactor(6)
    expect(woven).toMatchObject({ said: "renamed in 6 files, 0 left", index: index(modules) })
    const { index: expected } = await refactor(6, oneByOne)
    expect(woven.index).toBe(expected)
    const explained = Weave.explain(flow, { modules: ["x"], from: "a", to: "b" })
    expect(explained.map(({ waits }) => waits.map((wait) => wait.for))).toEqual([
      [],
      ["0-grep"],
      ["0-grep"],
      ["1-edit", "2-edit"],
      ["0-grep", "1-edit", "2-edit", "3-grep"]
    ])
  })

  it("fails when the same calls start together, which is what Node.all does", async () => {
    const { index: actual, modules, said } = await refactor(6, together)
    expect(said).toMatch(/^failed: Concurrent mutation/)
    expect(actual).not.toBe(index(modules))
  })
})

describe("@smthrs/agent factory jobs", () => {
  it("finds the order AgentFiles.pipeline wires by hand", async () => {
    const plan = lanes(4)
    const jobs = inOrder(plan)
    const derived = await measure(listed(jobs), jobs)
    expect(derived).toEqual(await measure(shipped(plan), jobs))
    expect(derived.files).toEqual(alone(jobs))
    expect(derived.ms).toBeLessThan(jobs.reduce((sum, job) => sum + minutes(job), 0))
  })

  it("runs a plan the pipeline refuses: features that share a file", async () => {
    const plan = lanes(4, ["index.ts"])
    const jobs = inOrder(plan)
    expect(() => AgentFiles.pipeline(plan.contract, plan.features, plan.integration)).toThrow()
    const { files, ms } = await measure(listed(jobs), jobs)
    expect(files).toEqual(alone(jobs))
    expect(ms).toBeLessThan(jobs.reduce((sum, job) => sum + minutes(job), 0))
  })
})

