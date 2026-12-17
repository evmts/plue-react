import { Buffer } from "node:buffer"
import { assert, describe, expect, it } from "vitest"
import { parse } from "yaml"
import { portablePlan } from "../../src/generate/PortablePlan.ts"
import type { Leg, StepPlan, StepTarget } from "../../src/generate/Steps.vibe"
import * as Yaml from "../../src/generate/Yaml.vibe"

const flags = { SMITHERS_COBUILD_OFFLINE: "true", SMITHERS_CI_PORTABLE: "true" }
const runner = "ubuntu-latest"
const path = ".smithers/WORKSPACE.smithers"
const check = (label: string, extra: Partial<StepTarget> = {}): StepTarget => ({
  label,
  job: label,
  title: label,
  step: label + ":1",
  rule: "check",
  script: "node --test",
  env: flags,
  inheritEnv: ["GITHUB_EVENT_PATH", "SMITHERS_CI_EVENTS"],
  runEnv: ["GITHUB_SHA"],
  host: "linux",
  dependencies: [],
  part: undefined,
  variant: {},
  inputs: [label + "/**"],
  outputs: undefined,
  also: [],
  keeps: false,
  atOnce: false,
  shares: [],
  machine: undefined,
  ...extra
})
const leg = (id: string, ...labels: string[]): Leg => ({ id, runner, name: id, labels, toolchains: [] })
const plan = (targets: StepPlan["targets"], legs: StepPlan["legs"] = []): StepPlan => ({
  targets,
  legs,
  notes: [],
  runners: [runner],
  triggers: ["push"],
  toolchains: []
})
const render = (input: StepPlan, matrix: Parameters<typeof portablePlan>[1] = [{ os: runner }]) =>
  portablePlan(input, matrix, [], "actions/cache@123abc", path)

interface Step {
  readonly id: string
  readonly env: Record<string, string>
}
const decode = (value: string | undefined): unknown => {
  assert(value !== undefined)
  return JSON.parse(Buffer.from(value, "base64").toString())
}
const stepsOf = (result: ReturnType<typeof render>) => {
  assert(result !== undefined)
  const text = Yaml.document(Yaml.mapping([result.job]))
  const { plan: { steps } } = parse(text) as { plan: { steps: Step[] } }
  const proof = steps.find((step) => step.id === "proof")
  const choose = steps.find((step) => step.id === "choose")
  assert(proof && choose)
  return { steps, scopes: decode(proof.env.SCOPES), choose: choose.env }
}

describe("portable matrix eligibility", () => {
  const unsafe: Array<[string, Partial<StepTarget>]> = [
    ["setup", { rule: "setup" }],
    ["explicit opt-out", { env: { ...flags, SMITHERS_CI_CACHE: "false" } }],
    ["unbounded inputs", { inputs: undefined }],
    ["persistent cache", { keeps: true }],
    ["private machine", { machine: "build" }],
    ["declared outputs", { outputs: { files: ["build.js"], directories: [] } }],
    ["online", { env: { SMITHERS_CI_PORTABLE: "true" } }],
    ["implicit portability", { env: { SMITHERS_COBUILD_OFFLINE: "true" } }],
    ["ambient environment", { inheritEnv: ["GITHUB_EVENT_PATH", "VERSION"] }],
    ["event in the original command", { portableCommand: "cat $SMITHERS_CI_EVENTS" }],
    ["runner in a script", { script: "echo $runner_os" }],
    ["commit in an environment value", { env: { ...flags, VERSION: "$GITHUB_SHA" } }]
  ]
  it.each(unsafe)("disables reuse for the whole shared job with %s", (_, extra) => {
    expect(render(plan([check("unit"), check("build", extra)]))).toBeUndefined()
  })

  it("ignores runner wrapper text and combines the declared scopes of dependent checks", () => {
    const unit = check("unit", {
      script: "echo $GITHUB_SHA && node --test",
      portableCommand: "node --test",
      inputs: ["lib/**/*.ts", "lib/*.js", "package.json"]
    })
    const lint = check("lint", {
      dependencies: ["unit"],
      inputs: ["package.json", "test/*.ts"],
      runEnv: ["GITHUB_SHA", "RUNNER_OS"]
    })
    const input = plan([unit, lint], [leg("node22", "unit", "lint")])
    const { scopes } = stepsOf(render(input, [{ leg: "node22" }]))
    expect(scopes).toEqual([{ files: ["lib/", "package.json", "test/"], variables: ["GITHUB_SHA", "RUNNER_OS"] }])
  })

  it("retains every leg but wires lookups only for complete, aligned dependency closures", () => {
    const input = plan([
      check("unit"),
      check("build", { dependencies: ["unit"] }),
      check("lint"),
      check("network", { env: {} })
    ], [
      leg("missing", "unit", "unresolved"),
      leg("unit", "unit"),
      leg("external", "build"),
      leg("empty"),
      leg("wrong", "unit"),
      leg("lint", "lint"),
      leg("online", "network")
    ])
    const matrix = ["missing", "unit", "external", "empty", "misaligned", "lint", "online", "extra"]
      .map((id) => ({ os: runner, leg: id }))
    const { steps, scopes, choose } = stepsOf(render(input, matrix))
    expect(decode(choose.CHECKS)).toEqual(matrix)
    expect(scopes).toEqual([
      null,
      { files: ["unit/"], variables: ["GITHUB_SHA"] },
      null,
      null,
      null,
      { files: ["lint/"], variables: ["GITHUB_SHA"] },
      null,
      null
    ])
    expect(steps.map((step) => step.id)).toEqual(["proof", "hit1", "hit5", "choose"])
    expect(Object.keys(choose).sort()).toEqual(["CHECKS", "HIT1", "HIT5", "KEY1", "KEY5"])
    for (const i of [1, 5]) {
      const key = "${{ steps.proof.outputs.k" + i + " }}"
      expect(steps.find((step) => step.id === "hit" + i)).toMatchObject({
        uses: "actions/cache/restore@123abc",
        if: "${{ steps.proof.outputs.k" + i + " != '' }}",
        "continue-on-error": true,
        with: { key, path, "lookup-only": true }
      })
      expect(choose["KEY" + i]).toBe(key)
      expect(choose["HIT" + i]).toBe(
        "${{ steps.hit" + i + ".outcome == 'success' && steps.hit" + i + ".outputs.cache-hit || '' }}"
      )
    }
  })

  it("hashes the entire tree for patterns without a safe literal directory prefix", () => {
    for (const pattern of ["**/test.ts", "./lib/**", "lib//x", "lib/../x", "lib/[ab].ts", "lib/{a,b}.ts"]) {
      const { scopes } = stepsOf(render(plan([check("unit", { inputs: [pattern] })])))
      expect(scopes, pattern).toEqual([{ files: [""], variables: ["GITHUB_SHA"] }])
    }
  })
})

describe("portable planner fallback limits", () => {
  const input = plan([check("unit")])

  it("accepts up to 48 concrete checks and falls back on empty or dynamic matrices", () => {
    const matrix = Array.from({ length: 48 }, (_, i) => ({ os: runner, version: i }))
    expect(render(input, matrix)).toBeDefined()
    expect(render(input, [...matrix, { os: runner, version: 49 }])).toBeUndefined()
    expect(render(input, [])).toBeUndefined()
    expect(render(input, [{ os: runner, version: "${{ inputs.version }}" }])).toBeUndefined()
    expect(render(plan([]))).toBeUndefined()
  })

  it("bounds the encoded matrix and proof scopes independently, including UTF-8 expansion", () => {
    // Base64 encodes three bytes in four characters. Both limits include JSON punctuation.
    const room = 24000 - Buffer.byteLength(JSON.stringify([{ version: "" }]))
    const version = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2)
    expect(render(input, [{ version }])).toBeDefined()
    expect(render(input, [{ version: version + "x" }])).toBeUndefined()

    const overhead = Buffer.byteLength(JSON.stringify([{ files: [""], variables: ["GITHUB_SHA"] }]))
    const file = "a".repeat(36000 - overhead)
    const scoped = (value: string) => render(plan([check("unit", { inputs: [value] })]))
    expect(scoped(file)).toBeDefined()
    expect(scoped(file + "b")).toBeUndefined()
  })
})
