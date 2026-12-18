import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { combine, type Verdict, verdictOf } from "../src/contract/RunRecord.vibe"
import { feedback, reduceSummary } from "../src/live/Feedback.vibe"
import { verified } from "../src/live/Selection.vibe"
import fixture from "./fixtures/lifecycle.ts"
import { terminal } from "./live/Boundary.vibe"

it("keeps the Lean examples current and rechecks the proofs when Lean is installed", () => {
  execFileSync(process.execPath, ["spec/lean/lifecycle/check.mjs", "--test"], {
    cwd: new URL("../", import.meta.url),
    timeout: 110000,
    stdio: "inherit"
  })
}, 120000)

const statuses = ["ran", "hit", "failed", "skipped"] as const
const bits = [false, true]
const revision = "4".repeat(40)

it("checks every two-label receipt, plan and checkout state against Live.finish", () => {
  const labels = ["//:a", "//:b"]
  const alphabet = labels.flatMap((label) => statuses.map((status) => ({ label, status })))
  const plans = [undefined, [], labels.slice(0, 1), labels.slice(1), labels]
  const rows = [[], ...alphabet.map((a) => [a]), ...alphabet.flatMap((a) => alphabet.map((b) => [a, b]))]
  let i = 0
  for (const results of rows) {
    for (const plan of plans) {
      for (const exitOK of bits) {
        for (const ok of bits) {
          const accepted = verified(exitOK ? 0 : 1, { ok, results }, plan)
          for (const stale of bits) {
            const receipt = reduceSummary({ revision, elapsedMs: 1, results, ok: accepted, stale })
            const { conclusion } = feedback(revision, { phase: "finished", receipt })
            const code = ["failure", "neutral", "success"].indexOf(conclusion ?? "")
            expect(code + (accepted ? 4 : 0), JSON.stringify({ results, plan, exitOK, ok, stale })).toBe(
              fixture.live[i++]
            )
          }
        }
      }
    }
  }
  expect(i).toBe(fixture.live.length)
})

it("never treats early progress as a terminal result", () => {
  for (const completed of [0, 1, 100000]) {
    for (const observed of [{}, { firstFailureMs: 0 }]) {
      expect(feedback(revision, { phase: "running", elapsedMs: 1, completed, ...observed }).conclusion).toBeUndefined()
    }
  }
  for (const phase of ["stale", "stopped", "cancelled"] as const) {
    expect(feedback(revision, { phase }).conclusion).toBe(phase === "cancelled" ? "cancelled" : "failure")
  }
})

function* words<T>(alphabet: ReadonlyArray<T>, depth: number): Generator<Array<T>> {
  yield []
  if (depth === 0) return
  for (const first of alphabet) {
    for (const rest of words(alphabet, depth - 1)) yield [first, ...rest]
  }
}

it("checks every retry history through five attempts and every aggregation through four verdicts", () => {
  const verdicts: Array<Verdict> = ["skipped", "pass", "flaky", "fail"]
  let i = 0
  for (const status of statuses) {
    for (const history of words(bits, 5)) {
      const attempts = history.map((passed) => ({ passed, durationMs: 1 }))
      const result = { label: "//:check", key: "key", durationMs: attempts.length, status }
      const expected = verdicts[fixture.retries[i++]!]
      expect(verdictOf({ ...result, attempts }), JSON.stringify({ status, history })).toBe(expected)
      if (history.length === 0) expect(verdictOf(result)).toBe(expected)
    }
  }
  for (const chunk of words(verdicts, 4)) {
    expect(combine(chunk), JSON.stringify(chunk)).toBe(verdicts[fixture.retries[i++]!])
  }
  expect(i).toBe(fixture.retries.length)
})

it("checks reduced counts and the serialized live receipt through the GitHub writer", () => {
  const row = (id: number, status: string) => ({ label: "//:" + id, status })
  const rows = [
    [],
    [row(0, "hit"), row(0, "ran")],
    statuses.map((status, id) => row(id, status)),
    ...statuses.flatMap((a) => [[row(0, a)], ...statuses.map((b) => [row(0, a), row(1, b)])])
  ]
  const outcomes = [
    "cancelled/cancelled",
    "stopped/failure",
    "finished/failure",
    "finished/neutral",
    "finished/success"
  ]
  let i = 0
  const compare = (
    results: Array<ReturnType<typeof row>>,
    plan: Array<string> | undefined,
    stale: boolean,
    head: string,
    size: number
  ) => {
    const ok = verified(0, { ok: true, results }, plan)
    const receipt = reduceSummary({ revision, elapsedMs: 1, results, ok, stale })
    const { ran, reused, failed, incomplete } = receipt
    const context = JSON.stringify({ results, plan, stale, head, size })
    expect([ran, reused, failed, incomplete, Number(receipt.ok)], context).toEqual(fixture.summary.slice(i, i + 5))
    i += 5
    const raw = size === 0 ? "" : JSON.stringify(receipt).padEnd(size)
    expect(raw.length).toBe(size)
    for (const job of ["success", "failure"]) {
      const update = terminal(head, { SMITHERS_CI_RESULT: job, SMITHERS_CI_RECEIPT: raw })
      const { conclusion } = feedback(head, update)
      expect(update.phase + "/" + conclusion, context + job).toBe(outcomes[fixture.summary[i++]!])
    }
  }
  for (const results of rows) {
    for (const plan of [[], ["//:0", "//:1"]]) {
      for (const stale of bits) compare(results, plan, stale, revision, 256)
    }
  }
  compare([], undefined, false, revision, 256)
  const hit = [row(0, "hit")]
  compare(hit, undefined, false, revision, 256)
  compare(hit, undefined, false, "5".repeat(40), 256)
  for (const size of [0, 8192, 8193]) compare(hit, undefined, false, revision, size)
  expect(i).toBe(fixture.summary.length)
})
