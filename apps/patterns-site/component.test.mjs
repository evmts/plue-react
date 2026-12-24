import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { loadStandard, standardComponents } from "./site/component-library.mjs"
import {
  applyComponentCommand, applyConfigureComponent, applyConnectComponent, applyCreateComponent, applyForkComponent, applyInsertComponent,
  blankComponent, expandStandard, extractComponent, finalize, listComponents, matches, nextVersion, publishedKey, standardLibrary, upgradeUses
} from "./site/component-ops.mjs"
import { compatible, instantiate, readComponent, slotBlock } from "./site/components.mjs"
import { block, exportSkill, problem, readDraft, templates, walk } from "./site/flow.mjs"
import { exportTypeScript } from "./site/codegen.mjs"
import { childLibrary } from "./site/subflow-editor.mjs"
import { expandSubflows, parseReference } from "./site/subflows.mjs"
import { applyDuplicateBlock, normalizeFlow } from "./site/workflow-ops.mjs"

const REVIEW = standardComponents[0].id
const named = id => standardComponents.find(item => item.id === id).child.name
function memory() {
  const store = new Map()
  const proxy = new Proxy({}, {
    get: (_, key) => key === "getItem" ? id => store.get(id) ?? null : key === "setItem" ? (id, raw) => store.set(id, raw) : store.get(key),
    ownKeys: () => [...store.keys()],
    getOwnPropertyDescriptor: (_, key) => store.has(key) ? { enumerable: true, configurable: true } : undefined
  })
  return { library: childLibrary(() => proxy), store }
}
const pull = () => ({ name: "Gate", trigger: block("pull", "On pull request"), steps: [] })
const review = (args = {}, flow = pull()) => applyInsertComponent(flow, { componentId: REVIEW, ...args }, standardLibrary)
const names = flow => [...walk(expandStandard(flow).steps)].map(step => step.name)

test("each Smithers component is a valid definition, and its ID pins its content", () => {
  assert.deepEqual(standardComponents.map(({ id }) => id),
    standardComponents.map(({ child }) => createHash("sha256").update(JSON.stringify(child)).digest("hex").slice(0, 32)))
  for (const { id, child } of standardComponents) {
    readComponent(child)
    const { flow } = applyInsertComponent(pull(), { componentId: id }, standardLibrary)
    const plain = expandStandard(flow)
    assert.equal(problem(plain), undefined, named(id))
    assert.match(exportSkill(plain).markdown, /input/)
    assert.doesNotMatch(exportTypeScript(plain), /Subflow|Component slot|\$value/)
  }
  loadStandard(REVIEW).name = "Changed"
  assert.equal(loadStandard(REVIEW).name, "Code Review")
})

test("Code Review settings change the actual lanes, checks and approval of one instance", () => {
  const first = review()
  const two = review({}, first.flow)
  const configured = applyConfigureComponent(two.flow, {
    nodeIndex: 1,
    settings: {
      reviewers: [{ name: "API", role: "API reviewer", text: "Review {{change}} for breaking changes." }],
      threshold: 95, approval: "always"
    },
    slots: { checks: [{ kind: "tool", name: "Schema check", role: "Schema", text: "Validate {{change}}." }, { kind: "eval", name: "Style", text: "Follows the guide." }] }
  }, standardLibrary).flow
  const plain = expandStandard(configured)
  const mine = plain.steps.slice(0, plain.steps.findIndex(step => step.name === "Reviewers"))
  assert.deepEqual(mine.map(step => [step.kind, step.name]), [
    ["agent", "API"], ["parallel", "Additional checks"], ["eval", "Review checks"], ["approve", "Human approval"], ["output", "Review summary"]
  ])
  assert.equal(mine[0].text, "Review {{input}} for breaking changes.")
  assert.deepEqual(mine[1].labels, ["Schema check", "Style"])
  assert.equal(mine[2].threshold, "95")
  // The second instance still has the definition's own values.
  const other = plain.steps.slice(mine.length)
  assert.deepEqual(other[0].labels, ["Correctness", "Maintainability", "Tests"])
  assert.equal(other.find(step => step.kind === "eval").threshold, "80")
  assert.equal(other.find(step => step.name === "Checks failed?").lists[0][0].kind, "approve")
})

test("never asking for approval leaves a failed verdict in place", () => {
  const { flow } = review({ settings: { approval: "never" } })
  assert.ok(![...walk(expandStandard(flow).steps)].some(step => step.kind === "approve"))
  assert.ok(expandStandard(flow).steps.some(step => step.kind === "eval"))
})

test("invalid settings and slots name the setting and leave the flow unchanged", () => {
  const { flow } = review(), before = JSON.stringify(flow)
  const attempt = args => () => applyConfigureComponent(flow, { nodeIndex: 1, ...args }, standardLibrary)
  assert.throws(attempt({ settings: { threshold: 101 } }), /Passing score/)
  assert.throws(attempt({ settings: { approval: "sometimes" } }), /Human approval/)
  assert.throws(attempt({ settings: { reviewers: [] } }), /Reviewers/)
  assert.throws(attempt({ settings: { nope: 1 } }), /no setting named/)
  assert.throws(attempt({ slots: { checks: [{ kind: "approve" }] } }), /accepts/)
  assert.throws(attempt({ slots: { checks: Array.from({ length: 7 }, () => ({ kind: "agent" })) } }), /up to 6/)
  assert.throws(attempt({ settings: { reviewers: [{ name: "A", role: "B", text: "Read {{missing}}" }] } }), /missing/)
  assert.equal(JSON.stringify(flow), before)
})

test("overrides survive the MCP normalizer, JSON drafts, duplication and a reset", () => {
  const settings = { reviewers: [{ name: "Quote \"{{x\"", role: "R\\", text: "Review {{change}}\nline two {{change}}" }] }
  const { flow } = review({ settings })
  const again = readDraft(JSON.stringify(normalizeFlow(JSON.parse(JSON.stringify(flow)))))
  assert.deepEqual(parseReference(again.steps[0]).settings, settings)
  const copy = applyDuplicateBlock(again, { nodeIndex: 1 }).flow
  assert.deepEqual(parseReference(copy.steps[1]).settings, settings)
  const reset = applyConfigureComponent(again, { nodeIndex: 1, settings: { reviewers: null } }, standardLibrary).flow
  assert.deepEqual(parseReference(reset.steps[0]).settings, {})
})

test("typed outputs connect to later blocks, stay unique when duplicated and reject other types", () => {
  let { flow } = review()
  flow.steps.push(block("agent", "Fix", { text: "Fix" }), block("output", "Report", { text: "Report" }))
  flow = applyConnectComponent(flow, { sourceNodeIndex: 1, output: "findings", targetNodeIndex: 2 }, standardLibrary).flow
  flow = applyConnectComponent(flow, { sourceNodeIndex: 1, output: "summary", targetNodeIndex: 3 }, standardLibrary).flow
  const plain = expandStandard(flow)
  const key = name => plain.steps.find(step => step.name === name).key
  assert.equal(plain.steps.at(-2).text, "Fix {{" + key("Reviewers") + "}}")
  assert.equal(plain.steps.at(-1).text, "Report {{" + key("Review summary") + "}}")
  const doubled = applyDuplicateBlock(flow, { nodeIndex: 1 }).flow
  assert.notEqual(parseReference(doubled.steps[0]).outputs.get("findings"), parseReference(doubled.steps[1]).outputs.get("findings"))
  assert.equal(problem(expandStandard(doubled)), undefined)
  assert.throws(() => applyConnectComponent(flow, { sourceNodeIndex: 2, targetNodeIndex: 1 }, standardLibrary), /earlier block/)
  assert.ok(compatible("List", "Text") && !compatible("Text", "Number"))
  const next = review({}, flow)
  assert.throws(() => applyConnectComponent(next.flow, { sourceNodeIndex: 1, output: "findings", targetNodeIndex: 4 }, standardLibrary),
    /Change needs PullRequest\. .*Findings provides List/)
})

test("an output removed by a setting fails by name while something uses it", () => {
  const { library } = memory()
  const draft = blankComponent()
  draft.steps = [block("agent", "Look", { key: "look", text: "Look at {{request}}" }), block("agent", "Extra", { key: "extra" }), block("output", "End", { key: "end" })]
  draft.component.outputs = [{ key: "end", label: "End", type: "Text", from: "end" }, { key: "extra", label: "Extra", type: "Text", from: "extra" }]
  draft.component.settings = [{ key: "more", label: "Extra pass", type: "toggle", default: true, binds: [{ step: "extra", when: { false: "drop" } }] }]
  library.save("a".repeat(32), finalize(draft))
  let { flow } = applyInsertComponent(pull(), { componentId: "a".repeat(32) }, library)
  flow.steps.push(block("output", "Use"))
  flow = applyConnectComponent(flow, { sourceNodeIndex: 1, output: "extra", targetNodeIndex: 2 }, library).flow
  assert.throws(() => applyConfigureComponent(flow, { nodeIndex: 1, settings: { more: false } }, library), /“Extra” is unavailable with these settings/)
})

test("a selection becomes a component that keeps every crossing connection", () => {
  const { library } = memory()
  const flow = pull()
  flow.steps = [
    block("agent", "Gather", { key: "a", text: "Gather {{input}}", format: "checklist" }),
    block("agent", "Refine", { key: "b", text: "Refine {{a}}" }),
    block("output", "Both", { text: "Report {{a}} and {{b}}" })
  ]
  const out = applyCreateComponent(flow, { name: "Study", firstNodeIndex: 1, lastNodeIndex: 2 }, library)
  assert.deepEqual(out.meta.component.inputs.map(item => item.type), ["PullRequest"])
  assert.deepEqual(out.meta.component.outputs.map(item => [item.label, item.type]), [["Refine", "Text"], ["Gather", "List"]])
  assert.equal(out.flow.steps.length, 2)
  assert.deepEqual(library.expand(out.flow), readDraft(JSON.stringify(flow)))
  assert.throws(() => applyCreateComponent(flow, { name: "Study", firstNodeIndex: 1, lastNodeIndex: 2 }, standardLibrary), /Open the studio/)
})

test("selecting any run of each starter as a component preserves its export", () => {
  const { library } = memory()
  for (const make of Object.values(templates).slice(0, 3)) {
    const flow = readDraft(JSON.stringify(make()))
    for (let last = 1; last <= flow.steps.length; last++) {
      const end = 1 + [...walk(flow.steps.slice(0, last - 1))].length
      const out = extractComponent(flow, { firstNodeIndex: 1, lastNodeIndex: end, name: "Part" }, library)
      const plain = expandSubflows(out.flow, () => finalize(out.child))
      assert.equal(exportSkill(plain).markdown, exportSkill(flow).markdown)
    }
  }
})

test("forks and new versions leave earlier instances on the version they used", () => {
  const { library, store } = memory()
  const { flow } = review({ settings: { threshold: 60 } })
  const forked = applyForkComponent(flow, { nodeIndex: 1, name: "Our review" }, library)
  const { id } = parseReference(forked.flow.steps[0])
  assert.notEqual(id, REVIEW)
  assert.deepEqual(parseReference(forked.flow.steps[0]).settings, { threshold: 60 })
  assert.equal(library.load(REVIEW).name, "Code Review")
  assert.deepEqual(listComponents(library).map(item => [item.name, item.source]),
    [["Code Review", "smithers"], ["Research brief", "smithers"], ["Release check", "smithers"], ["Our review", "mine"]])

  const edited = nextVersion(library.load(id), library)
  edited.component.settings = edited.component.settings.filter(item => item.key !== "threshold")
  const next = "b".repeat(32)
  library.save(next, finalize(edited))
  assert.equal(library.load(next).component.version, 2)
  assert.equal(listComponents(library).at(-1).id, next)
  assert.throws(() => library.save(next, edited), /already exists/)
  // The first call overrides a setting that version 2 removed, so it stays put.
  const both = applyInsertComponent(forked.flow, { componentId: id }, library).flow
  const upgraded = upgradeUses(both, id, next, library)
  assert.deepEqual([upgraded.updated, upgraded.kept], [1, 1])
  assert.deepEqual(upgraded.flow.steps.map(step => parseReference(step).id), [id, next])
  store.clear()
  assert.throws(() => library.expand(upgraded.flow), /not available/)
})

test("components nest inside components and slots", () => {
  const { library } = memory()
  const { flow } = review({ slots: { checks: [] } })
  const outer = applyCreateComponent(flow, { name: "Outer", firstNodeIndex: 1 }, library)
  const used = applyInsertComponent(outer.flow, { componentId: outer.meta.component.id }, library).flow
  const plain = library.expand(used)
  assert.equal(problem(plain), undefined)
  assert.equal(plain.steps.filter(step => step.kind === "eval").length, 2)
  assert.equal(names(flow).filter(name => name === "Verify findings").length, 0)
})

test("definitions reject broken interfaces with an actionable message", () => {
  const valid = blankComponent()
  valid.steps = [block("parallel", "Fork", { key: "fork", lists: [[block("agent", "A", { key: "inner" })], [block("agent", "B")]] }), block("output", "End", { key: "end" })]
  const attempt = change => () => {
    const draft = structuredClone(valid)
    change(draft, draft.component)
    return finalize(draft)
  }
  const output = (from, key = "result", label = "Result") => ({ key, label, type: "Text", from })
  assert.equal(attempt(() => {})().component.outputs[0].from, "end")
  assert.throws(attempt((_, meta) => { meta.outputs = [output("inner")] }), /main path/)
  assert.throws(attempt((_, meta) => { meta.outputs = [output("end"), output("fork", "other")] }), /distinct/)
  assert.throws(attempt((_, meta) => { meta.outputs = [{ ...output("end"), type: "Blob" }] }), /type/)
  assert.throws(attempt((_, meta) => { meta.settings = [{ key: "a", label: "Role", type: "text", default: "X", binds: [{ step: "gone", field: "role" }] }] }), /no longer exists/)
  assert.throws(attempt((_, meta) => { meta.settings = [{ key: "a", label: "Role", type: "text", default: "", binds: [{ step: "end", field: "name" }] }] }), /one line/)
  assert.throws(attempt(draft => { draft.steps.push(slotBlock("free", "Free")) }), /slot/)
  assert.throws(attempt(draft => { draft.steps = [] }), /Add a step/)
  assert.throws(attempt(draft => { draft.steps[1].text = "Use {{nope}}" }), /nope/)
  assert.match(finalize({ ...valid, steps: [block("agent", "Read", { text: "Read {{input}}" })] }).steps[0].text, /\{\{request\}\}/)
  assert.throws(() => instantiate({ name: "Plain", trigger: block("manual"), steps: [block("agent")] }, { settings: { a: 1 } }), /no settings/)
})

test("search covers purpose, pin types and checks, and unknown commands do not resolve", () => {
  const [codeReview] = listComponents(standardLibrary)
  for (const query of ["pullrequest", "approval", "verdict", "Smithers", "additional checks"]) assert.ok(matches(codeReview, query), query)
  assert.ok(!matches(codeReview, "schedule"))
  assert.throws(() => applyComponentCommand(pull(), "insert_component", { componentId: "Code Review" }), /list_components/)
  const child = loadStandard(REVIEW)
  assert.equal(publishedKey(review().flow.steps[0], child, "findings"), undefined)
})
