/**
 * Compares today's `FuzzSimulation`, the same fuzzer with exact point sampling, and `ScheduleProof` on identical
 * programs: `node bench/compare.ts [seeds] [executions]`. Times are process CPU time, so other load matters less.
 * `packages/fuzz` and this directory must resolve the same installed `effect`, or two copies of it are compared.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { Arbitrary } from "effect"
import { Fuzz, FuzzSimulation } from "../../../packages/fuzz/src/index.ts"
import * as Format from "../../../packages/fuzz/src/internal/fuzz/format.ts"
import * as PointSampling from "../src/PointSampling.ts"
import * as ScheduleProof from "../src/ScheduleProof.ts"
import * as Targets from "../src/targets.ts"
import * as World from "../src/World.ts"

type Property = (input: number) => Effect.Effect<boolean>

const seeds = Number(process.argv[2] ?? 10)
const executions = Number(process.argv[3] ?? 20_000)

const timed = async <A>(self: Effect.Effect<A, unknown>): Promise<readonly [A, number]> => {
  const start = process.cpuUsage()
  const value = await Effect.runPromise(self)
  const used = process.cpuUsage(start)
  return [value, (used.user + used.system) / 1000]
}
const median = (values: ReadonlyArray<number>): number =>
  values.length === 0 ? NaN : [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
const pointsOf = (property: Property): number =>
  World.execute(Effect.exit(property(1)), Context.empty(), { schedule: [], limits: World.defaultLimits }).points

/** Nonzero schedule words: slices cut short by A, preemption points chosen by B. */
const nonzero = (words: ReadonlyArray<number>) => words.filter((word) => word !== 0).length

const fuzz = async (name: string, property: Property, execution: Fuzz.Execution) => {
  const firsts: Array<number> = []
  const times: Array<number> = []
  const preemptions: Array<number> = []
  for (let seed = 1; seed <= seeds; seed++) {
    const [report, millis] = await timed(Fuzz.run(Arbitrary.Constant(1), property, { seed, executions, execution }))
    times.push(millis)
    if (report._tag !== "Falsified") continue
    firsts.push(report.findings[0].execution)
    preemptions.push(nonzero(Format.decodeReplay(report.findings[0].replay!).input.schedule))
  }
  return {
    design: name,
    result: `found ${firsts.length}/${seeds}`,
    executions: firsts.length === 0 ? executions : median(firsts),
    cpuMs: Math.round(median(times)),
    preemptions: firsts.length === 0 ? "-" : `${Math.min(...preemptions)}-${Math.max(...preemptions)}`
  }
}

const prove = async (property: Property, preemptions: number, maxSchedules?: number) => {
  const [report, millis] = await timed(
    ScheduleProof.prove([1], property, { preemptions, ...(maxSchedules === undefined ? {} : { maxSchedules }) })
  )
  return {
    design: "C prove",
    result: report._tag === "Verified" ? `Verified <=${report.preemptions}` : report._tag,
    executions: report.executions,
    cpuMs: Math.round(millis),
    preemptions: report._tag === "Falsified" ? String(report.counterexample.schedule.length) : "-"
  }
}

console.log(`node ${process.version}, ${seeds} seeds, ${executions} executions per fuzz run; medians over seeds`)

// The first runs compile the code; none of the designs should pay for that in the table.
await fuzz("warm-up", Targets.seat(true, 5), FuzzSimulation.execution())
await prove(Targets.seat(true, 5), 2)

for (const [name, bound, paddings] of [
  ["seat", 2, [5, 60]],
  ["swap", 2, [5, 20, 40, 80]],
  ["handover", 3, [5, 20]],
  ["permit", 2, [20]]
] as const) {
  for (const padding of paddings) {
    for (const repaired of [false, true]) {
      const property = Targets[name](repaired, padding)
      const horizon = pointsOf(property)
      console.log(`\n${name}${repaired ? " (repaired)" : ""}, padding ${padding}, ${horizon} points`)
      console.table([
        await fuzz("A today", property, FuzzSimulation.execution()),
        await fuzz("B sampling", property, PointSampling.execution({ preemptions: 3, horizon })),
        await prove(property, bound)
      ])
    }
  }
}

// How much of a known space each design visits. Two workers append `steps` letters; `prove` covers every word that at
// most two preemptions can make, and the fuzzers get the same CPU time and then ten times as much.
console.log("\ndistinct outcomes reachable with at most 2 preemptions that each design visited")
for (const steps of [10, 30, 60]) {
  const seen = new Set<string>()
  const property: Property = () =>
    Effect.gen(function*() {
      let word = ""
      const worker = (letter: string) =>
        Effect.gen(function*() {
          for (let step = 0; step < steps; step++) yield* Effect.sync(() => word += letter)
        })
      yield* Effect.all([worker("A"), worker("B")], { concurrency: "unbounded" })
      seen.add(word)
      return true
    })
  const proof = await prove(property, 2)
  const target = new Set(seen)
  const rows: Array<Record<string, unknown>> = [
    { design: "C prove", cpuMs: proof.cpuMs, visited: target.size, of: target.size, percent: 100 }
  ]
  const horizon = pointsOf(property)
  for (const [design, execution] of [
    ["A today", FuzzSimulation.execution()],
    ["B sampling", PointSampling.execution({ preemptions: 2, horizon })]
  ] as const) {
    for (const factor of [1, 10]) {
      seen.clear()
      const [, millis] = await timed(
        Fuzz.run(Arbitrary.Constant(1), property, { seed: 1, duration: Math.max(1, proof.cpuMs * factor), execution })
      )
      const visited = [...seen].filter((word) => target.has(word)).length
      const percent = Math.round(1000 * visited / target.size) / 10
      rows.push({ design: `${design} x${factor}`, cpuMs: Math.round(millis), visited, of: target.size, percent })
    }
  }
  console.log(`\n${steps} steps per worker`)
  console.table(rows)
}

// Where exhaustive search stops being possible: the size is stated and no claim is made for the level left out.
console.log("\nadverse: bound 3 on longer programs, 200,000 executions allowed")
for (const padding of [20, 100, 400]) {
  const [report, millis] = await timed(
    ScheduleProof.prove([1], Targets.seat(true, padding), { preemptions: 3, maxSchedules: 200_000 })
  )
  console.log(`padding ${padding}: ${Math.round(millis)} ms, ${ScheduleProof.format(report)}`)
}
