/**
 * The same job and the same trouble for every way of running it, then the time each takes, then other programs.
 *
 *   node bench/run.ts [--part trouble|time|programs] [--seeds 6] [--first-seed 0] [--arm "change set"]
 *                     [--rounds 8] [--latency 120] [--json out.json]
 */
import { writeFileSync } from "node:fs"
import { cpus, loadavg } from "node:os"
import { parseArgs } from "node:util"
import type { Arm } from "./Arms.ts"
import { runPrograms } from "./Programs.ts"
import { type Judged, random, scenarios, trial } from "./Trial.ts"

const { values } = parseArgs({
  options: {
    part: { type: "string", default: "all" },
    seeds: { type: "string", default: "6" },
    "first-seed": { type: "string", default: "0" },
    arm: { type: "string" },
    rounds: { type: "string", default: "8" },
    latency: { type: "string", default: "120" },
    json: { type: "string" }
  }
})
const arms = (["original", "improved", "authored flow", "change set"] satisfies ReadonlyArray<Arm>).filter((arm) => values.arm === undefined || arm === values.arm)
const pad = (value: unknown, width: number) => String(value).padEnd(width)
const quantile = (all: ReadonlyArray<number>, q: number) => [...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.floor(all.length * q))]!
const median = (all: ReadonlyArray<number>) => quantile(all, 0.5)

interface Row extends Judged {
  readonly scenario: string
  readonly arm: Arm
  readonly seed: number
}

const trouble = async (seeds: number, firstSeed: number): Promise<ReadonlyArray<Row>> => {
  const work = Object.entries(scenarios).flatMap(([scenario, make]) =>
    Array.from({ length: seeds }, (_, n) => firstSeed + n).flatMap((seed) =>
      arms.map((arm) => ({ scenario, arm, seed, trouble: () => make(random(1_000 + seed)) }))
    )
  )
  const rows: Array<Row> = []
  let next = 0
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < work.length) {
      const { arm, scenario, seed, trouble } = work[next++]!
      const { report: _, set: __, world: ___, ...judged } = await trial(arm, trouble())
      rows.push({ scenario, arm, seed, ...judged })
    }
  }))
  const columns: ReadonlyArray<readonly [name: string, of: (rows: ReadonlyArray<Row>) => number]> = [
    ["all done", (rows) => rows.filter((row) => row.end === "all done").length],
    ["nothing left", (rows) => rows.filter((row) => row.end === "nothing left behind").length],
    ["half done", (rows) => rows.filter((row) => row.end === "half done").length],
    ["repeated", (rows) => rows.reduce((sum, row) => sum + row.repeated, 0)],
    ["overwrote", (rows) => rows.filter((row) => row.overwrote).length],
    ["to check", (rows) => rows.reduce((sum, row) => sum + row.toCheck, 0)],
    ["wrong claim", (rows) => rows.filter((row) => row.wrongClaim).length],
    ["asked", (rows) => median(rows.map((row) => row.asked))],
    ["out before shown", (rows) => median(rows.map((row) => row.outBeforeShown))]
  ]
  const table = (title: string, chosen: (row: Row) => boolean) => {
    console.log(`\n${title}\n${pad("", 14)}${columns.map(([name]) => pad(name, name.length + 2)).join("")}`)
    for (const arm of arms) {
      const mine = rows.filter((row) => row.arm === arm && chosen(row))
      console.log(pad(arm, 14) + columns.map(([name, of]) => pad(of(mine), name.length + 2)).join(""))
    }
  }
  console.log(`${seeds} seeds per kind of trouble. Counts are totals; "asked" and "out before shown" are medians per job.`)
  for (const scenario of Object.keys(scenarios)) table(scenario, (row) => row.scenario === scenario)
  table(`all ${Object.keys(scenarios).length - 1} kinds of trouble together`, (row) => row.scenario !== "nothing goes wrong")
  return rows
}

const time = async (rounds: number, latencyMs: number) => {
  const times = Object.fromEntries(arms.map((arm) => [arm, { shown: [] as Array<number>, total: [] as Array<number> }]))
  for (let round = -1; round < rounds; round++) {
    // Turn the order each round. The first round only warms up.
    for (let at = 0; at < arms.length; at++) {
      const arm = arms[(at + Math.max(0, round)) % arms.length]!
      const { shownMs, totalMs } = await trial(arm, {}, { latencyMs })
      if (round < 0) continue
      times[arm]!.shown.push(shownMs)
      times[arm]!.total.push(totalMs)
    }
  }
  const spread = (all: ReadonlyArray<number>) => `${median(all).toFixed(0)} [${quantile(all, 0.25).toFixed(0)}-${quantile(all, 0.75).toFixed(0)}]`
  console.log(`\n${latencyMs} ms per request, the person answers at once, ${rounds} rounds in turn. Median [quartiles] in ms`)
  console.log(`${pad("", 14)}${pad("until the person has seen it all", 34)}until done`)
  for (const arm of arms) console.log(`${pad(arm, 14)}${pad(spread(times[arm]!.shown), 34)}${spread(times[arm]!.total)}`)
  return times
}

const others = async () => {
  const programs = await runPrograms()
  console.log("\nother programs, live with the original package and then as a change set")
  for (const row of programs) {
    console.log(`${pad(row.name, 38)}${pad(`${row.writes} writes`, 11)}asked ${pad(row.askedLive, 3)} -> ${row.one ? `1, ${row.same ? "same result" : "DIFFERENT RESULT"}` : "refused, runs live as before"}`)
  }
  return programs
}

const on = (part: string) => values.part === "all" || values.part === part
console.log(`node ${process.version}, ${cpus()[0]?.model ?? "unknown CPU"} x${cpus().length}, load ${loadavg().map((load) => load.toFixed(1)).join(" ")}. Services are loopback fakes.`)
const results = {
  trouble: on("trouble") ? await trouble(Number(values.seeds), Number(values["first-seed"])) : undefined,
  time: on("time") ? await time(Number(values.rounds), Number(values.latency)) : undefined,
  programs: on("programs") ? await others() : undefined
}
if (values.json !== undefined) writeFileSync(values.json, JSON.stringify(results, null, 1))
