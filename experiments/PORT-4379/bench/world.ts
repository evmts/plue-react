/**
 * The world the three stacks act on: real files in a directory, and a ledger
 * standing in for services outside it. The ledger is the ground truth. It
 * records every call that really ran, survives a killed process, and is
 * written by the tools, never by a stack.
 *
 * Every wait is a real timer. One second of a real run is 3 ms here, so the
 * model's turn, 32 s on average in a recorded worker run, takes 96 ms.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Tool } from "../src/engine.ts"
import { NotApplied } from "../src/engine.ts"
import type { Footprint } from "../src/footprint.ts"
import { digest } from "../src/key.ts"

/** Milliseconds here for one second of a real run. */
export const second = 3

export interface Line {
  readonly tool: string
  readonly what: string
  readonly id: string
  readonly outcome: "ran" | "failed" | "model"
}

/** A number from 0 to 1 that depends only on the text, so every stack waits the same time for the same work. */
export const chance = (text: string): number => Number.parseInt(digest(text).slice(0, 8), 16) / 0xffffffff

export interface World {
  readonly dir: string
  readonly ledger: () => ReadonlyArray<Line>
  readonly read: (path: string) => string
  readonly write: (path: string, text: string) => void
  readonly tools: (options?: ToolOptions) => ReadonlyArray<Tool>
  /** Wraps a scripted author as the model: it takes time, and the ledger counts it. */
  readonly model: (
    author: (context: ReadonlyArray<string>) => string,
    ms?: (goal: string, draw: string) => number
  ) => (context: ReadonlyArray<string>) => Promise<string>
}

export interface ToolOptions {
  /** `tool what` lines that fail, and how many times. */
  readonly failing?: Readonly<Record<string, number>>
  /** What `score` prints, which is part of its declaration: changing it is a changed tool. */
  readonly score?: string
  /** Leave every footprint out, or have `write` claim it writes somewhere else. */
  readonly footprints?: "honest" | "none" | "lying"
  readonly ms?: number
}

export const sleep = (ms: number): Promise<void> => ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms))

/** `draw` picks another set of waits: the same for every stack, different from draw to draw. */
export const open = (dir: string, draw = ""): World => {
  mkdirSync(dir, { recursive: true })
  const ledgerPath = join(dir, "ledger.jsonl")
  const ledger = (): ReadonlyArray<Line> =>
    existsSync(ledgerPath)
      ? readFileSync(ledgerPath, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))
      : []
  const record = (line: Line): void => appendFileSync(ledgerPath, `${JSON.stringify(line)}\n`)
  const at = (path: string): string => join(dir, "files", path)
  const read = (path: string): string => existsSync(at(path)) ? readFileSync(at(path), "utf8") : ""
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(at(path)), { recursive: true })
    writeFileSync(at(path), text)
  }
  return {
    dir,
    ledger,
    read,
    write,
    model: (author, ms = () => 32 * second) => async (context) => {
      record({ tool: "model", what: context[0] ?? "", id: "", outcome: "model" })
      await sleep(ms(context[0] ?? "", draw))
      return author(context)
    },
    tools: ({ failing = {}, footprints = "honest", ms = 0.8 * second, score = "v1" } = {}) => {
      const tool = (
        name: string,
        effects: (payload: any) => Footprint,
        act: (payload: any) => unknown,
        wait: (what: string) => number = () => ms,
        description = name
      ): Tool => ({
        name,
        description,
        capabilities: [`tool:${name}`],
        effects: footprints === "none" ? undefined : effects,
        run: async (payload, { id }) => {
          const what = Object.values(payload).join(" ").slice(0, 200)
          await sleep(wait(what))
          const line = `${name} ${what}`
          const already = ledger().filter((one) => one.outcome === "failed" && `${one.tool} ${one.what}` === line).length
          if (already < (failing[line] ?? 0)) {
            record({ tool: name, what, id, outcome: "failed" })
            throw new NotApplied("connection reset")
          }
          const answer = act(payload)
          record({ tool: name, what, id, outcome: "ran" })
          return answer
        }
      })
      const file = (path: string): string => `/files/${path}`
      return [
        tool("read", ({ path }) => ({ reads: [file(path)], writes: [], tier: "sealed" }), ({ path }) => read(path)),
        tool(
          "write",
          ({ path }) => ({ reads: [], writes: [footprints === "lying" ? "/elsewhere" : file(path)], tier: "compensable" }),
          ({ path, text }) => write(path, text)
        ),
        tool(
          "append",
          ({ path }) => ({ reads: [file(path)], writes: [file(path)], tier: "compensable" }),
          ({ path, text }) => write(path, `${read(path)}${text}\n`)
        ),
        // Outside services that ignore idempotency ids, as most mail servers do.
        tool("mail", ({ to }) => ({ reads: [], writes: [`/mail/${to}`], tier: "irreversible" }), () => "sent"),
        tool("publish", ({ tag }) => ({ reads: [], writes: [`/registry/${tag}`], tier: "irreversible" }), () => "published"),
        // Checks take from 0.5 to 10 s of real time, depending on what they check.
        tool(
          "check",
          ({ path }) => ({ reads: [file(path)], writes: [], tier: "sealed" }),
          ({ path }) => read(path).includes("draft") ? "too rough" : "good",
          (what) => ms * (0.6 + 12 * chance(draw + what) ** 3)
        ),
        tool(
          "score",
          ({ path }) => ({ reads: [file(path)], writes: [], tier: "sealed" }),
          ({ path }) => `${score}:${read(path).length}`,
          undefined,
          `Score a file, ${score}`
        )
      ]
    }
  }
}
