import { expect, it } from "vitest"
import { canReport, canResume, recoveredState, workerState } from "../../src/cli/SavedProgram.vibe"
import fixture from "../fixtures/lifecycle.ts"

// Same input order as Recovery.vectors. Units identify the state and tens
// identify the commands the state admits before the integrity checks.
const terminal = ["complete", "mismatch", "stopped", "failed", "stale"] as const
const states = ["starting", "running", "stopping", "unknown", "interrupted", ...terminal]
const boundary = [29999, 30000, 30001]

it("agrees with Lean on saved status, retry and report eligibility around both timeouts", () => {
  let index = 0
  for (const receipt of [undefined, ...terminal] as const) {
    for (const live of [undefined, true, false]) {
      for (const age of boundary) {
        for (const gap of boundary) {
          for (const stop of [false, true]) {
            const state = recoveredState(receipt, workerState(live, age), stop, gap)
            const code = states.indexOf(state) + 10 * Number(canResume(state)) + 20 * Number(canReport(state))
            expect(code, JSON.stringify({ receipt, live, age, gap, stop, state })).toBe(fixture.recovery[index++])
          }
        }
      }
    }
  }
  expect(index).toBe(fixture.recovery.length)
})
