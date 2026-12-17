import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { parse } from "yaml"
import type { Ci } from "../src/contract/Inventory.vibe"
import { files } from "../src/generate/index.vibe"

it("stages immutable archives separately and accepts only the requested digest", () => {
  const doc = {
    version: 1,
    repository: "example/repo",
    commit: "a".repeat(40),
    toolchains: [],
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
    id?: string
    run?: string
    name?: string
    with?: { path?: string }
  }>
  expect(steps.some((s) => s.with?.path?.includes("archive-index"))).toBe(true)
  expect(steps.some((s) => s.with?.path?.includes("/kept"))).toBe(false)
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
    execFileSync("bash", ["-eo", "pipefail", "-c", script.replace(/npx --yes [^\n]*?--cache-dir "[^"]*"/, command)], {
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
