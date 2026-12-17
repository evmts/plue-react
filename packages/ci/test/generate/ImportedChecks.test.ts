import { Buffer } from "node:buffer"
import { assert, describe, expect, it } from "vitest"
import { parse } from "yaml"
import { ci } from "../../src/contract/Inventory.vibe"
import { path as targetMapPath, type TargetMap } from "../../src/contract/TargetMap.vibe"
import { packagePath, renderFiles, workflowPath } from "../../src/generate/Render.ts"
import { planSteps } from "../../src/generate/Steps.vibe"
import { chooseToolchains } from "../../src/generate/Toolchains.vibe"
import { assemble } from "../../src/inventory/Draft.vibe"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"

const checks = (inputs: string) => ({
  "runs-on": "ubuntu-latest",
  strategy: { matrix: { node: [20, 22] } },
  steps: [
    { uses: "actions/checkout@v4" },
    { uses: "actions/setup-node@v4", with: { "node-version": "${{ matrix.node }}" } },
    {
      run: "node --test",
      env: { SMITHERS_COBUILD_OFFLINE: "true", SMITHERS_CI_PORTABLE: "true", SMITHERS_CI_INPUTS: inputs }
    }
  ]
})
const browser = {
  "runs-on": "ubuntu-latest",
  steps: [
    { uses: "actions/checkout@v4" },
    { uses: "actions/setup-node@v4", with: { "node-version": 24 } },
    { run: "npm run browser" }
  ]
}
const imported = (jobs: Record<string, unknown>) => {
  const parsed = readWorkflow(".github/workflows/ci.yml", JSON.stringify({ on: ["push", "pull_request"], jobs }))
  const inventory = ci(assemble("org/project", "a".repeat(40), [parsed]))
  expect(inventory.jobs.map((job) => job.name).sort()).toEqual(Object.keys(jobs).sort())
  return inventory
}
interface WorkflowStep {
  readonly id?: string
  readonly uses?: string
  readonly env?: Record<string, string>
}
interface Workflow {
  readonly jobs: {
    readonly plan?: { readonly steps: WorkflowStep[] }
    readonly ci: {
      readonly strategy: { readonly matrix: string | { readonly include: Array<Record<string, unknown>> } }
      readonly steps: WorkflowStep[]
    }
  }
}
const generate = (jobs: Record<string, unknown>, inheritEnv: string[] = []) => {
  const inventory = imported(jobs)
  const plan = planSteps(inventory)
  assert(plan._tag === "Success")
  const output = renderFiles(inventory, plan.success, { inheritEnv }, () => planSteps(inventory, false))
  assert(output._tag === "Success")
  const workflow = output.success.find((file) => file.path === workflowPath)
  assert(workflow)
  return (parse(workflow.content) as Workflow).jobs
}

describe("imported GitHub jobs and portable reuse", () => {
  const jobs = { unit: checks("src/**, package.json"), browser }

  it.each([false, true])("runs a metadata-dependent step on each invocation (applied %s)", (applied) => {
    const steps = [
      { run: "npm ci" },
      { run: "npm run build", env: { SMITHERS_CI_CACHE: "false" } },
      { run: "npm run lint", env: { SMITHERS_CI_CACHE: "true" } }
    ]
    const workflow = JSON.stringify({ on: ["push"], jobs: { blog: { "runs-on": "ubuntu-latest", steps } } })
    const parsed = readWorkflow(".github/workflows/ci.yml", workflow, { applied })
    const inventory = ci(assemble("org/project", "a".repeat(40), [parsed]))
    const plan = planSteps(inventory)
    assert(plan._tag === "Success")
    const output = renderFiles(inventory, plan.success, {}, () => planSteps(inventory, false))
    assert(output._tag === "Success")
    const body = output.success.find((file) => file.path === packagePath)?.content
    assert(body)
    const [install, build, lint] = body.split(/const step\d+ = /).slice(1)
    expect(install).toContain("observe: {")
    expect(build).toMatch(/^S.Shell.Build\(/)
    expect(build).toContain("cache: false")
    expect(build).not.toContain("observe: {")
    expect(build).toContain("machine: \"ci.yml:blog\"")
    expect(build).toContain("data: [step0]")
    expect(lint).toContain("observe: {")
    expect(lint).toContain("data: [repository, step1]")
  })

  it("keeps opted-out checks confined and separate without publishing or skipping them", () => {
    const env = {
      SMITHERS_COBUILD_OFFLINE: "true",
      SMITHERS_CI_PORTABLE: "true",
      SMITHERS_CI_INPUTS: "src/**",
      SMITHERS_CI_CACHE: "false"
    }
    const job = { "runs-on": "ubuntu-latest", steps: [{ run: "node src/check.js", env }] }
    const inventory = imported({ first: job, second: job })
    const plan = planSteps(inventory)
    assert(plan._tag === "Success")
    expect(plan.success.targets).toHaveLength(2)
    const output = renderFiles(inventory, plan.success, {}, () => planSteps(inventory, false))
    assert(output._tag === "Success")
    const body = output.success.find((file) => file.path === packagePath)?.content
    assert(body)
    expect(body.match(/cache: false/g)).toHaveLength(2)
    expect(body.match(/sandbox: \{ network: false \}/g)).toHaveLength(2)
    expect(body).not.toContain("given: {")
    const workflow = output.success.find((file) => file.path === workflowPath)?.content
    assert(workflow)
    expect(Object.keys(parse(workflow).jobs)).toEqual(["ci"])
  })

  it.each(["typo", "${{ github.sha }}"])("rejects ambiguous cache settings (%s)", (value) => {
    const steps = [{ run: "npm run build", env: { SMITHERS_CI_CACHE: value } }]
    const workflow = JSON.stringify({ on: ["push"], jobs: { blog: { "runs-on": "ubuntu-latest", steps } } })
    const parsed = readWorkflow(".github/workflows/ci.yml", workflow)
    expect(ci(assemble("org/project", "a".repeat(40), [parsed])).jobs).toEqual([])
  })

  it("maps each guarded Deno row for replay but omits the conditional setup from applied jobs", () => {
    const rows = [{ deno: "", command: "pnpm test" }, { deno: "v2.9.6", command: "deno check ." }]
    const types = {
      "runs-on": "ubuntu-latest",
      strategy: { matrix: { include: rows } },
      steps: [
        { uses: "actions/checkout@v6" },
        {
          uses: "denoland/setup-deno@v2",
          if: "matrix.deno != ''",
          with: { "deno-version": "${{ matrix.deno }}" }
        },
        { run: "${{ matrix.command }}" }
      ]
    }
    const workflow = JSON.stringify({ on: ["push"], jobs: { types, browser } })
    for (const applied of [false, true]) {
      const parsed = readWorkflow(".github/workflows/ci.yml", workflow, { applied })
      const inventory = ci(assemble("org/project", "a".repeat(40), [parsed]))
      const plan = planSteps(inventory)
      assert(plan._tag === "Success")
      const output = renderFiles(inventory, plan.success, {}, () => planSteps(inventory, false))
      assert(output._tag === "Success")
      const map = output.success.find((file) => file.path === targetMapPath)
      assert(map)
      const { targets } = JSON.parse(map.content) as TargetMap
      expect(targets.some((target) => target.job === "ci.yml:browser")).toBe(true)
      const typeRows = targets.filter((target) => target.job === "ci.yml:types").map((target) => target.variant)
      expect(typeRows).toHaveLength(applied ? 0 : rows.length)
      if (!applied) expect(typeRows).toEqual(expect.arrayContaining(rows))
    }
  })

  it("generates only the independent job when a pinned composite is available for replay alone", () => {
    const install = {
      uses: "wevm/actions/.github/actions/pnpm@e0e99cfdac7c74eadc3ee7281015c0bf0496d6ac",
      with: { "skip-cache": true, "node-version": "24.22.1" }
    }
    const pinned = {
      "runs-on": "ubuntu-latest",
      steps: [{ uses: "actions/checkout@v7" }, install, { run: "pnpm test" }]
    }
    const workflow = JSON.stringify({ on: ["push"], jobs: { pinned, browser } })
    const read = (applied: boolean) =>
      ci(assemble("org/project", "a".repeat(40), [readWorkflow(".github/workflows/ci.yml", workflow, {
        applied,
        read: (name) => name === "package.json" ? "{\"packageManager\":\"pnpm@12.16.1\"}" : undefined
      })]))
    expect(read(false).jobs.map((job) => job.name).sort()).toEqual(["browser", "pinned"])
    const applied = read(true)
    expect(applied.jobs.map((job) => job.name)).toEqual(["browser"])
    const plan = planSteps(applied)
    assert(plan._tag === "Success")
    const output = renderFiles(applied, plan.success, {}, () => planSteps(applied, false))
    assert(output._tag === "Success")
    const rendered = output.success.find((file) => file.path === workflowPath)?.content
    expect(rendered).toContain("actions/setup-node")
    expect(rendered).not.toMatch(/wevm\/actions|pnpm\/action-setup|24\.22\.1|12\.16\.1/)
  })

  it("keeps the same runner and tool matrix while limiting receipts to the declared offline jobs", () => {
    const original = generate(jobs, ["RELEASE_CHANNEL"])
    expect(original.plan).toBeUndefined()
    const matrix = original.ci.strategy.matrix
    assert(typeof matrix !== "string")
    expect(matrix.include.map((leg) => leg["version-node"]).sort()).toEqual([20, 22, 24])

    const mixed = generate(jobs)
    expect(mixed.ci.strategy.matrix).toBe("${{ fromJSON(needs.plan.outputs.matrix) }}")
    const steps = mixed.plan?.steps
    assert(steps)
    const encoded = steps.find((step) => step.id === "choose")?.env?.CHECKS
    assert(encoded)
    expect(JSON.parse(Buffer.from(encoded, "base64").toString())).toEqual(matrix.include)
    const portable = matrix.include.flatMap((leg, i) => leg["version-node"] === 24 ? [] : ["hit" + i])
    expect(steps.flatMap((step) => step.id?.startsWith("hit") ? [step.id] : [])).toEqual(portable)
  })

  it("keeps result uploads even if a different leg could reuse its receipt", () => {
    const upload = { uses: "actions/upload-artifact@v4", with: { name: "trace", path: "trace.zip" } }
    const generated = generate({ ...jobs, browser: { ...browser, steps: [...browser.steps, upload] } })
    expect(generated.plan).toBeUndefined()
    expect(generated.ci.steps).toContainEqual(expect.objectContaining(upload))
  })

  it.each(["src/**,", "src/**,./test/**", "src//**", "src/**,../test", "/src/**", "src/**,**"])(
    "widens the entire imported job when any part of the declared scope is unsafe or unrestricted: %s",
    (inputs) => {
      const result = planSteps(imported({ unit: checks(inputs) }))
      assert(result._tag === "Success")
      expect(result.success.targets.map((target) => target.inputs)).toEqual([undefined, undefined])
      expect(result.success.targets.map((target) => target.machine)).toEqual([expect.any(String), expect.any(String)])
    }
  )

  it("ignores a Windows-only version when choosing the repository default for a job without setup", () => {
    const matrix = {
      include: [{ os: "windows-latest", node: 18 }, { os: "ubuntu-latest", node: 22 }]
    }
    const inventory = imported({
      unit: { ...jobs.unit, "runs-on": "${{ matrix.os }}", strategy: { matrix } },
      lint: { "runs-on": "ubuntu-latest", steps: [{ run: "node lint.mjs" }] }
    })
    const choice = chooseToolchains(inventory)
    const lint = inventory.jobs.find((job) => job.name === "lint")
    assert(lint)
    expect(choice.toolsOf(lint, {})).toContainEqual(expect.objectContaining({ name: "node", version: "22" }))
  })
})
