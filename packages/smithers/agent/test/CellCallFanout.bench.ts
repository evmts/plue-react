/**
 * Throughput and per-call overhead of the flow calls one agent cell makes,
 * against how many it makes and how it awaits them.
 *
 * - One call at a time against `Promise.all`, at 8, 64 (the default call cap)
 *   and, in memory, 256 calls (the most the sandbox takes from one turn). The
 *   host settles a cell's calls one at a time by design, so `Promise.all` is
 *   expected to buy nothing: the table is what a cell author pays per call.
 * - One call that fans the same work out on the host, the documented way to get
 *   real concurrency.
 * - The same calls over the durable engine, whose journal is SQLite in memory:
 *   the cost of the journal's statements, without a disk's flushes.
 * - Attached child agents, where every call is a nested run with its own turn.
 *
 * A per-call sample is the time from one call's handler starting to the next
 * one's: settle and record the first, resume or drain the cell, admit, record
 * and dispatch the second. The cost of starting an agent run is not in it.
 *
 * Every run, warmup included, is checked before its numbers count: answers and
 * executions in issue order, each exactly once, the peak number of open calls,
 * and four engine dispatches a call. The cost per call must also stay flat,
 * both from the narrowest width to the widest and from the first quarter of a
 * run's calls to the last, which work that grows with the calls already made or
 * still queued would break.
 *
 * The model is scripted, so no number here includes a live provider.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/CellCallFanout.bench.ts`.
 */
import type { TestContext } from "vitest"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import type { Engine, Host, Observed, Shape } from "./CellCallFanout.ts"
import { expectContract, makeHost } from "./CellCallFanout.ts"

interface Case {
  readonly shape: Shape
  readonly width: number
  readonly iterations: number
}

interface Row extends Case {
  /** Median time of a whole agent run, in milliseconds. */
  readonly runMs: number
  /** Every gap between two successive units of work, in milliseconds. */
  readonly gaps: ReadonlyArray<number>
  /** Median gap of a run's last quarter over that of its first. */
  readonly drift: number
}

const warmupIterations = 2

const percentile = (samples: ReadonlyArray<number>, fraction: number) =>
  [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1] ?? Number.NaN

const gapsOf = ({ startedAt }: Observed) => startedAt.slice(1).map((at, index) => at - startedAt[index]!)

const measure = async (
  bench: TestContext["bench"],
  host: Host,
  idle: Observed,
  engine: Engine,
  { iterations, shape, width }: Case
): Promise<Row> => {
  const runs: Array<Observed> = []
  const result = await bench(`${engine}: ${shape} x${width}`, async () => {
    runs.push(await host.run(shape, width, { calls: Math.max(64, width) }))
  }).run({ iterations, warmupIterations, time: 0, warmupTime: 0 })
  expect(runs).toHaveLength(iterations + warmupIterations)
  for (const run of runs) expectContract(run, idle, shape, width)

  const gaps = runs.slice(warmupIterations).map(gapsOf)
  const quarter = Math.max(1, Math.floor((width - 1) / 4))
  return {
    shape,
    width,
    iterations,
    runMs: result.latency.p50,
    gaps: gaps.flat(),
    drift: percentile(gaps.flatMap((run) => run.slice(-quarter)), 0.5) /
      percentile(gaps.flatMap((run) => run.slice(0, quarter)), 0.5)
  }
}

const report = (label: string, rows: ReadonlyArray<Row>) => {
  const memory = process.memoryUsage()
  console.log(
    `\n${label}\n` +
      rows.map((row) => {
        const head = `  ${row.shape.padEnd(10)} width=${String(row.width).padStart(3)}  runs=${
          String(row.iterations).padStart(2)
        }  run p50=${row.runMs.toFixed(1).padStart(7)}ms`
        // One call has no successor to time, and a batch's work overlaps.
        if (row.shape === "batched" || row.gaps.length === 0) return head
        const total = row.gaps.reduce((sum, gap) => sum + gap, 0)
        return `${head}  per call p50=${percentile(row.gaps, 0.5).toFixed(2)}ms p95=${
          percentile(row.gaps, 0.95).toFixed(2)
        }ms (n=${row.gaps.length})  ${(1_000 * row.gaps.length / total).toFixed(0)} calls/s  last/first quarter=${
          row.drift.toFixed(2)
        }`
      }).join("\n") +
      `\n  rss=${(memory.rss / 2 ** 20).toFixed(0)}MiB heap=${(memory.heapUsed / 2 ** 20).toFixed(0)}MiB`
  )
}

/**
 * Asserts the median cost per call neither climbs with the width nor within a
 * run. Constant work keeps both near 1; the factor is for a loaded host.
 */
const expectFlatPerCall = (rows: ReadonlyArray<Row>, shape: Shape, factor: number) => {
  const own = rows.filter((row) => row.shape === shape && row.gaps.length > 0)
  const medians = own.map((row) => percentile(row.gaps, 0.5))
  expect(medians.at(-1)! / medians[0]!, `${shape}: widest over narrowest cost per call`).toBeLessThan(factor)
  expect(own.at(-1)!.drift, `${shape}: last quarter over first quarter of a run`).toBeLessThan(factor)
}

const plans: { readonly [E in Engine]: ReadonlyArray<Case> } = {
  memory: [
    { shape: "sequential", width: 8, iterations: 20 },
    { shape: "concurrent", width: 8, iterations: 20 },
    { shape: "sequential", width: 64, iterations: 10 },
    { shape: "concurrent", width: 64, iterations: 10 },
    { shape: "batched", width: 64, iterations: 20 },
    { shape: "concurrent", width: 256, iterations: 5 }
  ],
  sqlite: [
    { shape: "sequential", width: 8, iterations: 5 },
    { shape: "concurrent", width: 8, iterations: 5 },
    { shape: "sequential", width: 64, iterations: 5 },
    { shape: "concurrent", width: 64, iterations: 5 },
    { shape: "batched", width: 64, iterations: 5 }
  ]
}

describe.each(["memory", "sqlite"] as const)("cell calls on the %s engine", (engine) => {
  let host: Host
  beforeAll(async () => {
    host = await makeHost(engine)
  })
  afterAll(() => host.dispose())

  test("awaited one by one, under Promise.all, and fanned out inside one call", async ({ bench }) => {
    const idle = await host.run("concurrent", 0)
    const rows: Array<Row> = []
    for (const plan of plans[engine]) rows.push(await measure(bench, host, idle, engine, plan))
    report(`flow calls from one cell, ${engine} engine`, rows)
    expectFlatPerCall(rows, "sequential", 2)
    expectFlatPerCall(rows, "concurrent", 2)
  }, 180_000)
})

describe("attached child agents on the memory engine", () => {
  let host: Host
  beforeAll(async () => {
    host = await makeHost("memory")
  })
  afterAll(() => host.dispose())

  test("under Promise.all", async ({ bench }) => {
    const idle = await host.run("children", 0)
    const rows: Array<Row> = []
    for (const width of [1, 4, 16]) {
      rows.push(await measure(bench, host, idle, "memory", { shape: "children", width, iterations: 10 }))
    }
    report("child agents from one cell, memory engine", rows)
    expectFlatPerCall(rows, "children", 2)
  }, 180_000)
})
