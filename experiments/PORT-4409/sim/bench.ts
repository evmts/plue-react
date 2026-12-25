/**
 * The queues on identical workloads, on a virtual clock.
 *
 *   node sim/bench.ts rows <part>/<parts> <rows.jsonl> [<rows.jsonl>...]
 *       runs its share of the matrix, one line per run, except the runs these files already have
 *   node sim/bench.ts table <rows.jsonl>...
 *
 * The three queues with today's kernel run with several settings (`maxRuns`/`maxBatch`) and are reported at whichever
 * setting was best for them in each scenario (lowest 95th percentile, then lowest median). The evidence queue runs with
 * its defaults only.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { evidence } from "./evidence.ts"
import type { Shape } from "./kernel.ts"
import { cached, improved, today } from "./kernel.ts"
import type { Options } from "./workload.ts"
import { quantile, workload } from "./workload.ts"
import type { Outcome } from "./world.ts"
import { simulate } from "./world.ts"

const trouble = { broken: 0.1, clashing: 0.02, flake: 0.001 }
const none = { broken: 0, clashing: 0, flake: 0 }

const scenarios: ReadonlyArray<Omit<Options, "seed">> = [
  { name: "representative", ...trouble },
  { name: "busy", ...trouble, perHour: 16 },
  { name: "scarce", ...trouble, machines: 104 },
  {
    name: "reviewed",
    ...trouble,
    review: 3
  },
  { name: "flaky", ...trouble, flake: 0.005 },
  {
    name: "red target",
    ...trouble,
    foreign: { count: 1, repairHours: 4 }
  },
  { name: "calm", ...none },
  {
    name: "nothing independent",
    ...trouble,
    footprint: "everything"
  },
  { name: "heavy setup", ...trouble, setup: 120 }
]

const shapes: Readonly<Record<"today" | "cached" | "improved", ReadonlyArray<Shape>>> = {
  today: [
    { maxRuns: 2, maxBatch: 4 },
    { maxRuns: 4, maxBatch: 4 },
    { maxRuns: 8, maxBatch: 8 },
    { maxRuns: 16, maxBatch: 2 }
  ],
  cached: [
    { maxRuns: 4, maxBatch: 4 },
    { maxRuns: 8, maxBatch: 4 },
    { maxRuns: 16, maxBatch: 2 },
    { maxRuns: 8, maxBatch: 4, reruns: 0 },
    { maxRuns: 16, maxBatch: 2, reruns: 0 }
  ],
  improved: [{ maxRuns: 8, maxBatch: 4 }, { maxRuns: 16, maxBatch: 2 }]
}
const seeds = [1, 2, 3, 4, 5]
const count = 60

type Row = Omit<Outcome, "waits"> & {
  readonly scenario: string
  readonly seed: number
  readonly queue: "today" | "cached" | "improved" | "evidence"
  readonly shape: string
  readonly waits: ReadonlyArray<number | null>
}

/** The rows of the files that exist. */
const read = (files: ReadonlyArray<string>): ReadonlyArray<Row> =>
  files.filter(existsSync).flatMap((file) =>
    readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))
  )

const [mode, ...rest] = process.argv.slice(2)

if (mode === "rows") {
  const [share, out] = rest as [string, string]
  const label = (shape: Shape | undefined): string =>
    shape === undefined ? "defaults" : `${shape.maxRuns}/${shape.maxBatch}${shape.reruns === 0 ? " no rerun" : ""}`
  const done = new Set(
    read(rest.slice(1)).map((row) => `${row.scenario} ${row.seed} ${row.queue} ${row.shape}`)
  )
  const [part, parts] = share.split("/").map(Number) as [number, number]
  const jobs = seeds.flatMap((seed) =>
    scenarios.flatMap((scenario) => [
      ...shapes.today.map((shape) => ({ seed, scenario, queue: "today" as const, shape })),
      ...shapes.cached.map((shape) => ({ seed, scenario, queue: "cached" as const, shape })),
      ...shapes.improved.map((shape) => ({ seed, scenario, queue: "improved" as const, shape })),
      { seed, scenario, queue: "evidence" as const, shape: undefined }
    ])
  ).filter(({ queue, scenario, seed, shape }) => !done.has(`${scenario.name} ${seed} ${queue} ${label(shape)}`))
  for (const [index, { queue, scenario, seed, shape }] of jobs.entries()) {
    if (index % parts !== part - 1) continue
    const input = workload({ ...scenario, seed, changes: count })
    const make = shape === undefined ? evidence() : { today, cached, improved }[queue](shape)
    const outcome = simulate(input, make)
    const row: Row = {
      scenario: scenario.name,
      seed,
      queue,
      shape: label(shape),
      ...outcome,
      waits: outcome.waits.map((wait) => wait === Infinity ? null : Math.round(wait * 10) / 10)
    }
    appendFileSync(out, `${JSON.stringify(row)}\n`)
  }
} else if (mode === "table") {
  const rows = read(rest)
  const round = (n: number): number | "never" => Number.isFinite(n) ? Math.round(n * 10) / 10 : "never"
  const at = (runs: ReadonlyArray<Row>, share: number): number =>
    quantile(runs.flatMap((row) => row.waits.map((wait) => wait ?? Infinity)), share)
  const table = scenarios.flatMap(({ name }) =>
    (["today", "cached", "improved", "evidence"] as const).flatMap((queue) => {
      const mine = rows.filter((row) => row.scenario === name && row.queue === queue)
      if (mine.length === 0) return []
      const settings = [...new Set(mine.map((row) => row.shape))].map((shape) =>
        mine.filter((row) => row.shape === shape)
      )
      const score = (runs: ReadonlyArray<Row>): number =>
        Math.min(at(runs, 0.95), 1e6) * 1e6 + Math.min(at(runs, 0.5), 1e6)
      const best = settings.reduce((left, right) => score(right) < score(left) ? right : left)
      const sum = (of: (row: Row) => number): number => best.reduce((total, row) => total + of(row), 0)
      const good = best.flatMap((row) => row.waits)
      return [[
        name,
        queue,
        best[0]!.shape,
        round((100 * good.filter((wait) => wait !== null && wait <= 1).length) / good.length),
        round(at(best, 0.5)),
        round(at(best, 0.95)),
        best.map((row) => round(at([row], 0.95))).join(" "),
        good.length,
        sum((row) => row.goodSentBack),
        sum((row) => row.goodRejected),
        sum((row) => row.blames),
        sum((row) => row.wrongBlames),
        sum((row) => row.regressions),
        round(sum((row) => row.machineMinutes) / sum((row) => row.landed)),
        settings.map((runs) => `${runs[0]!.shape}: ${round(at(runs, 0.5))} ${round(at(runs, 0.95))}`).join("; ")
      ]]
    })
  )
  const columns =
    "scenario, queue, setting, % landed in 1 min, median min, p95 min, p95 by seed, good changes, good sent back, "
    + "good rejected, blames, wrong blames, target made worse, machine min per landing, median and p95 of every setting"
  const lines = [columns, ...table].map((line) => JSON.stringify(line))
  process.stdout.write(
    `{"changesPerRun":${count},"seeds":${JSON.stringify(seeds)},"runs":${rows.length},"table":[\n${
      lines.join(",\n")
    }\n]}\n`
  )
} else {
  process.stderr.write("usage: node sim/bench.ts rows <part>/<parts> <rows.jsonl> | table <rows.jsonl>...\n")
  process.exitCode = 2
}
