import assert from "node:assert/strict"
import { before, test } from "node:test"
import { loadWorkflows } from "./test-program.mjs"
import { business } from "./site/research-business.mjs"

const ids = ["meeting-commitments", "support-assignment", "invoice-match", "prospect-routing", "forecast-risk"]
const modules = {}
let decode

before(async () => {
  const bundle = await loadWorkflows(ids)
  ids.forEach((id, i) => { modules[id] = bundle["m" + i] })
  decode = bundle.Schema.decodeUnknownSync
})

const sample = id => JSON.parse(business.find(entry => entry.id === id).sample)
const read = (id, data) => decode(modules[id].Data)(data)
const assess = (id, data) => modules[id].assess(read(id, data))
const text = (id, data) => modules[id].evaluate(read(id, data))
/** Edit a copy of the sample. */
const edit = (id, change) => { const data = sample(id); change(data); return data }
const rejects = (id, change) => assert.throws(() => read(id, edit(id, change)), id + ": " + change)

function random(seed) {
  const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8
  return limit => next() % limit
}

test("catalog entries fit the editor and each sample runs through the durable flow", async () => {
  assert.deepEqual(business.map(entry => entry.id), ids)
  for (const entry of business) {
    assert.deepEqual(Object.keys(entry), ["id", "name", "label", "maxLength", "sample", "description", "steps"])
    assert.ok(entry.label.endsWith("(JSON)") && entry.sample.length <= entry.maxLength)
    assert.equal(new Set(entry.steps.flat()).size, 6)
    const { result } = await modules[entry.id].run(entry.sample)
    assert.equal(result, text(entry.id, sample(entry.id)))
    await assert.rejects(modules[entry.id].run("{}"))
    await assert.rejects(modules[entry.id].run("not json"))
    await assert.rejects(modules[entry.id].run(entry.sample, AbortSignal.abort()))
  }
})

test("every program refuses blank, multiline, oversized and non-text identities", () => {
  const first = {
    "meeting-commitments": data => data.commitments[0], "support-assignment": data => data.requests[0],
    "invoice-match": data => data.invoice, "prospect-routing": data => data.prospects[0], "forecast-risk": data => data.deals[0]
  }
  for (const id of ids) for (const value of ["", "  ", "\u200b", "a\nMatched", "a\u2028b", "a".repeat(401), 7, null]) {
    rejects(id, data => { first[id](data).id = value })
  }
})

test("Commitments · overdue, unowned and undated work needs follow-up; closed work does not", () => {
  const id = "meeting-commitments"
  const result = assess(id, sample(id))
  assert.equal(result.decision, "follow-up")
  assert.deepEqual(result.counts, { open: 3, closed: 1, overdue: 1, unowned: 1, undated: 0, unverified: 0 })
  assert.deepEqual(result.items.map(item => [item.id, item.decision, item.daysOverdue]),
    [["M-4", "closed", 0], ["M-1", "follow-up", 3], ["M-2", "follow-up", 0], ["M-3", "on-track", 0]])
  assert.match(text(id, sample(id)), /M-1 · Send the pricing proposal · Ada · due 2027-03-12 · 3 days overdue · Next: ask/)
  assert.doesNotMatch(text(id, sample(id)), /M-4/)
  const both = assess(id, { asOf: "2028-03-01", commitments: [{ id: "a", action: "x", due: "2028-02-28", status: "open" }, { id: "b", action: "y", status: "open" }] })
  assert.deepEqual(both.items.map(item => item.reasons), [["overdue", "unowned"], ["unowned", "undated"]])
  assert.equal(both.items[0].daysOverdue, 2, "counts the leap day")
})

test("Commitments · work due today is on track and overdue tomorrow", () => {
  const id = "meeting-commitments"
  const commitments = [{ id: "a", action: "x", owner: "Ada", due: "2027-12-31", status: "open" }]
  assert.equal(assess(id, { asOf: "2027-12-31", commitments }).decision, "on-track")
  assert.equal(assess(id, { asOf: "2028-01-01", commitments }).items[0].daysOverdue, 1)
})

test("Commitments · a closed duplicate cannot hide an open commitment", () => {
  const result = assess("meeting-commitments", edit("meeting-commitments", data => { data.commitments[3].id = " m-1 " }))
  assert.equal(result.decision, "unverified")
  assert.deepEqual(result.items.filter(item => item.decision === "unverified").map(item => item.id).sort(), [" m-1 ", "M-1"])
  assert.deepEqual([result.counts.unverified, result.counts.closed, result.counts.overdue], [2, 0, 0])
})

test("Commitments · impossible dates and unknown statuses are refused", () => {
  for (const date of ["2027-02-29", "2100-02-29", "2027-13-01", "2027-04-31", "2027-00-10", "2027-3-1", "0000-01-01", "2027-03-15T00:00:00Z"]) {
    rejects("meeting-commitments", data => { data.asOf = date })
    rejects("meeting-commitments", data => { data.commitments[0].due = date })
  }
  rejects("meeting-commitments", data => { data.commitments[0].status = "done" })
  rejects("meeting-commitments", data => { data.commitments = [] })
})

test("Support · routes urgent work first, balances load and explains escalations", () => {
  const { decision, assignments, agents } = assess("support-assignment", sample("support-assignment"))
  assert.equal(decision, "escalate")
  assert.deepEqual(assignments.map(item => [item.request, item.agent, item.reason]),
    [["R-102", "Ada", "assigned"], ["R-103", null, "unavailable"], ["R-101", "Bo", "assigned"], ["R-104", "Bo", "assigned"]])
  assert.deepEqual(agents.map(agent => agent.load), [3, 3, 0])
  assert.match(text("support-assignment", sample("support-assignment")), /^3 of 4 requests assigned\nEscalate · R-103/)
})

test("Support · capacity runs out inside a batch", () => {
  const agent = { id: "Ada", available: true, load: 0, capacity: 2, skills: ["API"] }
  const requests = ["1", "2", "3"].map(id => ({ id, skill: " api ", priority: "normal" }))
  const reasons = agents => assess("support-assignment", { agents, requests }).assignments.map(item => item.reason)
  assert.deepEqual(reasons([agent]), ["assigned", "assigned", "no-capacity"])
  assert.deepEqual(reasons([{ ...agent, load: 5 }]), Array(3).fill("no-capacity"))
  assert.deepEqual(reasons([{ ...agent, capacity: 0 }]), Array(3).fill("no-capacity"))
  assert.deepEqual(reasons([]), Array(3).fill("no-skill"))
  assert.deepEqual(reasons([agent, { ...agent, id: "ada" }]), Array(3).fill("ambiguous-agent"))
})

test("Support · equal load goes to the specialist, then the lower ID, in any agent order", () => {
  const agents = [["C", ["x"]], ["B", ["x"]], ["A", ["x", "y"]]].map(([id, skills]) => ({ id, skills, available: true, load: 1, capacity: 2 }))
  const requests = ["1", "2", "3"].map(id => ({ id, skill: "x", priority: "low" }))
  for (const list of [agents, agents.toReversed()]) {
    assert.deepEqual(assess("support-assignment", { agents: list, requests }).assignments.map(item => item.agent), ["B", "C", "A"])
  }
})

test("Support · duplicate requests take no capacity and invalid counts are refused", () => {
  const result = assess("support-assignment", edit("support-assignment", data => { data.requests[3].id = "r-101" }))
  assert.equal(result.assignments.filter(item => item.reason === "duplicate-request").length, 2)
  assert.equal(result.agents[1].assigned, 0)
  for (const value of [-1, 1.5, "2", 1001, 2 ** 53]) rejects("support-assignment", data => { data.agents[0].load = value })
  rejects("support-assignment", data => { data.requests[0].priority = "high" })
  rejects("support-assignment", data => { delete data.agents[0].available })
})

test("Support · random batches never exceed capacity or strand a request that an agent could take", () => {
  const pick = random(7)
  for (let round = 0; round < 300; round++) {
    const agents = Array.from({ length: pick(5) }, (_, i) => ({ id: "a" + i, available: pick(4) > 0, load: pick(4), capacity: pick(5),
      skills: ["x", "y", "z"].slice(0, 1 + pick(3)) }))
    const requests = Array.from({ length: 1 + pick(9) }, (_, i) => ({ id: "r" + i, skill: ["x", "y", "z", "w"][pick(4)], priority: ["urgent", "normal", "low"][pick(3)] }))
    const result = assess("support-assignment", { agents, requests })
    assert.deepEqual(result.assignments.map(item => item.request).sort(), requests.map(item => item.id).sort())
    for (const agent of result.agents) {
      assert.ok(agent.assigned === 0 || agent.load <= agent.capacity)
      assert.equal(agent.assigned, result.assignments.filter(item => item.agent === agent.id).length)
    }
    for (const item of result.assignments) {
      const agent = agents.find(candidate => candidate.id === item.agent)
      if (agent) assert.ok(agent.available && agent.skills.includes(item.skill))
      else assert.ok(!agents.some((candidate, i) => candidate.available && candidate.skills.includes(item.skill) && result.agents[i].load < candidate.capacity))
    }
  }
})

const matched = change => edit("invoice-match", data => { data.receipts[0].lines[1].quantity = 4; change?.(data) })

test("Invoice · matches exact evidence and holds an under-received line", () => {
  assert.deepEqual(assess("invoice-match", matched()).reasons, [])
  assert.match(text("invoice-match", matched()), /^Matched · INV-42[^]*Next: send for payment approval\. No payment made\.$/)
  const held = assess("invoice-match", sample("invoice-match"))
  assert.equal(held.decision, "hold")
  assert.deepEqual(held.reasons, ["Monitor arm: billed 4, received 3"])
  assert.deepEqual(held.lines.map(line => line.matched), [true, false])
})

test("Invoice · one difference in any field holds the invoice", () => {
  const cases = [
    [data => { data.invoice.order = "PO-8" }, /names order PO-8/], [data => { data.invoice.supplier = "northwind" }, /supplier northwind/],
    [data => { data.invoice.currency = "CAD" }, /currency CAD/], [data => { data.invoice.lines[0].item = "desk lamp" }, /not on the order/],
    [data => { data.invoice.lines[0].unitPrice++; data.invoice.total += 10 }, /unit price 2501, ordered at 2500/],
    [data => { data.invoice.lines[0].unitPrice--; data.invoice.total -= 10 }, /unit price 2499/],
    [data => { data.invoice.lines[0].quantity = 11; data.invoice.total += 2500; data.receipts[0].lines[0].quantity = 11 }, /billed 11, ordered 10/],
    [data => { data.invoice.total++ }, /total 60601 is not the line total 60600/], [data => { data.receipts = [] }, /received 0/],
    [data => { data.receipts[0].order = "PO-8" }, /Receipt GR-1 names order PO-8/],
    [data => { data.receipts[0].supplier = "Other" }, /Receipt GR-1 names supplier Other/],
    [data => { data.receipts.push({ ...data.receipts[0], id: "gr-1" }) }, /Receipt gr-1 is listed twice/],
    [data => { data.order.lines.push({ ...data.order.lines[0], item: "DESK LAMP" }) }, /Order PO-7 repeats item DESK LAMP/],
    [data => { data.invoice.lines.push(data.invoice.lines[0]) }, /Invoice INV-42 repeats item/]
  ]
  for (const [change, reason] of cases) {
    const result = assess("invoice-match", matched(change))
    assert.equal(result.decision, "hold", String(change))
    assert.match(result.reasons.join("\n"), reason)
  }
})

test("Invoice · earlier invoices expose duplicates and double billing", () => {
  const previous = { id: "inv-42", order: "PO-6", supplier: "NORTHWIND", lines: [{ item: "Chair", quantity: 1 }] }
  const reasons = (...invoices) => assess("invoice-match", matched(data => { data.previousInvoices = invoices })).reasons
  assert.deepEqual(reasons(previous), ["Invoice INV-42 was already recorded"])
  assert.deepEqual(reasons({ ...previous, supplier: "Other" }), [])
  assert.deepEqual(reasons({ ...previous, id: "INV-41" }), [])
  const billed = { id: "INV-41", order: "po-7", supplier: "Northwind", lines: [{ item: "DESK LAMP", quantity: 1 }] }
  assert.deepEqual(reasons(billed), ["Desk lamp: billed 11, ordered 10", "Desk lamp: billed 11, received 10"])
  assert.match(reasons(billed, billed).join(), /Previous invoice INV-41 is listed twice/)
  const partial = matched(data => {
    data.previousInvoices = [{ ...billed, lines: [{ item: "Desk lamp", quantity: 6 }] }]
    data.invoice.lines = [{ item: "Desk lamp", quantity: 4, unitPrice: 2500 }]
    data.invoice.total = 10000
  })
  assert.equal(assess("invoice-match", partial).decision, "matched")
})

test("Invoice · amounts stay exact at the limits and unsafe numbers are refused", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ({ item: "i" + i, quantity: 100000, unitPrice: 100000000 }))
  const party = { supplier: "S", currency: "USD" }
  const large = { order: { id: "O", ...party, lines }, previousInvoices: [],
    receipts: [{ id: "R", order: "O", supplier: "S", lines: lines.map(({ item, quantity }) => ({ item, quantity })) }],
    invoice: { id: "I", order: "O", ...party, lines, total: 1e15 } }
  assert.equal(assess("invoice-match", large).decision, "matched")
  assert.equal(assess("invoice-match", { ...large, invoice: { ...large.invoice, total: 1e15 - 1 } }).decision, "hold")
  for (const value of [-1, 0.1, 25.5, "2500", 100000001, 2 ** 53]) rejects("invoice-match", data => { data.invoice.lines[0].unitPrice = value })
  for (const value of [0, -1, 1.5, 100001]) rejects("invoice-match", data => { data.invoice.lines[0].quantity = value })
  rejects("invoice-match", data => { data.invoice.currency = "usd" })
  rejects("invoice-match", data => { delete data.previousInvoices })
  rejects("invoice-match", data => { data.invoice.lines = [] })
})

const routeFirst = change => assess("prospect-routing", edit("prospect-routing", change)).routes[0]

test("Prospects · an account beats a territory and only active owners are proposed", () => {
  const { decision, routes } = assess("prospect-routing", sample("prospect-routing"))
  assert.equal(decision, "review")
  assert.deepEqual(routes.map(item => [item.decision, item.owner, item.basis]),
    [["route", "Ada", "account"], ["route", "Bo", "territory"], ["review", null, null]])
  assert.match(routes[2].reason, /Cy of territory T-east is inactive/)
  assert.match(text("prospect-routing", sample("prospect-routing")), /^2 of 3 [^]*No CRM changes made\.$/)
  assert.equal(routeFirst(data => { data.prospects[0].domain = "WWW.Acme.example" }).basis, "account")
  assert.equal(routeFirst(data => { data.prospects[0].domain = null; data.prospects[0].account = "a-1" }).basis, "account")
})

test("Prospects · conflicts and gaps go to review and never fall back to a territory", () => {
  const cases = [
    [data => { data.owners[0].active = false }, /Ada of account A-1 is inactive/], [data => { data.accounts[0].owner = null }, /has no owner/],
    [data => { data.accounts[0].owner = "Di" }, /Di of account A-1 is not listed/], [data => { data.owners.push({ id: "ada", active: true }) }, /listed twice/],
    [data => { data.accounts.push({ id: "A-2", name: "Acme 2", domain: "acme.example", owner: "Ada" }) }, /Accounts conflict: A-1, A-2/],
    [data => { data.accounts.push({ id: "a-1", name: "Other", domain: null, owner: "Bo" }) }, /Account ID A-1 is listed twice/],
    [data => { data.accounts.push({ id: "A-2", name: "Z", domain: null, owner: "Bo" }); data.prospects[0].account = "A-2" }, /Accounts conflict: A-2, A-1/],
    [data => { data.prospects[0].account = "A-9" }, /Account A-9 is not listed/],
    [data => { data.prospects[1].id = "p-1" }, /Prospect ID P-1 is listed twice/],
    [data => { data.prospects[1].domain = "www.acme.example" }, /More than one prospect uses acme.example/],
    [data => { data.prospects[0].domain = null; data.prospects[0].name = "ACME" }, /Name matches account A-1/],
    [data => { data.prospects[0].domain = data.prospects[0].region = null }, /No account or region/],
    [data => { data.prospects[0].domain = null; data.prospects[0].region = "North" }, /No territory covers North/],
    [data => { data.prospects[0].domain = null; data.territories.push({ id: "T-2", region: "west", owner: "Bo" }) }, /Territories conflict: T-west, T-2/],
    [data => { data.prospects[0].domain = null; data.territories[1].id = "t-WEST" }, /Territory ID T-west is listed twice/]
  ]
  for (const [change, reason] of cases) {
    const item = routeFirst(change)
    assert.deepEqual([item.decision, item.owner], ["review", null], String(change))
    assert.match(item.reason, reason)
  }
})

test("Prospects · malformed domains and omitted links are refused", () => {
  for (const domain of ["acme", "https://acme.example", "a@acme.example", "acme.example/x", "-a.example", ""]) {
    rejects("prospect-routing", data => { data.prospects[0].domain = domain })
  }
  for (const field of ["account", "domain", "region"]) rejects("prospect-routing", data => { delete data.prospects[0][field] })
  rejects("prospect-routing", data => { data.owners[0].active = "yes" })
})

test("Forecast · reports each risk with its evidence and counts a deal once", () => {
  const result = assess("forecast-risk", sample("forecast-risk"))
  assert.deepEqual([result.decision, result.openAmount, result.atRiskAmount], ["at-risk", 7800000, 6900000])
  assert.deepEqual(result.deals.map(deal => deal.reasons.map(reason => reason.code)), [["slipped"], ["stale", "no-next-step"], []])
  const output = text("forecast-risk", sample("forecast-risk"))
  assert.match(output, /At risk: 6900000 of 7800000 USD minor units open · 2 of 3 open deals/)
  assert.match(output, /slipped 33 days from 2027-02-26/)
  assert.match(output, /no activity for 23 days, limit 14; no next step/)
  assert.doesNotMatch(output, /D-3/)
})

test("Forecast · thresholds are exact at their boundaries", () => {
  const codes = change => {
    const data = edit("forecast-risk", snapshot => { snapshot.deals = [snapshot.deals[2]]; Object.assign(snapshot.deals[0], change) })
    return assess("forecast-risk", data).deals[0].reasons.map(reason => reason.code)
  }
  assert.deepEqual(codes({ lastActivity: "2027-03-01" }), [])
  assert.deepEqual(codes({ lastActivity: "2027-02-28" }), ["stale"])
  assert.deepEqual(codes({ closeDate: "2027-03-15" }), [], "an earlier close date is not a slip")
  assert.deepEqual(codes({ closeDate: "2027-03-14" }), ["past-close"])
  assert.deepEqual(codes({ closeDate: "2027-05-15" }), ["slipped"])
  assert.deepEqual(codes({ lastActivity: "2027-03-15" }), [])
  assert.deepEqual(codes({ stage: "won", closeDate: "2027-01-01", lastActivity: "2026-01-01", nextStep: null }), [])
})

test("Forecast · closed deals carry no risk and unverified records stay out of the amounts", () => {
  const closed = assess("forecast-risk", edit("forecast-risk", data => { data.deals[0].stage = "won"; data.deals[1].stage = "lost" }))
  assert.deepEqual([closed.decision, closed.openAmount, closed.atRiskAmount], ["clear", 900000, 0])
  const duplicate = assess("forecast-risk", edit("forecast-risk", data => { data.deals[1].id = "d-1" }))
  assert.deepEqual([duplicate.decision, duplicate.openAmount, duplicate.atRiskAmount], ["unverified", 900000, 0])
  const future = edit("forecast-risk", data => { data.deals[2].lastActivity = "2027-03-16" })
  assert.equal(assess("forecast-risk", future).deals.find(deal => deal.id === "D-3").decision, "unverified")
  assert.match(text("forecast-risk", future), /^Fix the snapshot[^]*1 unverified record left out/)
})

test("Forecast · invalid stages, dates, amounts and omitted evidence are refused", () => {
  for (const [field, value] of [["stage", "closed"], ["amount", -1], ["amount", 1.5], ["amount", 1e13 + 1], ["amount", "1"],
    ["closeDate", "2027-02-30"], ["lastActivity", "yesterday"], ["nextStep", ""]]) {
    rejects("forecast-risk", data => { data.deals[0][field] = value })
  }
  for (const field of ["originalCloseDate", "nextStep", "lastActivity"]) rejects("forecast-risk", data => { delete data.deals[0][field] })
  for (const value of [0, 366, 1.5]) rejects("forecast-risk", data => { data.staleAfterDays = value })
  const large = edit("forecast-risk", data => {
    data.deals = Array.from({ length: 100 }, (_, i) => ({ ...data.deals[1], id: "d" + i, amount: 1e13 }))
  })
  assert.equal(assess("forecast-risk", large).atRiskAmount, 1e15)
})
