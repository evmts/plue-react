// Run with node --test providers.test.mjs. The engine tests need the built
// site/smithers-runtime.mjs (node build.mjs) and are skipped without it.
import assert from "node:assert/strict"
import { test } from "node:test"
import { block } from "./site/blocks.mjs"
import { templates } from "./site/flow.mjs"
import { play } from "./site/run.mjs"
import { HOST, EVENTS, STATES, bind, choices, needs, outline, preflight, status, transition } from "./site/providers.mjs"

const SECRET = "ghs_never_reported"
const roles = ["Search", "fs.read", "github.comment"]
// A host tool returns a description of work that the run's services perform.
const tool = name => request => {
  tool.last = request
  return services => `${name}(${request.input}) via ${services}`
}

// A fresh host and registry as an embedding host would supply them.
function world() {
  const calls = []
  const w = { calls, reply: request => "done by " + request.agent }
  const run = request => { calls.push(request); return w.reply(request) }
  w.host = { tools: new Map([["Search", tool("host.Search")]]), layer: { name: "host-layer", token: SECRET } }
  w.registry = {
    account: "acct_1",
    providers: [
      { id: "p1", account: "acct_1", revision: "r1", available: true, token: SECRET,
        tools: new Map(roles.map(role => [role, tool("p1." + role)])) },
      { id: "p2", account: "acct_1", revision: 4, available: true, tools: new Map([["Search", tool("p2.Search")]]) },
      { id: "px", account: "acct_2", revision: "r1", available: true, tools: new Map([["Search", tool("px.Search")]]) }
    ],
    github: { installations: [
      { id: 11, account: "acct_1", revision: "g1", available: true, token: SECRET,
        webhooks: { active: true, events: ["pull_request", "push"], secret: SECRET },
        repositories: [{ id: 501, fullName: "acme/app", available: true }] },
      { id: 12, account: "acct_2", revision: "g1", available: true,
        webhooks: { active: true, events: ["pull_request", "push"] },
        repositories: [{ id: 501, fullName: "other/app", available: true }] }
    ] },
    agents: [
      { id: "cloud-a", kind: "cloud", account: "acct_1", revision: "a1", available: true, token: SECRET,
        models: [{ id: "m1", efforts: ["low", "high"] }], run },
      { id: "local-pair", kind: "local", paired: true, account: "acct_1", revision: "l1", available: true,
        models: [{ id: "m2" }], run: request => Promise.resolve(run(request)) },
      { id: "cloud-x", kind: "cloud", account: "acct_2", revision: "a1", available: true,
        models: [{ id: "m1", efforts: ["low", "high"] }], run }
    ]
  }
  return w
}

// The selection a user would save by picking the first valid entry for every
// need, alternating model steps between the default cloud agent and the
// paired local one.
function ideal(flow, registry) {
  const need = needs(flow)
  const [p1] = registry.providers, [cloud, local] = registry.agents, [installation] = registry.github.installations
  const selection = { account: registry.account, tools: {}, agents: {
    default: { agent: cloud.id, revision: cloud.revision, model: "m1", effort: "high" }, steps: {} } }
  for (const { at } of need.tools) selection.tools[at] = { provider: p1.id, revision: p1.revision }
  need.agents.forEach((at, index) => {
    if (index % 2) selection.agents.steps[at] = { agent: local.id, revision: local.revision, model: "m2" }
  })
  if (need.github.manual) selection.github = { installation: installation.id, revision: installation.revision, repository: 501 }
  return selection
}

function rng(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

function randomFlow(next) {
  const pick = items => items[Math.floor(next() * items.length)]
  const leaves = ["tool", "agent", "approve", "output"]
  const steps = depth => Array.from({ length: 1 + Math.floor(next() * 3) }, () => {
    const kind = pick(depth < 2 ? [...leaves, "branch", "parallel", "repeat"] : leaves)
    const step = block(kind, kind, kind === "tool" ? { role: pick(roles) } : {})
    step.lists = step.lists.map(() => steps(depth + 1))
    return step
  })
  return { name: "Generated", trigger: block(pick(["manual", "schedule", "pull", "push"])), steps: steps(0) }
}

// Reported data must be inert: no functions, layers or host objects.
function assertPlain(value, path = "result") {
  if (value === null || ["string", "number", "boolean", "undefined"].includes(typeof value)) return
  assert.equal(typeof value, "object", path)
  assert.ok(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype, path)
  for (const [key, child] of Object.entries(value)) assertPlain(child, path + "." + key)
}
function assertCredentialFree(value) {
  assertPlain(value)
  assert.ok(!JSON.stringify(value).includes(SECRET))
}
const codes = report => report.issues.map(issue => issue.code)
const single = steps => ({ name: "Check", trigger: block("manual"), steps })

test("outline numbers steps as dependencies.mjs does and needs lists only roles and positions", () => {
  const flow = templates.review()
  assert.deepEqual(outline(flow).map(row => row.at), ["1", "2", "2.1.1", "2.2.1"])
  assert.deepEqual(needs(flow), { tools: [], agents: ["1", "2", "2.1.1", "2.2.1"],
    github: { manual: true, webhooks: true, event: "pull_request" } })
  const tools = single([block("tool", "Find", { role: " Search " }), block("approve"), block("tool", "Post", { role: "github.comment" })])
  assert.deepEqual(needs(tools), { tools: [{ at: "1", role: "Search" }, { at: "3", role: "github.comment" }], agents: [],
    github: { manual: true, webhooks: false } })
  assert.deepEqual(needs(single([block("agent")])).github, { manual: false, webhooks: false })
  tools.trigger = block("push")
  assert.equal(needs(tools).github.event, "push")
})

test("the selection lifecycle is total and matches its model for every event sequence up to length 6", () => {
  for (const state of STATES) for (const event of EVENTS) assert.ok(STATES.includes(transition(state, event)))
  assert.throws(() => transition("ready", "approve"), TypeError)
  assert.throws(() => transition("bound", "match"), TypeError)
  const seen = { match: "ready", change: "stale", down: "unavailable" }
  const reached = new Set()
  let count = 0
  function explore(state, selected, last, depth) {
    // Only what happened since the latest select or clear may matter.
    assert.equal(state, !selected ? "unset" : last ? seen[last] : "selected")
    reached.add(state)
    count++
    if (depth === 6) return
    for (const event of EVENTS) {
      const next = transition(state, event)
      if (event === "select") explore(next, true, undefined, depth + 1)
      else if (event === "clear") explore(next, false, undefined, depth + 1)
      else explore(next, selected, selected ? event : undefined, depth + 1)
    }
  }
  explore("unset", false, undefined, 0)
  assert.equal(count, (5 ** 7 - 1) / 4)
  assert.deepEqual([...reached].sort(), [...STATES].sort())
})

test("status is ready only for an available entry at the selected revision, over every small case", () => {
  const revisions = [undefined, null, "a", "b", 1]
  for (const picked of [false, true]) for (const selectedAt of revisions) {
    const pick = picked ? { revision: selectedAt } : undefined
    assert.equal(status(pick, undefined), picked ? "unavailable" : "unset")
    for (const revision of revisions) for (const available of [true, false, undefined, "yes", 1]) {
      const actual = status(pick, { revision, available })
      const current = selectedAt != null && selectedAt === revision
      assert.equal(actual, !picked ? "unset" : !current ? "stale" : available === true ? "ready" : "unavailable")
    }
  }
})

test("an agent assignment is ready only for a paired or cloud agent with a supported model and effort", () => {
  const flow = single([block("agent")])
  let ready = 0
  for (const kind of ["local", "cloud", "other"]) for (const paired of [true, false])
  for (const runnable of [true, false]) for (const available of [true, false])
  for (const revision of ["a1", "old", undefined]) for (const model of ["m1", "m2", "nope"])
  for (const effort of [undefined, "low", "max"]) {
    const entry = { id: "a", kind, paired, available, account: "acct_1", revision: "a1",
      models: [{ id: "m1", efforts: ["low", "high"] }, { id: "m2", efforts: [] }] }
    if (runnable) entry.run = () => "ok"
    const selection = { account: "acct_1", agents: { steps: { 1: { agent: "a", revision, model, effort } } } }
    const report = preflight(flow, selection, { account: "acct_1", agents: [entry] })
    const expected = available && revision === "a1" && runnable &&
      (kind === "cloud" || (kind === "local" && paired)) &&
      (model === "m1" ? effort === "low" : model === "m2" && effort === undefined)
    assert.equal(report.ready, expected, JSON.stringify({ kind, paired, runnable, available, revision, model, effort }))
    assert.equal(report.agents[0].state === "ready", expected)
    ready += expected
  }
  assert.equal(ready, 6)
})

test("account authority is explicit and other accounts' entries are never bound or offered", () => {
  const flow = single([block("tool"), block("agent")])
  const w = world()
  const selection = ideal(flow, w.registry)
  assert.equal(preflight(flow, selection, w.registry, w.host).ready, true)
  assert.deepEqual(codes(preflight(flow, { ...selection, account: undefined }, w.registry, w.host)).slice(0, 1), ["account-missing"])
  assert.deepEqual(codes(preflight(flow, { ...selection, account: "" }, w.registry, w.host)).slice(0, 1), ["account-missing"])
  assert.deepEqual(codes(preflight(flow, selection, { ...w.registry, account: "acct_2" }, w.host)), ["account-mismatch"])
  const foreign = { account: "acct_1",
    tools: { 1: { provider: "px", revision: "r1" } },
    agents: { default: { agent: "cloud-x", revision: "a1", model: "m1", effort: "low" } } }
  assert.deepEqual(codes(preflight(flow, foreign, w.registry, w.host)), ["foreign", "foreign"])
  // Signing in as the other account does not carry the first account's picks.
  assert.deepEqual(codes(preflight(flow, { ...selection, account: "acct_2" }, { ...w.registry, account: "acct_2" }, w.host)),
    ["foreign", "foreign"])
  // A registry without an account offers nothing and confirms nothing.
  const anonymous = { ...w.registry, account: undefined }
  assert.deepEqual(choices(flow, anonymous, w.host).agents, [])
  assert.equal(preflight(flow, { ...selection, account: undefined }, anonymous, w.host).ready, false)

  const offered = choices(templates.review(), w.registry, w.host)
  assertCredentialFree(offered)
  assert.deepEqual(offered.agents.map(agent => agent.id), ["cloud-a", "local-pair"])
  assert.deepEqual(offered.agents[1], { id: "local-pair", revision: "l1", available: true, kind: "local", paired: true,
    models: [{ id: "m2", efforts: [] }] })
  assert.deepEqual(offered.installations, [{ id: 11, revision: "g1", available: true,
    webhooks: { active: true, events: ["pull_request", "push"] },
    repositories: [{ id: 501, fullName: "acme/app", available: true }] }])
  assert.deepEqual(choices(flow, w.registry, w.host).tools, [{ at: "1", role: "Search", providers: [
    { id: HOST }, { id: "p1", revision: "r1", available: true }, { id: "p2", revision: 4, available: true }] }])
})

test("each tool step selects its provider, with the existing host tools as the only default", () => {
  const flow = single([block("tool", "Find"), block("tool", "Read", { role: "fs.read" }), block("tool", "Find again")])
  const w = world()
  const base = { account: "acct_1" }
  const unselected = preflight(flow, base, w.registry, w.host)
  assert.deepEqual(unselected.tools.map(row => [row.provider, row.state]), [[HOST, "ready"], [HOST, "unbound"], [HOST, "ready"]])
  assert.deepEqual(unselected.issues, [{ code: "unbound", at: "2" }])

  const mixed = { ...base, tools: { 2: { provider: "p1", revision: "r1" } } }
  const bound = bind(flow, mixed, w.registry, w.host)
  assert.deepEqual([...bound.host.tools.keys()], ["Search", "fs.read"])
  assert.equal(bound.host.tools.get("Search")({ input: "x" })("svc"), "host.Search(x) via svc")
  assert.equal(bound.host.tools.get("fs.read")({ input: "x" })("svc"), "p1.fs.read(x) via svc")
  assert.equal(bound.host.layer, w.host.layer)

  // play() resolves tools by role, so one role cannot have two providers.
  const split = { ...base, tools: { 1: { provider: "p1", revision: "r1" }, 2: { provider: "p1", revision: "r1" }, 3: { provider: "p2", revision: 4 } } }
  assert.deepEqual(preflight(flow, split, w.registry, w.host).issues, [{ code: "role-conflict", at: "3" }])
  split.tools[3] = { provider: "p1", revision: "r1" }
  assert.equal(bind(flow, split, w.registry, w.host).host.tools.get("Search")({ input: "x" })("svc"), "p1.Search(x) via svc")

  assert.deepEqual(codes(preflight(flow, { ...base, tools: { 1: { provider: HOST }, 2: { provider: HOST }, 3: { provider: HOST } } }, w.registry, w.host)), ["tool-missing"])
  assert.deepEqual(codes(preflight(flow, { ...base, tools: { 2: { provider: "p2", revision: 4 } } }, w.registry, w.host)), ["tool-missing"])
  assert.deepEqual(codes(preflight(flow, { ...base, tools: { 2: { provider: "p1" } } }, w.registry, w.host)), ["stale"])
  assert.deepEqual(codes(preflight(single([block("tool", "Blank", { role: "  " })]), base, w.registry, w.host)), ["role-missing"])
  // A position that is not the step's own key never selects anything.
  assert.deepEqual(codes(preflight(flow, { ...base, tools: Object.create({ 2: { provider: "p1", revision: "r1" } }) }, w.registry, w.host)), ["unbound"])
  // No host at all: nothing is bound and nothing throws.
  assert.deepEqual(codes(preflight(flow, base, undefined, undefined)), ["account-mismatch", "unbound", "unbound", "unbound"])
})

test("GitHub readiness for a manual run is separate from webhook readiness", () => {
  const flow = templates.review()
  const w = world()
  const selection = ideal(flow, w.registry)
  const [installation] = w.registry.github.installations
  let report = preflight(flow, selection, w.registry, w.host)
  assert.deepEqual(report.github, { manual: { required: true, ready: true, issues: [] }, webhooks: { required: true, ready: true, issues: [] } })

  installation.webhooks.active = false
  report = preflight(flow, selection, w.registry, w.host)
  assert.equal(report.ready, true)
  assert.equal(report.github.manual.ready, true)
  assert.deepEqual(report.github.webhooks, { required: true, ready: false, issues: [{ code: "webhooks-inactive", at: "github.webhooks" }] })
  assert.equal(bind(flow, selection, w.registry, w.host).mode, "mcp")

  installation.webhooks = { active: true, events: ["push"] }
  assert.deepEqual(codes({ issues: preflight(flow, selection, w.registry, w.host).github.webhooks.issues }), ["webhook-event-missing"])
  flow.trigger = block("push")
  assert.equal(preflight(flow, selection, w.registry, w.host).github.webhooks.ready, true)

  // Without the connection neither is ready, and the run itself is blocked.
  installation.available = false
  report = preflight(flow, selection, w.registry, w.host)
  assert.equal(report.ready, false)
  assert.deepEqual(report.github.manual.issues, [{ code: "unavailable", at: "github.installation" }])
  assert.deepEqual(report.github.webhooks.issues, report.github.manual.issues)

  // A GitHub tool on a manual trigger needs the repository but no webhooks.
  const manual = single([block("tool", "Post", { role: "github.comment" })])
  const fresh = world()
  fresh.registry.github.installations[0].webhooks.active = false
  report = preflight(manual, ideal(manual, fresh.registry), fresh.registry, fresh.host)
  assert.equal(report.ready, true)
  assert.deepEqual(report.github.webhooks, { required: false, ready: true, issues: [] })
  // A flow that never touches GitHub ignores a missing connection entirely.
  const plain = single([block("agent")])
  report = preflight(plain, ideal(plain, fresh.registry), { ...fresh.registry, github: undefined }, fresh.host)
  assert.deepEqual([report.ready, report.github.manual.required, report.github.manual.ready], [true, false, true])
})

const mutations = [
  ["account-missing", () => true, selection => { delete selection.account }],
  ["account-mismatch", () => true, (selection, registry) => { registry.account = "acct_2" }],
  ["stale", need => need.tools.length, (selection, registry) => { registry.providers[0].revision = "r2" }],
  ["unavailable", need => need.tools.length, (selection, registry) => { registry.providers[0].available = false }],
  ["foreign", need => need.tools.length, (selection, registry) => { registry.providers[0].account = "acct_2" }],
  ["unknown", need => need.tools.length, selection => { for (const pick of Object.values(selection.tools)) pick.provider = "gone" }],
  ["unknown", need => need.tools.length, (selection, registry) => { registry.providers.shift() }],
  ["tool-missing", need => need.tools.length, (selection, registry) => { registry.providers[0].tools.clear() }],
  ["unbound", need => need.agents.length, selection => { delete selection.agents }],
  ["stale", need => need.agents.length, (selection, registry) => { registry.agents[0].revision = "a2" }],
  ["unavailable", need => need.agents.length, (selection, registry) => { registry.agents[0].available = false }],
  ["unavailable", need => need.agents.length, (selection, registry) => { delete registry.agents[0].run }],
  ["model-unsupported", need => need.agents.length, selection => { selection.agents.default.model = "m2" }],
  ["effort-unsupported", need => need.agents.length, selection => { selection.agents.default.effort = "max" }],
  ["effort-unsupported", need => need.agents.length, selection => { delete selection.agents.default.effort }],
  ["unpaired", need => need.agents.length > 1, (selection, registry) => { registry.agents[1].paired = false }],
  ["unpaired", need => need.agents.length > 1, (selection, registry) => { delete registry.agents[1].run }],
  ["effort-unsupported", need => need.agents.length > 1, selection => { for (const pick of Object.values(selection.agents.steps)) pick.effort = "low" }],
  ["installation-unselected", need => need.github.manual, selection => { delete selection.github }],
  ["stale", need => need.github.manual, (selection, registry) => { registry.github.installations[0].revision = "g2" }],
  ["foreign", need => need.github.manual, selection => { selection.github.installation = 12 }],
  ["unknown", need => need.github.manual, selection => { selection.github.installation = 13 }],
  ["repository-unselected", need => need.github.manual, selection => { delete selection.github.repository }],
  ["repository-unknown", need => need.github.manual, selection => { selection.github.repository = 999 }],
  ["unavailable", need => need.github.manual, (selection, registry) => { registry.github.installations[0].repositories[0].available = false }]
]

test("seeded flows: a complete selection binds exactly what was selected, and any single fault blocks the run", async () => {
  const applied = new Set()
  for (let seed = 1; seed <= 150; seed++) {
    const flow = randomFlow(rng(seed))
    const need = needs(flow)
    assertCredentialFree(need)
    const w = world()
    const selection = ideal(flow, w.registry)
    const report = preflight(flow, selection, w.registry, w.host)
    assert.deepEqual(report.issues, [], "seed " + seed)
    assert.equal(report.ready, true)
    assert.ok([...report.tools, ...report.agents].every(row => row.state === "ready"))
    assertCredentialFree(report)
    assertCredentialFree(choices(flow, w.registry, w.host))

    const bound = bind(flow, selection, w.registry, w.host)
    assert.equal(bound.host.layer, w.host.layer)
    assert.deepEqual([...bound.host.tools.keys()].sort(), [...new Set(need.tools.map(row => row.role))].sort())
    // The approved GitHub identifiers, and nothing else, accompany each call
    // when the flow needs the connection.
    const scope = need.github.manual ? selection.github : undefined
    for (const [role, bound_] of bound.host.tools) {
      assert.equal(bound_({ input: "x", instructions: "i" })("svc"), `p1.${role}(x) via svc`)
      assert.deepEqual(tool.last, scope ? { input: "x", instructions: "i", github: scope } : { input: "x", instructions: "i" })
    }
    // Every model step reaches its own assignment and nothing else.
    for (const { at, step } of outline(flow)) {
      if (!need.agents.includes(at)) {
        await assert.rejects(bound.runModelStep({ step, prompt: "p" }), /agent-unassigned/)
        continue
      }
      const before = w.calls.length
      assert.equal(await bound.runModelStep({ step, system: "s", prompt: "p" }), "done by " + report.agents.find(row => row.at === at).agent)
      const pick = selection.agents.steps[at] ?? selection.agents.default
      const { agent, model, effort, system, prompt } = w.calls.at(-1)
      assert.equal(w.calls.length, before + 1)
      assert.deepEqual({ agent, model, effort, system, prompt }, { agent: pick.agent, model: pick.model, effort: pick.effort, system: "s", prompt: "p" })
      assert.equal(w.calls.at(-1).step, step)
      assert.deepEqual(w.calls.at(-1).github, scope)
    }

    for (const [index, [code, applies, mutate]] of mutations.entries()) {
      if (!applies(need)) continue
      applied.add(index)
      const broken = world()
      const changed = ideal(flow, broken.registry)
      mutate(changed, broken.registry)
      const result = preflight(flow, changed, broken.registry, broken.host)
      const label = `seed ${seed} mutation ${index} ${code}`
      assert.equal(result.ready, false, label)
      assert.ok(codes(result).includes(code), label + " got " + codes(result))
      assertCredentialFree(result)
      assert.throws(() => bind(flow, changed, broken.registry, broken.host),
        error => error.message === "providers-not-ready" && error.issues.length === result.issues.length, label)
      assert.equal(broken.calls.length, 0)
    }
  }
  assert.equal(applied.size, mutations.length)
})

test("a bound agent is re-checked at call time and may answer with a string, a promise or a host Effect", async () => {
  const flow = single([block("agent"), block("output")])
  const w = world()
  const selection = ideal(flow, w.registry)
  const [first, second] = flow.steps
  const [cloud, local] = w.registry.agents
  const description = { effect: "host" }
  const runEffect = async (effect, options) => { assert.equal(effect, description); return "ran with " + typeof options.signal }
  const bound = bind(flow, selection, w.registry, w.host, { runEffect })
  const { signal } = new AbortController()
  w.reply = () => description
  assert.equal(await bound.runModelStep({ step: first, prompt: "p", signal }), "ran with object")
  assert.equal(w.calls.at(-1).signal, signal)
  await assert.rejects(bind(flow, selection, w.registry, w.host).runModelStep({ step: first, prompt: "p" }), /agent-result-invalid/)
  w.reply = () => "  "
  await assert.rejects(bound.runModelStep({ step: first, prompt: "p" }), /agent-result-invalid/)
  w.reply = () => "answer"
  assert.equal(await bound.runModelStep({ step: second, prompt: "p" }), "answer")

  const before = w.calls.length
  local.paired = false
  await assert.rejects(bound.runModelStep({ step: second, prompt: "p" }), /agent-unpaired/)
  cloud.available = false
  await assert.rejects(bound.runModelStep({ step: first, prompt: "p" }), /agent-unavailable/)
  await assert.rejects(bound.runModelStep({ step: block("agent"), prompt: "p" }), /agent-unassigned/)
  cloud.available = true
  await assert.rejects(bound.runModelStep({ step: first, prompt: "p", signal: AbortSignal.abort() }))
  assert.equal(w.calls.length, before)
  assert.throws(() => bind(flow, selection, w.registry, w.host), /providers-not-ready/)
})

// A run that bound everything and then paused. `live` is what the host's
// getter returns when the run resumes, and `replacement` is a callback the
// run never approved.
const targets = ["Search", "github.comment", "cloud", "local"]
function paused() {
  const w = world()
  const flow = single([block("tool", "Find", { role: "Search" }), block("tool", "Post", { role: "github.comment" }),
    block("agent"), block("output")])
  const live = { registry: w.registry, host: w.host }
  const fresh = []
  const replacement = () => { fresh.push(1); return "replaced" }
  const bound = bind(flow, ideal(flow, w.registry), w.registry, w.host, { current: () => live })
  // One resumed call. True when the approved callback ran exactly once, or
  // the error code when nothing ran at all.
  async function attempt(target) {
    const before = w.calls.length
    tool.last = undefined
    let outcome = true
    try {
      if (roles.includes(target)) {
        assert.equal(bound.host.tools.get(target)({ input: "x" })("svc"), `p1.${target}(x) via svc`)
        assert.deepEqual(tool.last.github, { installation: 11, revision: "g1", repository: 501 })
      } else {
        const result = await bound.runModelStep({ step: flow.steps[target === "cloud" ? 2 : 3], prompt: "p" })
        assert.equal(result, "done by " + (target === "cloud" ? "cloud-a" : "local-pair"))
        assert.equal(w.calls.length, before + 1)
      }
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error
      assert.equal(w.calls.length, before, target)
      assert.equal(tool.last, undefined, target)
      outcome = error.message
    }
    assert.deepEqual(fresh, [], target)
    return outcome
  }
  return { w, flow, live, bound, replacement, attempt }
}
// The same registry rebuilt by the host: new objects, the same callbacks.
const rebuilt = registry => ({
  ...registry,
  providers: registry.providers.map(entry => ({ ...entry, tools: new Map(entry.tools) })),
  agents: registry.agents.map(entry => ({ ...entry })),
  github: { installations: registry.github.installations.map(entry => ({ ...entry,
    repositories: entry.repositories.map(repository => ({ ...repository })) })) }
})

test("a paused run revalidates account, revision, GitHub access and callback identity on every call", async () => {
  const tools = code => ({ Search: code, "github.comment": code })
  const drifts = [
    ["account switched", s => { s.live.registry.account = "acct_2" }, "account-mismatch"],
    ["registry replaced by another account's", s => { s.live.registry = { ...rebuilt(s.w.registry), account: "acct_2" } }, "account-mismatch"],
    ["host disconnected", s => { delete s.live.registry }, "account-mismatch"],
    ["provider revision", s => { s.live.registry.providers[0].revision = "r2" }, tools("tool-stale")],
    ["provider unavailable", s => { s.live.registry.providers[0].available = false }, tools("tool-unavailable")],
    ["provider removed", s => { s.live.registry.providers.shift() }, tools("tool-unknown")],
    ["provider moved account", s => { s.live.registry.providers[0].account = "acct_2" }, tools("tool-foreign")],
    ["tool callback replaced", s => { s.live.registry.providers[0].tools.set("Search", s.replacement) }, { Search: "tool-changed" }],
    ["tool withdrawn", s => { s.live.registry.providers[0].tools.delete("Search") }, { Search: "tool-changed" }],
    ["agent revision", s => { s.live.registry.agents[0].revision = "a2" }, { cloud: "agent-stale" }],
    ["agent unavailable", s => { s.live.registry.agents[0].available = false }, { cloud: "agent-unavailable" }],
    ["agent removed", s => { s.live.registry.agents.shift() }, { cloud: "agent-unknown" }],
    ["agent moved account", s => { s.live.registry.agents[1].account = "acct_2" }, { local: "agent-foreign" }],
    ["agent unpaired", s => { s.live.registry.agents[1].paired = false }, { local: "agent-unpaired" }],
    ["agent callback replaced", s => { s.live.registry.agents[0].run = s.replacement }, { cloud: "agent-changed" }],
    ["agent model withdrawn", s => { s.live.registry.agents[0].models = [] }, { cloud: "agent-model-unsupported" }],
    ["agent effort withdrawn", s => { s.live.registry.agents[0].models = [{ id: "m1", efforts: ["low"] }] }, { cloud: "agent-effort-unsupported" }],
    ["installation revision", s => { s.live.registry.github.installations[0].revision = "g2" }, "github-stale"],
    ["installation unavailable", s => { s.live.registry.github.installations[0].available = false }, "github-unavailable"],
    ["installation removed", s => { s.live.registry.github.installations.shift() }, "github-unknown"],
    ["installation moved account", s => { s.live.registry.github.installations[0].account = "acct_2" }, "github-foreign"],
    ["repository removed", s => { s.live.registry.github.installations[0].repositories = [] }, "github-repository-unknown"],
    ["repository unavailable", s => { s.live.registry.github.installations[0].repositories[0].available = false }, "github-unavailable"],
    // Same account and revisions, but none of the callbacks the run approved.
    ["registry replaced with new callbacks", s => { s.live.registry = world().registry },
      { ...tools("tool-changed"), cloud: "agent-changed", local: "agent-changed" }],
    ["registry rebuilt around the same callbacks", s => { s.live.registry = rebuilt(s.w.registry) }, {}]
  ]
  for (const [name, drift, expected] of drifts) {
    const s = paused()
    for (const target of targets) assert.equal(await s.attempt(target), true, name)
    const original = rebuilt(s.w.registry)
    drift(s)
    for (const target of targets) {
      assert.equal(await s.attempt(target), typeof expected === "string" ? expected : expected[target] ?? true, name + " " + target)
    }
    // The check holds no state: once the host matches again the run goes on.
    s.live.registry = original
    for (const target of targets) assert.equal(await s.attempt(target), true, name + " restored")
  }

  // Later edits to the saved selection do not move a bound run.
  const w = world()
  const flow = single([block("agent")])
  const selection = ideal(flow, w.registry)
  const bound = bind(flow, selection, w.registry, w.host)
  Object.assign(selection.agents.default, { agent: "local-pair", revision: "l1", model: "m2", effort: undefined })
  selection.account = "acct_2"
  assert.equal(await bound.runModelStep({ step: flow.steps[0], prompt: "p" }), "done by cloud-a")
  assert.deepEqual([w.calls[0].model, w.calls[0].effort], ["m1", "high"])
  // Without a getter the registry given to bind is the live one.
  w.registry.account = "acct_2"
  await assert.rejects(bound.runModelStep({ step: flow.steps[0], prompt: "p" }), /account-mismatch/)
  assert.equal(w.calls.length, 1)
})

test("a host tool is revalidated against the current host", () => {
  const flow = single([block("tool", "Find", { role: "Search" })])
  const w = world()
  const live = { registry: w.registry, host: w.host }
  const call = bind(flow, { account: "acct_1" }, w.registry, w.host, { current: () => live }).host.tools.get("Search")
  const run = () => { tool.last = undefined; return call({ input: "x" })("svc") }
  assert.equal(run(), "host.Search(x) via svc")
  live.host = { tools: new Map(w.host.tools) }
  assert.equal(run(), "host.Search(x) via svc")
  for (const host of [{ tools: new Map([["Search", tool("other.Search")]]) }, { tools: new Map() }, {}, undefined]) {
    live.host = host
    assert.throws(run, /tool-changed/)
    assert.equal(tool.last, undefined)
  }
  live.host = w.host
  live.registry = { ...w.registry, account: "acct_2" }
  assert.throws(run, /account-mismatch/)
  assert.equal(tool.last, undefined)
  live.registry = w.registry
  assert.equal(run(), "host.Search(x) via svc")
})

test("every combination of drift blocks a resumed call unless all of its original identities still hold", async () => {
  const flags = [true, false]
  let worlds = 0, passed = 0
  for (const shape of ["same", "rebuilt", "gone"]) for (const account of flags) for (const owner of flags)
  for (const revision of flags) for (const available of flags) for (const callback of flags)
  for (const paired of flags) for (const installation of flags) for (const repository of flags) {
    const s = paused()
    if (shape === "rebuilt") s.live.registry = rebuilt(s.live.registry)
    const registry = s.live.registry
    const [provider] = registry.providers, [cloud, local] = registry.agents, [app] = registry.github.installations
    for (const entry of [provider, cloud, local]) {
      if (!owner) entry.account = "acct_2"
      if (!revision) entry.revision = "next"
      if (!available) entry.available = false
    }
    if (!callback) {
      for (const role of roles) provider.tools.set(role, s.replacement)
      cloud.run = local.run = s.replacement
    }
    if (!paired) local.paired = false
    if (!installation) app.revision = "next"
    if (!repository) app.repositories[0].available = false
    if (!account) registry.account = "acct_2"
    if (shape === "gone") { registry.providers.shift(); registry.agents.splice(0, 2) }
    const holds = shape !== "gone" && account && owner && revision && available && callback && installation && repository
    for (const target of targets) {
      const ran = await s.attempt(target) === true
      assert.equal(ran, holds && (target !== "local" || paired),
        JSON.stringify({ target, shape, account, owner, revision, available, callback, paired, installation, repository }))
      passed += ran
    }
    worlds++
  }
  assert.equal(worlds, 3 * 2 ** 8)
  // Two host shapes times: both tools and the cloud agent either way, the
  // local agent only while paired.
  assert.equal(passed, 2 * (2 * 3 + 1))
})

test("seeded pauses: across any history of drift and recovery a call runs only while its identities hold", async () => {
  const any = () => true, tools = target => roles.includes(target), only = name => target => target === name
  const toggles = [
    [any, (r, on) => { r.account = on ? "acct_2" : "acct_1" }],
    [tools, (r, on) => { r.providers[0].revision = on ? "r2" : "r1" }],
    [tools, (r, on) => { r.providers[0].available = !on }],
    [only("Search"), (r, on, s) => { r.providers[0].tools.set("Search", on ? s.replacement : s.search) }],
    [only("cloud"), (r, on) => { r.agents[0].revision = on ? "a2" : "a1" }],
    [only("cloud"), (r, on, s) => { r.agents[0].run = on ? s.replacement : s.run }],
    [only("local"), (r, on) => { r.agents[1].paired = !on }],
    [only("local"), (r, on) => { r.agents[1].available = !on }],
    [any, (r, on) => { r.github.installations[0].revision = on ? "g2" : "g1" }],
    [any, (r, on) => { r.github.installations[0].repositories[0].available = !on }]
  ]
  let ran = 0, blocked = 0
  for (let seed = 1; seed <= 200; seed++) {
    const next = rng(seed)
    const s = paused()
    s.search = s.w.registry.providers[0].tools.get("Search")
    s.run = s.w.registry.agents[0].run
    const active = new Set()
    for (let turn = 0; turn < 12; turn++) {
      const index = Math.floor(next() * (toggles.length + 2))
      // The host may also rebuild its registry at any time.
      if (index >= toggles.length) s.live.registry = rebuilt(s.live.registry)
      else {
        const on = !active.has(index)
        toggles[index][1](s.live.registry, on, s)
        if (on) active.add(index)
        else active.delete(index)
      }
      const target = targets[Math.floor(next() * targets.length)]
      const expected = ![...active].some(i => toggles[i][0](target))
      const outcome = await s.attempt(target)
      assert.equal(outcome === true, expected, `seed ${seed} turn ${turn} ${target} ${[...active]} ${outcome}`)
      if (expected) ran++
      else blocked++
    }
  }
  assert.ok(ran > 200 && blocked > 200, `${ran} ran, ${blocked} blocked`)
})

// Drives play() over a flat list the way the engine calls its action.
const inOrder = async (steps, input, action, signal, values, layer) => {
  let state = { value: input, values: { ...values, input } }
  for (const step of steps) state = await action(step, "run", state, [], signal, effect => effect(layer.name))
  return state.value
}

test("play() runs the selected provider's tool with the host layer and sends the result to the assigned agent", async () => {
  const flow = single([block("tool", "Find"), block("output")])
  const w = world()
  const bound = bind(flow, ideal(flow, w.registry), w.registry, w.host)
  const events = []
  const result = await play(flow, "question", { ...bound, execute: inOrder, signal: new AbortController().signal,
    emit: event => events.push(event), ask: () => assert.fail("a bound run never asks for a tool result") })
  assert.equal(result, "done by cloud-a")
  assert.equal(w.calls.length, 1)
  assert.ok(w.calls[0].prompt.includes("p1.Search(question) via host-layer"))
  assert.equal(w.calls[0].model, "m1")
  assert.ok(events.some(event => event.step === flow.steps[0] && event.status === "done"))
})

async function loadEngine(t) {
  try {
    return (await import("./site/smithers-runtime.mjs")).execute
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error
    t.skip("site/smithers-runtime.mjs is not built. Run node build.mjs.")
  }
}

test("the Smithers engine runs the review flow through per-step agent assignments", async t => {
  const execute = await loadEngine(t)
  if (!execute) return
  const flow = templates.review()
  const w = world()
  const selection = ideal(flow, w.registry)
  w.reply = request => request.agent === "local-pair" ? "0" : "done by " + request.agent
  const bound = bind(flow, selection, w.registry)
  const at = new Map(outline(flow).map(row => [row.step, row.at]))
  const result = await play(flow, "cart.ts\n- a\n+ b", { ...bound, execute, signal: new AbortController().signal,
    emit: () => {}, ask: () => assert.fail("a bound run never asks") })
  assert.equal(result, "done by cloud-a")
  assert.deepEqual(w.calls.map(call => [at.get(call.step), call.agent, call.model, call.effort]), [
    ["1", "cloud-a", "m1", "high"],
    ["2", "local-pair", "m2", undefined],
    ["2.1.1", "cloud-a", "m1", "high"]
  ])
  assert.ok(w.calls.every(call => JSON.stringify(call.github) === JSON.stringify(selection.github)))
})

test("Dreaming sends only the reviewed proposal to the memory writer", async t => {
  const { catalog } = await import("./catalog-data.mjs")
  const { patternFlow } = await import("./site/patterns.mjs")
  const { succeed } = await import("effect/Effect")
  const execute = await loadEngine(t)
  if (!execute) return
  const card = catalog.sections.flatMap(s => s.items).find(c => c.name === "Dreaming")
  const patch = "Project A, revision 8. Include a mobile screenshot. Sources S2 and S7."
  for (const decision of ["quiet", "decline", "approve"]) {
    const calls = []
    const tools = new Map([
      ["Read project memory", () => {
        calls.push("read")
        return succeed("Project A at revision 8. S2 and S7 both request mobile screenshots.")
      }],
      ["Apply memory patch", ({ input }) => {
        calls.push("write")
        assert.equal(input, patch)
        return succeed("Applied revision 9")
      }]
    ])
    const run = play(patternFlow(card), "Project A", {
      execute, signal: new AbortController().signal, mode: "mcp", host: { tools },
      emit: () => {},
      runModelStep: ({ step }) => {
        if (step.kind === "agent") return decision === "quiet" ? "No change" : patch
        if (step.kind === "branch") return decision === "quiet" ? "1" : "0"
        return step.name
      },
      ask: ({ step, message }) => {
        assert.equal(step.kind, "approve")
        assert.ok(message.endsWith(patch))
        calls.push("review")
        return decision === "approve" ? 0 : 1
      }
    })
    if (decision === "decline") await assert.rejects(run, /Approval declined/)
    else assert.equal(await run, decision === "quiet" ? "Quiet night" : "Dream receipt")
    assert.deepEqual(calls, decision === "quiet" ? ["read"] :
      decision === "approve" ? ["read", "review", "write"] : ["read", "review"])
  }
})
