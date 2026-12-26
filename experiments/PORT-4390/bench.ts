/**
 * Three gates, the same changes. For each change to the loop: does today's
 * suite go red (its real program and baseline), does the same suite go red if
 * it kept each case's whole trace, and does loopdiff?
 *
 *   SMITHERS_BASE=<checkout> bun bench.ts --out <dir> [--seed 4390] [--faults 100] [--runs 100] [--minutes 9] [--jobs 3]
 *
 * Results append to `<dir>/results.jsonl`; run it again to continue.
 * `--report` prints the table, and `--time` times whole gates, interleaved.
 */
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { loadavg } from "node:os"
import { join } from "node:path"
import { documented, harmless } from "./known.ts"
import { launch, Loop, sweep } from "./loopdiff.ts"
import { counted, faults } from "./mutate.ts"
import type { Edit } from "./overlay.ts"
import { generate, recorded } from "./scenario.ts"
import { taps } from "./today.ts"
import { compare, isBehaviour, type Trace } from "./trace.ts"

const base = process.env["SMITHERS_BASE"]!
const flag = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`)
  return at < 0 ? fallback : process.argv[at + 1]!
}
const out = flag("out", "")
const results = join(out, "results.jsonl")
const jobs = Number(flag("jobs", "3"))

interface Suite { readonly exit: number; readonly traces: ReadonlyArray<Trace>; readonly hits: ReadonlyArray<number>; readonly ms: number }
/** Today's gate as it is, on a changed loop. A process that cannot finish is red. */
const suite = (edits: ReadonlyArray<Edit>): Promise<Suite> => new Promise((settle) => {
  const child = launch(base, "today.ts", [...taps(base), ...edits])
  let text = ""
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000)
  child.stdout!.on("data", (data) => { text += data })
  child.stderr!.resume()
  child.on("exit", () => {
    clearTimeout(timer)
    try { settle(JSON.parse(text)) } catch { settle({ exit: 99, traces: [], hits: [], ms: 0 }) }
  })
})

interface Row {
  readonly set: "fault" | "documented" | "harmless" | "nothing"
  readonly id: string
  readonly rule?: string
  /** Whether the unchanged loop evaluates the changed place at all under each corpus. */
  readonly reached?: { readonly today: boolean; readonly loopdiff: boolean }
  readonly today: boolean
  /** The suite with whole traces kept: any byte, or behaviour only. */
  readonly traced: { readonly exact: boolean; readonly behaviour: boolean }
  readonly loopdiff: { readonly behaviour: boolean; readonly text: boolean; readonly at?: number; readonly kind?: string; readonly detail?: string }
}

const main = async (): Promise<void> => {
  mkdirSync(out, { recursive: true })
  const deadline = performance.now() + Number(flag("minutes", "9")) * 60_000
  const fixtures = join(base, "packages/smithers/agent/harness/test/fixtures/r97Journals.json")
  const scenarios = [...Array.from({ length: Number(flag("runs", "100")) }, (_, index) => generate(index + 1)), ...recorded(fixtures)]
  // Seed 1's faults were looked at while the generator was written, so none of them counts here.
  const looked = new Set(faults(base, 1, 400).map((fault) => fault.id))
  const wanted = Number(flag("faults", "100"))
  const drawn = faults(base, Number(flag("seed", "4390")), wanted * 2).filter((fault) => !looked.has(fault.id)).slice(0, wanted)

  const goldenPath = join(out, "golden.json")
  if (!existsSync(goldenPath)) {
    // The counting build gives the unchanged loop's traces and says which runs get to each drawn place.
    const loops = Array.from({ length: jobs }, () => new Loop(base, counted(drawn)))
    const [today, traces] = await Promise.all([suite(counted(drawn)), sweep(loops, scenarios)])
    for (const loop of loops) loop.stop()
    writeFileSync(goldenPath, JSON.stringify({ today, traces }))
    process.stdout.write(`unchanged loop traced in ${Math.round(performance.now() / 1000)} s\n`)
  }
  const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as { readonly today: Suite; readonly traces: ReadonlyArray<Trace & { readonly hits?: ReadonlyArray<number> }> }
  if (golden.today.exit !== 0) throw new Error("today's suite is not green on the unchanged loop")

  const judge = async (change: { readonly set: Row["set"]; readonly id: string; readonly rule?: string; readonly edit?: Edit; readonly place?: number }): Promise<Row> => {
    const edits = change.edit === undefined ? [] : [change.edit]
    const reaches = (hits: ReadonlyArray<number> | undefined): boolean => change.place === undefined || (hits ?? []).includes(change.place)
    const byToday = reaches(golden.today.hits)
    let today = false
    let traced = { exact: false, behaviour: false }
    if (byToday) {
      const now = await suite(edits)
      const differences = golden.today.traces.flatMap((trace, index) => now.traces[index] === undefined ? [{ kind: "answer" as const, cause: "the suite did not finish", detail: "" }] : compare(trace, now.traces[index]!))
      today = now.exit !== 0
      traced = { exact: differences.length > 0, behaviour: differences.some((difference) => isBehaviour(difference.kind)) }
    }
    const wanted = scenarios.map((_, index) => index).filter((index) => reaches(golden.traces[index]!.hits))
    const loop = new Loop(base, edits, 30_000)
    let found: Row["loopdiff"] = { behaviour: false, text: false }
    for (const index of wanted) {
      const differences = compare(golden.traces[index]!, await loop.run(scenarios[index]!))
      if (differences.length === 0) continue
      const worst = differences[0]!
      found = { behaviour: isBehaviour(worst.kind), text: true, at: index + 1, kind: `${worst.kind}: ${worst.cause}`, detail: worst.detail }
      if (found.behaviour) break
    }
    loop.stop()
    return {
      set: change.set, id: change.id, ...(change.rule === undefined ? {} : { rule: change.rule }),
      ...(change.place === undefined ? {} : { reached: { today: byToday, loopdiff: wanted.length > 0 } }), today, traced, loopdiff: found
    }
  }

  const seen = new Set(existsSync(results) ? readFileSync(results, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as Row).id) : [])
  const queue = [
    { set: "nothing" as const, id: "nothing-1" },
    ...documented(base).map((change) => ({ set: "documented" as const, ...change })),
    ...harmless(base).map((change) => ({ set: "harmless" as const, ...change })),
    ...drawn.map((fault, place) => ({ set: "fault" as const, ...fault, place })),
    { set: "nothing" as const, id: "nothing-2" }
  ].filter((change) => !seen.has(change.id))
  await Promise.all(Array.from({ length: jobs }, async () => {
    for (let change = queue.shift(); change !== undefined && performance.now() < deadline; change = queue.shift()) {
      appendFileSync(results, `${JSON.stringify(await judge(change))}\n`)
    }
  }))
  process.stdout.write(`${queue.length === 0 ? "complete" : `${queue.length} or more left`}; load ${loadavg().map((load) => load.toFixed(1)).join(" ")}\n`)
}

const report = (): void => {
  const rows = readFileSync(results, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row)
  const count = (of: ReadonlyArray<Row>, test: (row: Row) => boolean): string => `${of.filter(test).length}/${of.length}`
  const line = (name: string, of: ReadonlyArray<Row>): string =>
    `${name.padEnd(44)} ${[count(of, (row) => row.today), count(of, (row) => row.traced.exact), count(of, (row) => row.traced.behaviour), count(of, (row) => row.loopdiff.behaviour)].map((cell) => cell.padStart(10)).join("")}\n`
  const of = (set: Row["set"]): ReadonlyArray<Row> => rows.filter((row) => row.set === set)
  const drawn = of("fault")
  const seen = (row: Row): boolean => row.today || row.traced.behaviour || row.loopdiff.behaviour
  process.stdout.write(`${"goes red on".padEnd(44)} ${["today", "traced", "behaviour", "loopdiff"].map((cell) => cell.padStart(10)).join("")}\n`)
  process.stdout.write(line("seeded faults, all drawn", drawn))
  process.stdout.write(line("  reached by either corpus", drawn.filter((row) => row.reached!.today || row.reached!.loopdiff)))
  process.stdout.write(line("  shown to change behaviour by any gate", drawn.filter(seen)))
  // The strictest reading of a behaviour change, whatever a trace keeps beside it. A run's first difference may be milder, so this undercounts.
  process.stdout.write(line("  an answer, a call or a model call changed", drawn.filter((row) => row.today || /^(answer|work)/.test(row.loopdiff.kind ?? ""))))
  process.stdout.write(line("documented incidents, undone", of("documented")))
  process.stdout.write(line("harmless changes", of("harmless")))
  process.stdout.write(line("no change", of("nothing")))
  process.stdout.write(`reached: today ${count(drawn, (row) => row.reached!.today)}, loopdiff ${count(drawn, (row) => row.reached!.loopdiff)}\n`)
  process.stdout.write(`only today: ${drawn.filter((row) => row.today && !row.loopdiff.behaviour).map((row) => row.id).join(", ") || "none"}\n`)
  process.stdout.write(`only loopdiff: ${drawn.filter((row) => !row.today && row.loopdiff.behaviour).length}\n`)
  const at = drawn.flatMap((row) => row.loopdiff.behaviour ? [row.loopdiff.at!] : []).sort((left, right) => left - right)
  process.stdout.write(`runs until loopdiff's first difference: median ${at[Math.floor(at.length / 2)]}, 90th percentile ${at[Math.floor(at.length * 0.9)]}, most ${at.at(-1)}\n\n`)
  for (const row of [...of("documented"), ...of("harmless")]) {
    process.stdout.write(`${row.id.padEnd(22)} ${row.today ? "red" : "-"}\t${row.traced.exact ? "red" : "-"}\t${row.traced.behaviour ? "red" : "-"}\t${row.loopdiff.behaviour ? "red" : row.loopdiff.text ? "text" : "-"}\t${row.loopdiff.kind ?? ""}\n`)
  }
}

/** Whole commands as a person runs them, in turn, so load falls on all of them. */
const time = (): void => {
  mkdirSync(out, { recursive: true })
  const edits = join(out, "incident.json")
  writeFileSync(edits, JSON.stringify([documented(base)[0]!.edit]))
  const suiteDirectory = join(base, "packages/smithers/agent/regression")
  const pair = [join(import.meta.dirname, "loopdiff.ts"), "--old", base, "--new", base, "--recorded", join(base, "packages/smithers/agent/harness/test/fixtures/r97Journals.json")]
  const commands: ReadonlyArray<readonly [string, string, ReadonlyArray<string>, number]> = [
    ["today's suite", suiteDirectory, ["run.ts"], 0],
    ["loopdiff, nothing changed", import.meta.dirname, pair, 0],
    ["loopdiff, #3994 undone, smallest runs found", import.meta.dirname, [...pair, "--edits", edits], 1]
  ]
  const taken = new Map<string, Array<number>>()
  for (let round = 0; round < Number(flag("rounds", "3")); round++) {
    for (const [name, cwd, args, exit] of commands) {
      const started = performance.now()
      const { status } = spawnSync(process.execPath, args, { cwd, env: process.env, stdio: "ignore" })
      if (status !== exit) throw new Error(`${name}: exit ${status}`)
      taken.set(name, [...(taken.get(name) ?? []), (performance.now() - started) / 1000])
    }
  }
  for (const [name, seconds] of taken) {
    const sorted = [...seconds].sort((left, right) => left - right)
    process.stdout.write(`${name.padEnd(46)} median ${sorted[Math.floor(sorted.length / 2)]!.toFixed(1)} s (${sorted[0]!.toFixed(1)} to ${sorted.at(-1)!.toFixed(1)})\n`)
  }
  process.stdout.write(`load ${loadavg().map((load) => load.toFixed(1)).join(" ")}\n`)
}

if (import.meta.main) await (process.argv.includes("--report") ? report() : process.argv.includes("--time") ? time() : main())
