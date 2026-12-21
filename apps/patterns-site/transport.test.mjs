// Run with node --test transport.test.mjs. Nothing here needs the built
// runtime or a network: every transport and host service is injected.
import assert from "node:assert/strict"
import { test } from "node:test"
import { block } from "./site/flow.mjs"
import { liveServices, runLive } from "./site/live-play.mjs"
import { attest, attests, bind, sourced } from "./site/providers.mjs"
import { play } from "./site/run.mjs"
import { startRecord } from "./site/run-records.mjs"

// Deterministic generator, so a failure reproduces from its seed.
function random(seed) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  next.pick = list => list[Math.floor(next() * list.length)]
  return next
}

const hit = { kind: "cache-hit", key: "k1" }
const reused = { kind: "reused", runId: "run-0" }
const toolFlow = () => {
  const tool = block("tool", "Find")
  tool.role = "Search"
  return { name: "Lookup", trigger: block("manual", "Request"), steps: [tool, block("output", "Report")] }
}
const modelFlow = () => ({ name: "Summary", trigger: block("manual", "Request"),
  steps: [block("agent", "Draft"), block("output", "Report")] })

// The smallest engine for a straight-line flow. An effect is a thunk here.
const sequence = async (steps, input, action, signal, named) => {
  let state = { value: input, values: { input, ...named } }
  for (const step of steps) state = await action(step, "run", state, [], signal, effect => effect())
  return state.value
}

// Runs play() into the real recorder and returns both views of the run.
async function record(flow, options) {
  const events = []
  const recorder = startRecord(flow, { runId: "run-1", mode: options.mode })
  const outcome = await play(flow, "question", {
    execute: sequence, signal: new AbortController().signal,
    ask: () => assert.fail("this run asks nothing"),
    ...options,
    emit: event => { events.push(event); recorder.observe(event) }
  }).then(value => ({ value }), error => ({ error }))
  const steps = recorder.finish({ status: outcome.error ? "failed" : "completed" }).steps
  return { ...outcome, events, steps, claims: events.filter(event => "provenance" in event) }
}

test("sourced() accepts a claim only from an attested callback, for every source and shape", () => {
  const trusted = attest(() => {}), plain = () => {}
  assert.equal(attests(trusted), true)
  assert.throws(() => attest({ call() {} }), /invalid-attestation/)
  assert.throws(() => attest("Search"), /invalid-attestation/)
  const sources = [trusted, plain, undefined, null, "trusted", { attested: true }, [trusted]]
  assert.deepEqual(sources.map(attests), [true, false, false, false, false, false, false])

  const valid = [
    [{ value: "v", provenance: hit }, hit],
    [{ value: "v", provenance: reused }, reused],
    [{ value: "", provenance: hit }, hit],
    // Only the field the kind names is kept.
    [{ value: "v", provenance: { ...hit, runId: "run-0", verified: true, extra: 1 }, trusted: true }, hit],
    [{ value: "v", provenance: { ...reused, key: "k1" } }, reused]
  ]
  const malformed = [
    undefined, null, 0, 7, true, [], ["v", hit], () => "v", {},
    { value: "v" }, { provenance: hit }, { value: 7, provenance: hit }, { value: ["v"], provenance: hit },
    { value: "v", provenance: null }, { value: "v", provenance: "cache-hit" }, { value: "v", provenance: [] },
    { value: "v", provenance: {} }, { value: "v", provenance: { kind: "cache-hit" } },
    { value: "v", provenance: { kind: "reused" } }, { value: "v", provenance: { kind: "cache-hit", runId: "run-0" } },
    { value: "v", provenance: { kind: "reused", key: "k1" } }, { value: "v", provenance: { kind: "cache-hit", key: "" } },
    { value: "v", provenance: { kind: "cache-hit", key: 1 } }, { value: "v", provenance: { kind: "reused", runId: null } },
    { value: "v", provenance: { kind: "fresh", key: "k1" } }, { value: "v", provenance: { kind: ["cache-hit"], key: "k1" } },
    // Inherited names are not kinds.
    ...["constructor", "toString", "__proto__", "hasOwnProperty"].map(kind =>
      ({ value: "v", provenance: { kind, key: "k1", runId: "run-0", [kind]: "k1" } }))
  ]
  let accepted = 0
  for (const source of sources) {
    for (const text of ["", " ", "text", JSON.stringify({ value: "v", provenance: hit })]) {
      assert.deepEqual(sourced(text, source), { value: text })
    }
    for (const result of malformed) assert.equal(sourced(result, source), null)
    for (const [result, claim] of valid) {
      const out = sourced(result, source)
      if (source !== trusted) {
        assert.equal(out, null)
        continue
      }
      accepted++
      assert.deepEqual(out, { value: result.value, provenance: claim })
      assert.notEqual(out.provenance, result.provenance)
      assert.ok(Object.isFrozen(out.provenance))
    }
  }
  assert.equal(accepted, valid.length)
})

test("an attested host tool's claim reaches the recorder and an unattested tool's never does", async () => {
  const flow = toolFlow(), [tool, output] = flow.steps
  const runModelStep = async () => "final"
  for (const claim of [hit, reused]) {
    const seen = []
    const host = { tools: new Map([["Search", attest(request => { seen.push(request); return () => ({ value: "found", provenance: claim }) })]]) }
    const run = await record(flow, { mode: "mcp", host, runModelStep })
    assert.equal(run.value, "final")
    assert.equal(seen[0].input, "question")
    assert.deepEqual(run.claims, [{ step: tool, status: "done", text: "found", provenance: claim }])
    assert.deepEqual(run.steps[1].provenance, { ...claim, verified: false })
    assert.equal(run.steps[1].outcome, claim.kind)
    assert.equal(run.steps[2].provenance, null)
    assert.deepEqual(run.events.at(-1), { step: output, status: "done", text: "final" })

    // The same data from a tool the host did not attest is not a result.
    const plain = { tools: new Map([["Search", () => () => ({ value: "found", provenance: claim })]]) }
    const refused = await record(flow, { mode: "mcp", host: plain, runModelStep })
    assert.match(refused.error.message, /tool result is required/)
    assert.deepEqual(refused.claims, [])
    assert.ok(refused.steps.every(step => step.provenance === null))
  }
  // An attested tool may still answer with plain text.
  const text = await record(flow, { mode: "mcp", runModelStep,
    host: { tools: new Map([["Search", attest(() => () => "found")]]) } })
  assert.equal(text.value, "final")
  assert.deepEqual(text.claims, [])
  // Modes that bind no host tools ask instead, so the attested tool never runs.
  const asked = await record(flow, { mode: "dry", stepThrough: false, manual: true,
    host: { tools: new Map([["Search", attest(() => assert.fail("not bound in a dry run"))]]) },
    ask: async () => JSON.stringify({ value: "found", provenance: hit }) })
  assert.equal(asked.error, undefined)
  assert.deepEqual(asked.claims, [])
})

test("pasted tool results, model text and unattested agent replies carry no claim", async () => {
  const flow = toolFlow()
  const pasted = JSON.stringify({ value: "found", provenance: hit })
  const prompts = []
  const run = await record(flow, { mode: "mcp", ask: async () => pasted,
    runModelStep: async request => { prompts.push(request.prompt); return pasted } })
  assert.equal(run.value, pasted)
  assert.ok(prompts[0].includes(pasted))
  assert.deepEqual(run.claims, [])
  assert.ok(run.steps.every(step => step.provenance === null))

  for (const supplied of [{ value: "found", provenance: hit }, null, 7, "  "]) {
    const refused = await record(flow, { mode: "mcp", ask: async () => supplied, runModelStep: async () => "final" })
    assert.match(refused.error.message, /tool result is required/)
    assert.deepEqual(refused.claims, [])
  }

  // An MCP or other unattested model callback is coerced to text, as before.
  const model = modelFlow()
  const reply = await record(model, { mode: "mcp", runModelStep: async () => ({ value: "draft", provenance: hit }) })
  assert.equal(reply.value, "[object Object]")
  assert.deepEqual(reply.claims, [])
  assert.ok(reply.steps.every(step => step.provenance === null))
})

test("an attested agent callback's claim reaches the recorder and a malformed one fails the step", async () => {
  const flow = modelFlow(), [draft, output] = flow.steps
  const runModelStep = attest(async ({ step }) => step === draft ? { value: "draft", provenance: reused } : "final")
  const run = await record(flow, { mode: "mcp", runModelStep })
  assert.equal(run.value, "final")
  assert.deepEqual(run.claims, [{ step: draft, status: "done", text: "draft", provenance: reused }])
  assert.deepEqual(run.steps.map(step => step.provenance), [null, { ...reused, verified: false }, null])
  assert.deepEqual(run.events.at(-1), { step: output, status: "done", text: "final" })

  const broken = await record(flow, { mode: "mcp", runModelStep: attest(async () => ({ value: "draft", provenance: { kind: "reused" } })) })
  assert.match(broken.error.message, /agent-result-invalid/)
  assert.deepEqual(broken.claims, [])
  // The attested callback is only consulted in the mode the host bound it for.
  await assert.rejects(play(flow, "question", { execute: sequence, signal: new AbortController().signal, emit: () => {},
    mode: "api", api: { url: "https://api.test", model: "m" }, runModelStep,
    fetch: async () => { throw new Error("transport reached") } }), /transport reached/)
})

test("bind() forwards a claim only from the attested provider tool or agent it approved", async () => {
  const flow = toolFlow(), [tool, output] = flow.steps
  const world = (search, run) => ({
    account: "acct_1",
    providers: [{ id: "p1", account: "acct_1", revision: "r1", available: true, tools: new Map([["Search", search]]) }],
    agents: [{ id: "cloud-a", kind: "cloud", account: "acct_1", revision: "a1", available: true, models: [{ id: "m1" }], run }]
  })
  const selection = { account: "acct_1", tools: { 1: { provider: "p1", revision: "r1" } },
    agents: { default: { agent: "cloud-a", revision: "a1", model: "m1" } } }
  const claimTool = () => () => ({ value: "found", provenance: hit })
  // A bare object from an agent is a host Effect, so a claim arrives settled.
  const claimAgent = async () => ({ value: "final", provenance: reused })

  const registry = world(attest(claimTool), attest(claimAgent))
  const bound = bind(flow, selection, registry)
  assert.equal(attests(bound.host.tools.get("Search")), true)
  assert.deepEqual(await bound.runModelStep({ step: output, prompt: "p" }), { value: "final", provenance: reused })
  const run = await record(flow, bound)
  assert.equal(run.value, "final")
  assert.deepEqual(run.claims, [
    { step: tool, status: "done", text: "found", provenance: hit },
    { step: output, status: "done", text: "final", provenance: reused }
  ])
  assert.deepEqual(run.steps.map(step => step.provenance),
    [null, { ...hit, verified: false }, { ...reused, verified: false }])

  // A replacement callback is refused even if the host attested it too.
  registry.providers[0].tools.set("Search", attest(claimTool))
  assert.match((await record(flow, bound)).error.message, /tool-changed/)

  // Unattested entries keep the string-only contract.
  const plain = bind(flow, selection, world(claimTool, claimAgent))
  assert.equal(attests(plain.host.tools.get("Search")), false)
  await assert.rejects(plain.runModelStep({ step: output, prompt: "p" }), /agent-result-invalid/)
  const refused = await record(flow, plain)
  assert.match(refused.error.message, /tool result is required/)
  assert.deepEqual(refused.claims, [])

  const mixed = await record(flow, bind(flow, selection, world(() => () => "found", claimAgent)))
  assert.match(mixed.error.message, /agent-result-invalid/)
  assert.deepEqual(mixed.claims, [])

  // A blank value is invalid with or without a claim.
  const blank = bind(flow, selection, world(attest(claimTool), attest(async () => ({ value: " ", provenance: reused }))))
  await assert.rejects(blank.runModelStep({ step: output, prompt: "p" }), /agent-result-invalid/)
})

test("seeded runs record a claim exactly when an attested host tool returned a well-formed one", async () => {
  const flow = toolFlow()
  const results = [
    "found", "  ", "", JSON.stringify({ value: "found", provenance: hit }), null, undefined, 7,
    { value: "found" }, { value: "found", provenance: { kind: "cache-hit" } }, { value: "found", provenance: "cache-hit" },
    { value: "  ", provenance: hit }, { value: "found", provenance: hit }, { value: "found", provenance: reused },
    { value: "found", provenance: { ...reused, key: "k1", verified: true } }
  ]
  const wellFormed = result => typeof result?.provenance?.[result.provenance.kind === "reused" ? "runId" : "key"] === "string"
  const next = random(20261220)
  const seen = { claimed: 0, plain: 0, refused: 0 }
  for (let round = 0; round < 400; round++) {
    const source = next.pick(["attested", "tool", "pasted"]), result = next.pick(results)
    const where = `round ${round}: ${source} ${JSON.stringify(result)}`
    const call = () => () => result
    const run = await record(flow, {
      mode: next.pick(["mcp", "mcp", "api"]), api: { url: "https://api.test", model: "m" },
      fetch: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "final" } }] }) }),
      runModelStep: async () => "final", ask: async () => result,
      host: source === "pasted" ? undefined : { tools: new Map([["Search", source === "attested" ? attest(call) : call]]) }
    })
    const claimed = source === "attested" && wellFormed(result)
    const value = typeof result === "string" ? result : claimed ? result.value : undefined
    const ok = typeof value === "string" && value.trim() !== ""
    assert.equal(run.error === undefined, ok, where)
    assert.equal(run.claims.length, Number(ok && claimed), where)
    assert.equal(run.steps[1].provenance !== null, ok && claimed, where)
    assert.equal(run.steps[1].outcome, !ok ? "failed" : claimed ? result.provenance.kind : "executed", where)
    assert.ok(run.steps[0].provenance === null && run.steps[2].provenance === null, where)
    if (ok && claimed) {
      const { kind } = result.provenance, field = kind === "reused" ? "runId" : "key"
      assert.deepEqual(run.claims[0].provenance, { kind, [field]: result.provenance[field] }, where)
    }
    seen[!ok ? "refused" : claimed ? "claimed" : "plain"]++
  }
  assert.ok(seen.claimed > 20 && seen.plain > 20 && seen.refused > 20, JSON.stringify(seen))
})

test("play() sends model requests through the injected fetch and defaults to the global one", async t => {
  const flow = modelFlow()
  const global = t.mock.method(globalThis, "fetch", async () => { throw new Error("global transport") })
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, json: async () => ({ choices: [{ message: { content: " answer sk-secret " } }] }) }
  }
  const { signal } = new AbortController()
  const api = { url: "https://api.test/v1/", model: "m1", key: " sk-secret " }
  const options = { execute: sequence, signal, emit: () => {}, mode: "api", api }
  assert.equal(await play(flow, "question", { ...options, fetch }), "answer [redacted]")
  assert.equal(global.mock.callCount(), 0)
  assert.equal(calls.length, 2)
  for (const { url, init } of calls) {
    assert.equal(url, "https://api.test/v1/chat/completions")
    assert.equal(init.method, "POST")
    assert.equal(init.signal, signal)
    assert.equal(init.headers.Authorization, "Bearer sk-secret")
    assert.equal(JSON.parse(init.body).model, "m1")
  }
  assert.ok(JSON.parse(calls[1].init.body).messages[1].content.includes("answer [redacted]"))

  // A failing transport response never surfaces its body.
  const failing = async () => ({ ok: false, status: 500, json: async () => ({ error: "sk-secret" }) })
  await assert.rejects(play(flow, "question", { ...options, fetch: failing }),
    error => /API error \(500\)/.test(error.message) && !error.message.includes("sk-secret"))
  await assert.rejects(play(flow, "question", options), /global transport/)
  assert.equal(global.mock.callCount(), 1)
  // An explicitly absent transport falls back to the default as well.
  await assert.rejects(play(flow, "question", { ...options, fetch: undefined }), /global transport/)
})

test("runLive() runs each host through its injected service and defaults to the browser's", async t => {
  const global = t.mock.method(globalThis, "fetch", async () => { throw new Error("global transport") })
  const definition = { id: "simple-workflow" }
  const fields = { "#cloud-workspace": { value: " cloud-1 " }, "#cloud-token": { value: " token-1 " } }
  const dialog = { querySelector: id => fields[id] }
  const { signal } = new AbortController()
  const receipt = { result: "Hello, Ada", executionId: "exec-1", durationMs: 12 }
  let reply = { ok: true, status: 200, json: async () => ({ ...receipt, ignored: "x" }) }
  const calls = []
  const fetch = async (url, init) => { calls.push({ url, init }); return reply }
  const services = { cloud: { fetch } }

  const cloud = await runLive(definition, " Ada ", "cloud", dialog, signal, services)
  assert.deepEqual(JSON.parse(JSON.stringify(cloud)), { host: "cloud", workspace: "cloud-1", ...receipt })
  assert.equal(fields["#cloud-token"].value, "")
  const [{ url, init }] = calls
  assert.equal(url, "/api/sessions/cloud/run")
  assert.deepEqual([init.method, init.redirect, init.credentials, init.signal], ["POST", "error", "omit", signal])
  assert.equal(init.headers.authorization, "Bearer token-1")
  assert.deepEqual(JSON.parse(init.body), { id: "simple-workflow", input: "Ada", workspace: "cloud-1" })

  for (const [status, message] of [[401, /token/], [403, /access/], [404, /unavailable/], [409, /running/], [429, /rate limit/], [500, /Cloud run failed/]]) {
    reply = { ok: false, status, json: async () => assert.fail("an error body is never read") }
    await assert.rejects(runLive(definition, "Ada", "cloud", dialog, signal, services), message)
  }
  for (const body of [{}, { ...receipt, result: 1 }, { ...receipt, executionId: null }, { ...receipt, durationMs: "12" }]) {
    reply = { ok: true, status: 200, json: async () => body }
    await assert.rejects(runLive(definition, "Ada", "cloud", dialog, signal, services), /Missing Cloud execution receipt/)
  }
  assert.equal(global.mock.callCount(), 0)

  // The browser host uses its own service and no transport or form field.
  const ran = []
  const browser = { runCatalog: async (...args) => { ran.push(args); return { result: "Hello, Ada", executionId: "local-1" } } }
  assert.deepEqual(await runLive(definition, " Ada ", "browser", null, signal, { browser, cloud: { fetch } }),
    { host: "browser", result: "Hello, Ada", executionId: "local-1" })
  assert.deepEqual(ran, [["simple-workflow", "Ada", signal]])
  assert.equal(calls.length, 11)

  // Invalid requests and unknown hosts reach no service.
  await assert.rejects(runLive(definition, "  ", "cloud", dialog, signal, services), /Invalid flow or input/)
  await assert.rejects(runLive({ id: "missing" }, "Ada", "browser", null, signal, { browser }), /Invalid flow or input/)
  await assert.rejects(runLive(definition, "Ada", "edge", dialog, signal, { browser, cloud: { fetch } }), /Choose an execution host/)
  assert.equal(calls.length, 11)
  assert.equal(ran.length, 1)

  // Replacing one host's service leaves the other's default in place.
  const defaults = liveServices()
  assert.equal(defaults.cloud.fetch, globalThis.fetch)
  assert.equal(typeof defaults.browser.runCatalog, "function")
  const partial = liveServices({ browser })
  assert.equal(partial.browser.runCatalog, browser.runCatalog)
  assert.equal(partial.cloud.fetch, globalThis.fetch)
  fields["#cloud-token"].value = "token-2"
  await assert.rejects(runLive(definition, "Ada", "cloud", dialog, signal), /global transport/)
  await assert.rejects(runLive(definition, "Ada", "cloud", dialog, signal, { browser }), /global transport/)
  assert.equal(global.mock.callCount(), 2)
})

test("a host can provide the local engine or the model asset transport", async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: false }
  }
  const options = { execute: sequence, emit() {}, signal: new AbortController().signal, fetch }
  const result = await play(modelFlow(), "sample", {
    ...options, local: async ({ fetch: received }) => {
      assert.equal(received, fetch)
      return "local result"
    }
  })
  assert.equal(result, "local result")
  assert.equal(calls.length, 0)
  await assert.rejects(play(modelFlow(), "sample", options), /could not be downloaded/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.credentials, "omit")
  assert.match(calls[0].init.integrity, /^sha256-/)
})
