import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { argumentsFor, frameSegment } from "../../src/mcp/Server.vibe"
import { check } from "../replay/fuzz.ts"

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))
const bit = Arbitrary.schema(Schema.Boolean)

it("preserves complete request text across chunk cuts and drops only the overflowing line", () =>
  check(
    Arbitrary.all({
      id: Arbitrary.schema(Schema.String),
      padding: integer(-2, 2),
      cuts: Arbitrary.array(integer(0, 65536), { minLength: 2, maxLength: 8 }),
      terminate: bit
    }),
    121710,
    ({ id, padding, cuts, terminate }) => {
      const ping = JSON.stringify({ jsonrpc: "2.0", id: "🚦" + id, method: "ping" })
      const padded = ping.padEnd(65536 + padding)
      const lines = [ping, "", padded, ping, "a".repeat(65537), ping]
      const input = lines.join("\n") + (terminate ? "\n" : "")
      const boundaries = [...cuts, 65536, 65537, input.length - 1, input.length].sort((a, b) => a - b)
      let start = 0
      let pending: string | undefined = ""
      const received: Array<string> = []
      for (const end of boundaries) {
        const parts = input.slice(start, end).split("\n")
        start = end
        for (const [i, part] of parts.entries()) {
          const next = frameSegment(pending, part, i < parts.length - 1)
          if (next.frame !== undefined) received.push(next.frame)
          pending = next.pending
        }
      }
      const complete = terminate ? lines : lines.slice(0, -1)
      expect(received).toEqual(complete.map((line) => line.length <= 65536 ? line : ""))
      expect(pending).toBe(terminate ? "" : ping)
    }
  ))

it("binds permissions and exact argument vectors to the operation even with reordered and extra fields", () =>
  check(
    Arbitrary.all({
      jobs: integer(1, 32),
      commits: integer(1, 20),
      baseSize: integer(1, 121),
      fast: bit,
      background: bit,
      whatsabi: bit,
      run: integer(0, 65535),
      extra: Arbitrary.schema(Schema.String)
    }),
    121711,
    ({ jobs, commits, baseSize, fast, background, whatsabi, run, extra }) => {
      const id = run.toString(16).padStart(32, "a")
      const base = "origin/main".padEnd(baseSize, "z").slice(0, baseSize)
      const operations = [
        ["worktrees", {}, ["worktree", "list"], true],
        ["compare", { whatsabi }, whatsabi ? ["compare", "--whatsabi"] : ["compare"], true],
        ["report", { id: "list" }, ["report", "list", "--json"], true],
        ["report", { id }, ["report", id, "--json"], true],
        ["status", { id }, ["status", id, "--json"], true],
        ["stop", { id }, ["stop", id, "--json"], false],
        ["resume", { id }, ["resume", id, "--json"], false],
        ["check", { base, jobs, fast }, [
          "check",
          "--json",
          ...(fast ? ["--fast"] : []),
          "--jobs",
          String(jobs),
          "--base",
          base
        ], false],
        ["bench", { background, commits }, [
          "bench",
          "--json",
          "--commits",
          String(commits),
          ...(background ? ["--background"] : [])
        ], false]
      ] as const
      for (const [name, args, argv, readOnly] of operations) {
        const reversed = Object.fromEntries(Object.entries(args).reverse())
        expect(argumentsFor(name, reversed, true)).toEqual(argv)
        expect(argumentsFor(name, args, false)).toEqual(readOnly ? argv : undefined)
        expect(argumentsFor(name, { ...args, ["extra-" + extra]: true }, true)).toBeUndefined()
      }
      for (const action of ["stop", "resume", "status"]) {
        expect(argumentsFor(action, { id: "list" }, true)).toBeUndefined()
        expect(argumentsFor(action, { id: id.slice(1) }, true)).toBeUndefined()
      }
      expect(argumentsFor("check", { fast, jobs, base: base + "..next" }, true)).toBeUndefined()
    }
  ))
