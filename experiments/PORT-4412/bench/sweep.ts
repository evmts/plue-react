/**
 * How much does guessing cost as real dependencies get denser?
 *
 * The scheduler under test is the real one. Only time is simulated: a step
 * lasts 1 to 3 units on a virtual clock, so the numbers do not depend on how
 * busy the machine is. Steps cost nothing to start or check here, and that
 * part is measured by `bench/run.ts` instead.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Host, type Outcome, speculate } from "../src/speculate.ts"
import { apply, type Files, memoryHost, type Op, type Program, serial } from "../test/memory.ts"
import { random } from "../test/random.ts"

const memory = memoryHost(new Map(), 1)
const count = 16
const plans = 200

interface Case {
  readonly programs: ReadonlyArray<Program>
  readonly lasts: ReadonlyMap<string, number>
}

/** Each step edits its own file, and with probability `density` first reads one an earlier step edits. */
const make = (seed: number, density: number | "all"): Case => {
  const next = random(seed)
  const programs = Array.from({ length: count }, (_, index): Program => {
    const reads: Array<Op> = density === "all"
      ? Array.from({ length: index }, (_, at) => ({ do: "read", path: `f${at}` }))
      : index > 0 && next.next() < density ? [{ do: "read", path: `f${next.below(index)}` }] : []
    return { id: `s${index}`, ops: [...reads, { do: "append", path: `f${index}` }] }
  })
  return { programs, lasts: new Map(programs.map(({ id }) => [id, 1 + 2 * next.next()])) }
}

const simulate = async ({ lasts, programs }: Case, options: { concurrency: number; attempts?: number; learned?: ReadonlyMap<string, ReadonlyArray<string>> }) => {
  const pending = new Map<number, { readonly at: number; readonly finish: () => void }>()
  let clock = 0
  let busy = 0
  let ticket = 0
  const host: Host<Program> = {
    base: memory.host.base,
    start: (program, view) => {
      const id = ticket++
      const began = clock
      const outcome = memory.outcomeOf(program, view)
      const done = new Promise<Outcome>((resolve) =>
        pending.set(id, { at: clock + lasts.get(program.id)!, finish: () => {
          busy += clock - began
          resolve(outcome)
        } }))
      return { done, cancel: () => {
        if (pending.delete(id)) busy += clock - began
      } }
    }
  }
  let report: Awaited<ReturnType<typeof speculate>> | undefined
  const work = speculate(programs, host, options).then((value) => { report = value })
  while (report === undefined) {
    const soonest = [...pending].sort(([, left], [, right]) => left.at - right.at)[0]
    if (soonest !== undefined) {
      pending.delete(soonest[0])
      clock = soonest[1].at
      soonest[1].finish()
    }
    await new Promise((resume) => setImmediate(resume))
  }
  await work
  const files: Files = new Map()
  for (const layer of report.layers) apply(files, layer)
  const text = (value: Files) => JSON.stringify([...value].sort())
  const answer = serial(new Map(), programs)
  if (text(files) !== text(answer.files)) throw new Error("the simulated run is wrong")
  return { clock, busy, graph: report.graph, runs: [...report.runs.values()].reduce((sum, runs) => sum + runs, 0) }
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right)
  return Math.round(((sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2) * 1000) / 1000
}
const rows = []
for (const concurrency of [4, 8]) {
  for (const density of [0, 0.1, 0.25, 0.5, 0.75, 1, "all"] as const) {
    for (const attempts of [1, 3]) {
      const speedup: Array<number> = []
      const known: Array<number> = []
      const extra: Array<number> = []
      for (let seed = 0; seed < plans; seed++) {
        const subject = make(seed, density)
        const alone = [...subject.lasts.values()].reduce((sum, value) => sum + value, 0)
        const first = await simulate(subject, { concurrency, attempts })
        const later = await simulate(subject, { concurrency, attempts, learned: first.graph })
        speedup.push(alone / first.clock)
        known.push(alone / later.clock)
        extra.push(first.busy / alone - 1)
        if (later.runs !== count) throw new Error("a later run guessed wrong")
      }
      rows.push({
        workers: concurrency,
        dependentSteps: density === "all" ? "each on all before it" : `${density * 100}%`,
        attempts,
        speedupFirstRun: median(speedup),
        speedupLaterRuns: median(known),
        extraStepTimeFirstRun: median(extra)
      })
    }
  }
}
const directory = process.env.PORT_4412_RESULTS ?? join(import.meta.dirname, "../results")
mkdirSync(directory, { recursive: true })
writeFileSync(join(directory, "sweep.json"), `${JSON.stringify({ what: "sweep", steps: count, plansPerRow: plans, rows })}\n`)
console.table(rows)
