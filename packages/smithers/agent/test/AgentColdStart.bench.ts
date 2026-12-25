/**
 * How long a new process takes to settle its agent's first cell, and what the
 * cells after it cost.
 *
 * Every sample is a separate Node process running `fixtures/cold-start/entry.ts`:
 * the production agent loop, the default sandbox and the in-memory engine, with
 * a scripted model that answers at once. No number here is a model's latency.
 * The process reports its phases apart, because they regress for different
 * reasons:
 *
 * - boot: Node's start and the `vibelang/register` preload, to the first line.
 * - import: loading the agent, its harness and their dependencies.
 * - services: building the layers, the sandbox's WebAssembly engine included.
 * - first cell: from starting the run to its first settled cell, in code that
 *   has never run.
 * - warm cell: from one settled cell to the next in the same run, for cells
 *   that do what the first does. The completing cell is left out.
 * - new run: the first cell of a second run on the same services, which opens
 *   its own realm.
 * - rebuilt: services built again in the same process, and their first cell.
 *
 * The process is cold and the disk is not. The discarded start fills the page
 * cache and VibeLang's compile cache. Node's compile cache stays off. Sources
 * load as TypeScript, as they do in this checkout, so the import phase includes
 * stripping their types, which the published JavaScript does not need.
 *
 * Every start must exit cleanly and pass `expectColdStart`. Times are reported
 * and not judged.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false --reporter=verbose test/AgentColdStart.bench.ts`.
 * `AGENT_COLD_START_SAMPLES=<file>` also writes every start as JSON.
 */
import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"
import { type ColdStart, coldStart, expectColdStart } from "./fixtures/cold-start/launch.ts"

const cells = { cold: 8, warm: 3 }
const iterations = 20
const warmupIterations = 1

/** Nearest rank. */
const percentile = (samples: ReadonlyArray<number>, p: number): number =>
  [...samples].sort((left, right) => left - right)[Math.ceil((p / 100) * samples.length) - 1]!

const row = (name: string, samples: ReadonlyArray<number>, unit = "ms"): string => {
  const figure = (value: number): string => `${value.toFixed(1)}${unit}`
  return `  ${name.padEnd(28)} p50=${figure(percentile(samples, 50))} p95=${figure(percentile(samples, 95))}` +
    ` min=${figure(Math.min(...samples))} max=${figure(Math.max(...samples))} n=${samples.length}`
}

const report = (starts: ReadonlyArray<ColdStart>): string => {
  const receipts = starts.map((start) => start.receipt)
  const mib = (bytes: number): number => bytes / 1_048_576
  return [
    `\nagent cold start: ${starts.length} processes, ${warmupIterations} discarded`,
    row("spawn to first cell", starts.map((start) => start.firstCellMs)),
    row("  boot", receipts.map((receipt) => receipt.bootMs)),
    row("  import", receipts.map((receipt) => receipt.importMs)),
    row("  services", receipts.map((receipt) => receipt.servicesMs)),
    row("  first cell", receipts.map((receipt) => receipt.cold.settledMs[0]!)),
    row("    to the model's request", receipts.map((receipt) => receipt.cold.askedMs[0]!)),
    row("    opening the realm", receipts.map((receipt) => receipt.cold.realmMs)),
    row(
      "warm cell",
      receipts.flatMap(({ cold }) =>
        cold.settledMs.slice(1, -1).map((settled, cell) => settled - cold.settledMs[cell]!)
      )
    ),
    row("new run, first cell", receipts.map((receipt) => receipt.reused.settledMs[0]!)),
    row("rebuilt services", receipts.map((receipt) => receipt.rebuiltServicesMs)),
    row("rebuilt, first cell", receipts.map((receipt) => receipt.rebuilt.settledMs[0]!)),
    row("rss after import", receipts.map((receipt) => mib(receipt.rssBytes.imported)), "MiB"),
    row("rss at first cell", receipts.map((receipt) => mib(receipt.rssBytes.firstCell)), "MiB"),
    row("rss peak", receipts.map((receipt) => mib(receipt.rssBytes.peak)), "MiB")
  ].join("\n")
}

test("agent cold start", async ({ bench }) => {
  const starts: Array<ColdStart> = []
  await bench("cold process to first settled cell", async () => {
    const start = await coldStart(cells)
    expectColdStart(start, cells)
    starts.push(start)
    // The process goes on to its warm runs after the interval this names.
    return { overriddenDuration: start.firstCellMs }
  }).run({ iterations, warmupIterations, time: 0, warmupTime: 0 })

  const measured = starts.slice(warmupIterations)
  expect(measured).toHaveLength(iterations)
  console.log(report(measured))
  const file = process.env.AGENT_COLD_START_SAMPLES
  if (file !== undefined) {
    writeFileSync(file, JSON.stringify({ cells, discarded: starts.slice(0, warmupIterations), measured }))
  }
}, 600_000)
