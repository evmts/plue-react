// node build.mjs && node verify-research.mjs (requires z3).
// Extract a relation from the shipped standalone programs, including schema
// decoding. Each domain gives the complete Cartesian product to check. Z3
// searches for a violation of an independent specification over these rows.
// No assumptions about deployment, input provenance or unbounded payloads.
import assert from "node:assert/strict"
import { sources } from "./site/live-sources.mjs"
import { research } from "./site/research.mjs"
import { loadProgram } from "./test-program.mjs"
import { verify } from "./verify-relation.mjs"

const bit = [0, 1]
const covered = new Set()
async function prove(id, domain, observe, specification) {
  assert(!covered.has(id))
  covered.add(id)
  const { assess, decode } = await loadProgram(sources[id] + "\nexport const decode = Schema.decodeUnknownSync(Data)")
  let rows = [{}]
  for (const [field, values] of Object.entries(domain)) {
    assert(values.length && new Set(values).size === values.length)
    rows = rows.flatMap(row => values.map(value => ({ ...row, [field]: value })))
  }
  const cases = rows.map(row => {
    const result = observe(row, input => {
      const wire = JSON.stringify(input)
      assert(wire.length <= 7000)
      return assess(decode(JSON.parse(wire)))
    })
    for (const key in result) assert(!Object.hasOwn(row, key))
    return { ...row, ...result }
  })
  verify(id, cases, specification)
}

const today = "2026-06-10"
await prove("meeting-commitments", { closed: bit, owner: bit, due: [0, 1, 2, 3], duplicate: bit },
  ({ closed, owner, due, duplicate }, run) => {
    const item = { id: "A", action: "Schedule kickoff", status: closed ? "closed" : "open",
      owner: owner ? "Lea" : undefined, due: [undefined, "2026-06-09", today, "2026-06-11"][due] }
    const { decision, counts } = run({ asOf: today, commitments: duplicate ? [item, item] : [item] })
    return { late: counts.overdue, invalid: counts.unverified, follow: Number(decision === "follow-up") }
  }, `(and (= invalid (* duplicate 2))
    (= (= late 1) (and (= duplicate 0) (= closed 0) (= due 1)))
    (= (= follow 1) (and (= duplicate 0) (= closed 0) (or (< due 2) (= owner 0)))))`)

await prove("support-assignment", { ready: bit, skilled: bit, load: [0, 1, 2], cap: [0, 1, 2], duplicate: bit },
  ({ ready, skilled, load, cap, duplicate }, run) => {
    const agent = { id: "Ada", available: !!ready, skills: [skilled ? "api" : "ops"], load, capacity: cap }
    const requests = ["low", "urgent"].map(priority => ({ id: priority, priority, skill: "api" }))
    const { assignments } = run({ agents: duplicate ? [agent, agent] : [agent], requests })
    const assigned = assignments.filter(a => a.agent === "Ada")
    return { taken: assigned.length, urgent: Number(assigned.some(a => a.request === "urgent")) }
  }, `(and (= taken (ite (and (= ready 1) (= skilled 1) (= duplicate 0) (< load cap)) (- cap load) 0))
    (= (= urgent 1) (> taken 0)))`)

await prove("invoice-match", { supplier: bit, currency: bit, price: bit, total: bit, prior: [0, 1, 2],
    received: [1, 2, 3], billed: [1, 2] },
  ({ supplier, currency, price, total, prior, received, billed }, run) => {
    const line = { item: "frame", unitPrice: 42, quantity: 2 }
    const order = { id: "O", supplier: "Acme", currency: "USD", lines: [line] }
    const record = { order: "O", supplier: "Acme" }
    const invoice = { ...record, id: "I", supplier: supplier ? "Acme" : "Other", currency: currency ? "USD" : "CAD",
      lines: [{ ...line, unitPrice: price ? 42 : 41, quantity: billed }], total: 42 * billed + (total ? 0 : 1) }
    const receipts = [{ ...record, id: "R", lines: [{ item: "frame", quantity: received }] }]
    const previousInvoices = prior ? [{ ...record, id: prior === 1 ? "P" : "I", lines: [{ item: "frame", quantity: 1 }] }] : []
    return { matched: Number(run({ order, invoice, receipts, previousInvoices }).decision === "matched") }
  }, `(= (= matched 1) (and (= supplier 1) (= currency 1) (= price 1) (= total 1)
    (< prior 2) (<= (+ billed prior) received) (<= (+ billed prior) 2)))`)

await prove("prospect-routing", { linked: [0, 1, 2], active: bit, rules: [0, 1, 2], territoryActive: bit },
  ({ linked, active, rules, territoryActive }, run) => {
    const owners = [{ id: "A", active: !!active }, { id: "B", active: !!territoryActive }]
    const accounts = [{ id: "X", name: "Team", domain: null, owner: "A" }]
    const territories = Array.from({ length: rules }, (_, i) => ({ id: "T" + i, region: "EU", owner: "B" }))
    const prospects = [{ id: "P", name: "Candidate", account: [null, "X", "missing"][linked], domain: null, region: "EU" }]
    const { routes } = run({ owners, accounts, territories, prospects })
    return { destination: [null, "A", "B"].indexOf(routes[0].owner) }
  }, `(= destination (ite (and (= linked 1) (= active 1)) 1
    (ite (and (= linked 0) (= rules 1) (= territoryActive 1)) 2 0)))`)

await prove("forecast-risk", { closed: bit, idle: [0, 1, 2], missing: bit, slipped: bit, duplicate: bit },
  ({ closed, idle, missing, slipped, duplicate }, run) => {
    const deal = { id: "A", name: "Widget", owner: "Ali", stage: closed ? "won" : "commit", amount: 410,
      originalCloseDate: today, closeDate: slipped ? "2026-06-11" : today,
      lastActivity: [today, "2026-06-09", "2026-06-08"][idle], nextStep: missing ? null : "Call" }
    const data = run({ asOf: today, currency: "USD", staleAfterDays: 1, deals: duplicate ? [deal, deal] : [deal] })
    return { pipeline: data.openAmount, risk: data.atRiskAmount }
  }, `(and (= pipeline (ite (or (= closed 1) (= duplicate 1)) 0 410))
    (= risk (ite (or (> idle 1) (= slipped 1) (= missing 1)) pipeline 0)))`)

const scope = { test: "title wraps", revision: "new", environment: "mac" }
await prove("flake-quarantine", { passed: bit, failed: bit, current: bit, owned: bit, expires: [0, 1, 2, 3], unique: bit },
  ({ passed, failed, current, owned, expires, unique }, run) => {
    const requests = [{ ...scope, owner: owned ? "QA" : undefined, expires: [undefined, today, "2026-06-12", "2026-06-13"][expires] }]
    const runs = [{ ...scope, runId: "a", result: passed ? "passed" : "skipped" },
      { ...scope, revision: current ? "new" : "old", runId: unique ? "b" : "a", result: failed ? "failed" : "skipped" }]
    return { propose: run({ asOf: today, maxDays: 2, requests, runs }).proposed }
  }, `(= (= propose 1) (and (= passed 1) (= failed 1) (= current 1) (= owned 1) (= expires 2) (= unique 1)))`)

await prove("canary-health", { current: bit, present: bit, samples: [99, 100], errors: [0, 1, 2], ms: [119, 120, 121], stale: bit },
  ({ current, present, samples, errors, ms, stale }, run) => {
    const control = { slice: "US", window: "now", role: "control", revision: "v1", requests: 100, errors: 0, p95Ms: 100 }
    const canary = { ...control, role: "canary", revision: current ? "v2" : "v1", requests: samples,
      errors, p95Ms: ms, window: stale ? "old" : "now" }
    const budgets = { maxErrorBps: 200, maxErrorIncreaseBps: 100, maxP95Ms: 200, maxP95IncreasePercent: 20 }
    const data = run({ canaryRevision: "v2", controlRevision: "v1", window: "now", slices: ["US"],
      minRequests: 100, budgets, metrics: present ? [canary, control] : [canary] })
    return { healthy: Number(data.decision === "healthy") }
  }, `(= (= healthy 1) (and (= current 1) (= present 1) (>= samples 100) (<= errors 1) (<= ms 120) (= stale 0)))`)

await prove("visual-regressions", { pixels: [0, 1, 2], delta: [1, 2, 3], limit: [0, 499, 500], stale: bit, resized: bit },
  ({ pixels, delta, limit, stale, resized }, run) => {
    const baseline = { revision: "v1", width: 20, height: 1, rgba: "000000ff".repeat(20) }
    const candidate = { ...baseline, revision: stale ? "v1" : "v2", width: 20 + resized,
      rgba: ("0" + delta + "0000ff").repeat(pixels) + "000000ff".repeat(20 + resized - pixels) }
    const data = run({ baselineRevision: "v1", candidateRevision: "v2", channelTolerance: 2,
      maxChangedBps: limit, screens: [{ name: "nav", baseline, candidate }] })
    return { outcome: ["blocked", "regressed", "within-threshold"].indexOf(data.decision) }
  }, `(= outcome (ite (or (= stale 1) (= resized 1)) 0 (ite (and (> delta 2) (> (* pixels 500) limit)) 1 2)))`)

await prove("flake-repair", { count: [9, 10, 11], issue: [0, 1, 2, 3], repeated: bit, retry: bit, stale: bit },
  ({ count, issue, repeated, retry, stale }, run) => {
    const runs = Array.from({ length: count }, (_, i) => ({ ...scope, result: "passed", session: "S" + i, runId: "R" + i, attempt: 1 }))
    Object.assign(runs[0], { session: repeated ? "S1" : "S0", attempt: retry + 1,
      result: ["passed", "failed", "skipped", "cancelled"][issue], revision: stale ? "old" : "new" })
    const data = run({ test: scope.test, environment: scope.environment, candidateRevision: "new",
      flakyRevision: "old", minRuns: 10, runs })
    return { valid: Number(data.decision === "validated") }
  }, `(= (= valid 1) (and (>= count 10) (= issue 0) (= repeated 0) (= retry 0) (= stale 0)))`)

await prove("localized-screenshots", { device: [0, 1, 2], duplicate: bit, copies: [0, 1, 2], markup: bit, extra: bit },
  ({ device, duplicate, copies, markup, extra }, run) => {
    const en = { locale: "en-US", headline: "Welcome", caption: "Begin",
      screen: { title: "Today", action: "Add", rows: [{ label: "Tea", detail: "2" }] } }
    const fr = { ...en, locale: "fr-FR", headline: markup ? "<b>Bonjour</b>" : "Bonjour" }
    const translations = [en, ...Array(copies).fill(fr)]
    if (extra) translations.push({ ...en, locale: "es-ES" })
    const locales = duplicate ? ["en-US", "fr-FR", "en-US"] : ["en-US", "fr-FR"]
    const result = run({ app: "Day", device: ["iphone", "ipad", "android"][device],
      colors: { background: "#ffffff", accent: "#003366" }, locales, translations })
    return { files: result.files.length, unique: new Set(result.files.map(file => file.name)).size,
      generated: Number(result.decision === "generated") }
  }, `(and (= (= generated 1) (and (= copies 1) (= duplicate 0) (= extra 0) (= markup 0)))
    (= files (* 2 generated)) (= files unique))`)

assert.deepEqual(covered, new Set(research.map(entry => entry.id)))
