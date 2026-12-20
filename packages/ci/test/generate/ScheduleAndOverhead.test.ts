import { spawnSync } from "node:child_process"
/**
 * Tests for measured-duration critical-path scheduling in `Render.ts`,
 * isolated-checkout concurrency in `Schedule.ts`, parallel post-install
 * fan-out in `Steps.vibe`, and the configurable short-step overhead guard
 * (`minWrapMs`).
 */

import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import type { Ci, Inventory, Job, Step } from "../../src/contract/Inventory.vibe"
import { labelsOf, path as targetMapPath, TargetMap } from "../../src/contract/TargetMap.vibe"
import { files } from "../../src/generate/index.vibe"
import { legsPath, packagePath, renderFiles, workflowPath } from "../../src/generate/Render.ts"
import { defaultMinWrapMs, planSteps, readDuration } from "../../src/generate/Steps.vibe"
import { smthrsRun } from "./workflow.ts"

const step = (id: string, command: string, extra: Partial<Step> = {}): Step => ({
  id,
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

const job = (id: string, steps: ReadonlyArray<Step>, extra: Partial<Job> = {}): Job => ({
  id,
  source: "github-actions",
  file: ".github/workflows/ci.yml",
  name: id,
  needs: [],
  triggers: ["push"],
  matrix: [],
  steps,
  unsupported: [],
  ...extra
})

const inventory = (jobs: ReadonlyArray<Job>, extra: Partial<Inventory> = {}): Ci =>
  ({
    version: 1,
    repository: "example/monorepo",
    commit: "0".repeat(40),
    toolchains: [],
    jobs,
    ...extra
  }) satisfies Inventory as unknown as Ci

const declaration = (source: string, label: string): string => {
  const match = new RegExp(`"${label}": (step\\d+)`).exec(source)
  expect(match, `missing ${label}`).not.toBeNull()
  const variable = match![1]!
  const block = new RegExp(`const ${variable} = S\\.Shell\\.(?:Build|Test)\\(\\{[\\s\\S]*?\\n\\}\\)`).exec(source)
  expect(block, `missing declaration for ${variable}`).not.toBeNull()
  return block![0]!
}

const packageTargetOrder = (source: string): ReadonlyArray<string> =>
  [...source.matchAll(/^ {4}"([^"]+)": step\d+/gm)].map((match) => match[1]!)

describe("critical-path duration wiring in Render.ts", () => {
  it("passes measured durations to analyzeSchedule and orders Package.targets, legs.txt, and TargetMap by rankedLabels", () => {
    const doc = inventory([
      job("fast", [step("fast:1", "pnpm test:fast")], { runsOn: "ubuntu-latest" }),
      job("medium", [step("medium:1", "pnpm test:medium")], { runsOn: "ubuntu-latest" }),
      job("slow", [step("slow:1", "pnpm test:slow")], { runsOn: "ubuntu-latest" })
    ], {
      toolchains: [
        { name: "node", source: ".github/workflows/ci.yml", version: "20", job: "fast" },
        { name: "node", source: ".github/workflows/ci.yml", version: "20", job: "medium" },
        { name: "node", source: ".github/workflows/ci.yml", version: "20", job: "slow" },
        { name: "node", source: ".github/workflows/ci.yml", version: "22", job: "slow" }
      ]
    })

    const generated = Effect.runSync(files(doc, {
      durations: new Map([
        ["fast:1", 5_000],
        ["medium:1", 25_000],
        ["slow:1", 120_000]
      ])
    }))
    const source = generated.find((file) => file.path === packagePath)!.content
    const map = Schema.decodeUnknownSync(Schema.fromJsonString(TargetMap))(
      generated.find((file) => file.path === targetMapPath)!.content
    )
    const workflow = generated.find((file) => file.path === workflowPath)!.content

    // Longest critical-path target (`slow-1`) is emitted first in Package.targets and TargetMap.
    expect(packageTargetOrder(source)).toEqual(["slow-1", "medium-1", "fast-1"])
    expect(map.targets.map((entry) => entry.label)).toEqual(["//:slow-1", "//:medium-1", "//:fast-1"])
    // Isolated-checkout GitHub Actions jobs run in parallel without `--jobs 1`.
    expect(map.maxJobs).toBeUndefined()
    expect(smthrsRun(workflow)).not.toContain("--jobs 1")
  })

  it("orders multi-leg labels in legs.txt by descending critical path", () => {
    const doc = inventory([
      job("a", [step("a:1", "node a.js")], { runsOn: "ubuntu-latest" }),
      job("b", [step("b:1", "node b.js")], { runsOn: "ubuntu-latest" }),
      job("other", [step("other:1", "node other.js")], { runsOn: "ubuntu-latest" })
    ], {
      toolchains: [
        { name: "node", source: ".github/workflows/ci.yml", version: "20", job: "a" },
        { name: "node", source: ".github/workflows/ci.yml", version: "20", job: "b" },
        { name: "node", source: ".github/workflows/ci.yml", version: "22", job: "other" }
      ]
    })

    const generated = Effect.runSync(files(doc, {
      durations: {
        "a:1": 4_000,
        "b:1": 90_000,
        "other:1": 10_000
      }
    }))
    const legs = generated.find((file) => file.path === legsPath)!.content
    const leg1Lines = legs.trim().split("\n").filter((line) => line.startsWith("1 "))
    expect(leg1Lines).toEqual(["1 //:b-1", "1 //:a-1"])
  })
})

describe("parallel fan-out for read-only post-install split packages", () => {
  it("gives every parallel split package the install step as its sole dependency and avoids --jobs 1", () => {
    const doc = inventory([
      job("ci", [
        step("ci:1", "pnpm install --frozen-lockfile"),
        step("ci:2:core", "pnpm --filter=core run test", { from: "ci:2", atOnce: true }),
        step("ci:2:ui", "pnpm --filter=ui run test", { from: "ci:2", atOnce: true }),
        step("ci:2:web", "pnpm --filter=web run test", { from: "ci:2", atOnce: true })
      ])
    ])

    const plan = Result.getOrThrow(planSteps(doc))
    const byLabel = new Map(plan.targets.map((target) => [target.label, target]))
    expect(byLabel.get("ci-1")?.rule).toBe("setup")
    for (const pkg of ["core", "ui", "web"]) {
      const target = byLabel.get(`ci-2-${pkg}`)
      expect(target?.rule).toBe("check")
      expect(target?.dependencies).toEqual(["ci-1"])
      expect(target?.atOnce).toBe(true)
    }

    const generated = Effect.runSync(files(doc))
    const workflow = generated.find((file) => file.path === workflowPath)!.content
    const map = Schema.decodeUnknownSync(Schema.fromJsonString(TargetMap))(
      generated.find((file) => file.path === targetMapPath)!.content
    )
    expect(map.maxJobs).toBeUndefined()
    expect(smthrsRun(workflow)).not.toContain("--jobs 1")
  })
})

describe("short-step overhead guard (minWrapMs)", () => {
  it("accepts only finite nonnegative own durations, including an explicit zero", () => {
    const record = { zero: 0, negative: -1, invalid: NaN, unbounded: Infinity }
    expect(readDuration(record, "zero")).toBe(0)
    for (const key of ["missing", "negative", "invalid", "unbounded", "constructor"]) {
      expect(readDuration(record, key), key).toBeUndefined()
    }
  })

  it("keeps combined time unknown and compares environment values independently of key order", () => {
    const doc = inventory([job("ci", [
      step("start", "echo start", { env: { CI: "1", MODE: "test" } }),
      step("verify", "pnpm test", { env: { MODE: "test", CI: "1" } }),
      step("finish", "echo finish", { env: { CI: "1", MODE: "test" } }),
      step("other", "echo other", { env: { CI: "1", MODE: "production" } })
    ])])
    const plan = Result.getOrThrow(planSteps(doc, true, { durations: { start: 10, finish: 15, other: 10 } }))
    expect(plan.targets).toHaveLength(2)
    const [combined, other] = plan.targets
    expect(combined?.durationMs).toBeUndefined()
    expect(combined?.script).toMatch(/echo start[\s\S]*pnpm test[\s\S]*echo finish/)
    expect(combined?.script).not.toContain("echo other")
    expect(other?.durationMs).toBe(10)
    expect(other?.script).toContain("echo other")
  })

  it("coalesces adjacent sub-3s steps into neighboring targets while preserving every step in TargetMap", () => {
    expect(defaultMinWrapMs).toBe(3000)
    const doc = inventory([
      job("ci", [
        step("ci:1", "echo starting"),
        step("ci:2", "grep -q version package.json"),
        step("ci:3", "pnpm test"),
        step("ci:4", "echo finished")
      ])
    ])
    const durations = {
      "ci:1": 120,
      "ci:2": 80,
      "ci:3": 45_000,
      "ci:4": 50
    }

    const plan = Result.getOrThrow(planSteps(doc, true, { durations }))
    expect(plan.targets).toHaveLength(1)
    const only = plan.targets[0]!
    expect(only.label).toBe("ci-3")
    expect(only.durationMs).toBe(45_250)
    expect(only.script).toContain(
      [
        "(",
        ":",
        "echo starting",
        ")",
        "(",
        ":",
        "grep -q version package.json",
        ")",
        "(",
        ":",
        "pnpm test",
        ")",
        "(",
        ":",
        "echo finished",
        ")"
      ].join("\n")
    )
    expect(only.also.map((entry) => entry.step)).toEqual(["ci:1", "ci:2", "ci:4"])

    const generated = Effect.runSync(files(doc, { durations }))
    const map = Schema.decodeUnknownSync(Schema.fromJsonString(TargetMap))(
      generated.find((file) => file.path === targetMapPath)!.content
    )
    for (const id of ["ci:1", "ci:2", "ci:3", "ci:4"]) {
      expect(labelsOf(map, "ci", id, {})).toEqual(["//:ci-3"])
    }
    const source = generated.find((file) => file.path === packagePath)!.content
    // Combined duration is 45.25s (>= 3000ms), so the merged target stays cached/observed.
    expect(declaration(source, "ci-3")).toContain("S.Shell.Test(")
    expect(declaration(source, "ci-3")).toContain("observe:")
  })

  it("runs standalone sub-minWrapMs steps uncached without observe overhead, and supports custom thresholds and opt-out", () => {
    const doc = inventory([
      job("tiny", [step("tiny:1", "grep -q foo README.md")]),
      job("heavy", [step("heavy:1", "pnpm test")])
    ])
    const durations = {
      "tiny:1": 200,
      "heavy:1": 15_000
    }

    // Default threshold (3000ms): tiny step skips cache/observe wrapper; heavy step keeps observation.
    const guarded = Effect.runSync(files(doc, { durations }))
    const guardedSource = guarded.find((file) => file.path === packagePath)!.content
    expect(declaration(guardedSource, "tiny-1")).toContain("S.Shell.Build(")
    expect(declaration(guardedSource, "tiny-1")).toContain("cache: false")
    expect(declaration(guardedSource, "tiny-1")).not.toContain("observe:")
    expect(declaration(guardedSource, "heavy-1")).toContain("S.Shell.Test(")
    expect(declaration(guardedSource, "heavy-1")).toContain("observe:")

    // Custom threshold below 200ms wraps both normally.
    const lowered = Effect.runSync(files(doc, { durations, minWrapMs: 100 }))
    const loweredSource = lowered.find((file) => file.path === packagePath)!.content
    expect(declaration(loweredSource, "tiny-1")).toContain("S.Shell.Test(")
    expect(declaration(loweredSource, "tiny-1")).toContain("observe:")

    // Opt-out (`minWrapMs: false` or `0`) disables both coalescing and uncached bypass while keeping duration ranking.
    const multiDoc = inventory([
      job("ci", [step("ci:1", "echo a"), step("ci:2", "pnpm test")])
    ])
    const optOut = Effect.runSync(files(multiDoc, { durations: { "ci:1": 50, "ci:2": 10_000 }, minWrapMs: false }))
    const optOutSource = optOut.find((file) => file.path === packagePath)!.content
    expect(packageTargetOrder(optOutSource)).toEqual(["ci-1", "ci-2"])
    expect(declaration(optOutSource, "ci-1")).toContain("S.Shell.Test(")
    expect(declaration(optOutSource, "ci-1")).toContain("observe:")

    const optOutZero = Effect.runSync(files(multiDoc, { durations: { "ci:1": 50, "ci:2": 10_000 }, minWrapMs: 0 }))
    expect(packageTargetOrder(optOutZero.find((file) => file.path === packagePath)!.content)).toEqual(["ci-1", "ci-2"])

    // Multiple short steps whose sum stays below `minWrapMs` coalesce into one uncached build target.
    const allShort = inventory([
      job("tiny", [step("tiny:1", "echo a"), step("tiny:2", "echo b"), step("tiny:3", "echo c")])
    ])
    const allShortOut = Effect.runSync(files(allShort, {
      durations: { "tiny:1": 100, "tiny:2": 150, "tiny:3": 200 }
    }))
    const allShortSource = allShortOut.find((file) => file.path === packagePath)!.content
    expect(packageTargetOrder(allShortSource)).toEqual(["tiny-1"])
    expect(declaration(allShortSource, "tiny-1")).toContain("cache: false")
  })

  it("isolates exit, set +e, set +o pipefail, cd, and comment-only steps in coalesced scripts and refuses trailing continuations", () => {
    const runBash = (script: string, extraEnv: Readonly<Record<string, string>> = {}) =>
      spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", script], {
        encoding: "utf8",
        env: { ...process.env, ...extraEnv }
      })

    const isolatedDoc = inventory([
      job("ci", [
        step("ci:exit", "exit 0"),
        step("ci:comment", "# just a comment"),
        step("ci:errexit", "set +e\nfalse"),
        step("ci:pipefail", "set +o pipefail\nfalse | true"),
        step("ci:cd", "cd /tmp"),
        step("ci:fail-after", "false\necho REACHED_AFTER_FALSE")
      ])
    ])
    const isolatedDurations = {
      "ci:exit": 10,
      "ci:comment": 10,
      "ci:errexit": 10,
      "ci:pipefail": 10,
      "ci:cd": 10,
      "ci:fail-after": 10_000
    }
    const failPlan = Result.getOrThrow(planSteps(isolatedDoc, true, { durations: isolatedDurations }))
    expect(failPlan.targets).toHaveLength(1)
    const failResult = runBash(failPlan.targets[0]!.script)
    expect(failResult.status).toBe(1)
    expect(failResult.stdout).not.toContain("REACHED_AFTER_FALSE")

    const pipefailDoc = inventory([
      job("ci", [
        step("ci:pipeoff", "set +o pipefail\nfalse | true"),
        step("ci:pipefail-test", "false | true\necho REACHED_PIPEFAIL")
      ])
    ])
    const pipefailPlan = Result.getOrThrow(
      planSteps(pipefailDoc, true, { durations: { "ci:pipeoff": 10, "ci:pipefail-test": 10_000 } })
    )
    const pipefailResult = runBash(pipefailPlan.targets[0]!.script, { SHELLOPTS: "pipefail" })
    expect(pipefailResult.status).toBe(1)
    expect(pipefailResult.stdout).not.toContain("REACHED_PIPEFAIL")

    const cwdAndExitZeroDoc = inventory([
      job("ci", [
        step("ci:exit0", "exit 0"),
        step("ci:cd", "cd /tmp"),
        step("ci:check", "pwd")
      ])
    ])
    const cwdPlan = Result.getOrThrow(
      planSteps(cwdAndExitZeroDoc, true, {
        durations: { "ci:exit0": 10, "ci:cd": 10, "ci:check": 10_000 }
      })
    )
    const pwdBefore = process.cwd()
    const cwdResult = runBash(`cd "${pwdBefore}"\n${cwdPlan.targets[0]!.script}`)
    expect(cwdResult.status).toBe(0)
    expect(cwdResult.stdout.trim()).not.toBe("/tmp")

    const earlyFailDoc = inventory([
      job("ci", [
        step("ci:early", "false"),
        step("ci:later", "echo SHOULD_NOT_RUN")
      ])
    ])
    const earlyFailPlan = Result.getOrThrow(
      planSteps(earlyFailDoc, true, { durations: { "ci:early": 10, "ci:later": 10_000 } })
    )
    const earlyFailResult = runBash(earlyFailPlan.targets[0]!.script)
    expect(earlyFailResult.status).toBe(1)
    expect(earlyFailResult.stdout).not.toContain("SHOULD_NOT_RUN")

    const continuationDoc = inventory([
      job("ci", [
        step("ci:cont", "echo line1\\"),
        step("ci:after", "pnpm test")
      ])
    ])
    const contPlan = Result.getOrThrow(
      planSteps(continuationDoc, true, { durations: { "ci:cont": 10, "ci:after": 10_000 } })
    )
    expect(contPlan.targets.map((target) => target.label)).toEqual(["ci-cont", "ci-after"])
  })
})

describe("rendering script and matrix boundaries", () => {
  it("renders an empty target selection without scheduling cache publication", () => {
    const doc = inventory([job("only", [step("only", "echo ok")])])
    const plan = Result.getOrThrow(planSteps(doc))
    const generated = Result.getOrThrow(
      renderFiles(doc, { ...plan, targets: [] }, undefined, () => planSteps(doc, false))
    )
    expect(packageTargetOrder(generated.find((file) => file.path === packagePath)!.content)).toEqual([])
    expect(generated.find((file) => file.path === workflowPath)!.content).not.toContain("cache-publish:")
  })

  it("preserves an empty command and every copy of an overlapping line beside a shared script", () => {
    const doc = inventory(["empty", "repeat", "shared"].map((name) => job(name, [step(name, `echo ${name}`)])))
    const plan = Result.getOrThrow(planSteps(doc))
    const line = "echo " + "x".repeat(60) + "\n"
    const shared = "echo " + "y".repeat(220) + "\n"
    const scripts = ["", line.repeat(4) + shared, shared]
    const targets = plan.targets.map((target, index) => ({ ...target, script: scripts[index]! }))
    const generated = Result.getOrThrow(renderFiles(doc, { ...plan, targets }, undefined, () => planSteps(doc, false)))
    const source = generated.find((file) => file.path === packagePath)!.content
    expect(source).toContain(`const _s0 = ${JSON.stringify(shared)}`)
    expect(source.match(/^  shell: .+$/gm)).toEqual([
      "  shell: \"\",",
      `  shell: [${JSON.stringify(line.repeat(4))}, _s0].join(""),`,
      "  shell: _s0,"
    ])
  })

  it("keeps unranked leg entries in order after scheduled work and publishes only ranked checks", () => {
    const doc = inventory(
      ["one", "two"].map((id) =>
        job(id, [step(id, `echo ${id}`, { inputs: ["src/**"], from: id })], { runsOn: "ubuntu-latest" })
      )
    )
    const plan = Result.getOrThrow(planSteps(doc))
    const [first, second] = plan.targets.map((target) => target.label)
    const labels = ["orphan-a", second!, "orphan-b", first!]
    const legs = [{ id: "1", runner: "ubuntu-latest", name: "", toolchains: [], labels }]
    const generated = Result.getOrThrow(renderFiles(doc, { ...plan, legs }, undefined, () => planSteps(doc, false)))
    const entries = generated.find((file) => file.path === legsPath)!.content
    expect(entries.trim().split("\n").slice(-4)).toEqual(
      [first, second, "orphan-a", "orphan-b"].map((name) => `1 //:${name}`)
    )
    const publish = generated.find((file) => file.path === workflowPath)!.content.split("  cache-publish:")[1]
    expect(publish).toContain(`'//:${first}' '//:${second}'`)
    expect(publish).not.toContain("orphan")
  })
})
