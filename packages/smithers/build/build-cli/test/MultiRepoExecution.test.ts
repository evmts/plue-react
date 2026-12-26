import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import { describe, expect, it } from "vitest"
import { serveCli, workspace } from "./helpers/MultiRepoWorkspace.ts"

describe("opaque local repositories", () => {
  it("executes a parent suite through the child and hits cache on the second clean run", async () => {
    const root = await workspace()
    const first = await serveCli(root, ["//:suite"])
    expect(first.exitCode).toBe(0)
    expect(`${first.stdout}\n${first.stderr}`).toContain("child repository echo")
    const second = await serveCli(root, ["//:suite"])
    expect(second.exitCode).toBe(0)
    expect(`${second.stdout}\n${second.stderr}`).toContain("//:childTest  hit")
    // Both plans query a cold child CLI; the first run also executes one.
    // This three-launch case exceeded 60 s in the suite and in isolation
    // under host contention. Match the adjacent three-launch query budget.
  }, 240_000)

  it("re-executes the child on a second run while its working tree is dirty", async () => {
    const root = await workspace()
    const first = await serveCli(root, ["//:suite"])
    expect(first.exitCode).toBe(0)
    await Fs.writeFile(NodePath.join(root, "child", "dirty.txt"), "uncommitted")
    const second = await serveCli(root, ["//:suite"])
    expect(second.exitCode).toBe(0)
    expect(`${second.stdout}\n${second.stderr}`).toContain("//:childTest  ran")
    // Both plans query and execute the child: four cold CLI launches. This
    // exceeded 120 s with host load near 149, then took 92 s in isolation.
    // Use the same bounded envelope as the other child CLI integration cases.
  }, 240_000)

  it("accepts repository targets through Alias and gates", async () => {
    const root = await workspace()
    const query = await serveCli(root, ["query", "//:alias", "--format", "json"])
    expect(query.exitCode).toBe(0)
    expect(query.stdout).toContain("\"test\"")
    const alias = await serveCli(root, ["//:alias"])
    expect(alias.exitCode).toBe(0)
    const gated = await serveCli(root, ["//:gated"])
    expect(gated.exitCode).toBe(0)
    expect(`${gated.stdout}\n${gated.stderr}`).toContain("//:gated  ran")
    // Query, alias execution, and the gated run each launch a cold child CLI.
    // The full coverage gate exceeded 60 s under host contention; use the
    // same bounded budget as the three-launch metadata case in MultiRepo.test.ts.
  }, 240_000)

  it("admits a parent file input that explicitly enters the child", async () => {
    const root = await workspace()
    const result = await serveCli(root, ["//:parentReadme"])
    expect(result.exitCode).toBe(0)
  }, 30_000)

  it("surfaces a child refusal without breaking the parent load", async () => {
    const root = await workspace()
    const result = await serveCli(root, ["query", "//...", "--format", "json"])
    expect(result.exitCode).toBe(0)
    const decoded = JSON.parse(result.stdout) as {
      readonly targets: ReadonlyArray<{ readonly label: string; readonly refusal?: string | undefined }>
    }
    expect(decoded.targets.some((target) => target.label === "//:childTest")).toBe(true)
    const broken = decoded.targets.find((target) => target.label === "//:broken")
    expect(broken?.refusal).toContain("deliberate child workspace refusal")
    const execution = await serveCli(root, ["//:broken"])
    expect(execution.exitCode).toBe(1)
    expect(`${execution.stdout}\n${execution.stderr}`).toContain("deliberate child workspace refusal")
    // The parent query starts healthy and broken child CLIs, then execution
    // starts the broken child again. The old 30 s budget expired in isolation
    // on a contended host, like the three-launch metadata case in MultiRepo.test.ts.
  }, 240_000)
})
