import assert from "node:assert/strict"
import { test } from "node:test"
import { blankSheet, options, packet, schedule, score, truthFrom, withoutPeople } from "../study/crossover.mjs"
import { runMatrix } from "../study/seeds-matrix.mjs"
import { seeds } from "../study/seeds.mjs"
import { situations } from "../study/situations.mjs"

const { clean, bySeed } = await runMatrix()
const truth = truthFrom(clean)

test("each of the ten seeded writes is named in all twelve situations and never passes as a match", () => {
  assert.equal(bySeed.length, 10)
  assert.equal(situations.length, 12)
  for (const row of bySeed) {
    assert.deepEqual([row.seed, row.runs, row.flagged, row.reportedAsMatch], [row.seed, 12, 12, 0])
  }
})

test("today's size-and-time measurement names only some of them", () => {
  const always = bySeed.filter((row) => row.baselineFlagged === row.runs).map((row) => row.seed)
  assert.deepEqual(always, ["extra file", "extra delete", "write after the flow has finished"])
})

test("clean runs match unless a remote refused", () => {
  for (const run of clean) {
    const refused = situations.find(({ id }) => id === run.situation).refuses !== undefined
    assert.equal(run.verdict, refused ? "mismatch" : "match", run.situation)
    if (refused) assert.ok(run.differences.every(({ kind }) => kind === "did not happen" || kind === "flow failed"))
  }
})

test("every outcome is among the answers and no single answer wins", () => {
  const all = Object.values(truth).flat()
  assert.equal(all.length, 60)
  const share = options.map((option) => all.filter((outcome) => outcome === option).length / all.length)
  assert.ok(share.every((part) => part > 0))
  assert.ok(Math.max(...share) < 0.65, `always answering one option scores ${Math.max(...share)}`)
})

test("the receipt alone is wrong only where a remote refused", () => {
  const { receiptRight, wrong } = withoutPeople(clean, truth)
  assert.equal(receiptRight, 60 - wrong.length)
  assert.ok(wrong.every((item) => /^(docs-4|triage-3):/.test(item)))
})

test("the schedule balances condition and order and repeats no situation for a reader", () => {
  for (const periods of schedule) assert.equal(new Set(periods.flatMap(([, ids]) => ids)).size, 12)
  for (const { id } of situations) {
    const conditions = schedule.flatMap((periods) => periods.filter(([, ids]) => ids.includes(id)).map(([condition]) => condition))
    assert.deepEqual(conditions.sort(), ["receipt", "receipt", "source", "source"])
  }
  assert.equal(schedule.filter(([[first]]) => first === "receipt").length, 2)
})

test("a packet shows the preview only in the receipt half", async () => {
  const text = await packet(0)
  assert.equal(text.split("**Preview**").length - 1, 6)
  assert.equal(text, await packet(0))
})

// Invented sheets, used only to exercise the scoring rules. They are not results.
const invented = (rightSource, rightReceipt) => schedule.map((periods, number) => {
  const sheet = { ...blankSheet(number), answeredBy: "person" }
  for (const [condition, ids] of periods) {
    const quota = condition === "source" ? rightSource : rightReceipt
    ids.flatMap((id) => truth[id].map((_, i) => [id, i])).forEach(([id, i], n) => {
      sheet.answers[id][i] = n < quota ? truth[id][i] : options.find((option) => option !== truth[id][i])
    })
  }
  return sheet
})

test("scoring applies the go and kill lines", () => {
  assert.equal(score(invented(15, 30), truth, bySeed).decision, "go")
  assert.equal(score(invented(15, 26), truth, bySeed).decision, "inconclusive")
  assert.equal(score(invented(25, 30), truth, bySeed).decision, "inconclusive")
  assert.equal(score(invented(28, 30), truth, bySeed).decision, "kill")
  const missed = bySeed.map((row, i) => (i === 0 ? { ...row, flagged: 11 } : row))
  assert.equal(score(invented(15, 30), truth, missed).decision, "inconclusive")
  const passed = bySeed.map((row, i) => (i === 0 ? { ...row, reportedAsMatch: 1 } : row))
  assert.equal(score(invented(15, 30), truth, passed).decision, "kill")
})

test("no decision without four complete sheets from people", () => {
  assert.equal(score([], truth, bySeed).decision, "not decided")
  const [first, ...rest] = invented(15, 30)
  assert.equal(score([{ ...first, answeredBy: "script" }, ...rest], truth, bySeed).decision, "not decided")
  assert.equal(score([blankSheet(0), ...rest], truth, bySeed).decision, "not decided")
  assert.equal(Object.keys(seeds).length, 10)
})
