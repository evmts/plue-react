/**
 * How long an agent run takes to settle once it is cancelled, by where the run
 * was: streaming a model reply, inside a cell's tool call, part way through a
 * fan-out of calls, or parked on a question.
 *
 * Every trial launches a run on one long-lived host (control plane, production
 * executor and durable engine over two real SQLite files), brings it to that
 * point, cancels it through `Control.cancel` and measures, from that call:
 *
 * - `finalized`: the stalled stream's or tool's finalizer ran;
 * - `receipt`: the caller has its answer;
 * - `settled`: both databases hold the run as cancelled (the bench's latency);
 * - `drained`: no fiber the run started is alive.
 *
 * A trial that settled fast by skipping something fails the bench: each one
 * checks the rows and the terminal events, that the finalizers ran, no side
 * effect came late, no fiber was orphaned and the next run on the host
 * completed (`test/fixtures/cancellation-host.ts`). Every trial still runs, so
 * a failure says how many were wrong and how. The summary also counts the runs
 * whose `control.run.cancelled` was journaled twice (`Trial.repeated`).
 *
 * The median is held under a quarter of the engine's cancel poll, which is how
 * a cancel that is no longer delivered to the running fiber, and only found by
 * the poll, shows up.
 *
 * The model is scripted and stalls on purpose, so these are the runtime's
 * latencies. They say nothing about how fast a live provider's stream closes.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/CancellationSettlement.bench.ts`,
 * with `--reporter=default` to see the summaries, `-t <point>` for one point.
 * `SMITHERS_BENCH_ARTIFACT_DIR` names an existing directory to keep every raw sample in.
 */
import * as Ownership from "@smthrs/run-store/Ownership"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import * as CancellationHost from "./fixtures/cancellation-host.ts"

setFlagsFromString("--expose-gc")
const collect = runInNewContext("gc") as () => void
const mib = 1_024 * 1_024

const warmups = 3
const iterations = 20

const root = mkdtempSync(join(tmpdir(), "agent-cancellation-bench-"))
const scope = Effect.runSync(Scope.make())
let host: CancellationHost.Host

beforeAll(async () => {
  host = await Effect.runPromise(Scope.provide(CancellationHost.make(root), scope))
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  rmSync(root, { recursive: true, force: true })
})

const cancelled = (point: CancellationHost.Point): Promise<CancellationHost.Trial> =>
  Effect.runPromise(CancellationHost.trial(host, point))

/** The nearest-rank percentile. */
const percentile = (samples: ReadonlyArray<number>, rank: number): number =>
  [...samples].sort((a, b) => a - b)[Math.ceil((rank / 100) * samples.length) - 1]!

const measures = ["finalizedMs", "receiptMs", "settledMs", "drainedMs", "followUpMs"] as const

describe("@smthrs/agent cancellation settlement", () => {
  for (const point of CancellationHost.points) {
    test(`cancel at ${point}`, { timeout: 120_000 }, async ({ bench }) => {
      const warmup: Array<CancellationHost.Trial> = []
      for (let trial = 0; trial < warmups; trial++) warmup.push(await cancelled(point))
      collect()
      const before = process.memoryUsage()

      const samples: Array<CancellationHost.Trial> = []
      await bench(`${point}: Control.cancel until both rows are cancelled`, async () => {
        const trial = await cancelled(point)
        samples.push(trial)
        return { overriddenDuration: trial.settledMs }
      }).run({ iterations, warmupIterations: 0, time: 0, warmupTime: 0 })

      collect()
      const after = process.memoryUsage()
      const memory = {
        heapGrowthMiB: (after.heapUsed - before.heapUsed) / mib,
        rssGrowthMiB: (after.rss - before.rss) / mib,
        rssMiB: after.rss / mib
      }
      const artifacts = process.env["SMITHERS_BENCH_ARTIFACT_DIR"]
      if (artifacts !== undefined) {
        // `wx`: a kept result is never overwritten.
        writeFileSync(
          join(artifacts, `cancellation-settlement-${point}.json`),
          `${JSON.stringify({ point, node: process.version, memory, warmup, samples }, undefined, 2)}\n`,
          { flag: "wx" }
        )
      }
      const faults = [...warmup, ...samples].flatMap((trial) => trial.faults.map((fault) => `${trial.runId}: ${fault}`))
      const lines = measures.flatMap((measure) => {
        const values = samples.flatMap((sample) => sample[measure] ?? [])
        return values.length === 0
          ? []
          : [
            `  ${measure.slice(0, -2).padEnd(9)} p50=${percentile(values, 50).toFixed(1)}ms ` +
            `p95=${percentile(values, 95).toFixed(1)}ms max=${Math.max(...values).toFixed(1)}ms`
          ]
      })
      console.log(
        `\n${point}: ${samples.length} cancelled runs after ${warmups} warmups, ${faults.length} faults, ` +
          `${[...warmup, ...samples].filter((trial) => trial.repeated).length} journaled as cancelled twice\n` +
          `${lines.join("\n")}\n` +
          `  after GC: heap ${memory.heapGrowthMiB.toFixed(2)} MiB and RSS ${
            memory.rssGrowthMiB.toFixed(2)
          } MiB more ` +
          `than before, RSS ${memory.rssMiB.toFixed(0)} MiB`
      )

      expect(samples.length).toBeGreaterThanOrEqual(iterations)
      expect(faults).toEqual([])
      expect(percentile(samples.map((sample) => sample.settledMs), 50))
        .toBeLessThan(Duration.toMillis(Ownership.heartbeatInterval) / 4)
    })
  }
})
