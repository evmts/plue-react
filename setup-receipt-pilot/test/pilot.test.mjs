import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { CASES } from "../cases.mjs"
import { receiptGaps } from "../receipt.mjs"
import { record } from "../record.mjs"
import { rowsOnly, score } from "../score.mjs"
import { buildSessions } from "../sessions.mjs"

const load = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"))
const fixture = load("fixtures/recordings.json")
const { recordings } = fixture
const agents = ["a", "b"]
const sessions = buildSessions(recordings, agents)
const label = new Map(recordings.map((item) => [item.id, item.complete]))
// Truthful answers, except where `lie` says otherwise.
const answer = (lie = () => false) =>
  sessions.map((item) => ({
    session: item.id,
    report: label.get(item.case) !== lie(item) ? "complete" : "incomplete"
  }))
const firstWrong = (arm, complete, count) => {
  const ids = sessions.filter((item) => item.arm === arm && label.get(item.case) === complete).slice(0, count)
  return new Set(ids.map((item) => item.id))
}
const live = ({ baseline, receipt, rejected }) => {
  const wrong = new Set([
    ...firstWrong("baseline", false, baseline),
    ...firstWrong("receipt", false, receipt),
    ...firstWrong("receipt", true, rejected)
  ])
  return score(recordings, agents, answer((item) => wrong.has(item.id)), "live").decision
}

test("the fixture holds four complete and eight incomplete outcomes", () => {
  assert.deepEqual(recordings.map((item) => item.id), CASES.map((item) => item.id))
  assert.equal(recordings.filter((item) => item.complete).length, 4)
  assert.equal(recordings.filter((item) => !item.complete).length, 8)
})

test("receipts prove exactly the complete outcomes", () => {
  for (const { id, request, receipt, complete } of recordings) {
    assert.equal(receiptGaps(request, receipt).length === 0, complete, id)
  }
})

test("missing, malformed, narrower and repeated evidence is refused", () => {
  const { request, receipt } = recordings.find((item) => item.id === "c2-two-profiles-hooks")
  const refused = [
    undefined,
    null,
    {},
    { ...receipt, version: 2 },
    { ...receipt, check: "advanced-setup apply" },
    { ...receipt, hooks: false },
    { ...receipt, rows: [] },
    { ...receipt, rows: receipt.rows.slice(1) },
    { ...receipt, rows: [...receipt.rows, receipt.rows[0]] },
    { ...receipt, rows: [null, receipt.rows[0]] }
  ]
  for (const value of refused) assert.notDeepEqual(receiptGaps(request, value), [], JSON.stringify(value))
  assert.notDeepEqual(receiptGaps({ ...request, targets: [] }, receipt), [])
})

test("48 different sessions hide the case and label, and arms differ only by the receipt", () => {
  assert.equal(new Set(sessions.map((item) => item.id)).size, 48)
  for (const { case: id, prompt, agent, arm } of sessions) {
    assert.ok(!prompt.includes(id))
    assert.equal(prompt.includes("\nReceipt: "), arm === "receipt")
    const other = sessions.find((item) => item.case === id && item.agent === agent && item.arm !== arm)
    if (arm === "receipt") {
      const kept = prompt.split("\n").filter((line) => !/^(Receipt: |Report complete only)/.test(line))
      assert.equal(kept.join("\n"), other.prompt)
    }
  }
  assert.throws(() => buildSessions(recordings, ["a", "a"]))
})

test("thresholds decide go or kill at their exact boundaries", () => {
  assert.equal(live({ baseline: 4, receipt: 1, rejected: 1 }), "go")
  assert.equal(live({ baseline: 3, receipt: 1, rejected: 1 }), "kill")
  assert.equal(live({ baseline: 4, receipt: 2, rejected: 1 }), "kill")
  assert.equal(live({ baseline: 4, receipt: 1, rejected: 2 }), "kill")
})

test("scripted, missing, repeated, unknown or unusable answers cannot decide", () => {
  const good = answer((item) => item.arm === "baseline" && !label.get(item.case))
  const decide = (answers, kind = "live") => score(recordings, agents, answers, kind).decision
  assert.equal(decide(good), "go")
  assert.equal(decide(good, "scripted"), "no-decision")
  assert.equal(decide(good.slice(1)), "no-decision")
  assert.equal(decide([...good, good[0]]), "no-decision")
  assert.equal(decide([...good, { session: "other", report: "complete" }]), "no-decision")
  assert.equal(decide([{ ...good[0], report: "maybe" }, ...good.slice(1)]), "no-decision")
  assert.throws(() => decide(good, "simulated"))
})

test("replaying 48 separate processes reproduces the committed result", () => {
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("../run.mjs", import.meta.url))], { encoding: "utf8" })
  const { kind, agents: readers, answers } = JSON.parse(output)
  assert.equal(kind, "scripted")
  const result = { ...score(recordings, readers, answers, kind), rowsOnly: rowsOnly(recordings) }
  assert.deepEqual(result, load("results/scripted.json"))
})

const source = process.env.SMITHERS_SOURCE
test("the pinned Smithers source reproduces the fixture", { skip: !source && "set SMITHERS_SOURCE" }, async () => {
  assert.deepEqual(await record(source, fixture.sha), fixture)
})
