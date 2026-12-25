/**
 * Kills a run with SIGKILL and finishes it in a new process over the same
 * SQLite file, at the same width or another one. The ledger is a plain file
 * the stand-in appends to, so it counts real executions, not journal rows.
 *
 *   node bench/crash.ts <scratch directory> <output.jsonl> [arm ...]
 */
import { spawn } from "node:child_process"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { type Arm, arms, declare, memory, observe, sqlite, wire } from "./harness.ts"
import type { Event } from "./harness.ts"
import type { Input } from "./inputs.ts"

const input: Input = {
  name: "crash board",
  columns: ["build", "review", "verify"],
  cards: Array.from({ length: 12 }, (_, index) => ({
    id: `c${index}`,
    ms: [60 + (index % 5) * 25, 40 + (index % 3) * 30, 50],
    ...(index === 3 ? { reject: "review" } : {})
  })),
  width: 4
}

const runOnce = async (arm: Arm, width: number, engine: "memory" | "sqlite", file: string, ledger: string, result: string) => {
  // A capacity plan keeps its declared width and lowers it on the host. The
  // other plans draw the width, so another width is another plan.
  const flow = declare(arm, input, arm === "capacity" ? input.width : width)
  const events: Array<Event> = []
  const seen = events.push.bind(events)
  events.push = (event: Event) => {
    appendFileSync(ledger, `${event.edge} ${event.card}/${event.column}\n`)
    return seen(event)
  }
  const value = await Effect.runPromise(
    flow.execute({ input: null }, { executionId: "crash-1" }).pipe(
      Effect.provide(wire(arm, flow, input.columns, engine === "memory" ? memory : sqlite(file), events, { atMost: { calls: width } })),
      Effect.scoped,
      Effect.provide(Logger.layer([]))
    ) as Effect.Effect<unknown>
  )
  writeFileSync(result, JSON.stringify({ value, peak: observe(events, input.columns).peak }))
}

const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : []

const child = (args: ReadonlyArray<string>) =>
  spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", ...args], { stdio: ["ignore", "ignore", "pipe"] })

const finish = (process: ReturnType<typeof child>) =>
  new Promise<{ code: number | null; signal: string | null; errors: string }>((resolve) => {
    let errors = ""
    process.stderr!.on("data", (chunk) => errors += String(chunk))
    process.on("close", (code, signal) => resolve({ code, signal, errors }))
  })

const trial = async (directory: string, arm: Arm, engine: "memory" | "sqlite", after: number, resumedWidth: number) => {
  mkdirSync(directory, { recursive: true })
  const at = (name: string) => `${directory}/${name}`
  const first = child([arm, String(input.width), engine, at("run.db"), at("first.log"), at("first.json")])
  const firstClosed = finish(first)
  const deadline = Date.now() + 40_000
  while (lines(at("first.log")).filter((line) => line.startsWith("end")).length < after) {
    if (Date.now() > deadline || first.exitCode !== null) throw new Error(`${arm}: never reached ${after} finished calls`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  first.kill("SIGKILL")
  const killed = await firstClosed
  if (killed.signal !== "SIGKILL") throw new Error(`${arm}: ended before it was killed`)
  const second = child([arm, String(resumedWidth), engine, at("run.db"), at("second.log"), at("second.json")])
  const timer = setTimeout(() => second.kill("SIGKILL"), 60_000)
  const resumed = await finish(second)
  clearTimeout(timer)
  const before = lines(at("first.log"))
  const finished = new Set(before.filter((line) => line.startsWith("end")).map((line) => line.slice(4)))
  const restarted = lines(at("second.log")).filter((line) => line.startsWith("start")).map((line) => line.slice(6))
  const settled = existsSync(at("second.json"))
    ? JSON.parse(readFileSync(at("second.json"), "utf8")) as { value: unknown; peak: number }
    : undefined
  return {
    arm,
    engine,
    width: input.width,
    resumedWidth,
    finishedBeforeKill: finished.size,
    inFlightAtKill: before.filter((line) => line.startsWith("start")).length - finished.size,
    callsAfterResume: restarted.length,
    repeatedFinishedCalls: restarted.filter((key) => finished.has(key)).length,
    peakAfterResume: settled?.peak,
    settled: settled !== undefined,
    value: settled?.value,
    refusedAs: resumed.code === 0 ? undefined : /code: '([a-z_]+)'/.exec(resumed.errors)?.[1] ?? resumed.errors.slice(0, 300)
  }
}

if (process.argv[2] === "--child") {
  const [arm, width, engine, file, ledger, result] = process.argv.slice(3) as [Arm, string, "memory" | "sqlite", string, string, string]
  await runOnce(arm, Number(width), engine, file, ledger, result)
} else {
  const [scratch, output, ...chosen] = process.argv.slice(2) as [string, string, ...Array<Arm>]
  const root = `${scratch}/crash-${process.pid}`
  mkdirSync(root, { recursive: true })
  for (const arm of chosen.length > 0 ? chosen : arms) {
    // An uninterrupted run is what every resumed run must settle with.
    await runOnce(arm, input.width, "memory", "", `${root}/${arm}-whole.log`, `${root}/${arm}-whole.json`)
    const whole = JSON.stringify(JSON.parse(readFileSync(`${root}/${arm}-whole.json`, "utf8")).value)
    const plan: ReadonlyArray<readonly ["memory" | "sqlite", number, number]> = [
      ["sqlite", 6, 4], ["sqlite", 17, 4], ["sqlite", 26, 4], // same width
      ["sqlite", 17, 2], ["sqlite", 26, 2], // narrower after the crash
      ["memory", 17, 4] // negative control: nothing survives, so finished calls must repeat
    ]
    for (const [engine, after, width] of plan) {
      const { value, ...row } = await trial(`${root}/${arm}-${engine}-${after}-${width}`, arm, engine, after, width)
      const line = JSON.stringify({ ...row, sameRecord: JSON.stringify(value) === whole })
      appendFileSync(output, `${line}\n`)
      console.log(line)
    }
  }
}
