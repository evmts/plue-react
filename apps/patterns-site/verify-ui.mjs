// Finite-state refinement checks. Use the actual transition functions to
// construct a total relation, then ask Z3 for a counterexample at any state.
// The abstraction excludes payload contents, wall clocks and host callbacks.
import { spawnSync } from "node:child_process"
import assert from "node:assert/strict"
import { EVENTS, STATES, transition } from "./site/providers.mjs"
import { advance, initial, settle } from "./site/run-records.mjs"
import { createInbox } from "./site/inbox-model.mjs"

function verify(name, cases, property) {
  const variables = Object.keys(cases[0])
  const query = [
    "(set-logic QF_LIA)",
    ...variables.map(v => "(declare-const " + v + " Int)"),
    "(assert (or",
    ...cases.map(row => "(and " + variables.map(v => {
      assert(Number.isSafeInteger(row[v]) && row[v] >= 0)
      return "(= " + v + " " + row[v] + ")"
    }).join(" ") + ")"),
    "))",
    "(assert (not " + property + "))",
    "(check-sat)"
  ].join("\n")
  const solver = spawnSync("z3", ["-in"], { input: query, encoding: "utf8", timeout: 15000 })
  if (solver.error) throw solver.error
  assert.equal(solver.status, 0, solver.stderr + solver.stdout.slice(0, 150))
  assert.equal(solver.stdout.trim(), "unsat", name + ": property not proven")
  console.log(name, cases.length, "transitions verified")
}

assert.deepEqual(STATES, ["unset", "selected", "ready", "stale", "unavailable"])
assert.deepEqual(EVENTS, ["select", "clear", "match", "change", "down"])
verify("Provider readiness", STATES.flatMap((state, s) => EVENTS.map((event, e) => ({
  s, e, next: STATES.indexOf(transition(state, event))
}))), `(and
  (= (= next 2) (and (> s 0) (= e 2)))
  (= (= next 0) (or (= e 1) (and (= s 0) (> e 1))))
  (= (= next 1) (= e 0))
  (= (= next 3) (and (> s 0) (= e 3)))
  (= (= next 4) (and (> s 0) (= e 4))))`)

const results = ["pending", "skipped", "executed", "cache-hit", "reused", "failed", "stopped"]
const records = []
for (const phase of ["pending", "active", "done", "failed", "stopped"]) {
  for (const status of ["running", "writing", "waiting", "decision", "done", "failed", "stopped"]) {
    for (const [kind, provenance] of [null, { kind: "cache-hit" }, { kind: "reused" }].entries()) {
      for (const previous of [null, { kind: "cache-hit" }, { kind: "reused" }]) {
        for (const completed of [false, true]) {
          const state = { ...initial, phase, provenance: previous }
          const row = advance(state, status, { provenance })
          records.push({ kind, done: Number(status === "done"), failed: Number(status === "failed"),
            count: row.passes, outcome: results.indexOf(settle(row, completed)),
            marker: Number(row.provenance !== null) })
        }
      }
    }
  }
}
verify("Recorded reuse belongs only to the current completion", records, `(and
  (= count done)
  (= (= marker 1) (and (= done 1) (> kind 0)))
  (= outcome (ite (= done 1) (+ 2 kind) (ite (= failed 1) 5 6))))`)

const deliveries = []
for (const selected of [0, 1]) for (const other of [0, 1]) for (const decision of [0, 1]) {
  for (let count = 0; count <= 50; count++) {
    const box = createInbox(), step = { name: "review" }, flow = { name: "flow" }
    box.subscribe(step, true)
    for (let i = 0; i < count; i++) box.record(flow, step, String(i), "dry")
    box.subscribe(step, Boolean(selected))
    const target = other ? { ...step } : step
    box.record(flow, target, "new", "dry", decision ? "Approved" : undefined)
    const entries = box.list()
    deliveries.push({ selected, other, decision, count, kept: entries.length,
      delivered: Number(entries[0]?.output === "new") })
  }
}
verify("Decisions bypass optional subscriptions and preserve the cap", deliveries, `(and
  (= (= delivered 1) (or (= decision 1) (and (= selected 1) (= other 0))))
  (= kept (ite (= count 50) 50 (+ count delivered))))`)

// The host may accept a request and lose the reply. Exercise both a
// confirmed and an ambiguous first call, then exhaustively vary the next
// test, draft, and host outcome. No other draft can steal a pending receipt.
import { templates } from "./site/flow.mjs"
import { createPublication, exampleEvent } from "./site/trigger-policy.mjs"
const cases = []
const drafts = [templates.review(), templates.digest()]
for (const prior of [0, 1, 2]) for (const tested of [0, 1, 2, 3]) {
  for (const target of [0, 1]) for (const edited of [0, 1]) for (const reply of [0, 1, 2]) {
    const publication = createPublication()
    if (prior) {
      publication.test(drafts[0], exampleEvent(drafts[0].trigger))
      await publication.publish(drafts[0], { publish: () => prior === 1 ? "live" : null })
        .catch(error => assert.equal(error.code, "unknown"))
    }
    if (tested) {
      const draft = drafts[tested === 2 ? 1 : 0]
      publication.test(draft, tested === 3 ? {} : exampleEvent(draft.trigger))
    }
    const next = structuredClone(drafts[target])
    if (edited) next.name += " (edited)"
    let calls = 0, success = 0
    try {
      await publication.publish(next, { publish() {
        calls++
        if (reply === 2) throw new Error("Interrupted")
        return reply === 1 ? "receipt" : null
      } })
      success = 1
    } catch (error) {
      assert(["unconfirmed", "unknown", "changed", "duplicate", "untested"].includes(error.code))
    }
    cases.push({ prior, tested, target, edited, reply, calls, success })
  }
}
verify("Activation requires a current matching test and a confirmed receipt", cases, `(and
  (<= calls 1)
  (= (= calls 1) (and (= tested (+ target 1)) (= edited 0)
    (or (= prior 0) (and (= prior 2) (= target 0)))))
  (= (= success 1) (and (= calls 1) (= reply 1))))`)
