/**
 * Compare the applied command with a clean shell at the very same checkout.
 * The shard depends on a run id that is never printed or written by the step.
 */
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { bin, commit, git, head, observes, remove, spawn, temporary } from "./repo.ts"

const smthrs = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))

it.skipIf(!observes)("invalidates an applied check when an external script chooses a shard by run id", async () => {
  const root = temporary("run-id")
  const state = temporary("run-id-cache")
  try {
    git(root, "init", "--quiet", "--initial-branch=main")
    commit(root, "base", {
      ".github/workflows/ci.yml": `on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: sh ./run-id.sh
`,
      "run-id.sh": "test \"$((GITHUB_RUN_ID % 2))\" = 0\n"
    })
    const applied = await spawn(bin, ["apply"], root)
    expect(applied.code, applied.stderr).toBe(0)
    commit(root, "apply")
    const sha = head(root)
    const verify = async (id: string, status: string) => {
      const env = {
        ...process.env,
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: id,
        GITHUB_RUN_NUMBER: "1",
        GITHUB_RUN_ATTEMPT: "1"
      }
      const clean = spawnSync("sh", ["./run-id.sh"], { cwd: root, env, encoding: "utf8" })
      expect(clean.stdout + clean.stderr).toBe("")
      expect(clean.status).toBe(status === "failed" ? 1 : 0)
      const result = await spawn(smthrs, ["ci", "//...", "--format", "json", "--cache-dir", state], root, env)
      expect(result.code, result.stdout + result.stderr).toBe(clean.status)
      if (status === "failed") {
        expect(JSON.parse(result.stdout)).toMatchObject({ code: "targets_failed", message: "1 of 1 targets failed" })
        return
      }
      const report = JSON.parse(result.stdout) as {
        readonly results: ReadonlyArray<{ readonly status: string; readonly notReused?: string }>
      }
      expect(report.results.map((target) => target.status), result.stdout).toEqual([status])
      return report.results[0]?.notReused
    }
    await verify("78100233490", "ran")
    await verify("78100233490", "hit")
    await verify("78100233491", "failed")
    expect(await verify("78100233492", "ran")).toBe("the variable GITHUB_RUN_ID has another value")
    expect(head(root)).toBe(sha)
  } finally {
    remove(root)
    remove(state)
  }
}, 540_000)
