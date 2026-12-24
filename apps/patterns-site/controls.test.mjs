// Run with node --test controls.test.mjs. Every control runs on the real
// Smithers engine from the same bundle the browser loads.
import assert from "node:assert/strict"
import { before, test } from "node:test"
import { compileRuntime } from "./build.mjs"
import { makeCheck, measure, parseCheckLine, checkLine, verdict, verdictText, readVerdict } from "./site/checks.mjs"
import { formatCondition, meets, parseCondition } from "./site/conditions.mjs"
import { controlTypes } from "./site/controls.mjs"
import { readItems } from "./site/control-run.mjs"
import { libraryBlock } from "./site/blocks.mjs"
import { block, exportSkill, problem, readDraft, types } from "./site/flow.mjs"
import { importSkill } from "./site/import-skill.mjs"
import { play } from "./site/run.mjs"
import { applyAddBlock, applyConnectOutput, applyManageLanes, applyUpdateBlock, listBlockTypes, serializeNodes } from "./site/workflow-ops.mjs"

let execute
before(async () => {
  const bytes = (await compileRuntime(false)).outputFiles[0].contents
  ;({ execute } = await import("data:text/javascript;base64," + Buffer.from(bytes).toString("base64")))
})

const flowOf = (...steps) => ({ name: "Controls", trigger: block("manual"), steps })
const agent = (name, text = name) => block("agent", name, { text })
const fast = { delay: "0" }

// The host answers a model step with a real function of the prompt it received.
async function run(flow, reply, { input = "start", mode = "mcp", ask, memory, signal = new AbortController().signal } = {}) {
  const events = [], calls = []
  const value = await play(readDraft(JSON.stringify(flow)), input, {
    execute, signal, mode, memory, ask,
    emit: event => events.push([event.step.name, event.status, event.text]),
    async runModelStep(request) {
      calls.push({ name: request.step.name, prompt: request.prompt })
      return reply?.(request, calls.length) ?? "ok"
    }
  })
  const seen = (name, status) => events.filter(event => event[0] === name && event[1] === status).map(event => event[2])
  return { value, events, calls, seen }
}
const data = prompt => /^Data:\n([\s\S]*?)\n\nTask:/.exec(prompt)[1]
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})

test("every control is a valid library block and survives a SKILL.md round trip", () => {
  for (const kind of Object.keys(controlTypes)) {
    const step = libraryBlock(kind)
    if (kind === "suite") {
      step.checks = Object.keys({ judge: 1, test: 1, schema: 1, exact: 1, custom: 1, cost: 1, latency: 1, regression: 1 }).map(id => makeCheck(id))
      Object.assign(step, { model: "review-model", effort: "high", scoring: "weighted" })
    }
    const flow = flowOf(agent("First"), step)
    assert.equal(problem(flow), undefined, kind)
    const back = importSkill(exportSkill(flow).markdown)
    const imported = (back.flow ?? back).steps[1]
    const strip = item => JSON.parse(JSON.stringify(item, (key, value) => key === "labels" ? undefined : value))
    assert.deepEqual(strip(imported), strip(step), kind)
  }
})

test("a draft with a malformed control is refused", () => {
  for (const change of [{ backoff: "random" }, { limit: 3 }, { effort: "max" }, { checks: [] }]) {
    assert.throws(() => readDraft(JSON.stringify(flowOf({ ...libraryBlock("retry"), ...change }))), undefined, JSON.stringify(change))
  }
  assert.match(problem(flowOf({ ...libraryBlock("quorum"), need: "4" })), /only 3 paths/)
  assert.match(problem(flowOf({ ...libraryBlock("timeout"), seconds: "0" })), /from 1 to 3600/)
  assert.match(problem(flowOf({ ...libraryBlock("optimizer"), lists: [[agent("A")], [agent("B")]] })), /End the Score path/)
  assert.match(problem(flowOf({ ...libraryBlock("memory"), text: "../escape" })), /memory key/)
})

test("Map runs each item once, bounds concurrency and keeps item order", async () => {
  let active = 0, peak = 0
  const step = { ...libraryBlock("map"), limit: "6", concurrency: "2" }
  const { value, calls } = await run(flowOf(step), async ({ prompt }) => {
    peak = Math.max(peak, ++active)
    const item = data(prompt)
    await new Promise(resolve => setTimeout(resolve, item === "a" ? 40 : 5))
    active--
    return item.toUpperCase()
  }, { input: "- a\n- b\n- c\n- d\n- e" })
  assert.deepEqual(JSON.parse(value), ["A", "B", "C", "D", "E"])
  assert.equal(calls.length, 5)
  assert.equal(peak, 2)
  await assert.rejects(run(flowOf({ ...step, limit: "2" }), undefined, { input: "a\nb\nc" }), /has 3 items/)
  assert.deepEqual(readItems('["x", {"n": 1}]', 2), ["x", '{"n":1}'])
})

test("Race keeps the first success, names the winner and stops the loser", async () => {
  const step = block("race", "Race", { labels: ["Slow", "Broken", "Quick"], lists: [[agent("slow")], [agent("broken")], [agent("quick")]] })
  let stopped = false
  const { value, seen } = await run(flowOf(step), async ({ step, signal }) => {
    if (step.name === "broken") throw new Error("offline")
    if (step.name === "slow") await pause(5000, signal).catch(error => { stopped = true; throw error })
    else await pause(20, signal)
    return step.name + " answer"
  })
  assert.equal(value, "quick answer")
  assert.equal(stopped, true)
  assert.match(seen("Race", "done")[0], /^Winner · Quick\n/)
  await assert.rejects(run(flowOf(step), async () => { throw new Error("all failed") }))
})

test("Quorum joins only the accepted paths and fails when too few succeed", async () => {
  const step = block("quorum", "Vote", { need: "2", lists: [[agent("one")], [agent("two")], [agent("three")]] })
  const { value, calls } = await run(flowOf(step), async ({ step, prompt }) => {
    if (step.name === "one") throw new Error("offline")
    return step.name === "Vote" ? data(prompt) : step.name + " says yes"
  })
  assert.equal(value, "B\ntwo says yes\n\nC\nthree says yes")
  assert.equal(calls.filter(call => call.name === "Vote").length, 1)
  await assert.rejects(run(flowOf(step), async ({ step }) => {
    if (step.name !== "three") throw new Error("offline")
    return "yes"
  }))
})

test("Retry repeats a failure up to its limit and records each error", async () => {
  const step = block("retry", "Retry", { ...fast, limit: "3", lists: [[agent("work")]] })
  const { value, seen, calls } = await run(flowOf(step), async (_, n) => {
    if (n < 3) throw new Error("try " + n)
    return "third time"
  })
  assert.equal(value, "third time")
  assert.deepEqual(seen("Retry", "decision"), ["Attempt 2 of 3 · try 1", "Attempt 3 of 3 · try 2"])
  assert.equal(calls.length, 3)
  let attempts = 0
  await assert.rejects(run(flowOf(step), async () => { attempts++; throw new Error("down") }), /down/)
  assert.equal(attempts, 3)
})

test("Try / catch gives recovery the error and skips it after success", async () => {
  const step = block("catch", "Guard", { lists: [[agent("risky")], [agent("recover")]] })
  const failed = await run(flowOf(step), async ({ step, prompt }) => {
    if (step.name === "risky") throw new Error("disk offline")
    return data(prompt)
  })
  assert.equal(failed.value, "Error: disk offline\n\nInput:\nstart")
  const fine = await run(flowOf(step), async () => "fine")
  assert.equal(fine.value, "fine")
  assert.deepEqual(fine.calls.map(call => call.name), ["risky"])
})

test("a declined approval is never retried or recovered", async () => {
  for (const step of [
    block("retry", "Again", { ...fast, limit: "3", lists: [[block("approve", "Gate")]] }),
    block("catch", "Guard", { lists: [[block("approve", "Gate")], [agent("bypass")]] })
  ]) {
    let asked = 0, bypassed = false
    await assert.rejects(run(flowOf(step), async () => { bypassed = true; return "ran" }, { ask: async () => { asked++; return 1 } }), /Approval declined/)
    assert.equal(asked, 1)
    assert.equal(bypassed, false)
  }
})

test("Timeout stops slow work and runs its fallback, or returns work in time", async () => {
  const step = block("timeout", "Deadline", { seconds: "1", lists: [[agent("work")], [agent("fallback")]] })
  let stopped = false
  const late = await run(flowOf(step), async ({ step, signal }) => {
    if (step.name === "work") await pause(20000, signal).catch(error => { stopped = true; throw error })
    return step.name
  })
  assert.equal(late.value, "fallback")
  assert.equal(stopped, true)
  assert.deepEqual(late.seen("Deadline", "decision"), ["Time limit reached"])
  const started = performance.now()
  assert.equal((await run(flowOf(step), async ({ step }) => step.name)).value, "work")
  assert.ok(performance.now() - started < 900)
})

test("Debate alternates speakers with the transcript and asks a referee once", async () => {
  const step = block("debate", "Debate", { limit: "2", labels: ["For", "Against"], lists: [[agent("pro")], [agent("con")]] })
  const { value, calls } = await run(flowOf(step), async ({ step, prompt }, n) =>
    step.name === "Debate" ? data(prompt) : step.name + n)
  assert.deepEqual(calls.map(call => call.name), ["pro", "con", "pro", "con", "Debate"])
  assert.match(calls[2].prompt, /For · Round 1\npro1[\s\S]*Against · Round 1\ncon2/)
  assert.equal(value, "start\n\nFor · Round 1\npro1\n\nAgainst · Round 1\ncon2\n\nFor · Round 2\npro3\n\nAgainst · Round 2\ncon4")
})

test("Optimizer feeds back the score, stops at its target and keeps the best candidate", async () => {
  const flow = scores => {
    let n = 0
    const step = block("optimizer", "Tune", { limit: "3", threshold: "90",
      lists: [[agent("propose")], [block("eval", "judge", { text: "Good?", threshold: "50" })]] })
    return run(flowOf(step), async ({ step, prompt }) => step.name === "judge" ? scores[n++] + "\nevidence " + n : "draft " + (n + 1) + (/evidence/.test(prompt) ? " revised" : ""))
  }
  const reached = await flow([40, 95])
  assert.equal(reached.value, "draft 2 revised")
  assert.equal(reached.calls.length, 4)
  const best = await flow([70, 60, 50])
  assert.equal(best.value, "draft 1")
  assert.match(best.seen("Tune", "done")[0], /^Best score · 70\/100/)
})

test("Memory saves and reads through the supplied store and reports a missing value", async () => {
  const saved = new Map(), memory = { get: (ns, key) => saved.get(ns + "/" + key), set: (ns, key, value, keep) => { saved.set(ns + "/" + key, value); saved.keep = keep } }
  const write = block("memory", "Save", { mode: "write", text: "note", retention: "7" })
  const read = block("memory", "Load", { text: "note" })
  assert.equal((await run(flowOf(read), undefined, { memory })).value, "No saved value.")
  assert.equal((await run(flowOf(write, agent("work"), read), async () => "other", { memory })).value, "start")
  assert.equal(saved.keep, "7")
  assert.equal((await run(flowOf(read), undefined, { memory, input: "later" })).value, "start")
})

test("checks measure real data and never turn a missing result into a score", () => {
  const check = (kind, value) => makeCheck(kind, { value })
  assert.equal(measure(check("exact", "yes"), " yes\n").status, "passed")
  assert.equal(measure(check("schema", "title:string, n:number"), '{"title":"a","n":"1"}').evidence, "Missing or mistyped: n")
  assert.equal(measure(check("schema", "title:string"), "not json").status, "failed")
  assert.deepEqual(measure(check("test", "90"), "# pass 18\n# fail 2"), { status: "passed", score: 90, evidence: "18 of 20 tests passed" })
  assert.equal(measure(check("test", "100"), "nothing ran").score, undefined)
  assert.equal(measure(check("cost", "10"), "", {}).status, "unavailable")
  assert.equal(measure(check("cost", "10"), "", { tokens: 11 }).status, "failed")
  const suite = { threshold: "80", scoring: "all", checks: [check("exact", "yes"), check("cost", "10")] }
  const result = verdict(suite, [measure(suite.checks[0], "yes"), measure(suite.checks[1], "yes", {})])
  assert.deepEqual([result.passed, result.score], [false, 100])
  assert.deepEqual(readVerdict(verdictText(result)), { passed: false, score: 100 })
  suite.checks[1].required = false
  assert.equal(verdict(suite, [measure(suite.checks[0], "yes")]).passed, true)
  assert.throws(() => verdict(suite, []), /No check produced a score/)
  const regression = { threshold: "0", scoring: "all", checks: [check("test", "0"), makeCheck("regression", { value: "90", drop: "3" })] }
  for (const [passed, ok] of [[87, true], [86, false]]) {
    assert.equal(verdict(regression, [measure(regression.checks[0], `${passed} passed, ${100 - passed} failed`)]).passed, ok)
  }
  const awkward = makeCheck("judge", { name: 'A "quoted" `name`', value: "line one\nline: two", weight: "7", required: false })
  assert.deepEqual(parseCheckLine(checkLine(awkward)), awkward)
})

test("a suite runs its checks and its verdict drives a branch and a repeat without a model", async () => {
  const suite = block("suite", "Gate", { key: "gate", threshold: "80", checks: [
    makeCheck("exact", { value: "good" }), makeCheck("judge", { value: "Accurate?" })] })
  const branch = block("branch", "Ship?", { text: "{{gate}} verdict is pass", lists: [[agent("ship")], [agent("fix")]] })
  const passing = await run(flowOf(agent("write"), suite, branch), async ({ step }) =>
    step.name === "write" ? "good" : step.name === "Gate" ? "90\nclear" : step.name)
  assert.equal(passing.value, "ship")
  assert.deepEqual(passing.calls.map(call => call.name), ["write", "Gate", "ship"])
  assert.match(passing.seen("Gate", "done")[0], /^PASS · 95\/100\n✓ Exact match/)
  const failing = await run(flowOf(agent("write"), suite, branch), async ({ step }) =>
    step.name === "write" ? "bad" : step.name === "Gate" ? "90\nclear" : step.name)
  assert.equal(failing.value, "fix")

  const scores = [30, 60, 85]
  const loop = block("repeat", "Until good", { limit: "5", text: "{{score}} score is at least 80",
    lists: [[agent("draft"), block("eval", "Judge", { key: "score", text: "Good?", threshold: "50" })]] })
  assert.equal(problem(flowOf(loop)), undefined)
  const looped = await run(flowOf(loop), async ({ step }) => step.name === "Judge" ? scores.shift() + "\nbecause" : "draft")
  assert.match(looped.value, /^PASS · 85\/100/)
  assert.deepEqual(scores, [])
})

test("typed conditions need a scored source in scope", () => {
  for (const text of ["{{a}} verdict is fail", "{{a}} score is below 40", "{{a}} score is at least 100"]) {
    assert.equal(formatCondition(parseCondition(text)), text)
  }
  assert.equal(parseCondition("{{a}} score is at least 101"), undefined)
  assert.throws(() => meets(parseCondition("{{a}} verdict is pass"), {}), /no verdict/)
  const source = { ...agent("Plain"), key: "plain" }
  const decision = block("branch", "Go?", { text: "{{plain}} verdict is pass", lists: [[agent("a")], [agent("b")]] })
  assert.match(problem(flowOf(source, decision)), /has no score/)
})

test("nested controls share one engine run and an oversized plan is refused", async () => {
  const inner = block("retry", "Again", { ...fast, limit: "2", lists: [[agent("work")]] })
  const outer = block("map", "Each", { limit: "3", concurrency: "3", lists: [[inner]] })
  const failed = new Set()
  const { value } = await run(flowOf(outer), async ({ prompt }) => {
    const item = data(prompt)
    if (!failed.has(item)) { failed.add(item); throw new Error("first") }
    return item + "!"
  }, { input: "a\nb\nc" })
  assert.deepEqual(JSON.parse(value), ["a!", "b!", "c!"])
  const huge = block("map", "Each", { limit: "12", lists: [[block("optimizer", "O", { limit: "8", lists: [[agent("a"), agent("b"), agent("c")], [block("eval")]] })]] })
  await assert.rejects(run(flowOf(huge)), /more than 512 actions/)
})

test("a dry run simulates every control without calling a model or reporting a score", async () => {
  for (const kind of Object.keys(controlTypes)) {
    const { value, calls, events } = await run(flowOf(libraryBlock(kind)), undefined, { mode: "dry", ask: async ({ choices }) => choices ? 0 : "Supplied result" })
    assert.equal(calls.length, 0, kind)
    assert.ok(value.length, kind)
    assert.ok(!events.some(event => /\d\/100/.test(event[2])), kind)
  }
})

test("agents configure controls, checks and typed pins through the shared operations", () => {
  let { flow } = applyAddBlock(flowOf(agent("Draft")), { kind: "suite", threshold: 85, checks: [{ kind: "exact", value: "ok" }, { kind: "regression", value: 90, drop: 2 }] })
  ;({ flow } = applyAddBlock(flow, { kind: "branch", name: "Ship?", lists: [[{ kind: "agent" }], [{ kind: "agent" }]] }))
  const linked = applyConnectOutput(flow, { sourceNodeIndex: 2, targetNodeIndex: 3, pin: "score", op: "below", value: 70 })
  assert.equal(problem(linked.flow), undefined)
  assert.match(linked.flow.steps[2].text, /^{{[a-z0-9-]+}} score is below 70$/)
  assert.throws(() => applyConnectOutput(flow, { sourceNodeIndex: 1, targetNodeIndex: 3, pin: "verdict" }), /no verdict pin/)
  assert.throws(() => applyConnectOutput(flow, { sourceNodeIndex: 2, targetNodeIndex: 4, pin: "verdict" }), /connects to If/)
  ;({ flow } = applyAddBlock(flow, { kind: "race", lists: [[{ kind: "agent" }], [{ kind: "agent" }]] }))
  const race = serializeNodes(flow).find(node => node.kind === "race")
  ;({ flow } = applyManageLanes(flow, { nodeIndex: race.nodeIndex, action: "add", label: "Backup" }))
  assert.deepEqual(serializeNodes(flow)[race.nodeIndex].lanes.map(lane => lane.label), ["A", "B", "Backup"])
  const changed = applyUpdateBlock(flow, { nodeIndex: 1, model: "large", effort: "low" }).flow
  assert.deepEqual([changed.steps[0].model, changed.steps[0].effort], ["large", "low"])
  assert.equal(applyUpdateBlock(changed, { nodeIndex: 1, model: "", effort: "" }).flow.steps[0].model, undefined)
  assert.throws(() => applyUpdateBlock(flow, { nodeIndex: 1, seconds: 4 }), /does not have a seconds field/)
  assert.throws(() => applyUpdateBlock(flow, { nodeIndex: 2, checks: [{ kind: "exec", value: "rm" }] }), /Choose a check kind/)
  ;({ flow } = applyAddBlock(flow, { kind: "retry", limit: 4, lists: [[{ kind: "agent" }]] }))
  const retry = serializeNodes(flow).find(node => node.kind === "retry")
  assert.equal(applyUpdateBlock(flow, { nodeIndex: retry.nodeIndex, limit: 6 }).flow.steps.at(-1).limit, "6")
  assert.throws(() => applyUpdateBlock(flow, { nodeIndex: retry.nodeIndex, limit: 7 }), /from 2 to 6/)
  const listed = Object.fromEntries(listBlockTypes().map(item => [item.kind, item]))
  assert.equal(Object.keys(listed).length, Object.keys(types).length)
  assert.equal(listed.suite.checkKinds.exact.label, "Exact match")
})
