// Run with node --test controls-export.test.mjs. The TypeScript generated for
// every control block runs on the Smithers engine with real implementations.
import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { makeCheck } from "./site/checks.mjs"
import { exportTypeScript, instructionTemplate } from "./site/codegen.mjs"
import { block, problem } from "./site/flow.mjs"
import { instructionChanges } from "./site/instruction-edit.mjs"

const agent = (name, fields = {}) => block("agent", name, { text: "Do " + name, ...fields })
const flowOf = (...steps) => ({ name: "Exported", trigger: block("manual"), steps })

async function compile(flow) {
  assert.equal(problem(flow), undefined)
  const source = exportTypeScript(flow)
  const actions = [...source.matchAll(/^export const (\w+) = Action\.make/gm)].map(match => match[1]).filter(id => id !== "TimeLimit")
  const flows = [...source.matchAll(/^export const (\w+)(?:: \w+)? = Flow\.make/gm)].map(match => match[1])
  const main = /^export default (\w+)$/m.exec(source)[1]
  const { build } = await import("esbuild")
  const { default: vibelang } = await import("vibelang-unplugin/esbuild")
  const output = await build({
    stdin: {
      contents: source + `
        import { Interpreter, Sleep as Timer } from "@smthrs/flow"
        import { FlowEngine } from "@smthrs/engine"
        import * as Fx from "effect/Effect"
        import * as Layer from "effect/Layer"
        import * as Digest from "effect/crypto/Digest"
        import * as SecureRandom from "effect/crypto/SecureRandom"
        export async function run(input: string, act: (name: string, payload: any, signal: AbortSignal) => any) {
          const actions = Layer.mergeAll(Timer.layer, ${source.includes("TimeLimitLive") ? "TimeLimitLive, " : ""}${actions.map(id =>
            `${id}.toLayer((payload: any) => Fx.tryPromise({ try: async signal => act("${id}", payload, signal), catch: (error: any) => error.message }) as any)`).join(", ")})
          const runtime = Layer.mergeAll(${flows.map(id => `Interpreter.layerWithImplementations(${id} as any, actions as any)`).join(", ")}).pipe(
            Layer.provideMerge(FlowEngine.layerMemory),
            Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
          )
          return Fx.runPromise(${main}.execute({ input }, { executionId: crypto.randomUUID() }).pipe(
            Fx.provide(runtime as any),
            Fx.match({ onSuccess: output => ({ output }), onFailure: error => ({ error }) })
          ) as any)
        }
      `,
      loader: "ts", resolveDir: fileURLToPath(new URL(".", import.meta.url))
    },
    plugins: [vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })],
    write: false, bundle: true, minify: true, platform: "browser", format: "esm"
  })
  const { run } = await import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].contents).toString("base64"))
  return { run, source }
}
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})

test("exported Map keeps order, bounds concurrency and refuses an oversized list", { concurrency: true }, async () => {
  const { run } = await compile(flowOf(block("map", "Each", { limit: "4", concurrency: "2", lists: [[agent("Work")]] })))
  let active = 0, peak = 0
  const act = async (_, { state }) => {
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, state.value === "a" ? 30 : 5))
    active--
    return state.value.toUpperCase()
  }
  assert.deepEqual(JSON.parse((await run("a\nb\nc", act)).output), ["A", "B", "C"])
  assert.equal(peak, 2)
  assert.deepEqual(await run("1\n2\n3\n4\n5", act), { error: "Supply 1 to 4 items." })
})

test("exported Race and Quorum accept successes, name paths and fail when too few remain", async () => {
  const lists = () => [[agent("One")], [agent("Two")], [agent("Three")]]
  const race = await compile(flowOf(block("race", "Fast", { labels: ["1", "2", "3"], lists: lists() })))
  let stopped = false
  assert.deepEqual(await race.run("x", async (name, _, signal) => {
    if (name === "One") throw new Error("offline")
    if (name === "Two") await pause(8000, signal).catch(error => { stopped = true; throw error })
    else await pause(20, signal)
    return name
  }), { output: "Three" })
  assert.equal(stopped, true)
  assert.ok("error" in await race.run("x", async () => { throw new Error("down") }))
  const quorum = await compile(flowOf(block("quorum", "Vote", { need: "2", lists: lists() })))
  const vote = down => (name, { results }) => {
    if (down.includes(name)) throw new Error("offline")
    return results ? JSON.stringify(results) : name
  }
  assert.deepEqual(JSON.parse((await quorum.run("x", vote(["One"]))).output), { B: "Two", C: "Three" })
  assert.ok("error" in await quorum.run("x", vote(["One", "Two"])))
})

test("exported Retry waits durably, and neither Retry nor Try / catch overrides a declined approval", async () => {
  const retry = await compile(flowOf(block("retry", "Again", { limit: "3", delay: "1", backoff: "fixed", lists: [[agent("Work")]] })))
  assert.match(retry.source, /import \{ Action, Flow, Sleep \} from "@smthrs\/flow"/)
  const at = []
  assert.deepEqual(await retry.run("x", () => {
    at.push(performance.now())
    if (at.length < 2) throw new Error("busy")
    return "done"
  }), { output: "done" })
  assert.equal(at.length, 2)
  assert.ok(at[1] - at[0] >= 950, "waited " + (at[1] - at[0]))
  const guarded = await compile(flowOf(block("retry", "Again", { limit: "3", delay: "0", lists: [[
    block("catch", "Guard", { lists: [[block("approve", "Gate"), agent("Risky")], [agent("Recover")]] })]] })))
  const log = []
  const act = approved => (name, payload) => {
    log.push(name)
    if (name === "Gate") return { approved }
    if (name === "Risky") throw new Error("broke")
    return payload.state.value
  }
  assert.deepEqual(await guarded.run("x", act(false)), { error: "Approval declined." })
  assert.deepEqual(log.splice(0), ["Gate"])
  assert.deepEqual(await guarded.run("x", act(true)), { output: "Error: broke\n\nInput:\nx" })
  assert.deepEqual(log, ["Gate", "Risky", "Recover"])
})

test("exported Timeout stops work and runs its fallback", async () => {
  const { run } = await compile(flowOf(block("timeout", "Limit", { seconds: "1", lists: [[agent("Work")], [agent("Backup")]] })))
  let stopped = false
  assert.deepEqual(await run("x", async (name, _, signal) => {
    if (name === "Work") await pause(20000, signal).catch(error => { stopped = true; throw error })
    return name
  }), { output: "Backup" })
  assert.equal(stopped, true)
  assert.deepEqual(await run("x", name => name), { output: "Work" })
})

test("exported Debate alternates, and Optimizer keeps its best scored candidate", async () => {
  const debate = await compile(flowOf(block("debate", "Case", { limit: "2", lists: [[agent("Pro")], [agent("Con")]] })))
  const log = []
  const { output } = await debate.run("Topic", (name, { state }) => { log.push(name); return name === "CaseJoin" ? state.value : name + log.length })
  assert.deepEqual(log, ["Pro", "Con", "Pro", "Con", "CaseJoin"])
  assert.equal(output, "Topic\n\nFor · Round 1\nPro1\n\nAgainst · Round 1\nCon2\n\nFor · Round 2\nPro3\n\nAgainst · Round 2\nCon4")
  const tune = await compile(flowOf(block("optimizer", "Tune", { limit: "3", threshold: "90", lists: [[agent("Draft")], [block("eval", "Judge")]] })))
  for (const [scores, best, rounds] of [[[40, 95], "draft 2", 2], [[70, 60, 50], "draft 1", 3]]) {
    let drafts = 0, judged = 0
    assert.deepEqual(await tune.run("x", name => name === "Draft" ? "draft " + ++drafts : { score: scores[judged++], evidence: "why" }), { output: best })
    assert.deepEqual([drafts, judged], [rounds, rounds])
  }
})

test("exported suites, memory and typed conditions carry their settings", async () => {
  const flow = flowOf(
    agent("Write", { model: "large", effort: "high" }),
    block("memory", "Keep", { mode: "write", text: "draft", namespace: "team", retention: "7" }),
    block("suite", "Gate", { key: "gate", threshold: "85", checks: [makeCheck("exact", { value: "ok" }), makeCheck("regression")] }),
    block("branch", "Ready?", { text: "{{gate}} score is at least 90", lists: [[agent("Ship")], [agent("Fix")]] }),
    block("repeat", "Polish", { limit: "4", text: "{{final}} verdict is pass", lists: [[block("eval", "Final", { key: "final", threshold: "70" })]] })
  )
  const { run, source } = await compile(flow)
  assert.doesNotMatch(source, /options: Schema\.Array|stop: Schema\.Boolean/, "typed decisions need no host action")
  const seen = {}, scores = [10, 60, 71]
  const act = score => (name, payload) => {
    (seen[name] ??= []).push(payload)
    if (name === "Gate") return { passed: score >= 85, score, evidence: "checked" }
    if (name === "Final") return { score: scores.shift(), evidence: "judged" }
    return name === "Keep" ? payload.state.value : name
  }
  assert.deepEqual(await run("x", act(92)), { output: "PASS · 71/100\njudged" })
  assert.deepEqual([seen.Write[0].model, seen.Write[0].effort], ["large", "high"])
  assert.deepEqual({ ...seen.Keep[0], state: 0 }, { state: 0, namespace: "team", key: "draft", retention: "7" })
  assert.deepEqual(seen.Gate[0].checks[1], { kind: "regression", name: "Regression", value: "80", weight: 1, required: true, drop: 3 })
  assert.equal(seen.Final.length, 3)
  assert.ok(seen.Ship && !seen.Fix)
  scores.push(99)
  await run("x", act(89))
  assert.equal(seen.Fix.length, 1)
})

test("nested controls stay linear in size and keep one editable copy of each instruction", () => {
  const nest = depth => depth ? block("retry", "Again", { limit: "6", lists: [[block("map", "Each", { limit: "12", lists: [[nest(depth - 1)]] })]] }) : agent("Leaf")
  const sizes = [0, 1, 2, 3].map(depth => exportTypeScript(flowOf(nest(depth))).length)
  // Capture positions gain digits; nothing else may grow with depth.
  assert.ok(Math.abs((sizes[3] - sizes[2]) - (sizes[2] - sizes[1])) < 200, sizes.join(" "))
  const flow = flowOf(nest(2)), source = exportTypeScript(flow)
  const { fields } = instructionTemplate(flow)
  assert.equal(fields.filter(field => field.step.name === "Leaf").length, 1)
  const changes = instructionChanges(flow, source.replace(/"Do Leaf"(?! \*\/)/, '"Do more"'))
  assert.deepEqual([...changes.values()], ["Do more"])
})
