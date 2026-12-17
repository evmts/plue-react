import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// Check the default independently from the published quickstart pin.
describe.runIf(process.env["SMITHERS_CI_PUBLISHED"] === "1")("bunx smithers-ci from npm", () => {
  it.each(["smithers-ci", "smithers-ci@1.0.0-rc.23"])("%s prints its help in an empty directory", (name) => {
    const directory = mkdtempSync(join(tmpdir(), "smithers-ci-registry-"))
    try {
      const result = spawnSync("bunx", [name, "--help"], { cwd: directory, encoding: "utf8" })
      expect(result.stderr).not.toContain("error:")
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("smithers-ci <subcommand>")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
