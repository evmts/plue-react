import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { describe, it } from "node:test"
import { inspect, program, trial } from "../bench/Trial.ts"
import { programs } from "../cells/programs.js"
import type { FaultKind } from "../fakes/World.ts"
import { digest } from "../src/ChangeSet.ts"
import { cell, stage, ticket } from "./setup.ts"

const places = [
  ["jira-software", 1], ["jira-software", 2], ["jira-software", 3], ["jira-software", 4],
  ["airtable", 1], ["trello", 1], ["telegram", 1], ["sendgrid", 1], ["twilio", 1]
] as const

describe("one thing goes wrong at every place it can", () => {
  for (const kind of ["lost-reply", "error-after", "lost-request", "rate-limit"] satisfies ReadonlyArray<FaultKind>) {
    it(kind, async () => {
      for (const [service, at] of places) {
        const result = await trial("change set", { faults: [{ service, at, kind }] })
        const where = `${kind} at ${service} ${at}`
        assert.equal(result.repeated, 0, where)
        assert.equal(result.wrongClaim, false, where)
        const lost = kind === "lost-request"
        const silent = kind === "rate-limit" ? false : service === "telegram" || (lost && (service === "sendgrid" || service === "twilio"))
        // A message whose answer is lost is never sent twice. When nothing can prove it, the person is told.
        assert.equal(result.toCheck, silent ? 1 : 0, where)
        assert.equal(result.end, lost && silent ? "half done" : "all done", where)
      }
    })
  }
})

it("a change that fails before the messages takes the rest back", async () => {
  for (const service of ["airtable", "trello"]) {
    const result = await trial("change set", { faults: [{ service, at: 1, kind: "forbidden" }] })
    assert.equal(result.end, "nothing left behind", service)
    assert.equal("verdict" in result.report && result.report.verdict, "taken back")
    assert.equal(result.world.ledger.filter((entry) => entry.kind === "send").length, 0)
  }
})

it("does not take back a ticket someone has worked on since", () =>
  stage({
    faults: [{ service: "airtable", at: 1, kind: "forbidden" }]
  }, async ({ rehearse, settling, world }) => {
    const set = await rehearse()
    const apply = world.ledger.push.bind(world.ledger)
    world.ledger.push = (entry) => {
      const length = apply(entry)
      if (length === 5) world.someoneEdits("jira-software", world.ledger.find((item) => item.service === "jira-software")!.id)
      return length
    }
    const report = await settling(set).run()
    assert.equal(report.verdict, "partly done")
    assert.equal(report.outcomes.filter((outcome) => outcome.status === "left in place").length, 1)
    assert.equal(world.issues.size, 1)
  }))

it("changes nothing when the card, the record or the meeting changed after the yes", async () => {
  for (const what of ["trello", "airtable", "topic"] as const) {
    await stage({}, async ({ rehearse, settling, world }) => {
      const set = await rehearse()
      if (what === "topic") world.topic = "Website relaunch (cancelled)"
      else world.someoneEdits(what)
      const report = await settling(set).run()
      assert.equal(report.verdict, "nothing changed", what)
      assert.match(report.note, /after you approved this|since you approved it/)
      assert.deepEqual(world.ledger, [])
    })
  }
})

it("does nothing without a yes to exactly this change", () =>
  stage({}, async ({ rehearse, settling, world }) => {
    const set = await rehearse()
    const other = { ...set, effects: set.effects.map((effect) => effect.index === 8 ? { ...effect, request: { ...effect.request, body: { ...(effect.request.body as object), To: "+15550109999" } } } : effect) }
    assert.notEqual(digest(other), digest(set))
    const report = await settling(other, [digest(set)]).run()
    assert.equal(report.verdict, "nothing changed")
    assert.deepEqual(world.ledger, [])
  }))

it("stops before the messages when the real values would change what the program does", () =>
  stage({}, async ({ rehearse, settling, world }) => {
    // Skip the looks before approval, so that only the check with the real values is left to catch it.
    const routing = programs.find((item) => item.name === "routing by ticket number")!
    const set = await rehearse(routing.program, { looks: 0 })
    // Even numbers go to team A on Telegram. Give the real ticket the number that sends it the other way.
    world.number = set.effects[1]!.service === "telegram" ? 41 : 40
    const report = await settling(set).run()
    assert.equal(report.verdict, "taken back")
    assert.match(report.note, /something you did not approve/)
    assert.equal(world.issues.size, 0)
    assert.equal(world.ledger.some((entry) => entry.kind === "send"), false)
  }))

it("takes a finished job back on request, except what cannot be", () =>
  stage({}, async ({ rehearse, settling, world }) => {
    const set = await rehearse()
    const running = settling(set)
    const report = await running.run()
    assert.equal(report.verdict, "complete")
    const undone = await running.undo(report)
    assert.equal(undone.note, "3 could not be taken back.")
    assert.equal(world.issues.size, 0)
    assert.equal(world.cards.get("card-relaunch")!.idList, "list-doing")
    assert.deepEqual(world.rows.get("app1/tblMeetings/rec1")!.fields, { Name: "Website relaunch weekly", Status: "Open", Tickets: "", Notes: "Kept by Priya" })
  }))

it("two writes to one record: the second expects what the first left, and both come back", () =>
  stage({}, async ({ rehearse, settling, world }) => {
    const row = (fields: string) => `await call("airtable.updateRecord", { baseId: "app1", tableId: "tblMeetings", recordId: "rec1", fields: ${fields} })`
    const set = await rehearse(cell(`const first = ${ticket("One")}
${row("{ Tickets: first.key }")}
const second = ${ticket("Two")}
${row("{ Tickets: first.key + ' ' + second.key }")}`))
    const running = settling(set)
    const report = await running.run()
    assert.equal(report.verdict, "complete")
    assert.equal(world.rows.get("app1/tblMeetings/rec1")!.fields.Tickets, "WEB-40 WEB-41")
    const undone = await running.undo(report)
    assert.equal(undone.verdict, "taken back")
    assert.equal(world.rows.get("app1/tblMeetings/rec1")!.fields.Tickets, "")
    assert.equal(world.issues.size, 0)
  }))

it("settling the same change twice does it once", () =>
  stage({}, async ({ rehearse, settling, world }) => {
    const running = settling(await rehearse())
    const [first, second] = [await running.run(), await running.run()]
    assert.deepEqual(first, second)
    assert.equal(world.ledger.length, 9)
  }))

it("survives a real kill, whether or not the write it was making landed", async () => {
  for (const killAfter of [1, 5, 7, 9]) {
    const result = await trial("change set", { killAfter })
    assert.deepEqual([result.end, result.repeated, result.wrongClaim, result.asked], ["all done", 0, false, 1], `killed after ${killAfter}`)
  }
  for (const killBefore of [2, 6, 7, 8]) {
    const result = await trial("change set", { killBefore })
    // Up to the sixth write everything can be looked up. After that one message is in doubt, never more.
    const message = killBefore > 6
    assert.deepEqual([result.end, result.repeated, result.wrongClaim, result.toCheck], [message ? "half done" : "all done", 0, false, message ? 1 : 0], `killed at ${killBefore}`)
    assert.equal(result.world.ledger.length, message ? 8 : 9, `killed at ${killBefore}`)
  }
})

it("reports prove the same thing in any order, doubled, or late", () =>
  stage({ faults: [{ service: "sendgrid", at: 1, kind: "lost-reply" }], echoes: (n) => n === 1 ? [900, 950, 900] : [5, 5, 5] }, async ({ rehearse, reports, settling, world }) => {
    const running = settling(await rehearse())
    const report = await running.run()
    assert.equal(report.verdict, "complete, not all proven")
    assert.equal(report.outcomes[7]!.status, "unproven")
    await world.echoesDelivered()
    assert.equal(reports.received, 6)
    const later = await running.recheck(report)
    assert.equal(later.verdict, "complete")
    assert.equal(world.ledger.filter((entry) => entry.service === "sendgrid").length, 1)
  }))

it("a report nobody signed proves nothing", () =>
  stage({ echoes: () => [], faults: [{ service: "sendgrid", at: 1, kind: "lost-request" }] }, async ({ rehearse, reports, settling }) => {
    const set = await rehearse()
    const key = set.effects[7]!.key
    const text = JSON.stringify([{ event: "processed", sg_message_id: "forged", smithers_effect: key }])
    const post = (signature: string, url = reports.url) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-signature-256": signature }, body: text })
    assert.equal((await post("00".repeat(32))).status, 401)
    // A real signature for one address does not carry over to another.
    const signed = createHmac("sha256", reports.secret).update(`${reports.url}\n${text}`).digest("hex")
    assert.equal((await post(signed, `${reports.url}?effect=${key}`)).status, 401)
    assert.deepEqual(reports.ids(key), [])
    const report = await settling(set).run()
    assert.equal(report.outcomes[7]!.status, "unproven")
  }))

it("the judge reads only the services", () =>
  stage({}, async ({ rehearse, settling, world }) => {
    assert.equal(inspect(world, undefined).end, "nothing left behind")
    await settling(await rehearse(program)).run()
    assert.deepEqual(inspect(world, undefined), { end: "all done", repeated: 0, overwrote: false })
    world.ledger.push({ ...world.ledger.at(-1)!, id: "again" })
    assert.equal(inspect(world, undefined).repeated, 1)
    world.cards.get("card-relaunch")!.idList = "elsewhere"
    assert.equal(inspect(world, undefined).end, "half done")
  }))
