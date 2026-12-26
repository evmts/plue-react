import { describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { commandFixture, decode } from "./commandFixture.ts"

const { flagsFor, repo, ways } = commandFixture()

describe.each(Object.entries(ways))("smithers-ci %s", (_way, exec) => {
  flagsFor("replay", exec)

  describe.concurrent("replay", () => {
    it("prints the replay report", async () => {
      const outcome = await exec(["replay", "--commits", "1"], repo())
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      expect(outcome.stdout).toContain("1 commit · 0 mismatches")
      expect(outcome.stdout).not.toContain("apply would write")
    })

    it("prints the document with --json and exits 1 on a mismatch", async () => {
      const outcome = await exec(["replay", "--json"], repo(["only [mismatch]"]))
      expect(outcome.code).toBe(exitCodes.mismatch)
      expect(decode(ReplayReport, outcome.stdout).mismatches).toBe(1)
      expect(decode(ReplayReport, outcome.stdout).comparison).toBeNull()
    })
  })
})
