import { readdirSync } from "node:fs"
import { afterAll, expect, it } from "vitest"
import { bin, remove, spawnWith, temporary } from "./repo.ts"

const outside = temporary("help")
const state = temporary("help-state")
afterAll(() => {
  remove(outside)
  remove(state)
})

// Use the real executable outside a checkout. In particular, --background
// must never queue a request or initialize the private state directory here.
const commands = [
  [[], "Local tools"],
  [["bench"], "bench --background"],
  [["bench", "--background"], "--commits 1..100"],
  [["status"], "status ID"],
  [["report"], "report list"],
  [["stop"], "stop ID"],
  [["resume"], "resume ID"],
  [["compare"], "compare [--whatsabi]"],
  [["check"], "check [--base"],
  [["predict"], "predict <train"],
  [["worktree"], "worktree create"],
  [["sandbox"], "sandbox start"],
  [["mcp"], "mcp [--allow-run]"]
] as const

for (const [command, expected] of commands) {
  it(`prints the same help on stdout for both spellings of smithers-ci ${command.join(" ")}`, async () => {
    const run = (flag: string) => spawnWith(bin, [...command, flag], outside, { XDG_STATE_HOME: state })
    const help = await run("--help")
    expect(help).toEqual({ code: 0, stderr: "", stdout: expect.stringContaining(expected) })
    expect(await run("-h")).toEqual(help)
    expect(readdirSync(state)).toEqual([])
    expect(readdirSync(outside)).toEqual([])
  })
}

it("leaves a nested --help after the sandbox command separator alone", async () => {
  const result = await spawnWith(bin, ["sandbox", "exec", "view", "--", "node", "--help"], outside, {
    XDG_STATE_HOME: state
  })
  expect(result.code).toBe(2)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("smithers-ci:")
})

it("keeps stdout empty when recorder validation rejects either help flag", async () => {
  for (const flag of ["--help", "-h"]) {
    const result = await spawnWith(bin, [flag], outside, { SMTHRS_OBSERVE_WITH: "unrecognized" })
    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("SMTHRS_OBSERVE_WITH must be")
    expect(result.stderr).not.toContain("unrecognized")
  }
})
