/**
 * Medians and ranges of the runs `latency.ts` and `faults.ts` appended.
 *
 *   node bench/summarize.ts --latency latency.jsonl --faults faults.jsonl --soak soak.jsonl --footprint footprint.json --out results.json
 *
 * A run cut off at its limit is counted, never dropped: a group with one has no
 * honest median, so the script refuses it. So is a wrong answer.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    latency: { type: "string" },
    faults: { type: "string" },
    soak: { type: "string" },
    footprint: { type: "string" },
    out: { type: "string" }
  }
})

type Line = Readonly<Record<string, unknown>>

const lines = (path: string | undefined): ReadonlyArray<Line> =>
  path === undefined ? [] : readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Line)

const spread = (numbers: ReadonlyArray<number>) => {
  const sorted = [...numbers].sort((left, right) => left - right)
  const middle = sorted.length / 2
  const median = sorted.length % 2 === 1 ? sorted[Math.floor(middle)]! : (sorted[middle - 1]! + sorted[middle]!) / 2
  return { median: Math.round(median), min: sorted[0]!, max: sorted[sorted.length - 1]! }
}

const group = (all: ReadonlyArray<Line>, keys: ReadonlyArray<string>) => {
  const groups = new Map<string, Array<Line>>()
  for (const line of all) {
    const key = keys.map((name) => String(line[name])).join("|")
    groups.set(key, [...groups.get(key) ?? [], line])
  }
  return [...groups.values()]
}

const pick = (line: Line, keys: ReadonlyArray<string>): Line => Object.fromEntries(keys.map((key) => [key, line[key]]))
const read = (group: ReadonlyArray<Line>, key: string) => group.map((line) => Number(line[key]))

const latency = group(lines(values.latency), ["width", "arm"]).map((all) => {
  const bad = all.filter((line) => line.settled !== true || line.correct !== true)
  if (bad.length > 0) throw new Error(`${bad.length} runs of ${String(all[0]!.arm)} did not settle correctly: ${JSON.stringify(bad[0])}`)
  return {
    width: Number(all[0]!.width),
    arm: String(all[0]!.arm),
    runs: all.length,
    totalMs: spread(read(all, "totalMs")),
    firstChildMs: spread(read(all, "firstChildMs")),
    lastChildMs: spread(read(all, "lastChildMs")),
    roundTrips: spread(read(all, "roundTrips"))
  }
}).sort((left, right) => left.width - right.width)

/** How much sooner the first child step runs, round by round, so a loaded round compares with itself. */
const paired = group(lines(values.latency), ["width"]).map((all) => {
  const ratio = (candidate: string, today: string, key: string) => {
    const found = group(all, ["round"]).flatMap((round) => {
      const one = round.find((line) => line.arm === candidate)
      const other = round.find((line) => line.arm === today)
      return one === undefined || other === undefined ? [] : [Number(other[key]) / Number(one[key])]
    }).sort((left, right) => left - right)
    if (found.length === 0) return undefined
    const round = (value: number) => Number(value.toFixed(2))
    return { median: round(found[Math.floor(found.length / 2)]!), min: round(found[0]!), max: round(found[found.length - 1]!), rounds: found.length }
  }
  return {
    width: all[0]!.width,
    firstChild: {
      "federated against today at 25 ms": ratio("federated, 25 ms hop", "today, 25 ms round trip", "firstChildMs"),
      "federated against today at 5 ms": ratio("federated, 0 ms hop", "today, 5 ms round trip", "firstChildMs"),
      "federated against today at 0 ms": ratio("federated, 0 ms hop", "today, 0 ms round trip", "firstChildMs"),
      "federated against tree object": ratio("federated, 0 ms hop", "tree object", "firstChildMs")
    },
    total: {
      "federated against today at 25 ms": ratio("federated, 25 ms hop", "today, 25 ms round trip", "totalMs"),
      "federated against today at 5 ms": ratio("federated, 0 ms hop", "today, 5 ms round trip", "totalMs"),
      "federated against today at 0 ms": ratio("federated, 0 ms hop", "today, 0 ms round trip", "totalMs"),
      "federated against tree object": ratio("federated, 0 ms hop", "tree object", "totalMs")
    }
  }
}).sort((left, right) => Number(left.width) - Number(right.width))

const soak = lines(values.soak).reduce<Record<string, number>>((sum, line) => {
  for (const key of ["trees", "executions", "hung", "wrong", "failedAsExpected", "resets", "repeatedSteps"]) {
    sum[key] = (sum[key] ?? 0) + Number(line[key])
  }
  return sum
}, {})

const faults = group(lines(values.faults), ["case", "host"]).map((all) => ({
  ...pick(all[0]!, ["case", "host", "width", "ms", "cutMs"]),
  runs: all.length,
  correct: all.filter((line) => line.correct === true).length,
  statuses: all.map((line) => line.status),
  repeatedSteps: spread(read(all, "repeatedSteps")),
  totalMs: spread(read(all, "totalMs"))
}))

const report = {
  latency,
  paired,
  faults,
  soak,
  ...(values.footprint === undefined ? {} : { footprint: JSON.parse(readFileSync(values.footprint, "utf8")) as unknown })
}
/** JSON with one row of a list to a line, so a reader and a diff can follow it. */
const text = `{\n${
  Object.entries(report).map(([key, value]) =>
    `${JSON.stringify(key)}: ${
      Array.isArray(value) ? `[\n${value.map((row) => JSON.stringify(row)).join(",\n")}\n]` : JSON.stringify(value)
    }`
  ).join(",\n")
}\n}\n`
if (values.out !== undefined) writeFileSync(values.out, text)
console.log(text)
