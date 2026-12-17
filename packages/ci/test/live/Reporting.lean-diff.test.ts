import { expect, it } from "vitest"
import { feedback } from "../../src/live/Feedback.vibe"
import fixture from "../fixtures/lifecycle.ts"
import { terminal } from "./Boundary.vibe"

const head = "a".repeat(40)
const other = "b".repeat(40)
const receipt = {
  revision: head,
  ok: true,
  elapsedMs: 200,
  ran: 1,
  reused: 0,
  failed: 0,
  incomplete: 0,
  locations: []
}
const invalid = [
  undefined,
  "",
  "{",
  "{}",
  ...[
    { ran: -1 },
    { reused: 1_000_001 },
    { elapsedMs: 1.5 },
    { locations: [{ path: "src/index.ts", line: 0 }] }
  ].map((patch) => JSON.stringify({ ...receipt, ...patch }).padEnd(256))
]

// Match Reporting.encode. A stopped update and an accepted failure both conclude
// failure on GitHub, but only the latter may publish details from the receipt.
const outcomes = ["cancelled/cancelled", "stopped/failure", "finished/failure", "finished/neutral", "finished/success"]
const bits = [0, 1]
const counts = bits.flatMap((ran) =>
  [0, 1_000_000].flatMap((reused) =>
    bits.flatMap((failed) => bits.map((incomplete) => ({ ran, reused, failed, incomplete })))
  )
)

it("compares GitHub job results and serialized receipts with the Lean writer policy", () => {
  let index = 0
  for (const job of [undefined, "skipped", "cancelled", "failure", "success"]) {
    const compare = (raw: string | undefined, details: unknown) => {
      const update = terminal(head, { SMITHERS_CI_RESULT: job, SMITHERS_CI_RECEIPT: raw })
      const result = feedback(head, update)
      const context = JSON.stringify({ job, details, size: raw?.length })
      expect(update.phase + "/" + result.conclusion, context).toBe(outcomes[fixture.reporting[index++]!])
      if (update.phase === "finished") expect(update.receipt, context).toEqual(JSON.parse(raw!))
    }
    for (const [i, raw] of invalid.entries()) compare(raw, "invalid-" + i)
    for (const size of [8191, 8192, 8193]) {
      for (const revision of [other, head]) {
        for (const ok of [false, true]) {
          for (const count of counts) {
            // One non-BMP character separates code-unit limits from byte and code-point limits.
            const locations = count.failed ? [{ path: "src/𐐀.ts", line: 1 }] : []
            const value = { ...receipt, revision, ok, ...count, locations }
            compare(JSON.stringify(value).padEnd(size), value)
          }
        }
      }
    }
  }
  expect(index).toBe(fixture.reporting.length)
})
