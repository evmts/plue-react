import assert from "node:assert/strict"
import { test } from "node:test"
import { exportTypeScript, instructionTemplate } from "./site/codegen.mjs"
import { instructionChanges } from "./site/instruction-edit.mjs"
import { block, templates } from "./site/flow.mjs"

test("instruction template reconstructs every starter export, including nested steps", () => {
  for (const make of [templates.review, templates.research, templates.digest]) {
    const flow = make()
    const { parts, fields } = instructionTemplate(flow)
    let source = parts[0]
    for (const [index, { text }] of fields.entries()) source += JSON.stringify(text) + parts[index + 1]
    assert.equal(source, exportTypeScript(flow))
    assert.equal(instructionChanges(flow, source), null)
    const next = fields.reduce((draft, { text }, i) => draft.replace(JSON.stringify(text), JSON.stringify(i + text)), source)
    const changes = instructionChanges(flow, next)
    for (const [i, { step }] of fields.entries()) assert.equal(changes.get(step), i + step.text.trim())
  }
})

test("only canonical, valid instructions can modify a plan", () => {
  const flow = templates.review()
  const before = structuredClone(flow)
  const source = exportTypeScript(flow)
  const old = JSON.stringify(flow.steps[0].text)
  for (const bad of ['""', '"  "', 'null', '1', '"abc" + "def"', '"{{missing}}"', '"abc', '"\\x01"']) {
    assert.equal(instructionChanges(flow, source.replace(old, bad)), null)
  }
  const changed = source.replace(old, '"Check all"')
  for (const draft of [changed + " ", changed.slice(1), changed.replace("import", "export"), changed.replace("Action.make", "doSomething")]) {
    assert.equal(instructionChanges(flow, draft), null)
  }
  assert.deepEqual(flow, before)
})

test("seeded fuzz preserves escaped text and rejects edits outside instruction literals", () => {
  let seed = 149
  const rand = n => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n
  const atoms = ['*/', '"', '\\', '\n', '\t', '🪻', '\0', 'é', '${run()}', '<b>', '$&']
  const flow = templates.review()
  const source = exportTypeScript(flow)
  const old = JSON.stringify(flow.steps[0].text)
  for (let i = 0; i < 200; i++) {
    const next = 'A' + Array.from({ length: rand(40) }, () => atoms[rand(atoms.length)]).join('') + 'Z'
    const draft = source.replace(old, () => JSON.stringify(next))
    assert.equal(instructionChanges(flow, draft).get(flow.steps[0]), next)
    const pos = rand(draft.indexOf(JSON.stringify(next)))
    assert.equal(instructionChanges(flow, draft.slice(0, pos) + "!" + draft.slice(pos)), null)
  }
})

test("repeated actions update together, reject conflicting edits and preserve output constraints", () => {
  const flow = templates.review()
  const step = flow.steps[0]
  step.text = "Summarize {{input}}     const finalState = here."
  step.format = "json"
  flow.steps = [block("repeat", "Repeat", { lists: [[step]] })]
  const source = exportTypeScript(flow)
  const { fields } = instructionTemplate(flow)
  assert.equal(fields.length, 3)
  const old = JSON.stringify(fields[0].text)
  const next = old.replace("Summarize", "Read")
  const once = source.replace(old, next)
  assert.equal(instructionChanges(flow, once).get(step), step.text.replace("Summarize", "Read"))
  assert.equal(instructionChanges(flow, once.replace(old, old.replace("Summarize", "Retry"))), null)
  assert.equal(instructionChanges(flow, source.replace(old, '"Remove format instructions"')), null)
})
