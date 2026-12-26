import { describe, expect, it } from "vitest"
import { exitCodes, flags } from "../../src/contract/Command.vibe"
import { commandFixture, flagNames } from "./commandFixture.ts"
import { changed, snapshot } from "./repo.ts"

const { repo, ways } = commandFixture()
const commandNames = ["", "apply", "inventory", "replay"] as const

describe.each(Object.entries(ways))("smithers-ci %s", (_way, exec) => {
  describe.concurrent("contract 7: commands, flags and exit codes", () => {
    it("prints help for every command and exits 0", async () => {
      const help = await exec(["--help"], repo())
      expect(help.code).toBe(exitCodes.ok)
      for (const name of ["apply", "inventory", "replay"]) expect(help.stdout).toContain(name)
      // The default command's help lists its own flags; a flag of one command alone is in that command's help.
      for (const flag of flagNames) {
        const on: ReadonlyArray<string> = flags[flag].on
        expect(help.stdout.includes(`--${flag}`), `--${flag}`).toBe(on.includes(""))
      }
      expect(help.stdout).toContain("Writes nothing to the repository.")
      expect(help.stdout).toContain("How many past commits to replay. Default: 1.")
      expect(help.stdout).not.toContain("--version")
      expect(help.stdout).not.toContain("--completions")
    })

    for (const command of commandNames.filter((name) => name !== "")) {
      it(`lists exactly the flags of ${command} in its help`, async () => {
        const help = await exec([command, "-h"], repo())
        expect(help.code).toBe(exitCodes.ok)
        for (const flag of flagNames) {
          const on: ReadonlyArray<string> = flags[flag].on
          expect(help.stdout.includes(`--${flag}`), `--${flag}`).toBe(on.includes(command))
        }
      })
    }

    const refusals: ReadonlyArray<[string, ReadonlyArray<string>, string]> = [
      ["an unknown flag", ["--bogus"], "--bogus"],
      ["an unknown flag after a command", ["replay", "--bogus"], "--bogus"],
      ["an unknown command", ["deploy"], "deploy"],
      ["an extra argument", ["apply", "now"], "now"],
      ["--version, which contract 7 does not have", ["--version"], "--version"],
      ["--commits 0", ["--commits", "0"], "1 or more"],
      ["--commits that is not a number", ["--commits", "many"], "--commits"],
      ["--jobs 0", ["replay", "--jobs", "0"], "1 or more"],
      ["--stall-minutes 0", ["--stall-minutes", "0"], "a number of minutes above 0"],
      ["--reruns -1", ["--reruns", "-1"], "0 or more"],
      ["a --mode outside normal, fast and both", ["--mode", "slow"], "slow"],
      ["a --cache that is not a URL", ["--cache", "cache"], "http or https URL"],
      ["a --cache that is not http", ["apply", "--cache", "ftp://cache.example.invalid"], "http or https URL"],
      ["an empty --out", ["--out", ""], "a file path"],
      ["a --targets that names no pattern", ["replay", "--targets", " , "], "Smithers build patterns"]
    ]
    for (const [what, args, named] of refusals) {
      it(`exits 2 with one line on ${what}`, async () => {
        const root = repo()
        const before = snapshot(root)
        const outcome = await exec(args, root)
        expect(outcome.code).toBe(exitCodes.usage)
        expect(outcome.stdout).toBe("")
        expect(outcome.stderr).toContain(named)
        expect(outcome.stderr).toContain("smithers-ci --help")
        expect(outcome.stderr.trim().split("\n")).toHaveLength(1)
        expect(changed(before, snapshot(root))).toEqual([])
      })
    }
  })
})
