import * as Schema from "effect/Schema"
import { afterAll, describe, expect, it } from "vitest"
import { type commands, exitCodes, flags } from "../../src/contract/Command.vibe"
import type { GeneratedFile } from "../../src/contract/Parts.vibe"
import { type fullDisk, inProcess } from "./inProcess.vibe"
import { parts } from "./parts.vibe"
import { type Outcome, program, recorder, remove, repository, spawn, temporary } from "./repo.ts"

/** Read literal and shared script fragments without evaluating the generated declaration. */
export const stepScripts = (source: string) => {
  const shared = new Map(
    [...source.matchAll(/^const (_s\d+) = (".*")$/gm)].map(([, name, value]) =>
      [name!, JSON.parse(value!) as string] as const
    )
  )
  return [...source.matchAll(/^const (step\d+) = [\s\S]*?^\}\)$/gm)].map(([step]) => {
    const expression = /^\s*shell: (.+),$/m.exec(step)?.[1]
    if (expression === undefined) throw new Error("Missing step shell")
    const parts = expression.startsWith("[") ? expression.slice(1, -"].join(\"\")".length) : expression
    const fragments = parts.match(/"(?:[^"\\]|\\.)*"|_s\d+/g) ?? []
    const expected = fragments.length === 1 ? fragments[0] : `[${fragments.join(", ")}].join("")`
    if (expression !== expected) throw new Error("Unexpected generated shell expression")
    const shell = fragments.map((part) => {
      if (part.startsWith("\"")) return JSON.parse(part) as string
      const value = shared.get(part)
      if (value === undefined) throw new Error(`Unknown shell fragment ${part}`)
      return value
    }).join("")
    return { step, shell }
  })
}

export const decode = <S extends Schema.Top>(schema: S, stdout: string) =>
  Schema.decodeUnknownSync(schema as never)(JSON.parse(stdout)) as S["Type"]

export const pathsOf = (files: ReadonlyArray<GeneratedFile>): ReadonlyArray<string> =>
  files.map((file) => file.path).sort()

type Chosen = typeof parts

export const flagNames = Object.keys(flags) as ReadonlyArray<keyof typeof flags>
const sample = (flag: keyof typeof flags, out: string): ReadonlyArray<string> =>
  ({
    commits: ["--commits", "2"],
    mode: ["--mode", "fast"],
    jobs: ["--jobs", "3"],
    cache: ["--cache", "https://cache.example.invalid"],
    job: ["--job", "justfile:test"],
    variant: ["--variant", "node=22", "--job", "justfile:test", "--no-apply-check"],
    targets: ["--targets", "//packages/ci/..."],
    out: ["--out", out],
    json: ["--json"],
    "allow-root": ["--allow-root"],
    check: ["--check"],
    "allow-docker": ["--allow-docker"],
    "no-trial": ["--no-trial"],
    "no-apply-check": ["--no-apply-check"],
    cold: ["--cold"],
    reruns: ["--reruns", "3"],
    "stall-minutes": ["--stall-minutes", "5"]
  })[flag]

// Give each command its own file so Vitest can distribute the real CLI
// launches across workers and Smithers can schedule them independently.
// Keep the temporary home and cleanup local to the file that owns them.
export const commandFixture = () => {
  const made: Array<string> = []
  const keep = (path: string): string => {
    made.push(path)
    return path
  }
  afterAll(() => made.forEach(remove))

  /** No judge key and an empty home: no signed-in model either, so a judgment fails `model-unavailable`. */
  const environment = { HOME: keep(temporary("home")), PATH: process.env["PATH"] }

  const repo = (subjects?: ReadonlyArray<string>): string => keep(repository(subjects))
  const scratch = (): string => keep(temporary("scratch"))

  const runIn = async (args: ReadonlyArray<string>, root: string, chosen: Chosen, faulty?: typeof fullDisk) => {
    const sink = recorder()
    const code = await inProcess(args, root, chosen, sink.service as never, environment, faulty)
    return { code, stdout: sink.stdout(), stderr: sink.stderr() } satisfies Outcome
  }

  const ways = {
    "in process": (args: ReadonlyArray<string>, root: string): Promise<Outcome> => runIn(args, root, parts),
    "as a process": (args: ReadonlyArray<string>, root: string): Promise<Outcome> => spawn(program, args, root)
  }

  const flagsFor = (command: keyof typeof commands, exec: typeof ways["in process"]) => {
    describe.concurrent("contract 7: commands, flags and exit codes", () => {
      for (const flag of flagNames) {
        const on: ReadonlyArray<string> = flags[flag].on
        const accepted = on.includes(command)
        const where = command === "" ? "the default command" : command
        it(`${accepted ? "accepts" : "refuses with exit 2"} --${flag} on ${where}`, async () => {
          const args = [...(command === "" ? [] : [command]), ...sample(flag, `${scratch()}/report.html`)]
          // apply JSON is a preview. Refusal without --check is exercised by apply.test.ts.
          if (command === "apply" && flag === "json") args.push("--check")
          const outcome = await exec(args, repo())
          // A fresh repository has none of the generated files, so the check finds them missing.
          if (accepted) {
            expect(outcome.code, outcome.stderr).toBe(args.includes("--check") ? exitCodes.mismatch : exitCodes.ok)
          } else {
            expect(outcome.code).toBe(exitCodes.usage)
            expect(outcome.stdout).toBe("")
            expect(outcome.stderr).toContain(`--${flag}`)
            expect(outcome.stderr.trim().split("\n")).toHaveLength(1)
          }
        })
      }
    })
  }

  return { environment, flagsFor, keep, repo, runIn, scratch, ways }
}
