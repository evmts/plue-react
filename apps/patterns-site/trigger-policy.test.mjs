// Run with node --test apps/patterns-site/trigger-policy.test.mjs.
import assert from "node:assert/strict"
import { test } from "node:test"
import { block, days, events, exportSkill, templates } from "./site/flow.mjs"
import { createPublication, exampleEvent, matchTrigger } from "./site/trigger-policy.mjs"

function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)]
const word = (rand, alphabet, max) => Array.from({ length: 1 + Math.floor(rand() * max) }, () => pick(rand, alphabet)).join("")
const pad = n => String(n).padStart(2, "0")

function randomTrigger(rand) {
  const kind = pick(rand, ["pull", "push", "schedule", "manual"])
  const text = word(rand, ["a", "b", "/", "*", "**", "-", ".", "release", "?", "[x]"], 6)
  if (kind === "pull") return block(kind, "Pull", { text, event: pick(rand, Object.keys(events)) })
  if (kind === "push") return block(kind, "Push", { text })
  if (kind === "schedule") {
    return block(kind, "Schedule", { time: pad(Math.floor(rand() * 24)) + ":" + pad(Math.floor(rand() * 60)), days: pick(rand, Object.keys(days)) })
  }
  return block(kind, "Start")
}

const pushRow = glob => ({ flow: "f", title: "F", on: "github.push", branches: [glob] })
const pushTo = ref => ({ on: "github.push", payload: { ref, deleted: false } })

test("every valid trigger matches its own example in draft and exported form, and no other kind", () => {
  const rand = seeded(1)
  for (let i = 0; i < 500; i++) {
    const flow = templates.review()
    flow.trigger = randomTrigger(rand)
    const row = exportSkill(flow).trigger
    const event = exampleEvent(row)
    assert.deepEqual(exampleEvent(flow.trigger), event)
    assert.equal(event.on, row.on)
    assert.equal(matchTrigger(row, event), true, JSON.stringify(row))
    assert.equal(matchTrigger(flow.trigger, event), true, JSON.stringify(flow.trigger))
    const other = randomTrigger(rand)
    if (other.kind !== flow.trigger.kind) assert.equal(matchTrigger(other, event), false)
  }
})

test("example payloads carry the GitHub webhook fields a flow reads", () => {
  const pull = exampleEvent(block("pull", "Pull", { text: "release/*", event: "synchronize" })).payload
  assert.equal(pull.action, "synchronize")
  assert.equal(pull.pull_request.base.ref, "release/example")
  assert.match(pull.pull_request.head.sha, /^[0-9a-f]{40}$/)
  assert.equal(pull.after, pull.pull_request.head.sha)
  assert.equal(exampleEvent(block("pull", "Pull", { event: "closed" })).payload.pull_request.state, "closed")
  const push = exampleEvent(block("push")).payload
  assert.equal(push.ref, "refs/heads/main")
  assert.equal(push.deleted, false)
  assert.equal(push.head_commit.id, push.after)
  assert.deepEqual(push.commits, [push.head_commit])
  const cron = exampleEvent(block("schedule", "Weekly", { time: "04:05", days: "5" })).payload
  assert.deepEqual(cron, { cron: "5 4 * * 5", scheduledTime: Date.UTC(2026, 0, 9, 4, 5) })
  assert.equal(new Date(cron.scheduledTime).getUTCDay(), 5)
})

test("pull request triggers check the event, the action and the base branch strictly", () => {
  const trigger = block("pull")
  const event = exampleEvent(trigger)
  const change = edit => {
    const copy = structuredClone(event)
    edit(copy)
    return copy
  }
  assert.equal(matchTrigger(trigger, event), true)
  for (const action of ["synchronize", "reopened", "closed", "edited", "Opened", undefined, ["opened"]]) {
    assert.equal(matchTrigger(trigger, change(e => { e.payload.action = action })), false, String(action))
  }
  for (const ref of ["main2", "Main", "refs/heads/main", "feature/main", "", undefined, 1]) {
    assert.equal(matchTrigger(trigger, change(e => { e.payload.pull_request.base.ref = ref })), false, String(ref))
  }
  // The head branch never stands in for the base branch.
  assert.equal(matchTrigger(trigger, change(e => {
    e.payload.pull_request.head.ref = "main"
    e.payload.pull_request.base.ref = "develop"
  })), false)
  assert.equal(matchTrigger(trigger, change(e => { e.on = "github.push" })), false)
  assert.equal(matchTrigger(trigger, change(e => { delete e.payload.pull_request })), false)
  assert.equal(matchTrigger(trigger, change(e => { e.payload = null })), false)
  assert.equal(matchTrigger(trigger, null), false)
  assert.equal(matchTrigger(trigger, event.payload), false)
  const updated = block("pull", "Pull", { event: "synchronize" })
  assert.equal(matchTrigger(updated, change(e => { e.payload.action = "synchronize" })), true)
})

test("push triggers match branch heads only", () => {
  const cases = [
    ["release/*", "refs/heads/release/1.0", true],
    ["release/*", "refs/heads/release/a/b", false],
    ["release/**", "refs/heads/release/a/b", true],
    ["release/*", "refs/tags/release/1.0", false],
    ["release/*", "release/1.0", false],
    ["release/*", "refs/heads/hotfix/1.0", false],
    ["main", "refs/heads/main", true],
    ["main", "refs/heads/mainline", false],
    ["main", "refs/heads/", false],
    ["v1.0", "refs/heads/v1x0", false],
    ["a?", "refs/heads/a", false],
    ["a?", "refs/heads/a?", true],
    ["[ab]", "refs/heads/a", false],
    ["*", "refs/heads/a/b", false],
    ["**", "refs/heads/a/b", true]
  ]
  for (const [glob, ref, expected] of cases) {
    assert.equal(matchTrigger(pushRow(glob), pushTo(ref)), expected, glob + " " + ref)
    assert.equal(matchTrigger(block("push", "Push", { text: glob }), pushTo(ref)), expected, glob + " " + ref)
  }
  const deleted = { on: "github.push", payload: { ref: "refs/heads/main", deleted: true } }
  assert.equal(matchTrigger(pushRow("main"), deleted), false)
  assert.equal(matchTrigger(pushRow("main"), { on: "github.push", payload: { ref: "refs/heads/main" } }), false)
  assert.equal(matchTrigger(pushRow("**"), pushTo("refs/heads/" + "a".repeat(256))), false)
  // Many wildcards against a long near-miss stay fast.
  assert.equal(matchTrigger(pushRow("*a".repeat(127)), pushTo("refs/heads/" + "a".repeat(254) + "b")), false)
})

test("branch globs agree with a reference pattern on seeded inputs", () => {
  const rand = seeded(2)
  const oracle = glob => new RegExp("^" + glob.replace(/\*\*|\*|[^*]+/g, part =>
    part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&")) + "$", "s")
  let matched = 0
  for (let i = 0; i < 4000; i++) {
    const glob = word(rand, ["a", "b", "/", "*", "**", "."], 5)
    const ref = word(rand, ["a", "b", "/", "."], 6)
    const expected = oracle(glob).test(ref)
    matched += expected
    assert.equal(matchTrigger(pushRow(glob), pushTo("refs/heads/" + ref)), expected, glob + " " + ref)
  }
  assert.ok(matched > 50 && matched < 3950, String(matched))
})

test("schedules match exactly their UTC minute on their days across a whole week", () => {
  const start = Date.UTC(2026, 0, 4)
  for (const spec of Object.keys(days)) {
    const trigger = block("schedule", "Check", { time: "04:05", days: spec })
    const cron = "5 4 * * " + spec
    let hits = 0
    for (let minute = 0; minute < 7 * 24 * 60; minute++) {
      const scheduledTime = start + minute * 60000
      const day = Math.floor(minute / 1440)
      const expected = minute % 1440 === 245 && (spec === "*" || (spec === "1-5" ? day >= 1 && day <= 5 : Number(spec) === day))
      hits += expected
      assert.equal(matchTrigger(trigger, { on: "cron", payload: { cron, scheduledTime } }), expected, spec + " " + minute)
    }
    assert.equal(hits, spec === "*" ? 7 : spec === "1-5" ? 5 : 1)
  }
  const trigger = block("schedule", "Check", { time: "04:05", days: "*" })
  const event = exampleEvent(trigger)
  assert.equal(matchTrigger(trigger, event), true)
  for (const payload of [
    { ...event.payload, scheduledTime: event.payload.scheduledTime + 1 },
    { ...event.payload, scheduledTime: event.payload.scheduledTime + 30000 },
    { ...event.payload, scheduledTime: new Date(event.payload.scheduledTime).toISOString() },
    { ...event.payload, scheduledTime: NaN },
    { ...event.payload, cron: "5 4 * * 1-5" },
    { scheduledTime: event.payload.scheduledTime }
  ]) assert.equal(matchTrigger(trigger, { on: "cron", payload }), false, JSON.stringify(payload))
})

test("manual triggers need the input a run would need", () => {
  const manual = block("manual")
  const start = payload => ({ on: "manual", payload })
  assert.equal(matchTrigger(manual, start({ input: "Review this." })), true)
  for (const payload of [{}, { input: "  " }, { input: 5 }, { inputs: { repo: "a" } }]) {
    assert.equal(matchTrigger(manual, start(payload)), false, JSON.stringify(payload))
  }
  const named = block("manual", "Start", { inputs: [{ key: "repo", label: "Repository" }, { key: "issue", label: "Issue" }] })
  assert.equal(matchTrigger(named, exampleEvent(named)), true)
  const manualFlow = { ...templates.review(), trigger: named }
  assert.equal(createPublication().test(manualFlow, start({ inputs: { repo: "a", issue: "b" } })), true)
  assert.equal(createPublication().test(manualFlow, start({ input: "missing fields" })), false)
  assert.equal(matchTrigger(named, start({ inputs: { repo: "a", issue: "b" } })), true)
  assert.equal(matchTrigger(named, start({ input: "x", inputs: { repo: "a", issue: "b" } })), true)
  for (const payload of [{ input: "x" }, { input: "x", inputs: { repo: "a" } }, { inputs: { repo: "a", issue: " " } }, { input: 5, inputs: { repo: "a", issue: "b" } }]) {
    assert.equal(matchTrigger(named, start(payload)), false, JSON.stringify(payload))
  }
})

test("malformed triggers match nothing and have no example", () => {
  const event = exampleEvent(block("push"))
  for (const trigger of [
    null, undefined, "push", {}, { kind: "agent" }, { kind: "toString" }, { on: "github.issues" },
    { on: "github.push" }, { on: "github.push", branches: [] }, { on: "github.push", branches: "main" },
    { on: "github.push", branches: ["main", "two words"] }, { on: "github.push", branches: ["a".repeat(256)] },
    { on: "github.pull_request", branches: ["main"] }, { on: "github.pull_request", branches: ["main"], actions: [] },
    { on: "github.pull_request", branches: ["main"], actions: ["edited"] },
    { on: "github.pull_request", branches: ["main"], actions: [["opened"]] },
    { on: "cron", cron: "05 04 * * 0", timezone: "UTC" }, { on: "cron", cron: "60 4 * * 0", timezone: "UTC" },
    { on: "cron", cron: "5 24 * * 0", timezone: "UTC" }, { on: "cron", cron: "5 4 * * 7", timezone: "UTC" },
    { on: "cron", cron: "5 4 * * 0", timezone: "America/New_York" }, { on: "cron", cron: "5 4 1 * 0", timezone: "UTC" },
    block("schedule", "Bad", { time: "9:5" }), block("schedule", "Bad", { time: 9 }), block("schedule", "Bad", { days: "8" }),
    block("pull", "Bad", { event: "edited" }), block("push", "Bad", { text: "" }), block("push", "Bad", { text: "two words" })
  ]) {
    assert.throws(() => exampleEvent(trigger), TypeError, JSON.stringify(trigger))
    for (const kind of ["pull", "push", "schedule", "manual"]) {
      assert.equal(matchTrigger(trigger, exampleEvent(block(kind))), false, JSON.stringify(trigger))
    }
    assert.equal(matchTrigger(trigger, event), false)
  }
})

// An in-memory registry that honours the service contract. Each call stays
// open until the test settles it: "ok" applies and answers, "lost" applies
// but the answer never arrives, "fail" does neither.
function registry() {
  const live = new Map(), ids = new Map(), requests = []
  let flight, calls = 0
  const call = effect => {
    assert.equal(flight, undefined, "service calls never overlap")
    calls++
    return new Promise((resolve, reject) => { flight = { effect, resolve, reject } })
  }
  return {
    live,
    requests,
    get calls() { return calls },
    get busy() { return flight !== undefined },
    publish(request) {
      requests.push(request)
      return call(() => {
        const id = ids.get(request) ?? "receipt-" + (ids.size + 1)
        ids.set(request, id)
        live.set(id, request)
        return id
      })
    },
    disable(id) {
      return call(() => { live.delete(id) })
    },
    settle(how) {
      const { effect, resolve, reject } = flight
      flight = undefined
      if (how === "fail") return reject(new Error("fail"))
      const value = effect()
      if (how === "ok") resolve(value)
      else reject(new Error("lost"))
    }
  }
}

const frozen = value => !value || typeof value !== "object" || (Object.isFrozen(value) && Object.values(value).every(frozen))

test("testing is synchronous and never reaches a network or a service", t => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("network") })
  const publication = createPublication()
  const flow = templates.review()
  assert.equal(publication.test.length, 2)
  assert.equal(publication.test(flow, exampleEvent(flow.trigger)), true)
  assert.equal(publication.test(flow, exampleEvent(block("push"))), false)
  assert.equal(publication.status(flow), "untested")
  assert.equal(globalThis.fetch.mock.callCount(), 0)
})

test("publication needs a fresh passing test of the exact valid flow and is immutable once active", async () => {
  const publication = createPublication(), service = registry()
  const flow = templates.review()
  const event = exampleEvent(flow.trigger)
  assert.equal(publication.status(flow), "untested")
  await assert.rejects(publication.publish(flow, service), { code: "untested" })
  assert.equal(publication.test(flow, event), true)
  assert.equal(publication.status(flow), "tested")
  await assert.rejects(publication.publish(flow, {}), { code: "service" })
  assert.equal(publication.status(flow), "tested")

  flow.steps[0].text += " Check the documentation too."
  assert.equal(publication.status(flow), "untested")
  await assert.rejects(publication.publish(flow, service), { code: "untested" })

  assert.equal(publication.test(flow, event), true)
  assert.equal(publication.test(flow, exampleEvent(block("push"))), false)
  await assert.rejects(publication.publish(flow, service), { code: "untested" })

  const blank = templates.blank()
  assert.equal(publication.test(blank, exampleEvent(blank.trigger)), false)
  assert.equal(publication.status(blank), "untested")
  await assert.rejects(publication.publish(blank, service), { code: "invalid" })
  assert.equal(service.calls, 0)

  assert.equal(publication.test(flow, event), true)
  const sent = publication.publish(flow, service)
  assert.equal(publication.status(flow), "pending")
  await assert.rejects(publication.publish(flow, service), { code: "busy" })
  await assert.rejects(publication.disable(service), { code: "busy" })
  service.settle("ok")
  const id = await sent
  assert.equal(id, "receipt-1")
  assert.equal(publication.status(flow), "active")
  assert.equal(service.calls, 1)

  const [request] = service.requests
  assert.deepEqual(Object.keys(request), ["flow", "trigger"])
  assert.deepEqual(request.trigger, exportSkill(flow).trigger)
  assert.deepEqual(request.flow, JSON.parse(JSON.stringify(flow)))
  assert.notEqual(request.flow, flow)
  assert.ok(frozen(request))

  assert.equal(publication.test(flow, event), true)
  await assert.rejects(publication.publish(flow, service), { code: "duplicate" })

  flow.name = "Renamed review"
  assert.equal(publication.status(flow), "changed")
  assert.equal(request.flow.name, "Pull request review")
  assert.equal(publication.test(flow, event), true)
  assert.equal(publication.status(flow), "changed")
  await assert.rejects(publication.publish(flow, service), { code: "changed" })
  assert.equal(service.calls, 1)
  assert.deepEqual([...service.live.keys()], [id])

  const off = publication.disable(service)
  assert.equal(publication.status(flow), "pending")
  service.settle("ok")
  await off
  assert.equal(service.live.size, 0)
  assert.equal(publication.status(flow), "tested")
  await assert.rejects(publication.disable(service), { code: "inactive" })

  const again = publication.publish(flow, service)
  service.settle("ok")
  assert.equal(await again, "receipt-2")
  assert.equal(service.requests[1].flow.name, "Renamed review")
  assert.equal(publication.status(flow), "active")
  assert.equal(service.live.size, 1)
})

test("an unknown outcome stays pending, is never retried automatically and never duplicates", async () => {
  const publication = createPublication(), service = registry()
  const flow = templates.digest(), other = templates.review()
  const event = exampleEvent(flow.trigger)
  assert.equal(publication.test(flow, event), true)
  const sent = publication.publish(flow, service)
  service.settle("lost")
  await assert.rejects(sent, { code: "unknown" })
  assert.equal(service.live.size, 1)
  assert.equal(service.calls, 1)
  assert.equal(publication.status(flow), "pending")
  assert.equal(publication.status(other), "pending")

  await assert.rejects(publication.disable(service), { code: "unconfirmed" })
  await assert.rejects(publication.publish(flow, service), { code: "untested" })
  assert.equal(publication.test(other, exampleEvent(other.trigger)), true)
  await assert.rejects(publication.publish(other, service), { code: "unconfirmed" })
  assert.equal(service.calls, 1)

  // Only an explicit, freshly tested call for the same flow resends, and it
  // resends the identical request.
  assert.equal(publication.test(flow, event), true)
  assert.equal(publication.status(flow), "pending")
  const retry = publication.publish(flow, service)
  assert.equal(service.requests[1], service.requests[0])
  service.settle("ok")
  const id = await retry
  assert.equal(service.live.size, 1)
  assert.equal(publication.status(flow), "active")

  const off = publication.disable(service)
  service.settle("fail")
  await assert.rejects(off, { code: "unknown" })
  assert.equal(publication.status(flow), "pending")
  assert.equal(publication.test(flow, event), true)
  await assert.rejects(publication.publish(flow, service), { code: "unconfirmed" })
  assert.equal(service.calls, 3)
  assert.deepEqual([...service.live.keys()], [id])

  const offAgain = publication.disable(service)
  service.settle("ok")
  await offAgain
  assert.equal(service.live.size, 0)
  assert.equal(publication.status(flow), "tested")
})

test("a missing receipt or a throwing service is an unknown outcome", async () => {
  const flow = templates.digest()
  const event = exampleEvent(flow.trigger)
  for (const publish of [async () => "", async () => undefined, async () => 7, () => { throw new Error("offline") }]) {
    const publication = createPublication()
    let calls = 0
    const service = { publish: request => (calls++, publish(request)), disable: async () => {} }
    assert.equal(publication.test(flow, event), true)
    await assert.rejects(publication.publish(flow, service), { code: "unknown" })
    assert.equal(publication.status(flow), "pending")
    await assert.rejects(publication.disable(service), { code: "unconfirmed" })
    assert.equal(calls, 1)
  }
})

// Reference model of the publication state machine.
const A = templates.review(), B = templates.digest()
const flows = { A, B }
const samples = { A: exampleEvent(A.trigger), B: exampleEvent(B.trigger) }
const actions = ["testA", "testB", "failA", "publishA", "publishB", "disable", "ok", "fail", "lost"]
const initial = { phase: "idle", print: "", passed: "", remote: 0 }

function next(model, action) {
  const m = { ...model }
  let called = false
  if (action === "failA") m.passed = ""
  else if (action.startsWith("test")) m.passed = action[4]
  else if (action.startsWith("publish")) {
    const x = action[7]
    if (m.passed === x && (m.phase === "idle" || (m.phase === "unconfirmed" && m.print === x))) {
      called = true
      m.phase = "publishing"
      m.print = x
      m.passed = ""
    }
  } else if (action === "disable") {
    if (m.phase === "active" || m.phase === "undisabled") {
      called = true
      m.phase = "disabling"
    }
  } else if (m.phase === "publishing") {
    if (action !== "fail") m.remote = 1
    m.phase = action === "ok" ? "active" : "unconfirmed"
  } else if (m.phase === "disabling") {
    if (action !== "fail") m.remote = 0
    m.phase = action === "ok" ? "idle" : "undisabled"
    if (action === "ok") m.print = ""
  }
  return { m, called }
}

const expected = (m, x) => m.phase === "idle" ? (m.passed === x ? "tested" : "untested")
  : m.phase === "active" ? (m.print === x ? "active" : "changed")
  : "pending"

// Replays a path against a fresh publication and registry, checking every
// step against the model. Returns the model state reached.
async function drive(path) {
  const publication = createPublication(), service = registry()
  let model = initial, open
  for (const [index, action] of path.entries()) {
    const at = path.slice(0, index + 1).join(" ")
    const { m, called } = next(model, action)
    const before = service.calls
    if (action === "failA") assert.equal(publication.test(A, samples.B), false, at)
    else if (action.startsWith("test")) assert.equal(publication.test(flows[action[4]], samples[action[4]]), true, at)
    else if (action === "disable" || action.startsWith("publish")) {
      const result = action === "disable" ? publication.disable(service) : publication.publish(flows[action[7]], service)
      if (called) open = result
      else await assert.rejects(result, at)
    } else if (service.busy) {
      service.settle(action)
      const [outcome] = await Promise.allSettled([open])
      assert.equal(outcome.status, action === "ok" ? "fulfilled" : "rejected", at)
      if (action !== "ok") assert.equal(outcome.reason.code, "unknown", at)
    }
    assert.equal(service.calls - before, called ? 1 : 0, at)
    assert.equal(service.busy, m.phase === "publishing" || m.phase === "disabling", at)
    assert.equal(service.live.size, m.remote, at)
    for (const x of ["A", "B"]) assert.equal(publication.status(flows[x]), expected(m, x), at)
    if (m.phase === "active") {
      const [[id, request]] = service.live
      assert.equal(typeof id, "string", at)
      assert.equal(request.flow.name, flows[m.print].name, at)
      assert.ok(frozen(request), at)
    }
    if (m.phase === "idle") assert.equal(service.live.size, 0, at)
    model = m
  }
  return model
}

test("every action from every reachable publication state agrees with the model", async () => {
  const seen = new Map([[JSON.stringify(initial), []]])
  let transitions = 0
  for (const [, path] of seen) {
    for (const action of actions) {
      const reached = JSON.stringify(await drive([...path, action]))
      transitions++
      if (!seen.has(reached)) seen.set(reached, [...path, action])
    }
  }
  const phases = new Set([...seen.keys()].map(key => JSON.parse(key).phase))
  assert.deepEqual([...phases].sort(), ["active", "disabling", "idle", "publishing", "unconfirmed", "undisabled"])
  assert.equal(transitions, seen.size * actions.length)
  assert.ok(seen.size >= 20 && seen.size <= 6 * 3 * 3 * 2, String(seen.size))
})

test("every sequence of three actions agrees with the model", async () => {
  const paths = [[]]
  for (let depth = 0; depth < 3; depth++) {
    for (const path of paths.splice(0)) for (const action of actions) paths.push([...path, action])
  }
  assert.equal(paths.length, actions.length ** 3)
  for (const path of paths) await drive(path)
})

test("seeded random walks agree with the model", async () => {
  const rand = seeded(3)
  for (let walk = 0; walk < 100; walk++) {
    await drive(Array.from({ length: 30 }, () => pick(rand, actions)))
  }
})
