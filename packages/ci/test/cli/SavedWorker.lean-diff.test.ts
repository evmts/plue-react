import { expect, it } from "vitest"
import { attemptNumber, nextAttempt, workerVerdict } from "../../src/cli/SavedProgram.vibe"
import fixture from "../fixtures/lifecycle.ts"

const states = ["complete", "mismatch", "stopped", "stale", "failed"]
const codes = [0, 1, 2, 3, 4, 7, 124, 129, 130, 137, 143, 255]
const generations = [0, 1, 2, 9, 10, 9999999, 10000000, 99999998, 99999999, 100000000]

it("matches Lean on report verification, plan changes, signals and explicit cancellation", () => {
  let index = 0
  for (const code of codes) {
    for (const verified of [false, true]) {
      for (const stale of [false, true]) {
        for (const stopped of [false, true]) {
          const expected = fixture.savedworker[index++]!
          const context = JSON.stringify({ code, verified, stale, stopped })
          expect(workerVerdict(code, verified, stale, stopped), context).toEqual({
            state: states[Math.floor(expected / 1000)],
            code: expected % 1000
          })
        }
      }
    }
  }
  expect(index + 2 * generations.length).toBe(fixture.savedworker.length)
})

it("matches Lean on worker generation bounds and round-trips every admitted successor", () => {
  let index = codes.length * 8
  for (const current of generations) {
    const readable = fixture.savedworker[index++] === 1
    expect(attemptNumber(String(current))).toBe(readable ? current : undefined)
    const attempt = nextAttempt(current)
    expect(attempt).toBe(fixture.savedworker[index++] || undefined)
    if (attempt !== undefined) expect(attemptNumber(String(attempt))).toBe(attempt)
  }
  expect(index).toBe(fixture.savedworker.length)
})

it("rejects alternate spellings of generation directories", () => {
  for (const name of ["", "00", "01", " 1", "1 ", "1\n", "+1", "-1", "1.0", "1e2", "１", "1/2"]) {
    expect(attemptNumber(name), name).toBeUndefined()
  }
})
