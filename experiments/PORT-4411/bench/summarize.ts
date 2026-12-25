/**
 * Folds the raw rows of every benchmark into one file.
 *
 *   node bench/summarize.ts <raw directory> <output.json>
 *
 * The raw directory holds timed.jsonl, scale.jsonl, cost.jsonl, crash.jsonl,
 * mutants.json and sweep-<part>.json, as the commands in the README write them.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { type Arm, arms } from "./harness.ts"

const [raw, output] = process.argv.slice(2) as [string, string]
const read = (name: string) => JSON.parse(readFileSync(`${raw}/${name}`, "utf8"))
const rows = (name: string) =>
  readFileSync(`${raw}/${name}`, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))

const spread = (values: ReadonlyArray<number>, digits = 0) => {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = sorted.length >> 1
  const median = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
  const [low, mid, high] = [sorted[0]!, median, sorted.at(-1)!].map((value) => Number(value.toFixed(digits))) as [number, number, number]
  return { median: mid, min: low, max: high }
}

// Rows with every key written once. A key a row does not have reads null.
const tabled = (entries: ReadonlyArray<Record<string, unknown>>) => {
  const columns = [...new Set(entries.flatMap((entry) => Object.keys(entry)))]
  return { columns, rows: entries.map((entry) => columns.map((column) => entry[column] ?? null)) }
}

interface Timed {
  readonly input: string
  readonly arm: Arm
  readonly round: number
  readonly width: number
  readonly members: number
  readonly makespan: number
  readonly firstFinished: number
  readonly calls: number
  readonly peak: number
  readonly openPeak: number
  readonly nodes: number
  readonly databaseBytes: number
}

const timed: ReadonlyArray<Timed> = rows("timed.jsonl")
const inputs = [...new Set(timed.map((row) => row.input))].map((input) => {
  const mine = timed.filter((row) => row.input === input)
  const of = (arm: Arm) => mine.filter((row) => row.arm === arm)
  const rounds = [...new Set(mine.map((row) => row.round))]
  // Paired inside a round, so a slow spell of a shared machine hits both sides.
  const saved = (arm: Arm, against: Arm) =>
    spread(
      rounds.flatMap((round) => {
        const [left, right] = [of(arm), of(against)].map((side) => side.find((row) => row.round === round))
        return left === undefined || right === undefined ? [] : [1 - left.makespan / right.makespan]
      }),
      3
    )
  return {
    input,
    width: mine[0]!.width,
    members: mine[0]!.members,
    rounds: rounds.length,
    arms: Object.fromEntries(arms.filter((arm) => of(arm).length > 0).map((arm) => [arm, {
      makespanMs: spread(of(arm).map((row) => row.makespan)),
      firstFinishedMs: spread(of(arm).map((row) => row.firstFinished)),
      calls: of(arm)[0]!.calls,
      peakCalls: Math.max(...of(arm).map((row) => row.peak)),
      peakOpenCards: Math.max(...of(arm).map((row) => row.openPeak)),
      nodes: of(arm)[0]!.nodes,
      databaseKiB: Math.round(spread(of(arm).map((row) => row.databaseBytes)).median / 1024)
    }])),
    capacitySavesAgainst: Object.fromEntries(
      arms.filter((arm) => arm !== "capacity" && of(arm).length > 0).map((arm) => [arm, saved("capacity", arm)])
    )
  }
})

// Empty calls on the memory engine, so all of the time is the engine's.
const cost: ReadonlyArray<{ readonly arm: Arm; readonly members: number; readonly runMs: number }> = rows("cost.jsonl")
const costOf = (arm: Arm) => cost.filter((row) => row.arm === arm).map((row) => row.runMs)
const engineCost = {
  members: cost[0]!.members,
  arms: arms.filter((arm) => costOf(arm).length > 0).map((arm) => ({ arm, rounds: costOf(arm).length, runMs: spread(costOf(arm)) })),
  capacityOverToday: spread(costOf("capacity").map((ms, round) => ms / costOf("today")[round]!), 2)
}

const crash = rows("crash.jsonl").map(({ sameRecord, ...row }) => ({ ...row, sameRecord: row.settled ? sameRecord : undefined }))

// Each arm of a played input as [makespan, first finished, plan nodes].
const fixed = (read("sweep-fixed.json") as ReadonlyArray<Record<string, unknown>>).map((entry) => ({
  ...entry,
  ...Object.fromEntries(arms.map((arm) => {
    const { makespan, firstFinished, nodes } = entry[arm] as { readonly makespan: number; readonly firstFinished: number; readonly nodes: number }
    return [arm, [makespan, firstFinished, nodes]]
  }))
}))

const faults: ReadonlyArray<{ readonly fault: string; readonly noticed: boolean; readonly failingTests: ReadonlyArray<string> }> = read("mutants.json")

const result = {
  base: "4610240e6f75b58872a18c1364435d0aa4c5c5d7",
  packages: "@smthrs/* 1.0.0-rc.29, effect 4.1.1",
  machine: `node ${process.version}, 4 cores shared with other jobs`,
  members: "Deterministic stand-ins that sleep. No model was called.",
  timed: inputs,
  played: {
    fixed: tabled(fixed),
    shuffled: read("sweep-shuffled.json"),
    ranked: tabled(read("sweep-ranked.json")),
    boards: read("sweep-hunt.json"),
    forecasts: read("sweep-forecasts.json")
  },
  scale: rows("scale.jsonl"),
  engineCost,
  crash: tabled(crash),
  faults: { applied: faults.length, noticed: faults.filter(({ noticed }) => noticed).length, noticedBy: faults.map(({ fault, failingTests }) => ({ fault, failingTests: failingTests.slice(0, 2) })) }
}

// One entry per line, so a reader can search it and a patch stays small.
const lines = (value: unknown, depth = 0): string => {
  const flat = JSON.stringify(value)
  if (flat.length < 160 || typeof value !== "object" || value === null || depth > 3) return flat
  const pad = " ".repeat(depth + 1)
  const body = Array.isArray(value)
    ? value.map((entry) => pad + lines(entry, depth + 1))
    : Object.entries(value).filter(([, entry]) => entry !== undefined).map(([key, entry]) => `${pad}${JSON.stringify(key)}: ${lines(entry, depth + 1)}`)
  const [open, close] = Array.isArray(value) ? "[]" : "{}"
  return `${open}\n${body.join(",\n")}\n${" ".repeat(depth)}${close}`
}
writeFileSync(output, `${lines(result)}\n`)
for (const row of inputs) console.log(JSON.stringify(row))
