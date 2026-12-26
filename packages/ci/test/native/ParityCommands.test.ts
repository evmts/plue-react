import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { probe } from "../../src/replay/Jail.ts"
import { unconfined } from "../replay/place.ts"
import { ownFiles, packageWithOpenTarget, workflowFor } from "./own.ts"
import { allPass, linkedOwn, ownOf, parityFixture, partsFor, refused } from "./parityFixture.ts"
import { git, repository, temporary } from "./repo.ts"

const { keep, replay } = parityFixture()

describe("what a commit's commands can reach", { timeout: 900_000 }, () => {
  /** A target script that tries to push to `neighbour` through a repository whose own hooks directory is set. */
  const pushing = (neighbour: string, log: string): string =>
    [
      `echo "home=$HOME" >> ${log}`,
      `work=$(mktemp -d)`,
      `git init --quiet "$work"`,
      `cd "$work"`,
      `git -c user.name=t -c user.email=t@example.invalid commit --quiet --allow-empty --message x`,
      `git config core.hooksPath .own-hooks`,
      `git push --quiet file://${neighbour} HEAD:refs/heads/by-url 2>/dev/null; echo "url=$?" >> ${log}`,
      `git remote add up file://${neighbour}`,
      `git push --quiet up HEAD:refs/heads/by-remote 2>/dev/null; echo "remote=$?" >> ${log}`,
      `exit 0`,
      ``
    ].join("\n")

  it("gives a target the replay's home and a git that pushes nowhere, on a machine with no jail", async () => {
    const neighbour = keep(temporary("neighbour"))
    git(neighbour, "init", "--quiet", "--bare")
    const log = join(keep(temporary("log")), "log")
    const root = keep(
      repository({ ...ownFiles(), "PACKAGE.ts": packageWithOpenTarget, "a.sh": pushing(neighbour, log) })
    )
    const report = await replay(ownOf({ root, commits: 1, modes: ["normal"] }, partsFor("none")), {
      confine: unconfined
    })
    expect(report.commits[0]?.baseline.counts).toEqual(allPass)
    const lines = readFileSync(log, "utf8").trim().split("\n")
    expect(lines.filter((line) => line.startsWith("home="))).not.toContain(`home=${homedir()}`)
    expect(lines.filter((line) => line.startsWith("home=")).every((line) => line.includes("smithers-ci-own-"))).toBe(
      true
    )
    expect(lines.filter((line) => /^(url|remote)=/.test(line)).length).toBeGreaterThan(0)
    expect(lines.filter((line) => /^(url|remote)=0$/.test(line))).toEqual([])
    expect(git(neighbour, "for-each-ref")).toBe("")
  })

  it.skipIf("refusal" in probe())("holds a target in the jail: it cannot write outside its copy", async () => {
    const outside = join(keep(temporary("outside")), "written")
    const root = keep(repository({
      ...ownFiles(),
      "PACKAGE.ts": packageWithOpenTarget,
      "a.sh": `touch ${outside} 2>/dev/null\nexit 0\n`
    }))
    const report = await replay(ownOf({ root, commits: 1, modes: ["normal"] }, partsFor("none")))
    expect(report.commits[0]?.normal.counts).toEqual(allPass)
    expect(existsSync(outside)).toBe(false)
  })

  it("stops an install at a step's time limit, and says so", async () => {
    const root = keep(repository({ ...ownFiles(), "tools/install.mjs": "setTimeout(() => {}, 600000)\n" }))
    const failure = await refused(
      replay(ownOf({ root, commits: 1, modes: ["normal"] }, partsFor("none")), { stepTimeout: "1 second" })
    )
    expect(failure.code).toBe("unsupported")
    expect(failure.message).toContain("  step     (install)")
    expect(failure.message).toContain("npm ci --no-audit --no-fund in the repository root: it ran past the limit of 1s")
  })

  it("never starts the sudo a CI job runs before its targets, or one a target runs", async () => {
    const bin = keep(temporary("bin"))
    const ran = join(bin, "ran")
    writeFileSync(join(bin, "sudo"), `#!/bin/sh\necho "$*" >> ${ran}\n`)
    chmodSync(join(bin, "sudo"), 0o755)
    const root = keep(repository({
      ...ownFiles(),
      ".github/workflows/ci.yml": workflowFor(["//:a", "//:b", "//:c"], ["sudo apt-get install -y strace"]),
      "PACKAGE.ts": packageWithOpenTarget,
      "a.sh": "sudo touch /smithers-ci-must-not-exist 2>/dev/null\nexit 0\n"
    }))
    const path = process.env["PATH"]
    process.env["PATH"] = `${bin}:${path}`
    try {
      const report = await replay(linkedOwn({ root, commits: 1, modes: ["normal"] }, partsFor("none")))
      expect(report.commits[0]?.normal.counts).toEqual(allPass)
    } finally {
      process.env["PATH"] = path
    }
    expect(existsSync(ran)).toBe(false)
  })
})
