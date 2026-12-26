/**
 * Scaling of `Chain.run` over a growing journal: a whole run, and the resume
 * of a run that lost its journal in the middle of its last link.
 *
 * Three journals, under the production QuickJS runner and the default budgets:
 *
 * 1. a short chain alone;
 * 2. a chain as long as the default link budget allows, alone;
 * 3. the same long chain in a journal that 20 finished runs share.
 *
 * A resume must replay the settled calls without running them, run the call
 * whose receipt was lost and the rest live, ask the author nothing, and leave
 * exactly the journal an uninterrupted run leaves. Every sample is checked.
 *
 * The cost budget is counted, not timed:
 *
 * - A run reads the journal once, however many events it appends.
 * - A resume folds the journal a constant number of times (`passes`).
 *
 * The two time ratios are generous guards against superlinear growth. The
 * author is a function and the handler computes its result, so every number is
 * runtime cost. None of them is the latency of a live model or tool.
 *
 * Each journal also prints one JSON line with its raw samples, in milliseconds.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/ChainResumeScaling.bench.ts`.
 */
import { describe, expect, test } from "vitest"
import * as Chain from "../src/Chain.ts"
import type * as Event from "../src/Event.ts"
import { calls, crash, everyCall, foldPasses, maxPasses, open, settled, terminal } from "./ChainResumeFixture.ts"

/** Link 0 only authors, so the default budget leaves this many scripted links. */
const longest = Chain.defaultMaxLinks - 1

const journals = [
  { links: 3, finishedRuns: 0 },
  { links: longest, finishedRuns: 0 },
  { links: longest, finishedRuns: 20 }
] as const

const summary = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((a, b) => a - b)
  const percentile = (rank: number) => sorted[Math.ceil(rank * sorted.length) - 1]!
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95) }
}

describe("@smthrs/chain journal scaling (QuickJS runner)", () => {
  test("a whole run and a crash resume over three journals", async ({ bench }) => {
    const rows: Array<{
      readonly events: number
      readonly passes: number
      readonly perEventUs: number
      readonly resume: ReturnType<typeof summary>
      readonly run: ReturnType<typeof summary>
    }> = []
    for (const { finishedRuns, links } of journals) {
      const { crashed, finished, whole } = await crash(links, finishedRuns)
      const passes = await foldPasses(crashed, links)

      /** Times runs over `history`. Opening, checking and closing each chain stay outside the sample. */
      const measure = async (
        name: string,
        history: ReadonlyArray<Event.Event>,
        expected: { readonly authored: number; readonly executed: ReadonlyArray<string> },
        options: { readonly iterations: number; readonly warmupIterations: number }
      ) => {
        let chain: Awaited<ReturnType<typeof open>>
        let result: Awaited<ReturnType<typeof chain.run>>
        const measured = await bench(`${name} (${links} links, ${finishedRuns} finished runs)`, {
          afterEach: async () => {
            const { events, ...cost } = await chain.close()
            expect(result).toEqual(terminal(links))
            expect(cost).toEqual({
              ...expected,
              appends: whole.length - history.length,
              read: history.length,
              reads: 1
            })
            expect(events.length).toBe(whole.length)
            expect(events.slice(history.length)).toEqual(whole.slice(history.length))
          },
          beforeEach: async () => {
            chain = await open(history, links)
          },
          retainSamples: true
        }, async () => {
          result = await chain.run()
        }).run({ ...options, time: 0, warmupTime: 0 })
        return measured.latency.samples!.map((sample) => Number(sample.toFixed(3)))
      }

      const run = await measure(
        "run",
        finished,
        { authored: links, executed: everyCall(links) },
        { iterations: 10, warmupIterations: 2 }
      )
      const resume = await measure(
        "resume",
        crashed,
        { authored: 0, executed: everyCall(links).slice(settled - calls) },
        { iterations: 40, warmupIterations: 8 }
      )
      const { heapUsed, rss } = process.memoryUsage()
      console.log(JSON.stringify({ links, finishedRuns, events: crashed.length, passes, run, resume, heapUsed, rss }))
      rows.push({
        events: crashed.length,
        passes,
        perEventUs: (summary(run).p50 * 1_000) / (whole.length - finished.length),
        resume: summary(resume),
        run: summary(run)
      })
    }

    console.log(
      "\nChain.run over a growing journal (QuickJS runner, deterministic author)\n" +
        rows.map((row) =>
          `  events=${String(row.events).padStart(6)}  run p50=${row.run.p50.toFixed(1)}ms (n=${row.run.n}, ${
            row.perEventUs.toFixed(0)
          }µs per event)  resume p50=${row.resume.p50.toFixed(1)}ms p95=${
            row.resume.p95.toFixed(1)
          }ms (n=${row.resume.n}, ${settled} replayed, ${calls - settled} live)  passes=${row.passes.toFixed(1)}`
        ).join("\n")
    )
    const first = rows[0]!
    const last = rows.at(-1)!
    for (const row of rows) expect(row.passes).toBeLessThan(maxPasses)
    // The last journal holds over 200 times the events of the first.
    expect(last.events / first.events).toBeGreaterThan(200)
    expect(last.resume.p50 / first.resume.p50).toBeLessThan(4)
    expect(last.perEventUs / first.perEventUs).toBeLessThan(4)
  }, 180_000)
})
