/**
 * Backpressure and credential cutting on a streamed model reply.
 *
 * A fast producer emits 2,400 provider chunks (about 2 MiB of text) whose
 * boundaries are placed inside the echoed credentials, so nearly every echo
 * arrives split across two or more chunks. The chunks cross an Effect
 * `Stream.buffer` bounded at 16 with the `suspend` strategy to a slow consumer
 * that runs each chunk through `StreamingCredentialCutter` (the cutter
 * `ModelTurnHost` applies before anything is recorded).
 *
 * Checked on every run:
 *
 * - Backpressure holds: the producer runs ahead, so the buffer is really in
 *   use, but never more than twice the buffer's capacity (plus the element in
 *   hand on each side). Twice, because the consumer side drains the queue a
 *   batch at a time: up to `capacity` elements sit in the queue while the
 *   batch just taken from it, up to `capacity` more, is being consumed.
 * - Zero leakage: the consumer compares every emitted piece against the
 *   expected redacted text at its offset, so the concatenation equals the
 *   input with every credential removed, and no piece contains a credential
 *   or the start of one that a later piece completes.
 * - Bounded memory: with the input allocated up front, heap retained after a
 *   forced collection stays near the baseline while the stream runs and once
 *   it ends, however much text passed through.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/StreamBackpressure.bench.ts`.
 */
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { describe, expect, test } from "vitest"
import { StreamingCredentialCutter } from "../src/StreamingCredentialCutter.ts"

setFlagsFromString("--expose-gc")
const collect = runInNewContext("gc") as () => void

const secret = "sk-ant-api03-backpressureBenchSecret0123456789abcdefQRS"
const extraSecret = "ghp_backpressureAdditionalToken0123456789"
const chunkCount = 2_400
const capacity = 16
const mib = 1_024 * 1_024
/** The queue's capacity plus one drained batch of at most `capacity`, plus the element in hand on each side. */
const maxInFlight = 2 * capacity + 2

/**
 * Builds the reply: ordinary text with a credential echoed after every few
 * hundred characters, and chunk boundaries cut through the echoes.
 */
const buildReply = () => {
  let seed = 0x1234_5678
  const random = (bound: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0
    return seed % bound
  }
  const filler = "const frame = await provider.next(); token stream delta; "
  const parts: Array<string> = []
  const cuts: Array<number> = []
  let length = 0
  let echoes = 0
  while (cuts.length < chunkCount - 1) {
    const plain = filler.repeat(1 + random(40)).slice(0, 200 + random(1_800))
    parts.push(plain, " ")
    length += plain.length + 1
    const echo = random(3) === 0 ? extraSecret : secret
    // A boundary strictly inside the echo, so it arrives split.
    cuts.push(length + 1 + random(echo.length - 2))
    parts.push(echo, " ")
    length += echo.length + 1
    echoes++
  }
  const text = parts.join("")
  const boundaries = [0, ...cuts, text.length]
  const chunks: Array<string> = []
  for (let index = 1; index < boundaries.length; index++) {
    chunks.push(text.slice(boundaries[index - 1], boundaries[index]))
  }
  // Credentials are surrounded by spaces, so cutting one never joins others.
  const expected = text.split(secret).join("").split(extraSecret).join("")
  return { text, chunks, expected, echoes }
}

const reply = buildReply()

interface RunStats {
  readonly maxAhead: number
  readonly emittedChars: number
  readonly heapBaseline: number
  readonly retainedPeak: number
  readonly retainedAfter: number
  readonly samplePeak: number
}

/** One full streamed run; throws on any leak or ordering fault. */
const runPipeline = (measureHeap: boolean): Promise<RunStats> => {
  if (measureHeap) collect()
  const heapBaseline = process.memoryUsage().heapUsed
  let produced = 0
  let consumed = 0
  let maxAhead = 0
  let offset = 0
  let retainedPeak = 0
  let samplePeak = 0
  const cutter = new StreamingCredentialCutter(secret, [extraSecret])
  const check = (piece: string) => {
    if (piece.length === 0) return
    if (!reply.expected.startsWith(piece, offset)) {
      throw new Error(`emitted text diverged from the redacted reply at ${offset}`)
    }
    offset += piece.length
  }
  const program = Stream.fromIterable(reply.chunks, { chunkSize: 1 }).pipe(
    Stream.tap(() => Effect.sync(() => produced++)),
    Stream.buffer({ capacity, strategy: "suspend" }),
    Stream.runForEach((chunk) =>
      Effect.gen(function*() {
        consumed++
        if (produced - consumed > maxAhead) maxAhead = produced - consumed
        check(cutter.push(chunk))
        if (measureHeap) {
          const used = process.memoryUsage().heapUsed - heapBaseline
          if (used > samplePeak) samplePeak = used
          if (consumed % 400 === 0) {
            collect()
            const retained = process.memoryUsage().heapUsed - heapBaseline
            if (retained > retainedPeak) retainedPeak = retained
          }
        }
        // The slow consumer: real timer waits, so the producer fills the buffer.
        if (consumed % 40 === 0) yield* Effect.sleep("1 millis")
        else yield* Effect.yieldNow
      })
    )
  )
  return Effect.runPromise(program).then(() => {
    check(cutter.finish())
    if (offset !== reply.expected.length) {
      throw new Error(`emitted ${offset} of ${reply.expected.length} redacted characters`)
    }
    if (produced !== chunkCount || consumed !== chunkCount) {
      throw new Error(`produced ${produced}, consumed ${consumed} of ${chunkCount}`)
    }
    let retainedAfter = 0
    if (measureHeap) {
      collect()
      retainedAfter = process.memoryUsage().heapUsed - heapBaseline
    }
    return { maxAhead, emittedChars: offset, heapBaseline, retainedPeak, retainedAfter, samplePeak }
  })
}

describe("@smthrs/model-host stream backpressure + credential cutting", () => {
  test("the reply really splits credentials across chunks", () => {
    expect(reply.chunks.length).toBe(chunkCount)
    expect(reply.echoes).toBeGreaterThanOrEqual(chunkCount - 1)
    expect(reply.chunks.join("")).toBe(reply.text)
    let split = 0
    for (const chunk of reply.chunks) {
      if (!chunk.includes(secret) && !chunk.includes(extraSecret)) {
        if (secret.split("").some((_, index) => index > 4 && chunk.endsWith(secret.slice(0, index)))) split++
        else if (extraSecret.split("").some((_, index) => index > 4 && chunk.endsWith(extraSecret.slice(0, index)))) {
          split++
        }
      }
    }
    // Most chunk ends hold a credential's opening part (all but very short heads).
    expect(split).toBeGreaterThan(chunkCount * 0.8)
    expect(reply.expected).not.toContain(secret)
    expect(reply.expected).not.toContain(extraSecret)
    expect(reply.text.length).toBeGreaterThan(1.5 * mib)
  })

  test("bounded buffer + slow consumer: backpressure, zero leakage, bounded heap", async ({ bench }) => {
    const measured = await runPipeline(true)
    console.log(
      `\nStream.buffer(capacity ${capacity}, suspend) → slow consumer → StreamingCredentialCutter\n` +
        `  ${chunkCount} chunks, ${(reply.text.length / mib).toFixed(2)} MiB in, ${
          (measured.emittedChars / mib).toFixed(2)
        } MiB out, ${reply.echoes} split credentials cut\n` +
        `  producer max ahead of consumer: ${measured.maxAhead} (capacity ${capacity}, bound ${maxInFlight})\n` +
        `  heap: peak live ${(measured.samplePeak / mib).toFixed(2)} MiB, retained after GC peak ${
          (measured.retainedPeak / mib).toFixed(2)
        } MiB, after run ${(measured.retainedAfter / mib).toFixed(2)} MiB`
    )
    // Backpressure: the producer runs ahead, but never past the bound (the
    // queue's capacity plus the one batch the consumer has drained from it).
    expect(measured.maxAhead).toBeGreaterThan(capacity / 2)
    expect(measured.maxAhead).toBeLessThanOrEqual(maxInFlight)
    // Bounded memory: retained heap is a fraction of the text streamed, and
    // nothing accumulates once the run ends.
    expect(measured.retainedPeak).toBeLessThan(reply.text.length / 2)
    expect(measured.retainedPeak).toBeLessThan(4 * mib)
    expect(measured.retainedAfter).toBeLessThan(2 * mib)

    const pipeline = await bench(`stream ${chunkCount} chunks through buffer(${capacity}) + cutter`, async () => {
      const stats = await runPipeline(false)
      if (stats.maxAhead > maxInFlight) throw new Error(`producer ran ${stats.maxAhead} ahead`)
    }).run({ iterations: 5, warmupIterations: 1, time: 0, warmupTime: 0 })

    let sink = 0
    let invocations = 0
    const cutterOnly = await bench(`StreamingCredentialCutter alone over ${chunkCount} split chunks`, () => {
      invocations++
      const cutter = new StreamingCredentialCutter(secret, [extraSecret])
      for (const chunk of reply.chunks) sink += cutter.push(chunk).length
      sink += cutter.finish().length
    }).run({ iterations: 20, warmupIterations: 2, time: 0, warmupTime: 0 })
    // Every invocation emitted exactly the redacted reply.
    expect(sink).toBe(reply.expected.length * invocations)

    console.log(
      `  pipeline p50=${pipeline.latency.p50.toFixed(1)}ms p99=${pipeline.latency.p99.toFixed(1)}ms (${
        (reply.text.length / mib / (pipeline.latency.p50 / 1_000)).toFixed(1)
      } MiB/s, ${(chunkCount / (pipeline.latency.p50 / 1_000)).toFixed(0)} chunks/s with consumer waits)\n` +
        `  cutter alone p50=${cutterOnly.latency.p50.toFixed(2)}ms (${
          (reply.text.length / mib / (cutterOnly.latency.p50 / 1_000)).toFixed(0)
        } MiB/s, ${((cutterOnly.latency.p50 * 1e6) / chunkCount).toFixed(0)}ns per chunk)`
    )
    // The cutter is linear in the text: far faster than the 1 ms consumer waits.
    expect(cutterOnly.latency.p50).toBeLessThan(pipeline.latency.p50)
  })
})
