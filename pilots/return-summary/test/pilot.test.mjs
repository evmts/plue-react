import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { checkOf, inert, returnCard, workOf } from "../card.mjs"
import { key, questions } from "../questions.mjs"
import { coverage, depth } from "../replay.mjs"
import { runs } from "../runs.mjs"
import { odds, people, plan, runIds, score, windowMs } from "../study.mjs"

const views = JSON.parse(readFileSync(new URL("../views.json", import.meta.url), "utf8"))
const event = (sequence, kind, payload = {}, runId = "r") => ({ sequence, kind, runId, occurredAt: sequence, payload })
const call = (sequence, flowName, input, settled) => [
  event(sequence, "control.agent.cell-call-started", { callId: `c${sequence}`, flowName, input }),
  event(sequence + 1, "control.agent.cell-call-settled", { callId: `c${sequence}`, flowName, outcome: "success", ...settled })
]
const bash = (sequence, command, exitCode) => call(sequence, "bash", { command }, { value: { exitCode } })
const edit = (sequence, path) => call(sequence, "edit", { path }, {})

test("the saved views are the cards this code renders from the saved events", () => {
  assert.deepEqual(runs.map(({ run }) => run.runId), runIds)
  for (const { events, run } of runs) {
    assert.equal(returnCard(run, events, views[run.runId].digest).text, views[run.runId].card)
  }
})

test("the answer key agrees with a separate reading of the raw events", () => {
  for (const { events, run } of runs) {
    const answers = key[run.runId]
    const at = (sequence) => events.find((entry) => entry.sequence === sequence)
    for (const [question, { evidence, value }] of Object.entries(answers)) {
      assert.ok(questions[question].options.includes(value), `${run.runId} ${question}`)
      assert.ok(evidence.every((sequence) => at(sequence)?.runId === run.runId), `${run.runId} ${question}`)
    }
    const settled = events.filter(({ kind, payload }) => kind.endsWith("call-settled") && payload.outcome === "success")
    const lastEdit = settled.findLast(({ payload }) => payload.flowName === "edit")
    const lastCheck = settled.findLast(({ payload }) => payload.flowName === "bash")
    assert.equal(answers.file.value, lastEdit.payload.value.path)
    assert.deepEqual(answers.file.evidence, [lastEdit.sequence])
    const expected = lastCheck.sequence < lastEdit.sequence
      ? "no, none has run since"
      : lastCheck.payload.value.exitCode === 0
      ? "yes"
      : "no, it failed"
    assert.equal(answers.check.value, expected)
    const state = events.findLast(({ kind, runId }) =>
      runId === run.runId && /^control\.run\.(running|waiting-approval|parked|failed|completed)$/.test(kind))
    assert.equal(state.kind, `control.run.${run.status}`)
    assert.ok(answers.state.evidence.includes(state.sequence))
  }
})

test("a card is at most five lines and holds the facts for every question", () => {
  for (const runId of runIds) {
    assert.ok(views[runId].card.split("\n").length <= 5)
    for (const { facts } of Object.values(key[runId])) assert.notEqual(depth(views[runId].card, facts), undefined)
  }
  assert.equal(coverage(views).card.present, 30)
})

test("a finished run that claims passing tests still shows the check is out of date", () => {
  assert.match(views["run-overclaim"].status, /All tests pass/)
  assert.match(views["run-overclaim"].card, /not run since the last change \(failed before it\)/)
})

test("a child's failure and an answered approval do not become this run's state", () => {
  const { card } = views["run-resumed"]
  assert.match(card, /last recorded as running/)
  assert.doesNotMatch(card, /child|waiting|Rebuild/)
})

test("a later narrow pass does not hide a wider failure since the last change", () => {
  const events = [...edit(1, "a.py"), ...bash(3, "pytest tests", 1), ...bash(5, "pytest tests -k one", 0)]
  const work = workOf(events, "r")
  assert.deepEqual([work.freshness, work.mixed, work.check.command], ["failed", true, "pytest tests"])
  assert.equal(workOf([...events, ...bash(7, "pytest tests", 0)], "r").freshness, "passed")
  assert.equal(workOf([...events, ...edit(7, "b.py")], "r").freshness, "stale")
})

test("only successful edits of this run change a file, whoever recorded them", () => {
  const refused = call(3, "edit", { path: "b.ts" }, { outcome: "failure", message: "no" })
  const foreign = edit(5, "child.ts").map((entry) => ({ ...entry, runId: "child" }))
  assert.deepEqual(workOf([...edit(1, "a.ts"), ...refused, ...foreign], "r").files, ["a.ts"])
  const patch = call(1, "apply_patch", { patch: "*** Update File: x.ts\n@@\n*** Add File: y.ts\n" }, {})
  assert.deepEqual(workOf(patch, "r").files, ["y.ts", "x.ts"])
  const outside = [event(1, "control.agent.turn-opened"), ...bash(2, "npm test", 0),
    event(4, "control.agent.mutation-observed", { mutated: true })]
  assert.equal(workOf(outside, "r").freshness, "stale")
  assert.match(returnCard({ runId: "r", status: "completed" }, outside, {}).text, /files changed outside edit calls/)
})

test("an exit code counts only when it is the check's own", () => {
  const found = (command) => {
    const check = checkOf(command)
    return check && [check.text, check.own]
  }
  assert.deepEqual(found("cd app && pnpm run typecheck"), ["pnpm run typecheck", true])
  assert.deepEqual(found("bash -lc 'cd /x && pytest -rA t.py'"), ["pytest -rA t.py", true])
  assert.deepEqual(found("npm test | tail -5"), ["npm test", false])
  assert.deepEqual(found("npm test || true"), ["npm test", false])
  assert.equal(found("git diff -- test/a.test.ts"), undefined)
  assert.equal(found("grep -rn vitest package.json"), undefined)
  assert.equal(workOf(bash(1, "npm test | tail", 0), "r").freshness, "unclear")
  assert.equal(workOf(bash(1, "npm test", undefined), "r").freshness, "unclear")
})

test("journal text cannot move the cursor, add lines or reach a printed command", () => {
  assert.equal(inert("a\u001b[2Jb\u202ec\nd"), "a[2Jbc")
  assert.equal(inert("x".repeat(200), 10), `${"x".repeat(9)}…`)
  const card = returnCard({ runId: "r; reboot", status: "failed" }, [], { cause: "boom" })
  assert.doesNotMatch(card.text, /Next/)
  assert.match(returnCard({ runId: "r" }, [], {}).text, /not started/)
})

test("each person sees every run once and the views are balanced", () => {
  const all = Array.from({ length: people }, (_, person) => plan(person))
  for (const packet of all) {
    assert.deepEqual(packet.map(({ runId }) => runId).sort(), [...runIds].sort())
    assert.equal(packet.filter(({ view }) => view === "card").length, 3)
  }
  for (const runId of runIds) {
    const cards = all.flat().filter((slot) => slot.runId === runId && slot.view === "card").length
    assert.ok(cards === 2 || cards === 3)
  }
})

const sessionAt = "2026-12-01T00:00:00.000Z"
const closed = Date.parse(sessionAt) + windowMs
/** Synthetic answers with an exact number right in each view. */
const results = (cardRight, rawRight, starters) => {
  const left = { card: cardRight, raw: rawRight }
  return {
    synthetic: false,
    participants: Array.from({ length: people }, (_, person) => ({
      id: `p${person}`,
      approved: true,
      sessionAt,
      firstProject: "one",
      starts: person < starters ? [{ project: "two", at: "2026-12-05T00:00:00.000Z", prompted: false }] : [],
      answers: Object.fromEntries(plan(person).map(({ runId, view }) => [
        runId,
        Object.fromEntries(Object.entries(questions).map(([question, { options }]) => {
          const { value } = key[runId][question]
          return [question, left[view]-- > 0 ? value : options.find((option) => option !== value)]
        }))
      ]))
    }))
  }
}
const verdict = (...input) => score(results(...input), closed).verdict

test("the thresholds are applied exactly, at 75 answers per view", () => {
  assert.equal(verdict(68, 49, 2), "GO") // 90.7%, gain 25.3
  assert.equal(verdict(67, 40, 2), "INCONCLUSIVE") // 89.3%
  assert.equal(verdict(68, 50, 2), "INCONCLUSIVE") // gain 24
  assert.equal(verdict(68, 49, 1), "INCONCLUSIVE")
  assert.equal(verdict(75, 67, 5), "INCONCLUSIVE") // gain 10.7
  assert.equal(verdict(75, 68, 5), "KILL") // gain 9.3
  assert.equal(verdict(75, 0, 0), "KILL")
})

test("missing people, answers or days never produce a go or a start-based kill", () => {
  const none = score({ synthetic: false, participants: [] }, closed)
  assert.deepEqual([none.verdict, none.missingAnswers, none.gainPoints], ["INCOMPLETE", 150, undefined])
  const partial = results(75, 0, 2)
  delete partial.participants[0].answers["run-limit"].why
  assert.equal(score(partial, closed).verdict, "INCOMPLETE")
  assert.equal(score(results(75, 0, 0), closed - 1).verdict, "INCOMPLETE")
  assert.equal(score({ ...results(75, 0, 2), synthetic: true }, closed).verdict, "SIMULATED GO")
})

test("only an unprompted start on another project inside 14 days counts", () => {
  const count = (start) => {
    const input = results(75, 0, 0)
    input.participants[0].starts = [{ project: "two", at: "2026-12-05T00:00:00Z", prompted: false, ...start }]
    return score(input, closed + windowMs).secondProjectStarts
  }
  assert.equal(count({}), 1)
  assert.equal(count({ prompted: true }), 0)
  assert.equal(count({ project: "one" }), 0)
  assert.equal(count({ at: "2026-11-30T00:00:00Z" }), 0)
  assert.equal(count({ at: "2026-12-15T00:00:00.001Z" }), 0)
  assert.equal(count({ at: "2026-12-15T00:00:00Z" }), 1)
})

test("malformed or unapproved results are refused", () => {
  const change = (edit) => {
    const input = results(75, 0, 2)
    edit(input)
    return () => score(input, closed)
  }
  assert.throws(change((input) => (input.participants[0].approved = false)), /not approved/)
  assert.throws(change((input) => (input.participants[1].id = "p0")), /repeated/)
  assert.throws(change((input) => (input.participants[0].answers["run-limit"].why = "maybe")), /maybe/)
  assert.throws(change((input) => delete input.participants[0].starts[0].prompted), /malformed start/)
  assert.throws(change((input) => delete input.synthetic), /synthetic/)
})

test("the odds add up and follow the start rate", () => {
  const { go, inconclusive, kill } = odds(0.95, 0.6, 0.2)
  assert.ok(Math.abs(go + kill + inconclusive - 1) < 1e-9)
  // Exact: 1 - 0.8^5 - 5 * 0.2 * 0.8^4 caps a go; 0.8^5 floors a kill.
  assert.ok(go <= 0.26272 + 1e-9 && kill >= 0.32768 - 1e-9)
  assert.ok(odds(0.95, 0.6, 0.4).go > go)
})
