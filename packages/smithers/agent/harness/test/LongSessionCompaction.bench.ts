/**
 * What compaction costs a long session, and what the session still has after
 * it: the same 248 frames, about a million tokens of transcript, in a 60,000
 * and in a 200,000 token context window.
 *
 * Each session is the production loop (`CellTurn.run`, the QuickJS realm, the
 * real context window and compaction) reading one 14,000 byte module a frame,
 * so its context fills and is compacted over and over. The model is offline
 * and deterministic (see `fixtures/longSession.ts`), so no number here says
 * anything about a live model: a real compaction also waits for its summary
 * call. The engine keeps no journal, so none says what a durable host adds.
 *
 * Checked on every session, warm-up included:
 *
 * - Nothing required is lost: the task, every fact read so far and the recent
 *   tail reach the model on every frame, whichever summary carries them.
 * - The context is bounded: no frame is sent more than the window less its
 *   reserve, and every compaction leaves the same size behind.
 *
 * Checked on the measurements:
 *
 * - A session's last compactions cost what its first ones did, so nothing in
 *   them grows with the length of the session.
 * - The heap retained between compactions stays flat, while the text they
 *   replaced adds up to megabytes.
 *
 * Reported: each compaction's harness time (from the close of the frame before
 * to the settlement, without the offline summarizer's own time), its share of
 * the session, the context before and after, the retained heap, and the peak
 * RSS of the whole Vitest worker. A p95 over fewer than 20 compactions is
 * printed as `n/a`. Vitest's own table times whole sessions with the fixture's
 * checks in them, so read the printed figures instead. With
 * `SMITHERS_BENCH_ARTIFACT_DIR` set, every raw sample is written there as
 * `long-session-compaction.json`, which is never overwritten.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false --reporter=verbose test/LongSessionCompaction.bench.ts`.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { afterAll, describe, expect, test } from "vitest"
import * as LongSession from "./fixtures/longSession.ts"

setFlagsFromString("--expose-gc")
const collect = runInNewContext("gc") as () => void
const mib = 1_024 * 1_024

interface Workload {
  readonly name: string
  readonly shape: LongSession.Shape
  /** Compactions one session makes, which its shape decides. */
  readonly compactions: number
  readonly sessions: number
}

const session = { frames: 248, outputBytes: 14_000, factEvery: 4 }

const workloads: ReadonlyArray<Workload> = [
  { name: "60k window", shape: { ...session, contextWindowTokens: 60_000 }, compactions: 40, sessions: 3 },
  { name: "200k window", shape: { ...session, contextWindowTokens: 200_000 }, compactions: 6, sessions: 4 }
]

const warmups = 1

/** Nearest-rank percentile. */
const percentile = (samples: ReadonlyArray<number>, p: number): number =>
  [...samples].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * samples.length) - 1)]!

const artifacts: Array<unknown> = []
afterAll(() => {
  const directory = process.env["SMITHERS_BENCH_ARTIFACT_DIR"]
  if (directory === undefined || directory === "") return
  writeFileSync(
    join(directory, "long-session-compaction.json"),
    JSON.stringify({ node: process.version, warmups, workloads: artifacts }, undefined, 2),
    { flag: "wx" }
  )
})

/** Runs one session and refuses its timings unless it kept everything it must. */
const sound = async (workload: Workload, options: LongSession.Options = {}): Promise<LongSession.Session> => {
  const session = await LongSession.run(workload.shape, options)
  if (session.faults.length > 0) throw new Error(session.faults.join("\n"))
  if (session.answer !== `read ${workload.shape.frames - 1} modules`) throw new Error(`ended on ${session.answer}`)
  if (session.crossings.length !== workload.compactions) {
    throw new Error(`compacted ${session.crossings.length} times, not ${workload.compactions}`)
  }
  return session
}

describe("@smthrs/harness long-session compaction (offline model)", () => {
  test.for(workloads)(
    "$name: cost, retained context and retained heap",
    { timeout: 120_000 },
    async (workload, { bench }) => {
      const { compactions, name, sessions, shape } = workload
      const runs: Array<LongSession.Session> = []
      await bench(`${name}: ${shape.frames} frames, ${compactions} compactions`, async () => {
        runs.push(await sound(workload))
      }).run({ iterations: sessions, warmupIterations: warmups, time: 0, warmupTime: 0 })
      const measured = runs.slice(-sessions)
      const heap = (await sound(workload, { collect })).heapBytes
      const rssBytes = process.resourceUsage().maxRSS * 1_024
      artifacts.push({ name, shape, sessions: measured, heapBytes: heap, rssBytes })

      const costs = measured.flatMap((session) => session.crossings.map((crossing) => crossing.harnessMs))
      // The first compaction has no summary to extend, so ageing is read off the quarters of the rest.
      const quarter = Math.ceil((compactions - 1) / 4)
      const early = measured.flatMap((session) => session.crossings.slice(1, 1 + quarter)).map((each) => each.harnessMs)
      const late = measured.flatMap((session) => session.crossings.slice(-quarter)).map((each) => each.harnessMs)
      const [first] = measured
      const after = first!.crossings.map((crossing) => crossing.after)
      const replaced = first!.crossings.map((crossing) => crossing.before - crossing.after)
      const share = percentile(
        measured.map((session) => session.crossings.reduce((sum, each) => sum + each.harnessMs, 0) / session.sessionMs),
        50
      )
      const growth = heap.at(-1)! - heap[1]!
      console.log(
        `\n${name}: ${shape.frames} frames, ${compactions} compactions a session, ${sessions} sessions after ${warmups} warm-up\n` +
          `  compaction p50=${percentile(costs, 50).toFixed(2)}ms p95=${
            costs.length < 20 ? "n/a" : `${percentile(costs, 95).toFixed(2)}ms`
          } max=${Math.max(...costs).toFixed(2)}ms n=${costs.length}, ${(share * 100).toFixed(1)}% of a ${
            percentile(measured.map((session) => session.sessionMs), 50).toFixed(0)
          }ms session\n` +
          `  first quarter p50=${percentile(early, 50).toFixed(2)}ms, last quarter p50=${
            percentile(late, 50).toFixed(2)
          }ms\n` +
          `  context: largest request ${first!.peakTokens} tokens; ${first!.crossings[0]!.before} → ${
            Math.min(...after)
          } to ${Math.max(...after)} tokens left by each compaction\n` +
          `  retained heap: ${(heap[1]! / mib).toFixed(2)} MiB after the second compaction, ${
            (heap.at(-1)! / mib).toFixed(2)
          } MiB after the last (${(growth / mib).toFixed(2)} MiB of growth); process peak RSS ${
            (rssBytes / mib).toFixed(0)
          } MiB`
      )

      // The same session every time: only the clock may differ.
      for (const session of measured) {
        expect(session.crossings.map((each) => [each.frame, each.before, each.after])).toEqual(
          first!.crossings.map((each) => [each.frame, each.before, each.after])
        )
      }
      // Retained context comes back to one size, within the frame a cut may fall either side of.
      expect(Math.max(...after) - Math.min(...after)).toBeLessThan(
        first!.crossings[0]!.before / first!.crossings[0]!.frame
      )
      // Generous for a loaded host; a cost that adds up over the session passes it by far.
      expect(percentile(late, 50) / percentile(early, 50)).toBeLessThan(2.5)
      // Over three bytes of text a token were replaced since the second reading; a loop still holding them fails this.
      expect(growth).toBeLessThan(2 * replaced.slice(2).reduce((sum, tokens) => sum + tokens, 0))
    }
  )
})
