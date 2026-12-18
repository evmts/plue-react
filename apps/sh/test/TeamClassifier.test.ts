import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { expect, it, vi } from "vitest"
import type { Sql } from "../worker/cloud/Cache.ts"
import { teamClassifier } from "../worker/cloud/TeamClassifier.ts"

function database(path = ":memory:") {
  const db = new DatabaseSync(path)
  const fault = { on: false }
  const sql: Sql = { exec(query: string, ...args: unknown[]) {
    if (fault.on) throw new Error("storage is down")
    const rows = db.prepare(query).all(...args as SQLInputValue[])
    return { toArray: () => rows }
  } }
  const stored = (scope: string) => db.prepare("SELECT model FROM cloud_ci_classifier WHERE scope=?").get(scope)?.model as string | undefined
  return { db, sql, fault, stored }
}
const ran = (label: string, durationMs = 100) => ({ label, status: "ran", durationMs })
const failed = (label: string, durationMs = 100) => ({ label, status: "failed", durationMs })

it("prioritizes targets that failed and never removes a check", () => {
  const { sql } = database()
  const model = teamClassifier(sql)
  expect(model.priorities("team/repo")).toEqual([])
  model.observe("team/repo", "run-1", [failed("//:flaky"), ran("//:steady"), ran("//:other")])
  model.observe("team/repo", "run-2", [failed("//:flaky"), failed("//:once"), ran("//:steady"), ran("//:other")])
  // Only an order comes back. A target that never failed has no evidence and keeps the normal order.
  expect(model.priorities("team/repo")).toEqual(["//:flaky", "//:once"])
})

it("orders equally likely failures by the cheaper check", () => {
  const { sql } = database()
  const model = teamClassifier(sql)
  model.observe("s", "r1", [failed("//:slow", 600_000), failed("//:fast", 50), ran("//:a"), ran("//:b")])
  expect(model.priorities("s")).toEqual(["//:fast", "//:slow"])
})

it("learns only from targets that ran", () => {
  const { sql, stored } = database()
  const model = teamClassifier(sql)
  model.observe("s", "r1", [{ label: "//:a", status: "cached", durationMs: 0 }, { label: "//:b", status: "skipped", durationMs: 0 }])
  expect(stored("s")).toBeUndefined()
  model.observe("s", "r2", [failed("//:a"), { label: "//:b", status: "cached", durationMs: 0 }])
  const before = stored("s")
  // A later cache hit is no pass: the failure keeps its weight.
  model.observe("s", "r3", [{ label: "//:a", status: "cached", durationMs: 0 }])
  expect(stored("s")).toBe(before)
  expect(model.priorities("s")).toEqual(["//:a"])
})

it("ignores a batch it cannot trust", () => {
  const { sql, stored } = database()
  const model = teamClassifier(sql)
  const good = failed("//:real")
  const batches: unknown[][] = [
    [],
    [good, failed("//:a\n//:injected")],
    [good, failed("has space")],
    [good, failed("")],
    [good, failed("x".repeat(161))],
    [good, failed("//:é")],
    [good, failed("//:a", Number.NaN)],
    [good, failed("//:a", -1)],
    [good, failed("//:a", Number.POSITIVE_INFINITY)],
    [good, { label: "//:a", status: 1, durationMs: 1 }],
    [good, { label: 7, status: "failed", durationMs: 1 }],
    [good, null],
    [good, ran("//:real")], // one target, two outcomes
    [failed("//:a"), failed("//:b"), failed("//:c"), ran("//:d")], // most targets failed: the base broke
    Array.from({ length: 2001 }, (_, index) => (index ? ran("//:t" + index) : good)),
  ]
  batches.forEach((rows, index) => model.observe("s", "bad-" + index, rows as never))
  model.observe("", "r", [good])
  model.observe("s", "", [good])
  model.observe("x".repeat(257), "r", [good])
  model.observe("s", "x".repeat(257), [good])
  model.observe("s", "r", "//:real" as never)
  expect(stored("s")).toBeUndefined()
  expect(model.priorities("s")).toEqual([])
  expect(model.priorities("")).toEqual([])
  // The same run ids still teach once the batch is valid: a rejected batch spends nothing.
  model.observe("s", "bad-1", [good])
  expect(model.priorities("s")).toEqual(["//:real"])
})

it("counts a retried run once", () => {
  const { sql, stored } = database()
  const model = teamClassifier(sql)
  const rows = [failed("//:a"), ran("//:b")]
  model.observe("s", "run-1", rows)
  const once = stored("s")
  for (let retry = 0; retry < 5; retry++) model.observe("s", "run-1", rows)
  model.observe("s", "run-1", [ran("//:a"), ran("//:b")]) // a retry cannot rewrite the outcome either
  expect(stored("s")).toBe(once)
  model.observe("s", "run-2", rows)
  expect(stored("s")).not.toBe(once)
})

it("keeps each scope separate", () => {
  const { sql } = database()
  const model = teamClassifier(sql)
  model.observe("team-a/repo", "run-1", [failed("//:a")])
  model.observe("team-b/repo", "run-1", [failed("//:b")])
  expect(model.priorities("team-a/repo")).toEqual(["//:a"])
  expect(model.priorities("team-b/repo")).toEqual(["//:b"])
  expect(model.priorities("team-c/repo")).toEqual([])
})

it("survives a restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "team-classifier-"))
  try {
    const first = database(join(directory, "do.sqlite"))
    teamClassifier(first.sql).observe("s", "run-1", [failed("//:a"), ran("//:b")])
    first.db.close()
    const second = database(join(directory, "do.sqlite"))
    const model = teamClassifier(second.sql)
    expect(model.priorities("s")).toEqual(["//:a"])
    model.observe("s", "run-1", [failed("//:a"), failed("//:b")]) // the run id outlives the restart
    expect(model.priorities("s")).toEqual(["//:a"])
    second.db.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it("recovers when a target is fixed and forgets it", () => {
  const { sql, stored } = database()
  const model = teamClassifier(sql)
  model.observe("s", "fail", [failed("//:a")])
  model.observe("s", "pass-0", [ran("//:a")])
  expect(model.priorities("s")).toEqual(["//:a"]) // one pass does not clear a fresh failure
  for (let run = 1; run < 6; run++) model.observe("s", "pass-" + run, [ran("//:a")])
  expect(model.priorities("s")).toEqual([])
  for (let run = 6; run < 24; run++) model.observe("s", "pass-" + run, [ran("//:a")])
  expect(stored("s")).not.toContain("//:a")
  // A new failure is learned again at once.
  model.observe("s", "fail-again", [failed("//:a")])
  expect(model.priorities("s")).toEqual(["//:a"])
})

it("lets evidence fade when a target stops running", () => {
  const { sql } = database()
  const model = teamClassifier(sql)
  model.observe("s", "fail", [failed("//:old")])
  for (let run = 0; run < 30; run++) model.observe("s", "other-" + run, [ran("//:other")])
  expect(model.priorities("s")).toEqual(["//:old"])
  for (let run = 30; run < 45; run++) model.observe("s", "other-" + run, [ran("//:other")])
  expect(model.priorities("s")).toEqual([])
})

it("bounds storage and the hint whatever arrives", () => {
  const { sql, db, stored } = database()
  const model = teamClassifier(sql)
  const name = (run: number, index: number) => ("//:" + run + "-" + index + "-").padEnd(160, "x")
  for (let run = 0; run < 300; run++) {
    const rows = Array.from({ length: 1000 }, (_, index) => (index < 499 ? failed(name(run, index)) : ran(name(run, index))))
    model.observe("s", "run-" + run, rows)
  }
  const text = stored("s") ?? ""
  const saved = JSON.parse(text) as { runs: string[]; t: unknown[] }
  expect(saved.t.length).toBe(256)
  expect(saved.runs.length).toBe(128)
  expect(text.length).toBeLessThan(64 * 1024)
  expect(db.prepare("SELECT COUNT(*) AS count FROM cloud_ci_classifier").get()?.count).toBe(1)
  const hints = model.priorities("s")
  expect(hints.length).toBeGreaterThan(0)
  expect(hints.length).toBeLessThanOrEqual(100)
  expect(hints.join("\n").length).toBeLessThanOrEqual(12_000)
  expect(hints.every((label) => /^[\x21-\x7e]{1,160}$/.test(label))).toBe(true)

  const many = teamClassifier(sql)
  for (let run = 0; run < 8; run++) many.observe("short", "run-" + run, Array.from({ length: 70 }, (_, index) => (index < 32 ? failed("//:" + run + "-" + index) : ran("//:p" + index))))
  expect(many.priorities("short").length).toBe(100)
})

it("relearns from a model that does not decode and never fails the hint", () => {
  const { sql, db, fault } = database()
  const model = teamClassifier(sql)
  model.observe("s", "run-1", [failed("//:a")])
  for (const broken of ["{", "null", "[]", '{"v":2}', '{"v":1,"n":-1,"runs":[],"t":[]}', '{"v":1,"n":1,"runs":[7],"t":[7,["a\\nb",1,1,1,1],["//:a",1,"x",1,1]]}']) {
    db.prepare("UPDATE cloud_ci_classifier SET model=? WHERE scope='s'").run(broken)
    expect(model.priorities("s")).toEqual([])
  }
  model.observe("s", "run-2", [failed("//:b")])
  expect(model.priorities("s")).toEqual(["//:b"])
  fault.on = true
  expect(model.priorities("s")).toEqual([])
  expect(() => model.observe("s", "run-3", [failed("//:c")])).toThrow("storage is down")
  fault.on = false
  model.observe("s", "run-3", [failed("//:c")]) // the failed write left the run unlearned, so it can retry
  expect(model.priorities("s")).toContain("//:c")
})

it("finds failures sooner than the normal order in a backtest", () => {
  const { sql } = database()
  const model = teamClassifier(sql)
  let state = 12345
  const random = () => { // mulberry32: the same history every time
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  const labels = Array.from({ length: 40 }, (_, index) => "//pkg/" + String(index).padStart(2, "0") + ":test")
  const rate = (index: number, run: number) => (index === 31 ? 0.4 : index === 22 ? 0.3 : index === 37 && run < 150 ? 0.35 : 0.004)
  let normal = 0
  let learned = 0
  let counted = 0
  for (let run = 0; run < 300; run++) {
    const outcome = labels.map((label, index) => (random() < rate(index, run) ? failed(label, 1000 + index * 50) : ran(label, 1000 + index * 50)))
    const hints = model.priorities("backtest") // predicted before the run is seen
    const order = [...hints, ...labels.filter((label) => !hints.includes(label))]
    expect([...order].sort()).toEqual(labels) // every check still runs
    const broken = new Set(outcome.filter((row) => row.status === "failed").map((row) => row.label))
    if (broken.size > 0 && run >= 20) {
      counted += 1
      normal += labels.findIndex((label) => broken.has(label))
      learned += order.findIndex((label) => broken.has(label))
    }
    model.observe("backtest", "run-" + run, outcome)
  }
  expect(counted).toBeGreaterThan(100)
  expect(learned / counted).toBeLessThan(normal / counted / 4)
  // The target fixed at run 150 no longer leads the order.
  expect(model.priorities("backtest").slice(0, 2).sort()).toEqual([labels[22], labels[31]])
})


it("counts optional learning read failures without persisting SQL errors or private scope", () => {
  const { db, sql } = database()
  const model = teamClassifier(sql)
  db.exec("DROP TABLE cloud_ci_classifier")
  const lines: string[] = []
  const capture = vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)) })
  try {
    expect(model.priorities("PRIVATE-SCOPE")).toEqual([])
    expect(lines.map(line => JSON.parse(line))).toEqual([
      { event: "cloud.outcome", stage: "ci_learning", category: "optional_failure", ageMs: 0 },
    ])
    expect(lines.join()).not.toContain("PRIVATE-SCOPE")
    expect(lines.join()).not.toContain("cloud_ci_classifier")
  } finally { capture.mockRestore(); db.close() }
})
