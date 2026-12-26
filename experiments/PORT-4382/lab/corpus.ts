/**
 * Recorded agent runs, written back out as replies.
 *
 * `test/fixtures/r97Journals.json` in the harness package holds 45 real
 * SWE-bench runs: for each frame, which flows its cell called, in order, with
 * what input. It does not hold the cells' source or any duration. So the call
 * sequence and inputs here are the recording's; the program around them, the
 * text around that, and every wait are this lab's, and `Style` says which way.
 */
import { readFileSync } from "node:fs"
import * as Machine from "./machine.ts"
import type * as Time from "./time.ts"
import * as Writer from "./writer.ts"

interface Call {
  readonly flow: string
  readonly input?: Readonly<Record<string, unknown>>
}

interface Recorded {
  readonly instance: string
  readonly frames: ReadonlyArray<{ readonly calls: ReadonlyArray<Call>; readonly mutated: boolean }>
}

/** How the recorded calls are written as a program. */
export type Style =
  /** One `await` per line, as the contract's worked example shows. */
  | "awaits"
  /** Neighbouring reads and searches in one `Promise.all`: a model that never misses the chance. */
  | "fanned"
  /** Every read after a search takes its path out of that search's answer. */
  | "chained"

/** One run, ready to drive. */
export interface Script {
  readonly instance: string
  readonly replies: ReadonlyArray<string>
  readonly calls: number
  readonly machine: (latency: Machine.Latency, time: Time.Time) => Machine.Machine
}

const fixture = new URL(
  "../../../packages/smithers/agent/harness/test/fixtures/r97Journals.json",
  import.meta.url
)

/** The recorded runs. */
export const recorded = (): ReadonlyArray<Recorded> =>
  (JSON.parse(readFileSync(fixture, "utf8")) as { journals: ReadonlyArray<Recorded> }).journals

/** Tokens of text the model shows per frame: prose, code and all. See README, "Inputs". */
export const visibleTokens = 600

const reads = new Set(["read", "grep", "glob", "ls"])
const searches = new Set(["grep", "glob"])
/** Commands that run a test suite take ten seconds more; the rest a third of one. */
const isSuite = (command: string) => /pytest|\btox\b|runtests|\btest/.test(command)

const prose = "The failure is narrow enough to check directly, so I will gather what the next step needs and compare it. "
const filler = (name: string, at: number) =>
  `console.log("result ${at}", JSON.stringify(${name}).split("\\\\n").filter((line) => line.length > 0).slice(0, 40).join(" | "))\n`

/** Fits text to a length by repeating it. */
const fill = (unit: string, chars: number) =>
  chars <= 0 ? "" : unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)

/** Writes one recorded run as replies in one style. */
export const script = (run: Recorded, style: Style): Script => {
  const files: Record<string, string> = {}
  const commands: Record<string, Machine.Command> = {}
  let calls = 0
  let name = 0
  const replies = run.frames.map((frame) => {
    const blocks: Array<string> = []
    const names: Array<string> = []
    // The recording says a frame's tree moved, not which command moved it.
    // Without an edit to blame, the frame's last command is.
    const edited = frame.calls.some((call) => !reads.has(call.flow) && call.flow !== "bash" && call.flow !== "test")
    const culprit = frame.mutated && !edited ? frame.calls.findLastIndex((call) => call.flow === "bash") : -1
    let search: string | undefined
    let batch: Array<{ readonly name: string; readonly code: string }> = []
    const flush = () => {
      if (batch.length === 1) blocks.push(`const ${batch[0]!.name} = await ${batch[0]!.code}`)
      if (batch.length > 1) {
        blocks.push(
          `const [${batch.map((entry) => entry.name).join(", ")}] = await Promise.all([\n${
            batch.map((entry) => `  ${entry.code}`).join(",\n")
          }\n])`
        )
      }
      batch = []
    }
    frame.calls.forEach((call, at) => {
      calls++
      const bound = `r${name++}`
      names.push(bound)
      // The recording leaves out what an edit was given, and what a refused call was.
      let input = JSON.stringify(call.input ?? (reads.has(call.flow) ? {} : { path: "src/edited.py" }))
      if (call.flow === "bash" || call.flow === "test") {
        const command = `${String(call.input?.command ?? call.input?.script ?? "test")} #${name}`
        const writes = at === culprit ? ["*"] : []
        commands[command] = { ms: call.flow === "test" || isSuite(command) ? 10_000 : 300, writes }
        input = JSON.stringify({ ...call.input, command })
      }
      const path = call.input?.path
      if (call.flow === "read" && typeof path === "string") {
        files[path] = `text of ${path}\n`
        if (style === "chained" && search !== undefined) {
          input = `{ ...${JSON.stringify({ ...call.input, path: undefined })}, path: ${search}.matches.find((m) => m.file === ${
            JSON.stringify(path)
          }).file }`
        }
      }
      const code = `ctx.call(${JSON.stringify(call.flow)}, ${input})`
      if (style === "fanned" && reads.has(call.flow)) {
        batch.push({ name: bound, code })
        return
      }
      flush()
      blocks.push(`const ${bound} = await ${code}`)
      if (searches.has(call.flow)) search = bound
    })
    flush()
    // A quarter of the shown text comes before the cell. The rest is code that
    // works on the answers, spread evenly behind the calls.
    const wanted = visibleTokens * Writer.charsPerToken
    const before = fill(prose, wanted / 4)
    const written = blocks.join("\n").length + before.length
    const each = Math.max(0, wanted - written) / Math.max(1, blocks.length)
    const cell = blocks.map((block, at) => {
      const line = filler(names[Math.min(at, names.length - 1)]!, at)
      return `${block}\n${line.repeat(Math.round(each / line.length))}`
    }).join("")
    return `${before}\n\n\`\`\`cell\n${cell === "" ? "console.log(\"thinking\")\n" : cell}\`\`\`\n`
  })
  replies.push(`${prose}\n\n\`\`\`cell\nctx.done("done")\n\`\`\`\n`)
  return {
    instance: run.instance,
    replies,
    calls,
    machine: (latency, time) => Machine.make({ latency, time, files, commands, measured: true })
  }
}
