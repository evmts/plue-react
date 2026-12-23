import { mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { bin, commit, git, head, hostRunner, remove, spawn, temporary } from "./repo.ts"

const made: Array<string> = []
afterAll(() => {
  for (const path of made) remove(path)
})

describe("a replay's temporary directory", () => {
  it("is never under a directory a tool skips a project's own configuration under", async () => {
    // Biome 2.6.6 skips every nested biome.json of a project under a directory named .cache, so a lint the CI passes
    // would fail in a replay whose checkouts are there. Only reject a path if replay would actually use it.
    const root = temporary("skipped-repo")
    const outside = temporary("skipped-tmp")
    made.push(root, outside)
    git(root, "init", "--quiet", "--initial-branch=main")
    commit(root, "first", {
      ".github/workflows/ci.yml":
        `on: push\njobs:\n  a:\n    runs-on: ${hostRunner}\n    steps:\n      - run: echo ok\n`
    })
    const under = join(outside, ".cache", "tmp")
    mkdirSync(under, { recursive: true })
    const outcome = await spawn(bin, ["replay", "--commits", "1", "--json"], root, { ...process.env, TMPDIR: under })
    if (process.platform === "darwin") {
      // This deeply nested path cannot fit the macOS planner socket. Replay uses /private/tmp.
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      expect(JSON.parse(outcome.stdout)).toMatchObject({
        commits: [{ commit: head(root), baseline: { ok: true }, normal: { ok: true } }],
        mismatches: 0
      })
    } else {
      expect(outcome.code).toBe(exitCodes.unsupported)
      expect(outcome.stderr).toContain(
        `is under a directory named .cache, where tools such as Biome skip a project's own configuration files, so a ` +
          `check the CI passes could fail here. Set TMPDIR to a directory with no part named .cache, .git, .hg, ` +
          `.output, .svn, .yarn, node_modules.`
      )
    }
    // It left no directory of its own behind.
    expect(readdirSync(under).filter((name) => name.startsWith("smithers-ci-") || name.startsWith("sci-"))).toEqual([])
  })
})
