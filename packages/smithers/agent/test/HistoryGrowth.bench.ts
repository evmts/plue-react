/**
 * What one more turn costs an agent as its uncompacted history grows.
 *
 * Runs the production agent loop for 72 turns with a scripted model that
 * answers at once (`HistoryGrowthRun.ts`) and reads the cost of a turn at 8,
 * 16, 32 and 64 turns of history, for three histories: a 2 KiB observation per
 * turn, a 12 KiB one, and a 2 KiB one bound to a new name every turn.
 *
 * - Time: from the model's reply until the next request reaches the model, so
 *   it holds the cell, its call, the journal, and the building, keying and
 *   encoding of the next request. It is the runtime's overhead on this host
 *   and says nothing about a provider's latency. Each mark pools the eight
 *   turns around it over three runs (n = 24).
 * - Request bytes: the encoded Anthropic body. With a fixed set of names every
 *   turn must add the same number of bytes. A new name adds a line to the state
 *   section of every later turn, until `VariablesPanel.bound` names are held.
 * - Prefix: every request must repeat the one before it and only add to it,
 *   which is what a provider's prompt cache is keyed on.
 * - Memory: a separate run collects the heap at the first and the last mark.
 *   What it retains must stay well below the total of the requests it sent.
 *
 * Compaction is disarmed. Under a 200,000-token window it starts once the
 * window is estimated above 184,000 tokens (`Compaction.shouldCompact`), which
 * no 2 KiB history here reaches and the 12 KiB one would before its last mark.
 *
 * Set `SMITHERS_BENCH_ARTIFACT_DIR` to keep every raw sample as
 * `history-growth.json` in that directory.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/HistoryGrowth.bench.ts`.
 */
import * as VariablesPanel from "@smthrs/harness/VariablesPanel"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { addedBytes, type Growth, run, spread, type Workload } from "./HistoryGrowthRun.ts"

const kib = 1_024
const mib = 1_024 * kib
const turns = 72
const iterations = 3
const [first, last] = [8, 64] as const
const marks = [first, 16, 32, last] as const
const timeout = 300_000

interface Case extends Workload {
  readonly label: string
}
const small: Case = { label: "2 KiB per turn", turns, observationBytes: 2 * kib, names: "reused" }
const large: Case = { label: "12 KiB per turn", turns, observationBytes: 12 * kib, names: "reused" }
const newNames: Case = { label: "2 KiB and a new name per turn", turns, observationBytes: 2 * kib, names: "fresh" }

/** Every raw sample of the file, written out by `afterAll` when asked for. */
const samples: Record<string, unknown> = { node: process.version, marks }

/** Nearest-rank quantile. */
const quantile = (values: ReadonlyArray<number>, q: number): number =>
  [...values].sort((left, right) => left - right)[Math.ceil(values.length * q) - 1]!

/** The overhead of the eight turns around a mark, pooled over the runs. */
const around = (runs: ReadonlyArray<Growth>, mark: number): ReadonlyArray<number> =>
  runs.flatMap((growth) => growth.overheadMs.slice(mark - 4, mark + 4))

describe("agent history growth", () => {
  // Loads and compiles every path once; its samples are discarded.
  beforeAll(async () => {
    await run({ ...small, turns: 32 })
  }, timeout)

  afterAll(() => {
    const directory = process.env.SMITHERS_BENCH_ARTIFACT_DIR
    if (directory === undefined || directory === "") return
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "history-growth.json"), JSON.stringify(samples, null, 2))
  })

  test.for([small, large, newNames])("turn cost with $label", { timeout }, async (workload, { bench }) => {
    const runs: Array<Growth> = []
    await bench(`${turns} turns, ${workload.label}`, async () => {
      runs.push(await run(workload))
    }).run({ iterations, time: 0, warmup: false })
    samples[workload.label] = runs

    console.log(
      `\n  ${workload.label}\n` + marks.map((mark) => {
        const pooled = around(runs, mark)
        return `    history=${String(mark).padStart(2)}  overhead p50=${quantile(pooled, 0.5).toFixed(1)}ms ` +
          `p95=${quantile(pooled, 0.95).toFixed(1)}ms (n=${pooled.length})  ` +
          `request=${(runs[0]!.requestBytes[mark]! / kib).toFixed(1)}KiB  added=${addedBytes(runs[0]!)[mark]}B`
      }).join("\n")
    )

    expect(runs.length).toBeGreaterThanOrEqual(iterations)
    for (const growth of runs) {
      expect(growth.requestBytes).toHaveLength(turns)
      // Each settled call ran once; no turn re-executed the ones before it.
      expect(growth.reads).toBe(turns - 1)
      expect(growth.compactions).toBe(0)
      expect(growth.rewrittenAt).toBeUndefined()
      expect(spread(growth.encodings)).toBe(0)
      // Constant from the start with fixed names, and once the panel is full with new ones.
      const steadyFrom = workload.names === "fresh" ? VariablesPanel.bound + 3 : 2
      expect(spread(addedBytes(growth).slice(steadyFrom))).toBeLessThanOrEqual(32)
      // Requests are deterministic: every run sends the same number of bytes.
      expect(growth.requestBytes).toEqual(runs[0]!.requestBytes)
    }
    // A turn that passes over its history a fixed number of times costs a + b * history, which
    // is less than `last / first` times as much at `last` on any host. One that passes over
    // every request already sent grows with the square and does not stay under it.
    expect(quantile(around(runs, last), 0.5) / quantile(around(runs, first), 0.5)).toBeLessThan(last / first)
  })

  test("memory retained by a 12 KiB history", { timeout }, async () => {
    const growth = await run(large, [first, last])
    const retained = growth.retainedBytes.get(last)! - growth.retainedBytes.get(first)!
    const sent = growth.requestBytes.slice(first, last).reduce((total, bytes) => total + bytes, 0)
    samples.memory = { retainedBytes: Object.fromEntries(growth.retainedBytes), sent }
    console.log(
      `\n  retained ${(retained / mib).toFixed(1)}MiB from turn ${first} to turn ${last}, ` +
        `while ${(sent / mib).toFixed(1)}MiB of requests were sent`
    )
    // Keeping one body per request would retain all of them.
    expect(retained).toBeLessThan(sent / 2)
  })
})
