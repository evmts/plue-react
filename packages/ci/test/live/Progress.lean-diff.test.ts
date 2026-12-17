/** Mirror Progress.traces through real child output. "r" ran, "h" hit, "f" failed, "s" skipped. */
import { expect, it } from "vitest"
import fixture from "../fixtures/lifecycle.ts"
import { monitor } from "./Boundary.vibe"

const traces: Array<[number[], string]> = [
  [[], ""],
  [[], "r0 f3"],
  [[0, 0], "h0 r1"],
  [[1], "s0 h9 r0"],
  [[1, 1], "r0 h0 f1 h1 f0"],
  [[1, 1], "f0 r1 f1"],
  [[1, 1], "h1 r0 f0"],
  [[5, 5, 5, 3, 2], "r0 h1 r2 h3 r4"],
  [[24, 1, 24, 1, 24, 1, 14, 1, 10], "h0 r1 h2 r3 h4 r5 h6 r7 h8"],
  [[24, 76], "h0 r0 f1"],
  [[49, 51], "r0 f2"],
  [[74, 26], "r0 s1 f1"],
  [[89, 11], "r0 h0 f1"],
  [[2, 6], "h1 r0"],
  [[1, 9], "r1 r0 h1"],
  [[0, 1, 3], "h0 s2 r1 h2"]
]

const label = (i: number) => `//pkg:t${i}`
const output = (trace: string) =>
  trace.split(" ").filter(Boolean).map((token) => {
    const name = label(Number(token.slice(1)))
    switch (token[0]) {
      case "h":
        return `${name}  hit  0ms\n`
      case "r":
        return `${name}  ran  1.5s\n`
      case "s":
        return `${name}  skipped  0ms\n`
      default:
        return `${name}  failed  2ms\n`
    }
  }).join("")

it("matches the risk thresholds and first failure in the Lean progress traces", async () => {
  let cursor = 0
  for (const [i, [weights, trace]] of traces.entries()) {
    // Integer weights / 128 keep every comparison exact in the production number arithmetic.
    const scores = weights.map((weight, index) => ({ target: label(index), probability: weight / 128 }))
    const count = fixture.progress[cursor++]!
    const expected = fixture.progress.slice(cursor, cursor + count).map((n) => n >= 100 ? label(n - 100) : n)
    cursor += count
    const events: Array<number | string> = []
    // Alternate pipes between children, keeping the order within each trace deterministic.
    const pipe = i % 2 === 0 ? "stdout" : "stderr"
    const exit = trace.includes("f") ? 1 : 0
    const script = `process.${pipe}.write(${JSON.stringify(output(trace))}); process.exitCode = ${exit}`
    const code = await monitor(
      process.execPath,
      ["-e", script],
      process.cwd(),
      {},
      (target) => events.push(target),
      scores,
      (percent) => events.push(percent)
    )
    expect(code, trace).toBe(exit)
    expect(events, trace).toEqual(expected)
  }
  expect(cursor).toBe(fixture.progress.length)
})
