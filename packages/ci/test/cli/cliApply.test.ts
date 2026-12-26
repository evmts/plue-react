import { describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { writtenFiles } from "../../src/contract/Parts.vibe"
import { commandFixture, pathsOf } from "./commandFixture.ts"
import { generated } from "./inProcess.vibe"
import { parts } from "./parts.vibe"
import { changed, read, snapshot } from "./repo.ts"

const { environment, flagsFor, repo, ways } = commandFixture()

describe.each(Object.entries(ways))("smithers-ci %s", (_way, exec) => {
  flagsFor("apply", exec)

  describe.concurrent("apply", () => {
    it("writes exactly the generated files", async () => {
      const root = repo()
      const files = writtenFiles(await generated(root, parts, environment, "https://cache.example.invalid"))
      expect(files.find((file) => file.path.endsWith("smithers-ci.yml"))?.content).toContain("cache.example.invalid")
      const before = snapshot(root)
      const outcome = await exec(["apply", "--cache", "https://cache.example.invalid"], root)
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      expect(files.length).toBeGreaterThan(0)
      expect(changed(before, snapshot(root))).toEqual([...pathsOf(files)].sort())
      for (const file of files) expect(read(`${root}/${file.path}`)).toBe(file.content)
      for (const file of files) expect(outcome.stdout).toContain(`wrote ${file.path}\n`)
      expect(outcome.stdout).not.toContain(".gitignore")
      expect(outcome.stdout).toContain(`smithers-ci: wrote ${files.length} files`)
      // A second apply writes the same files over its own and has nothing to add to .gitignore.
      const applied = snapshot(root)
      const again = await exec(["apply", "--cache", "https://cache.example.invalid"], root)
      expect(again.code, again.stderr).toBe(exitCodes.ok)
      expect(again.stdout).not.toContain(".gitignore")
      expect(again.stdout).toContain(`smithers-ci: wrote ${files.length} files`)
      expect(changed(applied, snapshot(root))).toEqual([])
    })
  })
})
