import { describe, expect, it } from "vitest"
import { type Observations, priority } from "../../src/live/Selection.vibe"
import { readHistory } from "./Boundary.vibe"

const failure = (label: string, durationMs = 1000) => ({ label, durationMs, status: "failed" } as const)

describe("live fast ordering", () => {
  it("supports old receipts and rejects invalid timings", () => {
    const legacy = { label: "legacy", status: "failed" }
    const data = readHistory([[legacy, failure("quick", 50), failure("slow", 8000)]])
    expect(priority(data)).toEqual(["quick", "legacy", "slow"])
    for (const durationMs of [-1, null, "1", NaN, Infinity]) {
      expect(() => readHistory([[{ ...legacy, durationMs }]])).toThrow()
    }
  })

  it("promotes fresh failures and returns old failures to ordinary dispatch", () => {
    const old = failure("a")
    const fresh = failure("b")
    expect(priority([[old], [fresh]])).toEqual(["b", "a"])
    const clean = { ...old, status: "ran" } as const
    const passes = Array.from({ length: 19 }, () => [clean])
    expect(priority([[old], ...passes])).toEqual([])
    expect(priority([...passes, [old]])).toEqual(["a"])
    expect(priority([])).toEqual([])
    expect(priority(passes)).toEqual([])
  })

  it("prefers quicker feedback but a tiny check cannot monopolize the queue", () => {
    const long = failure("a", 3600000)
    const short = failure("b", 0)
    expect(priority([[long, short]])).toEqual(["b", "a"])
    const history = Array.from({ length: 10 }, () => [long, { ...short, status: "ran" } as const])
    expect(priority([...history, [long, short]])).toEqual(["a", "b"])
  })

  it("breaks ties independently of completion order and limits the dispatch hint", () => {
    const tasks = Array.from({ length: 101 }, (_, i) => failure(String(i).padStart(3, "0")))
    const expected = tasks.slice(0, 100).map(({ label }) => label)
    expect(priority([tasks])).toEqual(expected)
    expect(priority([[...tasks].reverse()])).toEqual(expected)
  })

  it("exhausts three-run histories for two checks, including hits and skipped prerequisites", () => {
    const states = ["failed", "ran", "hit", "skipped"] as const
    for (let code = 0; code < states.length ** 6; code++) {
      const history: Observations = Array.from({ length: 3 }, (_, run) =>
        ["a", "b"].map((label, i) => ({
          label,
          status: states[(code >> (4 * run + 2 * i)) & 3]!,
          durationMs: i === 0 ? 10 : 1500
        })))
      const hints = priority(history)
      const onlyExecutions = history.map((run) => run.filter(({ status }) => status === "failed" || status === "ran"))
      expect(hints).toEqual(priority(onlyExecutions))
      expect(hints).toEqual(priority(history.map((run) => [...run].reverse())))
      // In three runs, even the oldest of three failures followed by
      // two passes still clears the threshold. Only actual failures qualify.
      const expected = new Set(history.flat().filter(({ status }) => status === "failed").map(({ label }) => label))
      expect(hints.sort()).toEqual([...expected].sort())
    }
  })
})
