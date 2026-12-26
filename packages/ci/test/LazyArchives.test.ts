import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { parse } from "yaml"
import type { Ci } from "../src/contract/Inventory.vibe"
import { files } from "../src/generate/index.vibe"

const launchCommand = /"\$RUNNER_TEMP\/smithers-cli\/node" [^\n]*?--cache-dir "[^"]*"/

it("stages immutable archives separately and accepts only the requested digest", () => {
  const doc = {
    version: 1,
    repository: "example/repo",
    commit: "a".repeat(40),
    toolchains: [{
      name: "cache",
      source: ".github/workflows/ci.yml",
      action: "actions/cache@" + "c".repeat(40)
    }],
    jobs: [{
      id: "test",
      source: "github-actions",
      file: ".github/workflows/ci.yml",
      name: "test",
      needs: [],
      triggers: ["push"],
      matrix: [],
      unsupported: [],
      steps: [{ id: "test:1", command: "echo ok", cwd: "", env: { SMITHERS_CI_LAZY_ARCHIVES: "true" }, secrets: [] }]
    }]
  } as unknown as Ci
  const output = Effect.runSync(files(doc))
  const steps = parse(output.find((file) => file.path.endsWith(".yml"))!.content).jobs.ci.steps as Array<{
    uses?: string
    id?: string
    run?: string
    name?: string
    with?: { path?: string }
  }>
  expect(steps.some((s) => s.with?.path?.includes("archive-index"))).toBe(true)
  expect(steps.some((s) => s.with?.path?.includes("/kept"))).toBe(false)
  const pin = "c".repeat(40)
  expect(steps.map((s) => s.uses).filter((uses) => uses?.startsWith("actions/cache"))).toEqual([
    `actions/cache@${pin}`,
    `actions/cache/restore@${pin}`,
    `actions/cache/save@${pin}`
  ])
  const stage = steps.find((s) => s.id === "stage")!.run!
  const inspect = steps.find((s) => s.id === "inspect")!.run!
  const verify = steps.find((s) => s.name?.startsWith("Verify requested"))!.run!
  const cwd = mkdtempSync(join(tmpdir(), "smthrs-payload-"))
  const state = join(cwd, "smithers-ci")
  const root = join(state, "kept")
  const name = "a".repeat(32) + "-" + "1".repeat(64)
  const run = (script: string, command = "true") => {
    const output = join(cwd, "out")
    writeFileSync(output, "")
    execFileSync("bash", ["-eo", "pipefail", "-c", script.replace(launchCommand, command)], {
      cwd,
      env: { ...process.env, RUNNER_TEMP: cwd, GITHUB_OUTPUT: output }
    })
    return readFileSync(output, "utf8").trim()
  }
  try {
    mkdirSync(root, { recursive: true })
    for (const ext of [".json", ".tar", ".machine.tar"]) writeFileSync(join(root, name + ext), ext)
    const saved = run(stage)
    expect(saved).toMatch(/^d0=[a-f0-9]{64}$/)
    expect(run(stage)).toBe("")
    rmSync(root, { recursive: true })
    expect(run(inspect)).toBe("")
    expect(() => run(inspect, "false")).toThrow()
    const request = "bash -c 'echo \"[\\\"" + name + "\\\"]\" > smithers-ci/archive-request; exit 1'"
    expect(run(inspect, request)).toBe("defer=true\n" + saved)
    run(verify)
    expect(readFileSync(join(root, name + ".tar"), "utf8")).toBe(".tar")
    rmSync(root, { recursive: true })
    writeFileSync(join(state, "payloads", saved.slice(3), name + ".tar"), "changed")
    run(verify)
    expect(existsSync(join(root, name + ".tar"))).toBe(false)
    writeFileSync(join(state, "archive-index", name), saved.slice(3))
    rmSync(join(state, "payloads"), { recursive: true })
    run(verify, "touch rebuilt")
    expect(existsSync(join(cwd, "rebuilt"))).toBe(true)
    expect(() => run(verify, "false")).toThrow()
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

it("requests no more than eight known archives and rebuilds excess or evicted outputs", () => {
  const doc = {
    version: 1,
    repository: "example/many",
    commit: "a".repeat(40),
    toolchains: [],
    jobs: [{
      id: "many",
      source: "github-actions",
      file: ".github/workflows/ci.yml",
      name: "many",
      needs: [],
      triggers: ["push"],
      matrix: [],
      unsupported: [],
      steps: Array.from({ length: 9 }, (_, index) => ({
        id: `many:${index}`,
        command: `echo ${index}`,
        cwd: "",
        env: { SMITHERS_CI_LAZY_ARCHIVES: "true" },
        secrets: []
      }))
    }]
  } as unknown as Ci
  const output = Effect.runSync(files(doc))
  const steps = parse(output.find((file) => file.path.endsWith(".yml"))!.content).jobs.ci.steps as Array<{
    id?: string
    uses?: string
    run?: string
    name?: string
  }>
  expect(steps.filter((step) => step.uses?.startsWith("actions/cache/restore@"))).toHaveLength(8)
  expect(steps.filter((step) => step.uses?.startsWith("actions/cache/save@"))).toHaveLength(8)
  const inspect = steps.find((step) => step.id === "inspect")!.run!
  const verify = steps.find((step) => step.name?.startsWith("Verify requested"))!.run!
  const cwd = mkdtempSync(join(tmpdir(), "smthrs-many-payloads-"))
  const state = join(cwd, "smithers-ci")
  const requests = join(state, "archive-request")
  const index = join(state, "archive-index")
  const out = join(cwd, "outputs")
  const names = Array.from({ length: 9 }, (_, i) => "a".repeat(32) + "-" + String(i).repeat(64))
  const keys = names.map((name) => name.slice(-64))
  const run = (script: string, command: string) =>
    execFileSync("bash", ["-eo", "pipefail", "-c", script.replace(launchCommand, command)], {
      cwd,
      env: { ...process.env, RUNNER_TEMP: cwd, GITHUB_OUTPUT: out }
    })
  try {
    mkdirSync(index, { recursive: true })
    for (const [i, name] of names.entries()) writeFileSync(join(index, name), keys[i]!)
    for (const count of [0, 1, 8, 9]) {
      const wanted = names.slice(0, count)
      writeFileSync(out, "")
      writeFileSync(join(cwd, "wanted.json"), JSON.stringify(wanted))
      run(inspect, "bash -c 'cp wanted.json smithers-ci/archive-request; exit 1'")
      expect(readFileSync(out, "utf8").trim().split("\n")).toEqual([
        "defer=true",
        ...keys.slice(0, Math.min(count, 8)).map((key, slot) => `d${slot}=${key}`)
      ])
      run(verify, `touch rebuilt-${count}`)
      expect(existsSync(join(cwd, `rebuilt-${count}`))).toBe(true)
      expect(JSON.parse(readFileSync(requests, "utf8"))).toEqual(wanted)
      rmSync(requests)
      for (const [i, name] of wanted.entries()) {
        expect(existsSync(join(index, name))).toBe(i >= 8)
        writeFileSync(join(index, name), keys[i]!)
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
