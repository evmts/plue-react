import { describe, expect, it } from "vitest"
import { ci, type Inventory, runnerOf } from "../../src/contract/Inventory.vibe"
import { reasonsSentence } from "../../src/contract/Reasons.vibe"
import { onMachine } from "../../src/inventory/Tools.ts"
import { oneVariant, toReplay, variantsNotAsked } from "../../src/replay/Asked.vibe"
import { inventoryWith, job } from "./fixture.ts"

const variant = { os: "linux", node: "22" }
const other = { node: "24", os: "linux" }
const test = {
  ...job("test", "node --version", { needs: ["setup"] }),
  runners: ["ubuntu-24.04", "ubuntu-22.04"],
  matrix: [other, { node: "22", os: "linux" }]
}
const setup = { ...job("setup", "true"), matrix: [{ size: "a" }, { size: "b" }] }
const all = {
  ...inventoryWith(""),
  jobs: [setup, test, job("unrelated", "false")],
  toolchains: [{ name: "node", job: "test", version: "${{ matrix.node }}", source: "ci.yml" }]
} as unknown as Inventory

describe("a single matrix row", () => {
  it("filters before probes, preserves dependency matrices and runner alignment, and names the omitted rows", () => {
    const select = oneVariant("test", variant)
    const first = select(all)
    expect(select(first)).toEqual(first)
    const here = onMachine(first, "linux", new Map([["node", { program: "node", version: "22.10.1" }]]), true)
    const chosen = toReplay(here, ["test"], variant)
    if ("refusal" in chosen) throw new Error(chosen.refusal)
    expect(chosen.asked).toEqual({ jobs: ["test"], variant, needed: [{ job: "setup", for: ["test"] }], notAsked: 1 })
    expect(chosen.inventory.toolVersions).toBeUndefined()
    const jobs = ci(chosen.inventory).jobs
    expect(jobs).toHaveLength(2)
    expect(jobs[0]?.matrix).toEqual(setup.matrix)
    expect(jobs[1]?.matrix).toEqual([variant])
    expect(runnerOf(jobs[1]!, variant)).toBe("ubuntu-22.04")
    const reasons = variantsNotAsked(chosen.inventory, "test")[0]!.reasons
    expect(reasons).toEqual([{ feature: "variant-not-asked", detail: JSON.stringify(other) }])
    expect(reasonsSentence(reasons)).toContain(JSON.stringify(other))
    expect(variantsNotAsked(chosen.inventory, "setup")).toEqual([])
    expect(all.jobs[1]?.matrix).toHaveLength(2)
  })

  it("keeps tool version differences only for the selected job and its dependencies", () => {
    const node = { job: "test", tool: "node", asked: "22", found: "24.0.0" }
    const python = { job: "setup", tool: "python", asked: "3.11", found: "3.12.0" }
    const toolVersions = [node, { ...node, job: "unrelated" }, python]
    const chosen = toReplay({ ...all, toolVersions }, ["test"], variant)
    if ("refusal" in chosen) throw new Error(chosen.refusal)
    expect(chosen.inventory.toolVersions).toEqual([node, python])
  })

  it("names only API key aliases when a dependency maps several secrets", () => {
    const dependency = all.jobs[0]!
    const secretEnv = { REGISTRY_TOKEN: "REGISTRY_ACCESS", SERVICE_API_KEY: "RPC_PROVIDER" }
    const step = { ...dependency.steps[0]!, secrets: Object.values(secretEnv), secretEnv }
    const jobs = [{ ...dependency, steps: [step] }, all.jobs[1]!]
    const chosen = toReplay({ ...all, jobs }, ["test"], variant)
    if (!("refusal" in chosen)) throw new Error("Expected the dependency's API key to block replay")
    expect(chosen.refusal).toContain("RPC_PROVIDER")
    expect(chosen.refusal).not.toContain("REGISTRY_ACCESS")
  })

  it("does not broaden a partial, missing, or duplicated row and does not skip the credential gate", () => {
    const changed = (matrix: ReadonlyArray<typeof variant>) => ({
      ...all,
      jobs: [all.jobs[0]!, { ...all.jobs[1]!, matrix }]
    })
    for (const inventory of [changed([]), changed([other]), changed([variant, variant])]) {
      expect(toReplay(inventory, ["test"], variant)).toHaveProperty("refusal")
    }
    expect(toReplay(all, ["test"], { node: "22" })).toHaveProperty("refusal")
    expect(toReplay(all, ["test"], {})).toHaveProperty("refusal")
    expect(toReplay(all, undefined, variant)).toHaveProperty("refusal")
    expect(toReplay(all, ["test", "setup"], variant)).toHaveProperty("refusal")
    const key = { ...all.jobs[0]!, steps: [{ ...all.jobs[0]!.steps[0]!, secrets: ["SERVICE_API_KEY"] }] }
    expect(toReplay({ ...all, jobs: [key, all.jobs[1]!] }, ["test"], variant)).toMatchObject({
      refusal: expect.stringContaining("SERVICE_API_KEY")
    })
  })
})
