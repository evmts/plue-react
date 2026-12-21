import assert from "node:assert/strict"
import { test } from "node:test"
import { availableKeys, block, exportSkill, problem, readDraft, resolve, templates, walk } from "./site/flow.mjs"
import { applyDuplicateBlock, applyMoveBlock, indexNodes, normalizeFlow } from "./site/workflow-ops.mjs"
import {
  SUBFLOW_ROLE, SubflowError, expandSubflows, extractSubflow, isSubflowRef, listSubflowRefs, parseReference, referenceBlock
} from "./site/subflows.mjs"

const roundtrip = flow => readDraft(JSON.stringify(flow))
const library = children => id => Object.hasOwn(children, id) ? children[id] : undefined
const agent = (name, text, key) => block("agent", name, { text, ...(key ? { key } : {}) })
const manual = steps => ({ name: "Parent", trigger: block("manual", "Start"), steps })
const code = expected => error => error instanceof SubflowError && error.code === expected

function chain() {
  return manual([
    agent("Gather", "Gather {{input}}", "a"),
    agent("Refine", "Refine {{a}}", "b"),
    agent("Check", "Check {{b}} against {{input}}", "c"),
    agent("Report", "Report {{c}}")
  ])
}

// Every sibling range of a flow: the complete set of legal selections.
function ranges(flow) {
  const entries = indexNodes(flow).filter(entry => entry.list)
  return entries.flatMap(a => entries
    .filter(b => b.list === a.list && b.indexInList >= a.indexInList)
    .map(b => [a.nodeIndex, b.nodeIndex]))
}

// Extraction either refuses at the boundary or is exactly undone by expansion.
function verify(flow, first, last) {
  const original = roundtrip(flow)
  let out
  try {
    out = extractSubflow(flow, { firstNodeIndex: first, lastNodeIndex: last, name: "Child part" })
  } catch (error) {
    assert.ok(error instanceof SubflowError, error.stack)
    assert.ok(["output-escapes", "too-many-inputs"].includes(error.code), error.code)
    assert.deepEqual(roundtrip(flow), original)
    return false
  }
  assert.deepEqual(roundtrip(flow), original)
  assert.equal(out.id, "child-part")
  assert.deepEqual(listSubflowRefs(out.flow), [{ nodeIndex: first, id: "child-part", inputs: out.meta.inputs }])
  assert.equal(out.selectedNodeIndex, first)
  assert.equal(problem(out.flow), undefined)
  assert.equal(problem(out.child), undefined)
  assert.equal([...walk(out.flow.steps)].length + out.meta.extractedCount - 1, [...walk(original.steps)].length)
  const expanded = expandSubflows(out.flow, library({ [out.id]: out.child }))
  assert.deepEqual(expanded, original)
  assert.equal(exportSkill(expanded).markdown, exportSkill(original).markdown)
  return true
}

function mulberry32(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

function randomFlow(seed) {
  const rand = mulberry32(seed)
  const pick = items => items[Math.floor(rand() * items.length)]
  let count = 0
  function fill(list, depth) {
    const length = 1 + Math.floor(rand() * 3)
    for (let i = 0; i < length; i++) {
      const kind = depth < 2 && rand() < 0.3 ? pick(["branch", "parallel", "repeat"]) : pick(["agent", "tool", "output", "approve"])
      const step = block(kind, "Step " + ++count)
      if (rand() < 0.6) step.key = "k" + count
      list.push(step)
      for (const lane of step.lists) fill(lane, depth + 1)
    }
  }
  const flow = { name: "Seed " + seed, trigger: block("manual", "Start", { inputs: [{ key: "topic", label: "Topic" }] }), steps: [] }
  fill(flow.steps, 0)
  for (const step of walk(flow.steps)) {
    const keys = [...availableKeys(flow, step)]
    for (let i = Math.floor(rand() * 3); i > 0; i--) step.text += " {{" + pick(keys) + "}}"
  }
  assert.equal(problem(flow), undefined)
  return roundtrip(flow)
}

test("extraction produces a reusable child, one reference, mapped inputs and a preserved output", () => {
  const flow = chain()
  const out = extractSubflow(flow, { firstNodeIndex: 2, lastNodeIndex: 3, name: "Refine and check" })
  assert.equal(out.id, "refine-and-check")
  assert.deepEqual(out.meta, { inputs: [["a", "a"], ["input-2", "input"]], outputKey: "c", extractedCount: 2 })
  assert.deepEqual(out.flow.steps.map(step => step.name), ["Gather", "Refine and check", "Report"])
  const reference = out.flow.steps[1]
  assert.ok(isSubflowRef(reference))
  assert.equal(reference.role, SUBFLOW_ROLE)
  assert.equal(reference.key, "c")
  assert.equal(reference.text, "refine-and-check\na={{a}}\ninput-2={{input}}")
  assert.deepEqual([...parseReference(reference).inputs], out.meta.inputs)

  assert.equal(out.child.name, "Refine and check")
  assert.equal(out.child.trigger.kind, "manual")
  assert.deepEqual(out.child.trigger.inputs, [{ key: "a", label: "Gather" }, { key: "input-2", label: "Start" }])
  assert.deepEqual(out.child.steps.map(step => [step.key, step.text]),
    [["b", "Refine {{a}}"], ["c", "Check {{b}} against {{input-2}}"]])
  assert.equal(problem(out.child), undefined)
  assert.match(exportSkill(out.child).markdown, /Named inputs: `a` \(Gather\), `input-2` \(Start\)\./)
  assert.deepEqual(expandSubflows(out.flow, library({ [out.id]: out.child })), roundtrip(flow))
})

test("boundaries are validated before anything changes", () => {
  const flow = chain()
  const extract = args => () => extractSubflow(flow, { name: "Part", ...args })
  const leaky = chain()
  leaky.steps[3].text = "Report {{c}} and {{b}}"
  assert.throws(() => extractSubflow(leaky, { firstNodeIndex: 2, lastNodeIndex: 3, name: "Part" }),
    error => code("output-escapes")(error) && error.key === "b" && error.step.name === "Report")
  assert.equal(extractSubflow(leaky, { firstNodeIndex: 2, lastNodeIndex: 4, name: "Part" }).meta.outputKey, null)
  assert.throws(extract({ firstNodeIndex: 0 }), code("not-contiguous"))
  assert.throws(extract({ firstNodeIndex: 3, lastNodeIndex: 2 }), code("not-contiguous"))
  assert.throws(extract({ firstNodeIndex: 9 }), code("not-contiguous"))
  assert.throws(extract({ firstNodeIndex: 1.5 }), code("not-contiguous"))
  assert.throws(extract({}), code("not-contiguous"))
  assert.throws(extract({ firstNodeIndex: 2, name: " " }), code("invalid-name"))
  assert.throws(extract({ firstNodeIndex: 2, name: "a\nb" }), code("invalid-name"))
  assert.throws(extract({ firstNodeIndex: 2, id: "Not An Id" }), code("invalid-id"))
  assert.throws(() => extractSubflow(flow, { firstNodeIndex: 2, name: "Part" }, library({ part: chain() })), code("id-taken"))

  const review = templates.review()
  const [first, second] = indexNodes(review).filter(entry => entry.parentNodeIndex === 2)
  assert.notEqual(first.list, second.list)
  assert.throws(() => extractSubflow(review, { firstNodeIndex: first.nodeIndex, lastNodeIndex: second.nodeIndex, name: "Part" }),
    code("not-contiguous"))

  const broken = chain()
  broken.steps[3].text = "Report {{missing}}"
  assert.throws(() => extractSubflow(broken, { firstNodeIndex: 1, name: "Part" }), code("unsound"))

  const wide = manual([
    ...Array.from({ length: 9 }, (_, i) => agent("Source " + i, "Read {{input}}", "s" + i)),
    agent("Join", Array.from({ length: 9 }, (_, i) => "{{s" + i + "}}").join(" "))
  ])
  assert.throws(() => extractSubflow(wide, { firstNodeIndex: 10, name: "Part" }), code("too-many-inputs"))
  assert.deepEqual(roundtrip(flow), roundtrip(chain()))
})

test("every wiring of a three-step chain extracts or refuses exactly as the scope rules require", () => {
  const names = ["a", "b", "c"]
  const subsets = items => items.reduce((all, item) => all.flatMap(set => [set, [...set, item]]), [[]])
  let extracted = 0, refused = 0
  for (const refsA of subsets(["input"])) for (const refsB of subsets(["input", "a"])) for (const refsC of subsets(["input", "a", "b"])) {
    const refs = [refsA, refsB, refsC]
    const flow = manual(names.map((key, i) => agent("Step " + key, "Do " + key + refs[i].map(ref => " {{" + ref + "}}").join(""), key)))
    for (let start = 0; start < 3; start++) for (let end = start; end < 3; end++) {
      const inside = names.slice(start, end + 1)
      const escapes = refs.slice(end + 1).flat().some(ref => inside.includes(ref) && ref !== names[end])
      const inputs = [...new Set(refs.slice(start, end + 1).flat())].filter(ref => !inside.includes(ref))
      const run = () => extractSubflow(flow, { firstNodeIndex: start + 1, lastNodeIndex: end + 1, name: "Part" })
      if (escapes) {
        assert.throws(run, code("output-escapes"))
        refused++
        continue
      }
      const out = run()
      assert.deepEqual(out.meta.inputs, inputs.map(key => [key === "input" ? "input-2" : key, key]))
      assert.equal(out.meta.outputKey, names[end])
      assert.equal(out.flow.steps.length, 3 - (end - start))
      assert.equal(problem(out.flow), undefined)
      assert.equal(problem(out.child), undefined)
      assert.deepEqual(expandSubflows(out.flow, library({ part: out.child })), roundtrip(flow))
      extracted++
    }
  }
  assert.equal(extracted + refused, 64 * 6)
  assert.ok(extracted > 100 && refused > 20, extracted + " extracted, " + refused + " refused")
})

test("every contiguous selection of every starter round-trips through expansion and export", () => {
  let extracted = 0
  for (const id of ["review", "research", "digest"]) {
    const flow = roundtrip(templates[id]())
    for (const [first, last] of ranges(flow)) extracted += verify(flow, first, last)
  }
  assert.ok(extracted >= 15, String(extracted))
})

test("seeded flows: every selection either refuses at the boundary or round-trips exactly", () => {
  let extracted = 0, refused = 0
  for (let seed = 1; seed <= 60; seed++) {
    const flow = randomFlow(seed)
    for (const [first, last] of ranges(flow)) verify(flow, first, last) ? extracted++ : refused++
  }
  assert.ok(extracted > 200, String(extracted))
  assert.ok(refused > 0, String(refused))
})

test("seeded flows: a child used twice expands to a valid draft with distinct keys", () => {
  let checked = 0
  for (let seed = 101; seed <= 140; seed++) {
    const flow = randomFlow(seed)
    for (const [first, last] of ranges(flow)) {
      let out
      try { out = extractSubflow(flow, { firstNodeIndex: first, lastNodeIndex: last, name: "Child part" }) } catch { continue }
      const twice = applyDuplicateBlock(out.flow, { nodeIndex: first }).flow
      assert.equal(listSubflowRefs(twice).length, 2)
      const expanded = expandSubflows(twice, library({ [out.id]: out.child }))
      assert.equal(problem(expanded), undefined)
      assert.ok(![...walk(expanded.steps)].some(isSubflowRef))
      assert.equal([...walk(expanded.steps)].length, [...walk(flow.steps)].length + out.meta.extractedCount)
      const keys = [...walk(expanded.steps)].map(step => step.key).filter(Boolean)
      assert.equal(new Set(keys).size, keys.length)
      checked++
    }
  }
  assert.ok(checked > 100, String(checked))
})

function reused() {
  const out = extractSubflow(chain(), { firstNodeIndex: 2, lastNodeIndex: 3, name: "Refine" })
  const parent = out.flow
  parent.steps.splice(2, 0, referenceBlock({ id: out.id, name: "Refine again", inputs: [["a", "c"], ["input-2", "input"]], key: "c2" }))
  parent.steps[3].text = "Report {{c}} and {{c2}}"
  const inlined = manual([
    agent("Gather", "Gather {{input}}", "a"),
    agent("Refine", "Refine {{a}}", "b"),
    agent("Check", "Check {{b}} against {{input}}", "c"),
    agent("Refine", "Refine {{c}}", "b-2"),
    agent("Check", "Check {{b-2}} against {{input}}", "c2"),
    agent("Report", "Report {{c}} and {{c2}}")
  ])
  return { parent: roundtrip(parent), children: { [out.id]: out.child }, inlined: roundtrip(inlined) }
}

test("a child referenced twice with different bindings expands to the hand-inlined flow", () => {
  const { parent, children, inlined } = reused()
  assert.equal(problem(parent), undefined)
  const expanded = expandSubflows(parent, library(children))
  assert.deepEqual(expanded, inlined)
  assert.equal(exportSkill(expanded).markdown, exportSkill(inlined).markdown)
})

test("the existing runtime runs an expanded flow exactly like the hand-inlined flow", async t => {
  let execute
  try {
    ({ execute } = await import("./site/smithers-runtime.mjs"))
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error
    return t.skip("site/smithers-runtime.mjs is not built")
  }
  const { parent, children, inlined } = reused()
  const run = flow => {
    const trace = []
    const action = async (step, phase, state) => {
      const value = step.name + "(" + resolve(step.text, state.values) + " <- " + state.value + ")"
      trace.push(value)
      return { value, values: step.key ? { ...state.values, [step.key]: value } : state.values }
    }
    return execute(flow.steps, "request", action, new AbortController().signal).then(result => ({ result, trace }))
  }
  const actual = await run(expandSubflows(parent, library(children)))
  assert.deepEqual(actual, await run(inlined))
  assert.equal(actual.trace.length, 6)
  assert.match(actual.result, /^Report\(Report Check\(/)
})

test("nested children expand recursively and extraction can enclose an existing reference", () => {
  const first = extractSubflow(chain(), { firstNodeIndex: 2, name: "Refine" })
  const second = extractSubflow(first.flow, { firstNodeIndex: 2, lastNodeIndex: 3, name: "Refine and check" })
  assert.deepEqual(second.flow.steps.map(step => step.name), ["Gather", "Refine and check", "Report"])
  assert.ok(isSubflowRef(second.child.steps[0]))
  const load = library({ [first.id]: first.child, [second.id]: second.child })
  assert.deepEqual(expandSubflows(second.flow, load), roundtrip(chain()))
  assert.throws(() => expandSubflows(second.flow, library({ [second.id]: second.child })), code("missing"))
})

test("an outside key longer than a named input allows is mapped through a shortened parameter", () => {
  const long = "k".repeat(60)
  const flow = manual([agent("Gather", "Gather {{input}}", long), agent("Report", "Report {{" + long + "}}")])
  const out = extractSubflow(flow, { firstNodeIndex: 2, name: "Part" })
  assert.deepEqual(out.meta.inputs, [["k".repeat(40), long]])
  assert.equal(problem(out.child), undefined)
  assert.deepEqual(expandSubflows(out.flow, library({ part: out.child })), roundtrip(flow))
})

test("expansion refuses missing, cyclic, mismatched, malformed and oversized references", () => {
  const leaf = { name: "Leaf", trigger: block("manual"), steps: [agent("Work", "Do the work.")] }
  const call = (id, inputs) => manual([referenceBlock({ id, name: "Call " + id, inputs })])
  const expand = (flow, children) => () => expandSubflows(flow, library(children))

  assert.deepEqual(expandSubflows(call("leaf"), library({ leaf })).steps, roundtrip(leaf).steps)
  assert.throws(expand(call("leaf"), {}), code("missing"))
  assert.throws(expand(call("leaf", [["nope", "input"]]), { leaf }), code("unknown-input"))
  assert.throws(expand(call("leaf"), { leaf: { name: "Leaf", trigger: block("manual"), steps: [] } }), code("invalid-child"))
  assert.throws(expand(call("leaf"), { leaf: { name: "Leaf" } }), code("invalid-child"))
  assert.throws(expand(call("leaf"), { leaf: { ...leaf, steps: [agent("Work", "Use {{gone}}")] } }), code("invalid-child"))

  const named = { name: "Named", trigger: block("manual", "Start", { inputs: [{ key: "topic", label: "Topic" }] }), steps: [agent("Work", "Use {{topic}}")] }
  assert.throws(expand(call("named"), { named }), code("unbound-input"))
  assert.equal(expandSubflows(call("named", [["topic", "input"]]), library({ named })).steps[0].text, "Use {{input}}")
  const implicit = { ...leaf, steps: [agent("Work", "Use {{input}}")] }
  assert.throws(expand(call("implicit"), { implicit }), code("unbound-input"))

  const a = { name: "A", trigger: block("manual"), steps: call("b").steps }
  const b = { name: "B", trigger: block("manual"), steps: call("a").steps }
  assert.throws(expand(call("a"), { a, b }), code("cycle"))
  assert.throws(expand(call("a"), { a: { ...a, steps: call("a").steps } }), code("cycle"))

  const children = { c0: { name: "C0", trigger: block("manual"), steps: [1, 2, 3].map(n => agent("Work " + n, "Do the work.")) } }
  for (let i = 1; i <= 4; i++) {
    children["c" + i] = { name: "C" + i, trigger: block("manual"), steps: [1, 2, 3].flatMap(() => call("c" + (i - 1)).steps) }
  }
  assert.equal(expandSubflows(call("c3"), library(children)).steps.length, 81)
  assert.throws(expand(call("c4"), children), code("too-large"))

  const malformed = manual([block("tool", "Broken", { role: SUBFLOW_ROLE, text: "leaf\nnot a binding" })])
  assert.throws(expand(malformed, { leaf }), code("invalid-reference"))
  assert.deepEqual(listSubflowRefs(malformed), [{ nodeIndex: 1, id: null, inputs: [], error: "invalid-reference" }])
  assert.throws(() => referenceBlock({ id: "leaf", name: "Twice", inputs: [["a", "input"], ["a", "input"]] }), code("invalid-reference"))
  assert.throws(() => referenceBlock({ id: "Bad Id", name: "Bad" }), code("invalid-id"))
  assert.throws(() => parseReference(agent("Plain", "leaf")), code("invalid-reference"))
})

test("references survive the existing editor operations and their scope checks", () => {
  const out = extractSubflow(chain(), { firstNodeIndex: 2, lastNodeIndex: 3, name: "Refine" })
  assert.deepEqual(listSubflowRefs(normalizeFlow(out.flow)), listSubflowRefs(out.flow))
  const moved = applyMoveBlock(out.flow, { nodeIndex: 2, index: 0 }).flow
  assert.ok(isSubflowRef(moved.steps[0]))
  assert.match(problem(moved), /\{\{a\}\} is unavailable/)
  const copy = applyDuplicateBlock(out.flow, { nodeIndex: 2 }).flow.steps[2]
  assert.deepEqual(parseReference(copy), parseReference(out.flow.steps[1]))
  assert.notEqual(copy.key, out.flow.steps[1].key)
})

test("only opaque local versions resolve, and unexpanded calls never export or run", async () => {
  const { childLibrary } = await import("./site/subflow-editor.mjs")
  const { exportTypeScript } = await import("./site/codegen.mjs")
  const { play } = await import("./site/run.mjs")
  const store = {
    getItem(key) { return this[key] ?? null },
    setItem(key, raw) { this[key] = raw }
  }
  const library = childLibrary(() => store)
  const id = "acbf".repeat(8)
  const original = chain()
  const result = extractSubflow(original, { id, firstNodeIndex: 2, lastNodeIndex: 3, name: "Private" })
  library.commit(result)
  assert.deepEqual(library.expand(result.flow), roundtrip(original))
  assert.equal(exportTypeScript(library.expand(result.flow)), exportTypeScript(original))
  assert.throws(() => library.commit(result), /already exists/)
  assert.throws(() => exportTypeScript(result.flow), /resolve local subflows/)
  assert.throws(() => exportSkill(result.flow), /resolve local subflows/)
  await assert.rejects(play(result.flow, "Test", {}), /resolve local subflows/)
  const [key] = Object.keys(store).filter(k => k.endsWith(id))
  store[key.replace(id, "private")] = store[key]
  assert.equal(library.load("private"), undefined)
  store[key] = "{"
  assert.throws(() => library.expand(result.flow), code("missing"))
  assert.deepEqual(library.list(), [])
  assert.throws(() => library.commit(result), /already exists/)
  assert.equal(store[key], "{")
})

test("Setup, trigger and play share an expansion only for the same validated revision", async () => {
  const { childLibrary } = await import("./site/subflow-editor.mjs")
  const temp = new Map()
  const library = childLibrary(() => ({ getItem: id => temp.get(id) ?? null, setItem: (id, value) => temp.set(id, value) }))
  const out = extractSubflow(chain(), { firstNodeIndex: 1, name: "Gather", id: "a".repeat(32) })
  library.commit(out)
  const setup = library.expand(out.flow)
  assert.equal(library.expand(out.flow), setup)
  assert.notEqual(library.expand(structuredClone(out.flow)), setup)
  out.flow.name = "Another revision"
  assert.notEqual(library.expand(out.flow), setup)
  temp.clear()
  assert.throws(() => library.expand(out.flow), code("missing"))
})
