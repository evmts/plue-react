import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import { readCatalog } from "./catalog.mjs"
import { patternFlow } from "./site/patterns.mjs"
import { block, caption, exportSkill, insert, problem, readDraft, skillName, templates, types, walk } from "./site/flow.mjs"
import { draw } from "./site/canvas.mjs"
import { settings } from "./site/panels.mjs"

const roundtrip = flow => readDraft(JSON.stringify(flow))

test("all starters round-trip and every visible step has the same order in the skill", () => {
  for (const make of Object.values(templates)) {
    const draft = roundtrip(make())
    const nodes = draw(draft).nodes
    assert.deepEqual(nodes.map(n => n.step), [draft.trigger, ...walk(draft.steps)])
    if (make === templates.blank) {
      assert.throws(() => exportSkill(draft), /Add a step/)
      continue
    }
    const { name, markdown, trigger } = exportSkill(draft)
    assert.equal(trigger.flow, name)
    assert.equal(markdown, exportSkill(make()).markdown)
    let rest = markdown
    for (const { step } of nodes) {
      const at = rest.indexOf(step.name)
      assert.ok(at !== -1, step.name)
      rest = rest.slice(at + step.name.length)
    }
  }
})

test("every trigger yields a Smithers manifest row and corresponding prompt", () => {
  const flow = templates.review()
  const base = { flow: "pull-request-review", title: flow.name }
  assert.deepEqual(exportSkill(flow).trigger, { ...base, on: "github.pull_request", actions: ["opened"], branches: ["main"] })
  flow.trigger = block("push", "Push release", { text: "release/*" })
  assert.deepEqual(exportSkill(flow).trigger, { ...base, on: "github.push", branches: ["release/*"] })
  assert.ok(exportSkill(flow).markdown.includes("release/*"))
  flow.trigger = block("schedule", "Early check", { time: "04:05", days: "0" })
  assert.deepEqual(exportSkill(flow).trigger, { ...base, on: "cron", cron: "5 4 * * 0", timezone: "UTC" })
  assert.ok(exportSkill(flow).markdown.includes("Sunday · 04:05 UTC"))
  flow.trigger = block("manual")
  assert.deepEqual(exportSkill(flow).trigger, { ...base, on: "manual" })
  assert.ok(exportSkill(flow).markdown.includes(flow.trigger.text))
})

test("moving a group preserves its contents, refuses cycles, and changes export order", () => {
  const flow = templates.review()
  const [agent, condition] = flow.steps
  const [yes, no] = condition.lists
  assert.equal(insert(condition, { list: yes, index: 0 }, flow.steps), false)
  assert.equal(insert(agent, { list: yes, index: 0 }, no), false)
  assert.equal(insert(agent, { list: flow.steps, index: 2 }, flow.steps), true)
  assert.deepEqual(flow.steps, [condition, agent])
  assert.ok(insert(agent, { list: yes, index: 1 }, flow.steps))
  const { markdown } = exportSkill(flow)
  assert.ok(markdown.indexOf("Request changes") < markdown.indexOf(agent.name))
  assert.ok(markdown.indexOf(agent.name) < markdown.indexOf("**No**"))
  assert.deepEqual(yes.map(s => s.name), ["Request changes", "Review changes"])
})

test("bounded repeats enclose an entire parallel group and its join stays outside the final path", () => {
  const flow = templates.research()
  const loop = block("repeat", "Revise", { lists: [[flow.steps.shift()]], limit: "4" })
  flow.steps.unshift(loop, block("approve"), block("tool"))
  const { markdown } = exportSkill(roundtrip(flow))
  assert.match(markdown, /up to 4 times/)
  assert.match(markdown, /\n\n {6}Wait for both paths\./)
  assert.ok(markdown.indexOf("Wait for both") < markdown.indexOf("explicitly approve"))
  assert.ok(markdown.includes("authorized Search tool"))
  const canvas = draw(flow)
  assert.ok(canvas.slots.some(s => s.list === loop.lists[0]))
  assert.ok(canvas.slots.every(s => s.x > 0 && s.x < canvas.w && s.y > 0 && s.y < canvas.h))
})

test("the editor refuses incomplete paths, blank fields and invalid trigger and loop values", () => {
  const flow = templates.review()
  for (const [step, key, value] of [
    [flow, "name", ""], [flow.trigger, "event", "unknown"], [flow.trigger, "text", "two branches"],
    [flow.steps[0], "name", ""], [flow.steps[0], "text", " "], [flow.steps[0], "role", " "]
  ]) {
    const old = step[key]
    step[key] = value
    assert.throws(() => exportSkill(flow))
    step[key] = old
  }
  const repeat = block("repeat")
  flow.steps.push(repeat)
  assert.match(problem(flow), /Do/)
  repeat.lists[0].push(block("agent"))
  for (const limit of ["0", "21", "3.5", ""]) {
    repeat.limit = limit
    assert.match(problem(flow), /limit/)
  }
  repeat.limit = "20"
  assert.equal(problem(flow), undefined)
  flow.trigger = block("schedule", "Clock", { time: "25:62" })
  assert.match(problem(flow), /valid schedule/)
})

test("untrusted drafts cannot create extra triggers, unknown steps or markup in controls", () => {
  for (const value of [null, {}, block("manual"), { ...block("agent"), kind: "constructor" }, { ...block("branch"), lists: [[]] }]) {
    assert.throws(() => roundtrip({ ...templates.blank(), steps: [value] }))
  }
  const flow = templates.review()
  flow.steps[0].name = '"><img src=x>'
  flow.steps[0].text = "</textarea><script>alert(1)</script>"
  assert.doesNotMatch(settings(flow.steps[0]), /<script|<img/)
  assert.doesNotMatch(draw(flow).html, /<img/)
  flow.steps = Array(200).fill(block("agent"))
  assert.throws(() => roundtrip(flow))
})

test("safe directory names and escaped YAML preserve user text in the body", () => {
  assert.equal(skillName("  Résumé / review & QA ... "), "resume-review-qa")
  assert.equal(skillName("中文"), "smithers-flow")
  assert.equal(skillName("A".repeat(63) + "-B").length, 63)
  const flow = templates.research()
  flow.name = 'Build: "a" <b>'
  flow.trigger.text = "Original\n---\nname: bad"
  const { markdown } = exportSkill(flow)
  const [start, name, description, end] = markdown.split("\n")
  assert.equal(start, "---")
  assert.equal(JSON.parse(name.slice(6)), "build-a-b")
  assert.ok(JSON.parse(description.slice(13)).includes('Build: "a" b'))
  assert.equal(end, "---")
  assert.ok(markdown.includes(flow.trigger.text))
})

test("the CLI emits the same files as the editor", () => {
  const flow = templates.digest()
  const { markdown, trigger } = exportSkill(flow)
  const cli = fileURLToPath(new URL("./export.mjs", import.meta.url))
  const run = (...args) => execFileSync(process.execPath, [cli, "-", ...args], { input: JSON.stringify(flow), encoding: "utf8" })
  assert.equal(run(), markdown)
  assert.deepEqual(JSON.parse(run("--trigger")), trigger)
  for (const kind of Object.keys(types)) assert.ok(caption(block(kind)).length)
})

const catalog = readCatalog(readFileSync(new URL("./site/index.html", import.meta.url), "utf8"))
const cards = catalog.sections.flatMap(section => section.items)
const pattern = name => patternFlow(cards.find(card => card.name === name))

test("every catalog card opens an independent editable draft with a complete skill export", () => {
  assert.deepEqual(catalog.sections.map(section => section.items.length), [26, 53, 77])
  for (const card of cards) {
    const source = JSON.stringify(card)
    const flow = patternFlow(card)
    const fresh = patternFlow(card)
    assert.equal(flow.name, card.name)
    assert.deepEqual(flow, fresh, card.name)
    assert.notEqual(flow.steps, fresh.steps)
    assert.notEqual(flow.trigger, fresh.trigger)
    const restored = roundtrip(flow)
    assert.equal(problem(restored), undefined, card.name)
    const { markdown, trigger } = exportSkill(restored)
    assert.equal(markdown, exportSkill(fresh).markdown, card.name)
    assert.equal(trigger.title, card.name)
    const nodes = draw(restored).nodes
    assert.deepEqual(nodes.map(node => node.step), [restored.trigger, ...walk(restored.steps)])
    for (const step of walk(restored.steps)) {
      assert.ok(markdown.includes(step.name), card.name + ": " + step.name)
      assert.ok(step.text.trim())
    }
    const steps = [...walk(flow.steps)]
    const freshSteps = [...walk(fresh.steps)]
    steps.forEach((step, index) => {
      assert.notEqual(step, freshSteps[index])
      assert.notEqual(step.lists, freshSteps[index].lists)
      step.lists.forEach((list, lane) => assert.notEqual(list, freshSteps[index].lists[lane]))
    })
    steps[0].text = "Edited only in this draft."
    assert.notEqual(steps[0].text, freshSteps[0].text)
    assert.equal(JSON.stringify(card), source)
  }
})

test("real patterns retain their schedule, parallel sources, choices and bounded revision", () => {
  const friday = roundtrip(pattern("Friday update bot"))
  assert.equal(friday.trigger.kind, "schedule")
  assert.equal(friday.trigger.days, "5")
  assert.match(exportSkill(friday).trigger.cron, / \* \* 5$/)
  for (const [name, kind, count] of [["Friday update bot", "parallel", 3], ["Check suite", "parallel", 3], ["Classifier switchboard", "branch", 4]]) {
    const flow = roundtrip(pattern(name))
    const group = [...walk(flow.steps)].find(step => step.kind === kind && step.lists.length === count)
    assert.ok(group, name)
    assert.equal(group.labels.length, count)
    const { markdown } = exportSkill(flow)
    for (const label of group.labels) {
      assert.ok(markdown.includes(label), label)
      assert.ok(draw(flow).html.includes(label), label)
    }
    if (name === "Friday update bot") {
      for (const source of ["GitHub", "Linear", "Slack"]) assert.ok(JSON.stringify(group).includes(source), source)
    }
    assert.doesNotMatch(markdown, /undefined/)
    if (kind === "parallel") assert.doesNotMatch(markdown, /both paths/)
  }
  const revise = roundtrip(pattern("Review / revise loop"))
  assert.ok([...walk(revise.steps)].some(step => step.kind === "repeat" && step.lists[0].length))
  assert.match(exportSkill(revise).markdown, /up to \d+ times/)
})

test("custom lane labels round-trip, escape HTML, and reject malformed draft shapes", () => {
  const flow = pattern("Friday update bot")
  const group = [...walk(flow.steps)].find(step => step.kind === "parallel" && step.lists.length === 3)
  const label = '\"><img src=x onerror=alert(1)> & "quoted"'
  group.labels[0] = label
  const restored = roundtrip(flow)
  assert.ok(exportSkill(restored).markdown.includes(label))
  assert.doesNotMatch(draw(restored).html, /<img/)
  assert.doesNotMatch(settings([...walk(restored.steps)].find(step => step.kind === "parallel")), /<img/)
  for (const labels of [null, "ABC", [], ["one"], ["one", "two", 3], ["one", "two", " "], ["one", "two", "bad\nlabel"]]) {
    group.labels = labels
    assert.throws(() => roundtrip(flow), JSON.stringify(labels))
  }
  const ordinary = templates.research()
  assert.doesNotThrow(() => roundtrip(ordinary))
  ordinary.steps[0].lists.push([block("agent")])
  assert.throws(() => roundtrip(ordinary))
})
