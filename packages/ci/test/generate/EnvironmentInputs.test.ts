import { assert, describe, expect, it } from "vitest"
import { ci } from "../../src/contract/Inventory.vibe"
import { packagePath, renderFiles } from "../../src/generate/Render.ts"
import { planSteps } from "../../src/generate/Steps.vibe"
import { assemble } from "../../src/inventory/Draft.vibe"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"

const imported = (inputs: string, applied = false) => {
  const parsed = readWorkflow(
    ".github/workflows/ci.yml",
    `
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: node check.js
        env:
          SMITHERS_CI_ENV_INPUTS: "${inputs}"
          MODE: "test"
      - run: node other.js
        env:
          VERSION: \${{ github.sha }}
`,
    { applied }
  )
  return ci(assemble("example/project", "a".repeat(40), [parsed]))
}

describe("environment dependencies on imported steps", () => {
  it.each([false, true])("pins only named inputs, without forwarding more values (applied %s)", (applied) => {
    const inventory = imported(" GITHUB_RUN_ID, GITHUB_RUN_ID, JAVA_HOME, MODE, GITHUB_REF ", applied)
    const result = planSteps(inventory)
    assert(result._tag === "Success")
    const [first, second] = result.success.targets
    assert(first && second)
    expect(first.inheritEnv).toContain("GITHUB_RUN_ID")
    expect(first.inheritEnv).toContain("JAVA_HOME")
    expect(first.inheritEnv).not.toContain("MODE")
    expect(first.env.MODE).toBe("test")
    expect(first.runEnv).not.toContain("GITHUB_RUN_ID")
    expect(first.runEnv).not.toContain("JAVA_HOME")
    expect(first.runEnv).toContain("GITHUB_SHA")
    expect(second.runEnv).toContain("GITHUB_RUN_ID")
    expect(second.script).toContain("GITHUB_SHA")
    if (applied) {
      expect(first.inheritEnv).toContain("GITHUB_EVENT_NAME")
      expect(first.runEnv).toContain("GITHUB_HEAD_REF")
      expect(first.inheritEnv).toContain("GITHUB_REF")
      expect(first.runEnv).not.toContain("GITHUB_REF")
    } else {
      expect(first.inheritEnv).not.toContain("GITHUB_REF")
    }
    const generated = renderFiles(
      inventory,
      result.success,
      { inheritEnv: ["GITHUB_RUN_NUMBER"] },
      () => planSteps(inventory, false)
    )
    assert(generated._tag === "Success")
    const body = generated.success.find((file) => file.path === packagePath)!.content
    const declarations = body.split("S.Shell.Test(").slice(1)
    expect(declarations.length).toBeGreaterThan(0)
    for (const target of declarations) {
      expect(target).toMatch(/inheritEnv: \[.*"GITHUB_RUN_NUMBER"/)
      expect(target).not.toMatch(/observe: \{.*env: \[.*"GITHUB_RUN_NUMBER"/)
    }
  })

  it.each(["GITHUB_TOKEN", "HOST_ONLY", "GITHUB_SHA,", "BAD-NAME", ""])(
    "rejects unsupported declarations (%s)",
    (inputs) => {
      const result = planSteps(imported(inputs))
      assert(result._tag === "Failure")
      expect(result.failure.message).toContain("SMITHERS_CI_ENV_INPUTS")
    }
  )

  it("rejects names supplied by runtime expressions", () => {
    expect(imported("${{ github.sha }}").jobs).toEqual([])
  })
})
