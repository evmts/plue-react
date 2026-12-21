// Run with node --test export-limits.test.mjs. Repeats export as one bounded
// Smithers flow each, so the TypeScript and every planned graph stay the size
// of the outline. The engine tests run the generated program on Smithers.
import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { exportTypeScript, instructionTemplate } from "./site/codegen.mjs"
import { instructionChanges } from "./site/instruction-edit.mjs"
import { block, problem, walk } from "./site/flow.mjs"

const tool = (name, fields = {}) => block("tool", name, { text: "Do " + name, ...fields })
const repeat = (name, limit, body, fields = {}) => block("repeat", name, { limit: String(limit), lists: [body], ...fields })
const flowOf = (steps, name = "Limits") => ({ name, trigger: block("manual", "Start"), steps })
const nest = (depth, limit, leaf = tool("Never start")) =>
  depth ? repeat("Loop", limit, [nest(depth - 1, limit, leaf)]) : leaf
const random = seed => n => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n
const count = (text, pattern) => [...text.matchAll(pattern)].length
const calls = (source, id, method) => count(source, new RegExp(`(?<![A-Za-z0-9_$])${id}\\.${method}\\(`, "g"))
const actionIds = source => [...source.matchAll(/^export const (\w+) = Action\.make/gm)].map(m => m[1])
const loopIds = source => [...source.matchAll(/^export const (\w+): \1 = Flow\.make/gm)].map(m => m[1])
const rebuild = ({ parts, fields }, edit = (_, text) => text) =>
  fields.reduce((source, field, i) => source + JSON.stringify(edit(i, field.text)) + parts[i + 1], parts[0])

test("nested repeats at limit 20 export in linear size and time", () => {
  const started = performance.now()
  const sizes = []
  for (let depth = 0; depth <= 15; depth++) {
    const flow = flowOf([nest(depth, 20)])
    assert.equal(problem(flow), undefined)
    const source = exportTypeScript(flow)
    sizes.push(source.length)
    assert.equal(calls(source, "NeverStart", "call"), 1, "body is emitted once at depth " + depth)
    assert.equal(loopIds(source).length, depth)
    assert.equal(count(source, /maxRounds: 20,/g), depth)
    assert.equal(instructionTemplate(flow).fields.length, 1)
  }
  const growth = sizes.slice(1).map((size, i) => size - sizes[i])
  assert.ok(Math.min(...growth) > 0)
  assert.ok(Math.max(...growth) <= 3000, "each repeat adds a bounded amount: " + growth.join(" "))
  assert.ok(Math.max(...growth) - Math.min(...growth) <= 300, "growth is constant per level: " + growth.join(" "))

  // The limit is data: it changes five numerals per repeat and nothing else.
  const once = exportTypeScript(flowOf([nest(15, 1)]))
  assert.equal(sizes[15] - once.length, 5 * 15)

  // Wide and deep together: 40 sibling repeats, each holding another repeat.
  const wide = flowOf(Array.from({ length: 40 }, (_, i) => repeat("Outer " + i, 20, [repeat("Inner " + i, 20, [tool("Work " + i)])])))
  const source = exportTypeScript(wide)
  assert.equal(loopIds(source).length, 80)
  assert.ok(source.length <= 120 * 3000)
  assert.equal(instructionTemplate(wide).fields.length, 40)
  assert.ok(performance.now() - started < 2000, "export stays interactive")
})

test("generated flow names never collide with actions, the main flow or reserved symbols", () => {
  const flow = flowOf([
    tool("Refine Loop"),
    tool("Flow Round"),
    tool("Refine loop 2"),
    repeat("Refine", 3, [repeat("Refine", 2, [tool("Refine Check"), tool("Refine")])]),
    repeat("Refine Loop", 2, [tool("Flow State")])
  ], "Refine Loop")
  assert.equal(problem(flow), undefined)
  const source = exportTypeScript(flow)
  const declared = [...source.matchAll(/^(?:export )?const (\w+)/gm)].map(m => m[1])
  assert.equal(new Set(declared).size, declared.length, declared.join(" "))
  for (const reserved of ["Action", "Flow", "Node", "On", "Trigger", "Schema"]) assert.ok(!declared.includes(reserved))
  assert.equal(declared.filter(id => id === "FlowState" || id === "FlowRound").length, 2)
  const tags = [...source.matchAll(/(?:Action|Flow)\.make\(("[^"]+")/g)].map(m => m[1])
  assert.equal(new Set(tags).size, tags.length, tags.join(" "))
  assert.equal(loopIds(source).length, 3)
  for (const id of loopIds(source)) {
    assert.equal(calls(source, id, "child"), 1)
    assert.equal(calls(source, id, "to"), 1)
    assert.match(source, new RegExp(`^type ${id} = Flow\\.Flow<`, "m"))
  }
  // Adding a repeat never renames an action that existed without it.
  const plain = flowOf([tool("Refine Loop"), tool("Flow State")], "Refine Loop")
  const looped = flowOf([tool("Refine Loop"), repeat("Refine", 2, [tool("Flow State")])], "Refine Loop")
  assert.deepEqual(actionIds(exportTypeScript(looped)).filter(id => !id.endsWith("Check")), actionIds(exportTypeScript(plain)))
})

// At most 129 steps and three levels, inside the bounds a draft may have.
const names = ["Loop", "Check", "Refine", "Refine Loop", "Flow Round", "Loop Check", "Read", "Join", "Step"]
function randomSteps(rand, depth, kinds) {
  return Array.from({ length: 1 + rand(3) }, () => {
    const kind = depth < 2 ? kinds[rand(kinds.length)] : "tool"
    const name = names[rand(names.length)]
    const lists = () => block(kind).lists.map(() => randomSteps(rand, depth + 1, kinds))
    if (kind === "repeat") return block(kind, name, { limit: String(1 + rand(3)), lists: lists() })
    if (kind === "branch" || kind === "parallel") return block(kind, name, { lists: lists() })
    return block(kind, name, { text: kind + " " + name + " " + rand(100) })
  })
}

test("seeded property: every outline exports valid, linear TypeScript with a faithful instruction template", async () => {
  const { transform } = await import("esbuild")
  const rand = random(2026)
  for (let round = 0; round < 60; round++) {
    const flow = flowOf(randomSteps(rand, 0, ["tool", "agent", "output", "approve", "branch", "parallel", "repeat", "repeat"]), names[rand(names.length)])
    assert.equal(problem(flow), undefined)
    const steps = [...walk(flow.steps)]
    const source = exportTypeScript(flow)
    await transform(source, { loader: "ts" })

    const declared = [...source.matchAll(/^(?:export )?const (\w+)/gm)].map(m => m[1])
    assert.equal(new Set(declared).size, declared.length, declared.join(" "))
    const tags = [...source.matchAll(/(?:Action|Flow)\.make\(("[^"]+")/g)].map(m => m[1])
    assert.equal(new Set(tags).size, tags.length, tags.join(" "))

    const actions = actionIds(source), loops = loopIds(source)
    const repeats = steps.filter(step => step.kind === "repeat")
    assert.equal(actions.length, steps.length)
    assert.equal(loops.length, repeats.length)
    for (const id of actions) assert.equal(calls(source, id, "call"), 1, id + " is called from one place")
    for (const id of loops) assert.deepEqual([calls(source, id, "child"), calls(source, id, "to")], [1, 1], id)
    assert.deepEqual([...source.matchAll(/maxRounds: (\d+),/g)].map(m => m[1]).sort(), repeats.map(step => step.limit).sort())
    assert.ok(source.length <= 4000 * (steps.length + 1), steps.length + " steps, " + source.length + " characters")

    const template = instructionTemplate(flow)
    assert.equal(rebuild(template), source)
    const texts = steps.filter(step => step.lists.length === 0)
    assert.equal(template.fields.length, texts.length)
    assert.deepEqual(new Set(template.fields.map(field => field.step)), new Set(texts))
    assert.equal(instructionChanges(flow, source), null)
    const target = rand(template.fields.length), { step } = template.fields[target]
    const edited = rebuild(template, (i, text) => i === target ? "Edited " + text : text)
    assert.deepEqual([...instructionChanges(flow, edited)], [[step, "Edited " + step.text.trim()]])
  }
})

test("instructions inside nested repeats round-trip once and generated loop code is protected", () => {
  const leaf = tool("Polish", { text: "Polish {{input}}     const finalState = \0 here." })
  const flow = flowOf([tool("Draft"), repeat("Outer", 20, [repeat("Inner", 20, [leaf])]), block("output", "Report")])
  assert.equal(problem(flow), undefined)
  const source = exportTypeScript(flow)
  const template = instructionTemplate(flow)
  assert.deepEqual(template.fields.map(field => field.step.name), ["Polish", "Draft", "Report"])
  assert.equal(rebuild(template), source)
  const edited = rebuild(template, (i, text) => i === 0 ? text.replace("Polish", "Tighten") : text)
  assert.deepEqual([...instructionChanges(flow, edited)], [[leaf, leaf.text.replace("Polish", "Tighten")]])
  for (const [from, to] of [
    ["maxRounds: 20,", "maxRounds: 21,"], ["pass: 1 }", "pass: 2 }"], ["at.pass >= 20", "at.pass >= 2"],
    ["Flow.done(next.state)", "OuterLoop.to(next)"], ["typeof Schema.Never", "typeof Schema.String"]
  ]) {
    assert.ok(edited.includes(from), from)
    assert.equal(instructionChanges(flow, edited.replace(from, to)), null, from)
  }
})

async function compile(flow) {
  assert.equal(problem(flow), undefined)
  const source = exportTypeScript(flow)
  const actions = actionIds(source), flows = [source.match(/^export default (\w+)$/m)[1], ...loopIds(source)]
  const { build } = await import("esbuild")
  const { default: vibelang } = await import("vibelang-unplugin/esbuild")
  const output = await build({
    stdin: {
      contents: source + `
        import { Interpreter } from "@smthrs/flow"
        import { FlowEngine } from "@smthrs/engine"
        import * as Effect from "effect/Effect"
        import * as Layer from "effect/Layer"
        import * as Digest from "effect/crypto/Digest"
        import * as SecureRandom from "effect/crypto/SecureRandom"
        export async function run(payload: any, act: (name: string, payload: any) => any) {
          const actions = Layer.mergeAll(${actions.map(id =>
            `${id}.toLayer((payload: any) => Effect.sync(() => act(${JSON.stringify(id)}, payload)))`).join(", ")})
          const runtime = Layer.mergeAll(${flows.map(id => `Interpreter.layerWithImplementations(${id}, actions)`).join(", ")}).pipe(
            Layer.provideMerge(FlowEngine.layerMemory),
            Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
          )
          return Effect.runPromise(${flows[0]}.execute(payload, { executionId: crypto.randomUUID() }).pipe(
            Effect.provide(runtime),
            Effect.match({ onSuccess: output => ({ output }), onFailure: error => ({ error }) })
          ))
        }
      `,
      loader: "ts", resolveDir: fileURLToPath(new URL(".", import.meta.url))
    },
    plugins: [vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })],
    write: false, bundle: true, minify: true, platform: "browser", format: "esm"
  })
  const { run } = await import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].contents).toString("base64"))
  return { run, ids: new Map([...walk(flow.steps)].map((step, i) => [step, actions[i]])) }
}

// Real action implementations: each one records its call and derives its
// result from the payload the engine delivered.
function implement(rule) {
  const log = []
  const act = (name, payload) => {
    const value = payload.state.value
    if ("pass" in payload) {
      log.push(name + "#" + payload.pass)
      return { stop: rule.stop(name, payload.pass, value), state: payload.state }
    }
    if ("options" in payload) {
      log.push(name + "?")
      return { choice: rule.choice(name, value, payload.options.length), state: payload.state }
    }
    if ("request" in payload) {
      log.push(name + "!")
      return { approved: rule.approved(name, value) }
    }
    log.push(name)
    return String(Number(value) + 1)
  }
  return { log, act }
}

// The outline's meaning, written directly: a repeat runs its body, asks the
// stop condition with the pass number, and ends on stop or at the limit.
function outline(flow, ids, rule, input) {
  const log = [], declined = new Error("declined")
  const run = (list, value) => {
    for (const step of list) {
      const name = ids.get(step)
      if (step.kind === "repeat") {
        for (let pass = 1; ; pass++) {
          value = run(step.lists[0], value)
          log.push(name + "#" + pass)
          if (rule.stop(name, pass, value) || pass >= Number(step.limit)) break
        }
      } else if (step.kind === "branch") {
        log.push(name + "?")
        value = run(step.lists[rule.choice(name, value, step.lists.length)], value)
      } else if (step.kind === "approve") {
        log.push(name + "!")
        if (!rule.approved(name, value)) throw declined
      } else {
        log.push(name)
        value = String(Number(value) + 1)
      }
    }
    return value
  }
  try {
    return { log, output: run(flow.steps, input) }
  } catch (error) {
    if (error !== declined) throw error
    return { log, error: "Approval declined." }
  }
}

async function check(compiled, flow, rule) {
  const { log, act } = implement(rule)
  const result = await compiled.run({ input: "0" }, act)
  const expected = outline(flow, compiled.ids, rule, "0")
  assert.deepEqual({ log, ...result }, expected)
  return expected
}

const always = { choice: () => 0, approved: () => true }

test("bounded exhaustive: every limit and stop position runs exactly the passes the outline allows", async () => {
  for (let limit = 1; limit <= 4; limit++) {
    const flow = flowOf([repeat("Loop", limit, [tool("Work")])])
    const compiled = await compile(flow)
    for (let stopAt = 1; stopAt <= limit + 1; stopAt++) {
      const { log, output } = await check(compiled, flow, { ...always, stop: (_, pass) => pass === stopAt })
      const passes = Math.min(stopAt, limit)
      assert.equal(output, String(passes))
      assert.deepEqual(log, Array.from({ length: passes }, (_, i) => ["Work", "LoopCheck#" + (i + 1)]).flat())
    }
  }
  for (let outer = 1; outer <= 3; outer++) {
    for (let inner = 1; inner <= 3; inner++) {
      const flow = flowOf([repeat("Outer", outer, [repeat("Inner", inner, [tool("Work")])]), tool("After")])
      const compiled = await compile(flow)
      for (let outerStop = 1; outerStop <= outer + 1; outerStop++) {
        for (let innerStop = 1; innerStop <= inner + 1; innerStop++) {
          const stop = (name, pass) => pass === (name === "OuterCheck" ? outerStop : innerStop)
          const { log, output } = await check(compiled, flow, { ...always, stop })
          const work = Math.min(outerStop, outer) * Math.min(innerStop, inner)
          assert.equal(log.filter(entry => entry === "Work").length, work)
          assert.equal(log.at(-1), "After")
          assert.equal(output, String(work + 1))
        }
      }
    }
  }
})

test("seeded property: generated programs run the same actions in the same order as the outline", async () => {
  const rand = random(7919)
  const mix = (seed, name, ...numbers) => {
    let hash = seed >>> 0
    for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 2654435761) >>> 0
    for (const number of numbers) hash = Math.imul(hash ^ number, 2246822519) >>> 0
    return hash >>> 13
  }
  for (let round = 0; round < 8; round++) {
    const flow = flowOf(randomSteps(rand, 0, ["tool", "tool", "repeat", "repeat", "branch", "approve"]))
    const compiled = await compile(flow)
    for (let seed = 1; seed <= 6; seed++) {
      await check(compiled, flow, {
        stop: (name, pass, value) => mix(seed, name, pass, Number(value)) % 3 === 0,
        choice: (name, value, options) => mix(seed, name, Number(value)) % options,
        approved: (name, value) => mix(seed, name, Number(value)) % 8 !== 0
      })
    }
  }
})

test("nested repeats at limit 20 run to their exact bounds without planning every pass", async () => {
  const two = flowOf([repeat("Outer", 20, [repeat("Inner", 20, [tool("Work")])])])
  const compiled = await compile(two)
  // Twenty outer rounds, each stopped by the inner condition at once.
  let run = await check(compiled, two, { ...always, stop: name => name === "InnerCheck" })
  assert.equal(run.output, "20")
  assert.equal(run.log.at(-1), "OuterCheck#20")
  // Twenty inner rounds inside a single outer pass.
  run = await check(compiled, two, { ...always, stop: name => name === "OuterCheck" })
  assert.equal(run.output, "20")
  assert.ok(run.log.includes("InnerCheck#20"))
  assert.equal(run.log.at(-1), "OuterCheck#1")

  // 8000 possible passes; the plan is the outline and only eight run.
  const three = flowOf([nest(3, 20, tool("Work"))])
  run = await check(await compile(three), three, { ...always, stop: (_, pass) => pass === 2 })
  assert.equal(run.output, "8")
})

test("state, saved values and a declined approval cross repeat boundaries", async () => {
  const flow = flowOf([
    tool("Seed", { key: "seed", text: "Start" }),
    repeat("Outer", 3, [repeat("Inner", 2, [tool("Use", { text: "Use {{seed}} with {{input}}" })])], { key: "looped" }),
    block("output", "Report", { text: "Report {{looped}} from {{seed}}" })
  ])
  const { run } = await compile(flow)
  const log = []
  const result = await run({ input: "in" }, (name, payload) => {
    if ("pass" in payload) return { stop: name === "OuterCheck" && payload.pass === 2, state: payload.state }
    log.push(payload.instruction)
    return name === "Seed" ? "S" : name === "Use" ? payload.state.value + "u" : payload.instruction
  })
  assert.deepEqual(log, [
    "Start", ...Array.from({ length: 4 }, () => "Use S with in"), "Report Suuuu from S"
  ])
  assert.deepEqual(result, { output: "Report Suuuu from S" })

  const gated = flowOf([repeat("Outer", 2, [repeat("Inner", 2, [block("approve", "Gate"), tool("Work")])]), tool("After")])
  const compiled = await compile(gated)
  const denied = await check(compiled, gated, { ...always, stop: () => false, approved: (_, value) => value !== "3" })
  assert.deepEqual(denied, {
    log: ["Gate!", "Work", "InnerCheck#1", "Gate!", "Work", "InnerCheck#2", "OuterCheck#1", "Gate!", "Work", "InnerCheck#1", "Gate!"],
    error: "Approval declined."
  })
})
