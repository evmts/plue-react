import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { block, templates, walk } from "./site/flow.mjs"
import { play } from "./site/run.mjs"
import {
  advance, asEval, compareEval, createRunStore, digest, initial, scrub, settle, startRecord, stepHistory, stepIds
} from "./site/run-records.mjs"

// Deterministic generator, so a failure reproduces from its seed.
function random(seed) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  next.int = n => Math.floor(next() * n)
  next.pick = list => list[next.int(list.length)]
  next.text = (alphabet, max) => Array.from({ length: next.int(max + 1) }, () => next.pick(alphabet)).join("")
  return next
}

const clock = () => {
  let time = 1000
  return () => time++
}
const linear = () => ({
  name: "Summary",
  trigger: block("manual", "Request"),
  steps: [block("agent", "Draft notes"), block("output", "Final report")]
})
const nodes = flow => [flow.trigger, ...walk(flow.steps)]

function run(flow, events, { status = "completed", ...options } = {}) {
  const recorder = startRecord(flow, { runId: "run-1", now: clock(), ...options })
  for (const event of events) recorder.observe(event)
  return recorder.finish({ status })
}

// The events one pass through the review starter emits.
function reviewRun(flow, { input = "diff", review = "two bugs", lane = 0, final = "please fix", ...options } = {}) {
  const trigger = flow.trigger
  const [agent, branch, yes, no] = nodes(flow).slice(-4)
  return run(flow, [
    { step: trigger, status: "done", text: input },
    { step: agent, status: "running", text: "Waiting for local model…" },
    { step: agent, status: "done", text: review },
    { step: branch, status: "running", text: "Evaluating condition…" },
    { step: branch, status: "decision", text: "Taking " + ["Yes", "No"][lane] },
    { step: lane ? no : yes, status: "done", text: final },
    { step: branch, status: "done", text: final }
  ], options)
}

function memory() {
  const data = new Map()
  return {
    data,
    get: async key => structuredClone(data.get(key)),
    set: async (key, value) => { data.set(key, structuredClone(value)) }
  }
}

const outcomes = record => record.steps.map(step => step.outcome)

test("digest is SHA-256 for seeded text at every padding boundary", () => {
  const next = random(1)
  const alphabet = [..."abc XYZ019\n", "é", "漢", "🙂"]
  const sample = text => assert.equal(digest(text), createHash("sha256").update(text).digest("hex"), JSON.stringify(text))
  for (let length = 0; length <= 130; length++) sample("a".repeat(length))
  for (let i = 0; i < 300; i++) sample(next.text(alphabet, 200))
})

test("step IDs stay put across runs, round trips and edits elsewhere", () => {
  for (const make of [templates.review, templates.research, templates.digest, linear]) {
    const flow = make(), ids = stepIds(flow)
    assert.deepEqual(ids, stepIds(make()))
    assert.deepEqual(ids, stepIds(JSON.parse(JSON.stringify(flow))))
    assert.deepEqual(ids.map(step => step.index), nodes(flow).map((_, i) => i))
    assert.equal(new Set(ids.map(step => step.id)).size, ids.length)
    assert.equal(ids[0].id, "trigger")
    assert.deepEqual(ids.filter(step => step.result).map(step => step.index), [nodes(flow).indexOf(flow.steps.at(-1))])
  }
  const flow = linear(), before = stepIds(flow)
  flow.steps.unshift(block("agent", "Gather context"))
  flow.steps[1].text = "Write three short notes."
  const after = stepIds(flow)
  assert.equal(after[2].id, before[1].id)
  assert.notEqual(after[2].definition, before[1].definition)
  assert.equal(after[3].id, before[2].id)
  assert.equal(after[3].definition, before[2].definition)
  assert.ok(!before.some(step => step.id === after[1].id))

  // A keyed step keeps its identity through a rename. Equal names stay distinct.
  const keyed = linear()
  keyed.steps[0].key = "notes"
  const named = stepIds(keyed)[1].id
  keyed.steps[0].name = "Outline"
  assert.equal(stepIds(keyed)[1].id, named)
  const twins = linear()
  twins.steps.splice(1, 0, block("agent", "Draft notes"))
  assert.equal(new Set(stepIds(twins).map(step => step.id)).size, 4)
})

test("a dry run through play() records executed steps and keeps text only on request", async () => {
  const flow = linear()
  // The smallest host for a straight-line flow: hand each step to play's action in order.
  const sequence = async (steps, input, action, signal, named) => {
    let state = { value: input, values: { input, ...named } }
    for (const step of steps) state = await action(step, "run", state, [], signal)
    return state.value
  }
  for (const capture of [false, true]) {
    const recorder = startRecord(flow, { runId: "dry-" + capture, mode: "dry", capture, now: clock() })
    const result = await play(flow, "quarterly numbers", {
      execute: sequence, signal: new AbortController().signal, emit: recorder.observe, mode: "dry",
      ask: () => { throw new Error("A dry straight-line run asks nothing.") }
    })
    const record = recorder.finish({ status: "completed" })
    assert.equal(result, "Simulated result from Final report")
    assert.deepEqual(outcomes(record), ["executed", "executed", "executed"])
    assert.deepEqual(record.steps.map(step => step.passes), [1, 1, 1])
    assert.ok(record.steps.every(step => step.provenance === null))
    assert.deepEqual([record.mode, record.status, record.dropped, record.rejected, record.captured],
      ["dry", "completed", 0, 0, capture])
    assert.equal(record.result, stepIds(flow)[2].id)
    assert.equal(record.input.digest, digest("quarterly numbers"))
    assert.equal(record.input.length, 17)
    assert.equal(JSON.stringify(record).includes("quarterly numbers"), capture)
    assert.equal(JSON.stringify(record).includes("Dry run"), capture)
    assert.equal(record.input.text, capture ? "quarterly numbers" : undefined)
    assert.deepEqual(JSON.parse(JSON.stringify(record)), record)
  }
})

test("live and saved event shapes produce the same record", () => {
  const flow = templates.review(), all = nodes(flow)
  const live = reviewRun(flow)
  const [trigger, agent, branch, yes] = all
  const saved = run(flow, [
    [trigger, "done", "diff"], [agent, "done", "two bugs"], [branch, "decision", "Taking Yes"],
    [yes, "done", "please fix"], [branch, "done", "please fix"]
  ].map(([step, status, text]) => ({ index: all.indexOf(step), name: step.name, status, text })))
  assert.deepEqual(saved, live)
  assert.deepEqual(outcomes(live), ["executed", "executed", "executed", "executed", "skipped"])
  assert.equal(live.steps[2].decisions, 1)
  assert.equal(live.steps[2].decision.digest, digest("Taking Yes"))
})

test("failed, executed, stopped, skipped and pending stay separate", () => {
  const flow = templates.review(), [trigger, agent, branch, yes] = nodes(flow)
  const failed = run(flow, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "running", text: "Calling" },
    { step: agent, status: "failed", text: "API error (500). Check the endpoint and settings." }
  ], { status: "failed" })
  assert.deepEqual(outcomes(failed), ["executed", "failed", "pending", "pending", "pending"])
  assert.equal(failed.steps[1].output, null)
  assert.equal(failed.steps[1].error.length, 49)
  assert.equal(failed.steps[1].failures, 1)

  const stopped = run(flow, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "done", text: "two bugs" },
    { step: branch, status: "waiting", text: "Did the review identify any issues?" },
    { step: yes, status: "stopped", text: "Not started" }
  ], { status: "stopped" })
  assert.deepEqual(outcomes(stopped), ["executed", "executed", "stopped", "stopped", "pending"])
  assert.equal(stopped.steps[2].output, null)

  // A step that completed one pass and failed the next is failed, with no output to compare.
  const retried = run(flow, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "done", text: "first" },
    { step: agent, status: "running", text: "again" },
    { step: agent, status: "failed", text: "boom" }
  ], { status: "completed" })
  assert.deepEqual(outcomes(retried), ["executed", "failed", "skipped", "skipped", "skipped"])
  assert.deepEqual([retried.steps[1].passes, retried.steps[1].failures, retried.steps[1].output], [1, 1, null])
})

test("events that cannot be placed are dropped, never guessed", () => {
  const flow = linear(), [trigger] = nodes(flow)
  const recorder = startRecord(flow, { runId: "r", now: clock() })
  assert.equal(recorder.observe({ step: trigger, status: "done", text: "in" }), true)
  for (const event of [
    null,
    { step: block("agent", "Draft notes"), status: "done", text: "foreign step" },
    { index: 9, name: "Draft notes", status: "done", text: "x" },
    { index: -1, name: "Draft notes", status: "done", text: "x" },
    { index: 2, name: "Draft notes", status: "done", text: "wrong name" },
    { index: 1, name: "Draft notes", status: "constructor", text: "x" },
    { index: 1, name: "Draft notes", status: "cached", text: "x" }
  ]) assert.equal(recorder.observe(event), false)
  const record = recorder.finish({ status: "stopped" })
  assert.equal(record.dropped, 7)
  assert.deepEqual(outcomes(record), ["executed", "pending", "pending"])
  assert.equal(recorder.observe({ index: 1, name: "Draft notes", status: "done", text: "late" }), false)
  assert.equal(recorder.finish({ status: "completed" }), record)
  assert.throws(() => startRecord(flow, { runId: "r2" }).finish({ status: "done" }), TypeError)
  assert.throws(() => startRecord(flow, {}), TypeError)
  assert.throws(() => startRecord(flow, { runId: "r", limits: { steps: 2 } }), RangeError)
})

const symbols = ["running", "writing", "waiting", "decision", "done", "hit", "failed", "stopped"]
function* sequences(max) {
  yield []
  if (max) for (const rest of sequences(max - 1)) for (const symbol of symbols) yield [...rest, symbol]
}
const count = (sequence, ...wanted) => sequence.filter(symbol => wanted.includes(symbol)).length
const expected = (sequence, completed) => {
  const last = sequence.at(-1)
  return !last ? completed ? "skipped" : "pending"
    : last === "done" ? "executed" : last === "hit" ? "cache-hit" : last === "failed" ? "failed" : "stopped"
}

test("every event sequence up to length 5 settles to the outcome its last event implies", () => {
  const hit = { kind: "cache-hit", key: "k", verified: false }
  let checked = 0
  for (const sequence of sequences(5)) {
    let state = initial
    for (const symbol of sequence) {
      const before = { ...state }
      const next = advance(state, symbol === "hit" ? "done" : symbol, symbol === "hit" ? { provenance: hit } : {})
      assert.deepEqual(state, before)
      state = next
    }
    const name = sequence.join(" ")
    assert.equal(state.passes, count(sequence, "done", "hit"), name)
    assert.equal(state.failures, count(sequence, "failed"), name)
    assert.equal(state.decisions, count(sequence, "decision"), name)
    assert.equal(state.provenance, sequence.at(-1) === "hit" ? hit : null, name)
    for (const completed of [true, false]) assert.equal(settle(state, completed), expected(sequence, completed), name)
    checked++
  }
  assert.equal(checked, 37449)
  assert.equal(Object.isFrozen(initial), true)
  for (const unknown of ["constructor", "toString", "__proto__", "cached", "", undefined]) {
    assert.equal(advance(initial, unknown), initial)
  }
})

test("the recorder agrees with the step machine for every sequence up to length 3", () => {
  const flow = linear(), [, step] = nodes(flow)
  for (const sequence of sequences(3)) {
    for (const completed of [true, false]) {
      const record = run(flow, sequence.map(symbol => ({
        step, status: symbol === "hit" ? "done" : symbol, text: "t",
        ...(symbol === "hit" ? { provenance: { kind: "cache-hit", key: "k" } } : {})
      })), { status: completed ? "completed" : "stopped" })
      const [trigger, observed, untouched] = record.steps
      const name = sequence.join(" ")
      assert.equal(observed.outcome, expected(sequence, completed), name)
      assert.equal(observed.output !== null, ["done", "hit"].includes(sequence.at(-1)), name)
      assert.equal(observed.error !== null, sequence.at(-1) === "failed", name)
      assert.equal(observed.provenance !== null, sequence.at(-1) === "hit", name)
      assert.equal(trigger.outcome, completed ? "skipped" : "pending", name)
      assert.equal(untouched.outcome, trigger.outcome, name)
    }
  }
})

test("a hit is recorded only from a well-formed supplied claim", () => {
  const flow = linear(), [trigger, agent, output] = nodes(flow)
  const malformed = [true, "cache-hit", {}, { kind: "cache-hit" }, { kind: "hit", key: "k" }, { kind: "reused" },
    { kind: "reused", runId: "run-1" }, { kind: "reused", runId: "" }, { kind: "cache-hit", key: 7 }]
  const record = run(flow, [
    { step: trigger, status: "done", text: "in" },
    ...malformed.map(provenance => ({ step: agent, status: "done", text: "out", provenance })),
    // Words and unrelated flags never count as provenance.
    { step: output, status: "done", text: "cache hit: reused from run a", cache: true, cached: true, reused: true }
  ])
  assert.deepEqual(outcomes(record), ["executed", "executed", "executed"])
  assert.equal(record.rejected, malformed.length)
  assert.equal(record.steps[1].passes, malformed.length)
  assert.ok(record.steps.every(step => step.provenance === null))

  const supplied = run(flow, [
    { step: trigger, status: "done", text: "in" },
    { step: agent, status: "done", text: "out", provenance: { kind: "cache-hit", key: "k1", runId: "run-1", extra: "ignored" } },
    { step: output, status: "done", text: "out", provenance: { kind: "reused", runId: "run-0" } }
  ])
  assert.deepEqual(outcomes(supplied), ["executed", "cache-hit", "reused"])
  assert.deepEqual(supplied.steps[1].provenance, { kind: "cache-hit", key: "k1", verified: false })
  assert.deepEqual(supplied.steps[2].provenance, { kind: "reused", runId: "run-0", verified: false })
  assert.equal(supplied.rejected, 0)

  // A later fresh pass replaces an earlier hit.
  const rerun = run(flow, [
    { step: agent, status: "done", text: "out", provenance: { kind: "cache-hit", key: "k1" } },
    { step: agent, status: "done", text: "out" }
  ])
  assert.equal(rerun.steps[1].outcome, "executed")
  assert.equal(rerun.steps[1].provenance, null)
})

test("saving verifies reuse claims against retained runs and withdraws contradicted ones", async () => {
  const flow = linear(), [trigger, agent, output] = nodes(flow)
  const store = createRunStore(memory())
  const make = (runId, text, provenance, target = flow) => run(target, [
    { step: nodes(target)[0], status: "done", text: "in" },
    { step: nodes(target)[1], status: "done", text, ...(provenance ? { provenance } : {}) },
    { step: nodes(target)[2], status: "done", text: "report" }
  ], { runId })
  assert.ok(trigger && agent && output)
  await store.saveRun(make("a", "notes"))

  const genuine = await store.saveRun(make("b", "notes", { kind: "reused", runId: "a" }))
  assert.equal(genuine.steps[1].outcome, "reused")
  assert.deepEqual(genuine.steps[1].provenance, { kind: "reused", runId: "a", verified: true })

  const contradicted = await store.saveRun(make("c", "different notes", { kind: "reused", runId: "a" }))
  assert.equal(contradicted.steps[1].outcome, "executed")
  assert.equal(contradicted.steps[1].provenance, null)
  assert.equal(contradicted.rejected, 1)

  const edited = linear()
  edited.steps[0].text = "Write one note."
  const stale = await store.saveRun(make("d", "notes", { kind: "reused", runId: "a" }, edited))
  assert.equal(stale.steps[1].outcome, "executed")

  const untraceable = await store.saveRun(make("e", "notes", { kind: "reused", runId: "gone" }))
  assert.deepEqual(untraceable.steps[1].provenance, { kind: "reused", runId: "gone", verified: false })
  const cached = await store.saveRun(make("f", "notes", { kind: "cache-hit", key: "k1" }))
  assert.deepEqual(cached.steps[1].provenance, { kind: "cache-hit", key: "k1", verified: false })
  const traced = await store.saveRun(make("g", "notes", { kind: "cache-hit", key: "k1", runId: "a" }))
  assert.deepEqual(traced.steps[1].provenance, { kind: "cache-hit", key: "k1", runId: "a", verified: true })

  assert.deepEqual((await store.runs("Summary")).map(item => item.steps[1].outcome),
    ["executed", "reused", "executed", "executed", "reused", "cache-hit", "cache-hit"])
})

test("credentials never reach a record, a digest or an eval", () => {
  const flow = linear(), [trigger, agent, output] = nodes(flow)
  const key = "example-session-only-key"
  const leaky = "Echo " + key + " with Bearer abcdefghijklmnop and sk-abcdefghijklmnopqrstu done"
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----"
  for (const capture of [false, true]) {
    const record = run(flow, [
      { step: trigger, status: "done", text: leaky },
      { step: agent, status: "decision", text: leaky },
      { step: agent, status: "failed", text: pem + " ghp_abcdefghijklmnopqrstuvwx AKIAABCDEFGHIJKLMNOP" },
      { step: output, status: "done", text: leaky, provenance: { kind: "cache-hit", key } }
    ], { capture, secrets: [key, "", "  "] })
    const stored = JSON.stringify([record, asEval(record, { id: "e", now: clock() })])
    for (const secret of [key, "abcdefghijklmnop", "sk-abc", "MIIBOgIBAAJBAK", "ghp_", "AKIAABCDEFGHIJKLMNOP"]) {
      assert.equal(stored.includes(secret), false, secret)
    }
    const clean = "Echo [redacted] with [redacted] and [redacted] done"
    assert.equal(scrub(leaky, [key]), clean)
    assert.equal(record.input.digest, digest(clean))
    assert.equal(record.input.text, capture ? clean : undefined)
    assert.equal(record.steps[2].provenance.key, "[redacted]")
    assert.equal(stored.includes("Echo"), capture)
  }
})

test("seeded: no supplied secret survives scrubbing, and scrubbing known shapes is stable", () => {
  const next = random(7)
  // Characters that cannot form part of the redaction marker itself.
  const secretAlphabet = [..."XYZ0189"], textAlphabet = [..."XYZ0189 -_.\n"]
  for (let i = 0; i < 400; i++) {
    const secrets = Array.from({ length: 1 + next.int(3) }, () => "XYZ" + next.text(secretAlphabet, 6))
    const parts = Array.from({ length: next.int(8) }, () => next() < 0.5 ? next.pick(secrets) : next.text(textAlphabet, 12))
    const text = parts.join(next.pick(["", " ", "\n"])), clean = scrub(text, secrets)
    for (const secret of secrets) assert.equal(clean.includes(secret), false, "seed 7 case " + i)
    assert.equal(scrub(clean, secrets), clean, "seed 7 case " + i)
  }
  const plain = "No credentials here, just a 42-line diff and a sketch."
  assert.equal(scrub(plain, ["unrelated-key"]), plain)
})

test("captured text is bounded per value", () => {
  const flow = linear(), [trigger, agent] = nodes(flow)
  const record = run(flow, [
    { step: trigger, status: "done", text: "short" },
    { step: agent, status: "done", text: "much longer than the limit" }
  ], { capture: true, limits: { text: 10 } })
  assert.equal(record.input.text, "short")
  assert.deepEqual(record.steps[1].output, { digest: digest("much longer than the limit"), length: 26 })
})

test("retention is bounded, saves are serialized and a failed write does not block the next", async () => {
  const flow = linear(), [trigger] = nodes(flow)
  const make = (runId, text = "in") => run(flow, [{ step: trigger, status: "done", text }], { runId })
  const mem = memory()
  const store = createRunStore(mem, { runs: 3 })
  for (let i = 0; i < 5; i++) await store.saveRun(make("r" + i))
  assert.deepEqual((await store.runs("Summary")).map(item => item.runId), ["r2", "r3", "r4"])
  await store.saveRun(make("r3", "changed"))
  const kept = await store.runs("Summary")
  assert.deepEqual(kept.map(item => item.runId), ["r2", "r4", "r3"])
  assert.equal(kept[2].input.digest, digest("changed"))
  assert.deepEqual([...mem.data.keys()], ["run-records:runs:Summary"])
  await store.clearRuns("Summary")
  assert.deepEqual(await store.runs("Summary"), [])

  const wide = createRunStore(memory())
  await Promise.all(Array.from({ length: 10 }, (_, i) => wide.saveRun(make("c" + i))))
  assert.deepEqual((await wide.runs("Summary")).map(item => item.runId).sort(), Array.from({ length: 10 }, (_, i) => "c" + i))

  const none = createRunStore(memory(), { runs: 0 })
  await none.saveRun(make("z"))
  assert.deepEqual(await none.runs("Summary"), [])

  for (const corrupt of ["garbage", null, { version: 2, items: [make("x")] }, { version: 1, items: "x" },
    { version: 1, items: [null, 7, { runId: "partial" }] }]) {
    const damaged = memory()
    damaged.data.set("run-records:runs:Summary", corrupt)
    const reader = createRunStore(damaged)
    assert.deepEqual(await reader.runs("Summary"), [])
    await reader.saveRun(make("fresh"))
    assert.deepEqual((await reader.runs("Summary")).map(item => item.runId), ["fresh"])
  }

  let fail = true
  const flaky = memory()
  const guarded = createRunStore({ get: flaky.get, set: async (key, value) => {
    if (fail) {
      fail = false
      throw new Error("quota")
    }
    return flaky.set(key, value)
  } })
  await assert.rejects(guarded.saveRun(make("lost")), /quota/)
  await guarded.saveRun(make("kept"))
  assert.deepEqual((await guarded.runs("Summary")).map(item => item.runId), ["kept"])

  await assert.rejects(store.saveRun({ runId: "not-a-record" }), TypeError)
  await assert.rejects(store.runs(""), TypeError)
  await assert.rejects(createRunStore(memory(), { steps: 2 }).saveRun(make("big")), TypeError)
})

test("per-step history spans runs newest first and marks edited definitions", async () => {
  const store = createRunStore(memory())
  const first = templates.review(), id = stepIds(first)[1].id
  await store.saveRun(reviewRun(first, { runId: "a", mode: "local" }))
  const [trigger, agent] = nodes(first)
  await store.saveRun(run(first, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "failed", text: "boom" }
  ], { runId: "b", status: "failed", mode: "api" }))
  const edited = templates.review()
  edited.steps[0].text = "Review only the tests."
  edited.steps.unshift(block("agent", "Gather context"))
  await store.saveRun(reviewRun(edited, { runId: "c", review: "one bug" }))

  const history = await store.history("Pull request review", id)
  assert.deepEqual(history.map(entry => [entry.runId, entry.outcome, entry.status, entry.mode, entry.changed]), [
    ["c", "executed", "completed", "unknown", true],
    ["b", "failed", "failed", "api", false],
    ["a", "executed", "completed", "local", false]
  ])
  assert.deepEqual(history.map(entry => entry.index), [2, 1, 1])
  assert.equal(history[0].output.digest, digest("one bug"))
  assert.deepEqual(history, stepHistory(await store.runs("Pull request review"), id))
  assert.deepEqual(await store.history("Pull request review", "absent"), [])
  // The step added in the last run has history only from that run.
  assert.deepEqual((await store.history("Pull request review", stepIds(edited)[1].id)).map(entry => entry.runId), ["c"])
})

test("a whole-flow eval passes on the same results and fails on a different path or output", () => {
  const flow = templates.review(), ids = stepIds(flow).map(step => step.id)
  const baseline = reviewRun(flow, { runId: "a" })
  const saved = asEval(baseline, { id: "e1", now: () => 5 })
  assert.deepEqual([saved.scope, saved.stepId, saved.status, saved.createdAt, saved.runId], ["flow", null, "completed", 5, "a"])
  assert.deepEqual(saved.expect.map(step => [step.id, step.outcome]),
    [[ids[1], "completed"], [ids[2], "completed"], [ids[3], "completed"], [ids[4], "skipped"]])
  assert.equal(JSON.stringify(saved).includes("two bugs"), false)

  const before = structuredClone([saved, baseline])
  const same = compareEval(saved, reviewRun(flow, { runId: "b" }))
  assert.equal(same.verdict, "pass")
  assert.deepEqual([same.evalId, same.runId, same.reason], ["e1", "b", undefined])
  assert.deepEqual(same.checks.map(check => [check.type, check.step, check.verdict]), [
    ["status", null, "pass"],
    ["outcome", ids[1], "pass"], ["outcome", ids[2], "pass"], ["outcome", ids[3], "pass"], ["outcome", ids[4], "pass"],
    ["equals", ids[1], "pass"], ["equals", ids[2], "pass"], ["equals", ids[3], "pass"]
  ])
  assert.ok(same.checks.every(check => !check.changed))

  const otherPath = compareEval(saved, reviewRun(flow, { runId: "c", lane: 1 }))
  assert.equal(otherPath.verdict, "fail")
  assert.deepEqual(otherPath.checks.filter(check => check.verdict === "fail").map(check => [check.type, check.step]),
    [["outcome", ids[3]], ["outcome", ids[4]], ["equals", ids[3]]])

  const otherText = compareEval(saved, reviewRun(flow, { runId: "d", review: "no bugs" }))
  assert.equal(otherText.verdict, "fail")
  assert.deepEqual(otherText.checks.filter(check => check.verdict === "fail").map(check => [check.type, check.step]),
    [["equals", ids[1]]])
  // Comparing reads the two records and changes neither.
  assert.deepEqual([saved, baseline], before)
})

test("a comparison that cannot be decided is inconclusive, never a pass", () => {
  const flow = templates.review(), ids = stepIds(flow).map(step => step.id)
  const [trigger, agent] = nodes(flow)
  const saved = asEval(reviewRun(flow, { runId: "a" }), { id: "e1", now: clock() })

  const otherInput = compareEval(saved, reviewRun(flow, { runId: "b", input: "another diff" }))
  assert.deepEqual([otherInput.verdict, otherInput.reason], ["inconclusive", "input"])

  const stopped = compareEval(saved, run(flow, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "running", text: "Waiting" }
  ], { runId: "c", status: "stopped" }))
  assert.equal(stopped.verdict, "inconclusive")
  assert.ok(stopped.checks.every(check => check.verdict === "inconclusive" && check.reason === "unsettled"))

  const failed = compareEval(saved, run(flow, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "failed", text: "boom" }
  ], { runId: "d", status: "failed" }))
  assert.equal(failed.verdict, "fail")
  assert.deepEqual(failed.checks.slice(0, 2).map(check => [check.type, check.verdict]), [["status", "fail"], ["outcome", "fail"]])

  // Renaming an unkeyed step gives it a new identity. The old one is missing, not failed.
  const renamed = templates.review()
  renamed.steps[0].name = "Inspect changes"
  const missing = compareEval(saved, reviewRun(renamed, { runId: "e" }))
  assert.equal(missing.verdict, "inconclusive")
  assert.deepEqual(missing.checks.filter(check => check.verdict !== "pass").map(check => [check.step, check.reason]),
    [[ids[1], "missing"], [ids[1], "missing"]])

  const edited = templates.review()
  edited.steps[0].text = "Review only the tests."
  const drifted = compareEval(saved, reviewRun(edited, { runId: "f" }))
  assert.equal(drifted.verdict, "pass")
  assert.deepEqual(drifted.checks.filter(check => check.changed).map(check => check.step), [ids[1], ids[1]])

  assert.throws(() => compareEval(saved, reviewRun({ ...templates.review(), name: "Another flow" })), TypeError)
  assert.throws(() => compareEval({}, reviewRun(flow)), TypeError)
})

test("a single-step eval ignores the rest of the flow", () => {
  const flow = templates.review(), ids = stepIds(flow).map(step => step.id)
  const saved = asEval(reviewRun(flow, { runId: "a" }), { id: "step", stepId: ids[1], now: clock() })
  assert.deepEqual([saved.scope, saved.stepId, saved.expect.length], ["step", ids[1], 1])
  const elsewhere = compareEval(saved, reviewRun(flow, { runId: "b", lane: 1, final: "looks fine" }))
  assert.equal(elsewhere.verdict, "pass")
  assert.deepEqual(elsewhere.checks.map(check => [check.type, check.step]), [["outcome", ids[1]], ["equals", ids[1]]])
  assert.equal(compareEval(saved, reviewRun(flow, { runId: "c", review: "three bugs" })).verdict, "fail")

  const skipped = asEval(reviewRun(flow, { runId: "a" }), { id: "skip", stepId: ids[4], now: clock() })
  assert.equal(compareEval(skipped, reviewRun(flow, { runId: "b" })).verdict, "pass")
  assert.equal(compareEval(skipped, reviewRun(flow, { runId: "c", lane: 1 })).verdict, "fail")
})

test("contains needs captured fresh text and targets the flow result", () => {
  const flow = templates.review(), ids = stepIds(flow).map(step => step.id)
  const saved = asEval(reviewRun(flow, { runId: "a" }), { id: "c", criteria: [{ type: "contains", value: "fix" }], now: clock() })
  const redacted = compareEval(saved, reviewRun(flow, { runId: "b" }))
  assert.equal(redacted.verdict, "inconclusive")
  assert.deepEqual(redacted.checks, [{ type: "contains", step: ids[2], changed: false, verdict: "inconclusive", reason: "redacted" }])
  assert.equal(compareEval(saved, reviewRun(flow, { runId: "c", capture: true })).verdict, "pass")
  assert.equal(compareEval(saved, reviewRun(flow, { runId: "d", capture: true, final: "looks good" })).verdict, "fail")

  const targeted = asEval(reviewRun(flow, { runId: "a" }), { id: "t", now: clock(),
    criteria: [{ type: "contains", value: "bugs", step: ids[1] }, { type: "outcome", step: ids[4] }] })
  const result = compareEval(targeted, reviewRun(flow, { runId: "e", capture: true }))
  assert.deepEqual(result.checks.map(check => [check.type, check.step, check.verdict]),
    [["contains", ids[1], "pass"], ["outcome", ids[4], "pass"]])
})

test("an eval is refused when there is nothing settled or the criteria are unsafe", () => {
  const flow = templates.review(), ids = stepIds(flow).map(step => step.id)
  const [trigger, agent] = nodes(flow)
  const good = reviewRun(flow, { runId: "a" })
  const stopped = run(flow, [
    { step: trigger, status: "done", text: "diff" },
    { step: agent, status: "running", text: "Waiting" }
  ], { status: "stopped" })
  assert.throws(() => asEval(stopped, { id: "e" }), RangeError)
  assert.throws(() => asEval(stopped, { id: "e", stepId: ids[1] }), RangeError)
  assert.throws(() => asEval(run(flow, [{ step: agent, status: "done", text: "x" }]), { id: "e" }), RangeError)
  assert.throws(() => asEval(good, { id: "e", stepId: "absent" }), RangeError)
  assert.throws(() => asEval(good, {}), TypeError)
  assert.throws(() => asEval(good, { id: "e", criteria: [] }), TypeError)
  assert.throws(() => asEval(good, { id: "e", criteria: Array(17).fill({ type: "outcome" }) }), TypeError)
  assert.throws(() => asEval(good, { id: "e", criteria: [{ type: "matches", value: ".*" }] }), TypeError)
  assert.throws(() => asEval(good, { id: "e", criteria: [{ type: "contains" }] }), TypeError)
  assert.throws(() => asEval(good, { id: "e", criteria: [{ type: "contains", value: "sk-abcdefghijklmnopqrstu" }] }), TypeError)
  assert.throws(() => asEval(good, { id: "e", criteria: [{ type: "outcome", step: "absent" }] }), TypeError)
  // A captured run is the only way text enters an eval.
  const captured = asEval(reviewRun(flow, { runId: "b", capture: true }), { id: "e", now: clock() })
  assert.equal(captured.input.text, "diff")
  assert.equal(captured.expect[0].output.text, "two bugs")
  assert.equal(asEval(good, { id: "e", now: clock() }).input.text, undefined)
})

test("evals persist without eviction", async () => {
  const flow = templates.review(), name = "Pull request review"
  const store = createRunStore(memory(), { evals: 2 })
  const record = reviewRun(flow, { runId: "a" })
  const make = id => asEval(record, { id, now: clock() })
  await store.saveEval(make("e1"))
  await store.saveEval(make("e2"))
  await assert.rejects(store.saveEval(make("e3")), RangeError)
  await store.saveEval({ ...make("e1"), createdAt: 9 })
  assert.deepEqual((await store.evals(name)).map(item => [item.id, item.createdAt]), [["e2", 1000], ["e1", 9]])
  assert.equal(await store.removeEval(name, "absent"), false)
  assert.equal(await store.removeEval(name, "e2"), true)
  await store.saveEval(make("e3"))
  assert.deepEqual((await store.evals(name)).map(item => item.id), ["e1", "e3"])
  await assert.rejects(store.saveEval({ id: "bad" }), TypeError)
  // Run retention and eval storage are independent.
  await store.saveRun(record)
  await store.clearRuns(name)
  assert.equal((await store.evals(name)).length, 2)
  // A stored eval still judges a fresh record after a round trip through storage.
  const [reloaded] = await store.evals(name)
  assert.equal(compareEval(reloaded, reviewRun(flow, { runId: "b" })).verdict, "pass")
})

test("seeded: random event streams always yield one honest outcome per step", () => {
  const next = random(20261220)
  const statuses = ["running", "writing", "waiting", "decision", "done", "failed", "stopped"]
  const claims = [undefined, undefined, undefined, { kind: "cache-hit", key: "k" }, { kind: "reused", runId: "earlier" },
    { kind: "cache-hit" }, { kind: "reused", runId: "self" }, "hit"]
  const valid = claim => claim?.kind === "cache-hit" ? !!claim.key : claim?.kind === "reused" && claim.runId !== "self"
  const makers = [templates.review, templates.research, templates.digest, linear]
  for (let i = 0; i < 300; i++) {
    const flow = next.pick(makers)(), all = nodes(flow), ids = stepIds(flow)
    const status = next.pick(["completed", "failed", "stopped"]), capture = next() < 0.3
    const last = new Map(), hits = new Map()
    const recorder = startRecord(flow, { runId: "self", capture, now: clock() })
    for (let n = next.int(25); n > 0; n--) {
      const index = next.int(all.length), kind = next.pick(statuses), provenance = next.pick(claims)
      const text = next.text([..."abc "], 8)
      const event = next() < 0.5 ? { step: all[index], status: kind, text } : { index, name: all[index].name, status: kind, text }
      if (provenance !== undefined) event.provenance = provenance
      assert.equal(recorder.observe(event), true)
      last.set(index, kind)
      hits.set(index, kind === "done" && valid(provenance) ? provenance.kind : null)
    }
    const record = recorder.finish({ status }), where = "seed 20261220 case " + i
    assert.equal(record.steps.length, all.length, where)
    assert.deepEqual(JSON.parse(JSON.stringify(record)), record, where)
    assert.equal(JSON.stringify(record).includes('"text"'), capture && JSON.stringify(record).includes('"digest"'), where)
    for (const [index, step] of record.steps.entries()) {
      const seen = last.get(index)
      const want = !seen ? status === "completed" ? "skipped" : "pending"
        : seen === "done" ? hits.get(index) ?? "executed" : seen === "failed" ? "failed" : "stopped"
      assert.equal(step.outcome, want, where)
      assert.equal(step.id, ids[index].id, where)
      assert.equal(step.provenance !== null, ["cache-hit", "reused"].includes(step.outcome), where)
      assert.equal(step.output !== null, ["executed", "cache-hit", "reused"].includes(step.outcome), where)
    }
    // Whatever was observed, a record judged against an eval of itself passes or the eval is refused.
    const usable = record.input && status !== "stopped" && record.steps.some((step, index) =>
      index && ["executed", "cache-hit", "reused", "failed", "skipped"].includes(step.outcome))
    if (usable) {
      const reused = record.steps.slice(1).some(step => ["reused", "cache-hit"].includes(step.outcome))
      assert.equal(compareEval(asEval(record, { id: "self", now: clock() }), record).verdict, reused ? "inconclusive" : "pass", where)
    }
    else assert.throws(() => asEval(record, { id: "self", now: clock() }), RangeError, where)
  }
})

test("session links cannot leak into captured runs or evaluation criteria", () => {
  for (const prefix of ["pms_", "pmb_"]) for (const separator of [".", "%2E"]) {
    const token = prefix + "f".repeat(24) + separator + "Y_".repeat(22)
    const link = "https://example.com/session/" + token + "?scope=read"
    const record = reviewRun(templates.review(), { capture: true, input: link, review: link })
    assert.equal(record.input.text, "https://example.com/session/[redacted]?scope=read")
    assert.ok(!JSON.stringify(record).includes(token))
    assert.throws(() => asEval(record, { id: "unsafe", criteria: [{ type: "contains", value: link }] }))
  }
})
