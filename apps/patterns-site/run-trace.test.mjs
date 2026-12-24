import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import vibelang from "vibelang-unplugin/esbuild"
import { baselineStore, changedSteps, compareRuns, versions } from "./site/compare-runs.mjs"
import { block, walk } from "./site/flow.mjs"
import { play } from "./site/run.mjs"
import { startRecord, createRunStore } from "./site/run-records.mjs"
import { createDebug, readUsage, rerunPlan, revisionOf, stateAt, traceOf } from "./site/run-trace.mjs"

// The same engine bundle the site loads.
const cwd = mkdtempSync(join(tmpdir(), "flows-trace-"))
const { outputFiles } = await build({ stdin: { contents: 'export { execute } from "./runtime.mjs"', resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
  write: false, bundle: true, platform: "browser", format: "esm", logLevel: "silent", plugins: [vibelang()] })
writeFileSync(join(cwd, "runtime.mjs"), outputFiles[0].contents)
const { execute } = await import(pathToFileURL(join(cwd, "runtime.mjs")).href)
test.after(() => rmSync(cwd, { recursive: true, force: true }))

const step = (kind, name, extra = {}) => Object.assign(block(kind), { name, text: "Do " + name, ...extra })
function sample() {
  const loop = step("repeat", "Loop", { limit: "3" })
  loop.lists = [[step("agent", "Draft", { key: "draft", role: "writer" }), step("eval", "Grade", { threshold: "80", key: "grade" })]]
  return { name: "Trace", trigger: block("manual"), steps: [step("agent", "Plan", { key: "plan", role: "planner" }), loop,
    step("output", "Final", { key: "final" })] }
}

// A real OpenAI-compatible response per request, as a provider would send it.
function provider(reply, usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.002 }) {
  const calls = []
  return { calls, fetch: async (url, init) => {
    const prompt = JSON.parse(init.body).messages[1].content
    calls.push(prompt)
    return Response.json({ choices: [{ message: { content: reply(prompt, calls.length) } }], ...(usage ? { usage } : {}) })
  } }
}
const answers = prompt => /Question:/.test(prompt) ? "0" : /Do Grade/.test(prompt) ? "91\nClear" : "text for " + /Do (\w+)/.exec(prompt)[1]

let ids = 0
async function run(debug, flow, { fetch, input = "hello", controlled = false, rerun, signal = new AbortController().signal, family = "f" }) {
  const runId = "run-" + ++ids
  const record = startRecord(flow, { runId, flowId: family, mode: "api" })
  const session = debug.begin(flow, { runId, family, mode: "api", input, controlled, rerun })
  const emit = event => {
    session.event(event.step, event.status, event.text, event)
    record.observe(event)
  }
  let status = "failed"
  try {
    await play(flow, input, { execute: session.wrap(execute, emit), fetch: session.fetch(fetch), emit, signal, mode: "api",
      api: { url: "http://model.test/v1", model: "m" }, ask: () => assert.fail("no prompt expected") })
    status = "completed"
  } catch (error) { if (!signal.aborted) throw error; status = "stopped" }
  finally { session.extra = session.finish(status) }
  return { trace: session.trace, raw: { ...record.finish({ status }), ...session.extra, variant: flow.name } }
}

test("a run records every step, pass, score and the usage its provider reported", async () => {
  const flow = sample(), model = provider(answers)
  const { trace, raw } = await run(createDebug(), flow, model)
  assert.equal(trace.status, "completed")
  assert.equal(raw.usage.length, model.calls.length)
  const names = [flow.trigger, ...walk(flow.steps)].map(item => item.name)
  const byStep = Map.groupBy(raw.usage, item => names[item.index])
  assert.deepEqual([...byStep.keys()], ["Plan", "Draft", "Grade", "Loop", "Final"])
  assert.deepEqual(raw.scores.map(item => [item.score, item.pass]), [[91, true]])
  assert.equal(JSON.stringify(raw).includes("text for"), false)
  assert.equal(stateAt(trace, 1)[1].status, null)
  assert.equal(stateAt(trace).every(item => item.status === "done"), true)
  assert.deepEqual(traceOf(raw).events.map(item => item.status), trace.events.map(item => item.status))
})

test("parallel requests keep their own usage, and unreported usage stays unreported", async () => {
  const flow = { name: "Fan", trigger: block("manual"), steps: [step("parallel", "Fan"), step("output", "Final")] }
  flow.steps[0].lists = [[step("agent", "Left", { role: "a" })], [step("agent", "Right", { role: "b" })]]
  const model = provider(answers)
  const tokens = { Left: 100, Right: 7, Final: 1 }
  const fetch = async (url, init) => {
    const name = /Do (\w+)/.exec(JSON.parse(init.body).messages[1].content.split("Task:")[1])[1]
    await new Promise(done => setTimeout(done, name === "Left" ? 15 : 1))
    const data = await (await model.fetch(url, init)).json()
    return Response.json({ ...data, usage: { total_tokens: tokens[name] } })
  }
  const { trace } = await run(createDebug(), flow, { fetch })
  const used = Object.fromEntries(trace.usage.map(item => [trace.nodes[item.index].name, item.tokens]))
  assert.deepEqual(used, tokens)
  assert.equal(readUsage({ choices: [] }), null)
  const silent = await run(createDebug(), flow, provider(answers, null))
  assert.deepEqual(silent.raw.usage, [])
})

test("rerun from a step reuses earlier results without calling the model", async () => {
  const debug = createDebug(), flow = sample(), first = provider(answers)
  const { trace } = await run(debug, flow, first)
  const plan = rerunPlan(trace, 5)
  assert.deepEqual(plan.reused, [1, 2, 3, 4])
  assert.equal(plan.usage.tokens, 15)
  const second = provider(answers)
  const again = await run(debug, flow, { ...second, rerun: plan })
  assert.equal(second.calls.length, 1)
  assert.match(second.calls[0], /Do Final/)
  assert.deepEqual(again.raw.steps.map(item => item.outcome), ["executed", "reused", "executed", "reused", "reused", "executed"])
})

test("an edit before the chosen step runs that step again", async () => {
  const debug = createDebug(), flow = sample()
  const { trace } = await run(debug, flow, provider(answers))
  const edited = structuredClone(flow)
  edited.steps[0].text = "Do Plan differently"
  const model = provider((prompt, n) => prompt.includes("differently") ? "a new plan" : answers(prompt, n))
  await run(debug, edited, { ...model, rerun: rerunPlan(trace, 5) })
  assert.equal(model.calls.length, 5)
})

test("rerun inside a loop keeps only what happened before that step first ran", async () => {
  const debug = createDebug(), flow = sample()
  let tests = 0
  const model = provider(prompt => /Question:/.test(prompt) ? String(++tests === 1 ? 1 : 0) : answers(prompt))
  const { trace } = await run(debug, flow, model)
  assert.equal(stateAt(trace)[3].passes, 2)
  assert.deepEqual(rerunPlan(trace, 4).reused, [1, 3])
  assert.throws(() => rerunPlan({ ...trace, events: [] }, 4), /did not run/)
})

test("a pin answers only the same step with the same incoming data", async () => {
  const debug = createDebug(), flow = sample()
  const { trace } = await run(debug, flow, provider(answers))
  debug.pin(trace, 1)
  const same = provider(answers)
  await run(debug, flow, { ...same, controlled: true })
  assert.equal(same.calls.some(prompt => /Do Plan/.test(prompt.split("Task:")[1] ?? "")), false)
  const other = provider(answers)
  const changed = await run(debug, flow, { ...other, controlled: true, input: "different" })
  assert.deepEqual([...changed.trace.unusedPins], [1])
  assert.match(other.calls[0], /Do Plan/)
  const outside = provider(answers)
  await run(debug, flow, outside)
  assert.match(outside.calls[0], /Do Plan/)
})

const until = async check => { while (!check()) await new Promise(done => setTimeout(done, 2)) }

test("a breakpoint stops before a step, Step runs one, and stopping leaves nothing held", async () => {
  const debug = createDebug(), flow = sample(), model = provider(answers)
  debug.toggle("f", debug.begin(flow, { runId: "x", family: "f" }).trace.ids[1].id)
  const stop = new AbortController()
  const done = run(debug, flow, { ...model, controlled: true, signal: stop.signal })
  await until(() => debug.current?.held.length)
  assert.equal(model.calls.length, 0)
  debug.step()
  await until(() => debug.current?.held[0]?.index === 2)
  assert.equal(model.calls.length, 1)
  stop.abort()
  const { trace } = await done
  assert.equal(trace.status, "stopped")
  assert.equal(trace.held.length, 0)
  debug.breakpoints.clear()
})

test("resume finishes the run", async () => {
  const debug = createDebug(), flow = sample()
  debug.toggle("f", debug.begin(flow, { runId: "y", family: "f" }).trace.ids[5].id)
  const done = run(debug, flow, { ...provider(answers), controlled: true })
  await until(() => debug.current?.held.length)
  debug.resume()
  assert.equal((await done).trace.status, "completed")
})

test("versions compare on shared inputs, find regressions and leave missing cases out", async () => {
  const debug = createDebug(), before = sample(), after = structuredClone(before)
  after.steps[0].text = "Do Plan briefly"
  assert.notEqual(revisionOf(before), revisionOf(after))
  assert.equal(revisionOf(before), revisionOf({ ...before, name: "Renamed" }))
  const low = provider(prompt => /Do Grade/.test(prompt) && !/Question:/.test(prompt) ? "60\nWeak" : answers(prompt))
  const runs = []
  for (const [flow, input, model] of [[before, "one", provider(answers)], [after, "one", low], [before, "two", provider(answers)],
    [after, "two", provider(answers)], [before, "three", provider(answers)]]) {
    runs.unshift({ raw: (await run(debug, flow, { ...model, input })).raw })
  }
  const pair = { baseline: revisionOf(before), candidate: revisionOf(after) }
  const result = compareRuns({ runs, ...pair })
  assert.deepEqual([result.matched, result.total], [2, 3])
  assert.equal(result.regressions.length, 1)
  assert.deepEqual([result.before.score, result.after.score], [91, 75.5])
  assert.deepEqual([result.before.passing, result.after.passing], [2, 1])
  assert.equal(result.rows.filter(row => row.change === "missing").length, 1)
  assert.deepEqual(versions({ draft: { flow: after, name: "Draft" }, variants: [], runs }).map(item => item.runs), [2, 3])
  const [change] = changedSteps(before, after)
  assert.deepEqual([change.type, change.fields], ["changed", [{ name: "Instructions", before: "Do Plan", after: "Do Plan briefly" }]])
})

test("a changed evaluator makes scores incomparable", async () => {
  const debug = createDebug(), before = sample(), after = structuredClone(before)
  after.steps[1].lists[0][1].threshold = "95"
  const runs = []
  for (const flow of [before, after]) runs.unshift({ raw: (await run(debug, flow, provider(answers))).raw })
  const result = compareRuns({ runs, baseline: revisionOf(before), candidate: revisionOf(after) })
  assert.equal(result.judgeChanged, true)
  assert.equal(result.before.score, undefined)
})

test("finishing without an evaluator is completed, never a pass", async () => {
  const debug = createDebug(), before = { name: "Plain", trigger: block("manual"), steps: [step("agent", "Plan", { key: "plan" })] }
  const after = structuredClone(before)
  after.steps[0].text = "Do Plan briefly"
  const runs = []
  for (const flow of [before, after]) runs.unshift({ raw: (await run(debug, flow, provider(answers))).raw })
  const pair = { baseline: revisionOf(before), candidate: revisionOf(after) }
  const result = compareRuns({ runs, ...pair })
  assert.deepEqual([result.rows[0].before.pass, result.rows[0].before.completed, result.rows[0].change], [undefined, true, "same"])
  assert.deepEqual([result.before.passing, result.before.decided], [0, 0])
  // The candidate failing where the baseline finished is still a regression.
  runs[0] = { raw: { ...runs[0].raw, status: "failed" } }
  assert.equal(compareRuns({ runs, ...pair }).regressions.length, 1)
  assert.equal(compareRuns({ runs, baseline: pair.candidate, candidate: pair.baseline }).rows[0].change, "improved")
})

test("saved history accepts the extra evidence", async () => {
  const data = new Map(), store = createRunStore({ get: key => data.get(key), set: (key, value) => data.set(key, structuredClone(value)) })
  const { raw } = await run(createDebug(), sample(), provider(answers))
  await store.saveRun(raw)
  assert.equal((await store.runs("f"))[0].revision, raw.revision)
})

test("promotion keeps its history and can be undone", () => {
  const data = new Map(), store = baselineStore({ getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) })
  assert.equal(store.current("f"), null)
  store.promote("f", { revision: "b", name: "B" }, { revision: "a", name: "A" })
  assert.equal(store.current("f").name, "B")
  assert.equal(store.undo("f").name, "A")
  assert.equal(store.undo("f"), null)
  assert.equal(store.current("constructor"), null)
})
