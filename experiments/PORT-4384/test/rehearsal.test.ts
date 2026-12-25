import { Flow, Graph } from "@smthrs/flow"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Node } from "@smthrs/plan"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { it } from "node:test"
import { runPrograms } from "../bench/Programs.ts"
import { inApproved } from "../src/Change.ts"
import { canonical, describe, digest, fill, matches } from "../src/ChangeSet.ts"
import { services } from "../src/Services.ts"
import { cell, stage, ticket } from "./setup.ts"

it("shows the whole job, and nothing has left yet", () =>
  stage({}, async ({ rehearse, world }) => {
    const set = await rehearse()
    assert.deepEqual(world.ledger, [])
    assert.equal(set.effects.length, 9)
    const shown = describe(set)
    assert.match(shown, /9 changes in 6 services\. Nothing has been changed or sent yet\./)
    assert.match(shown, /Tickets: "" -> "\[key of 1\], \[key of 2\], \[key of 3\], \[key of 4\]"/)
    assert.match(shown, /List: list-doing -> list-follow-up/)
    assert.match(shown, /Dee, \[key of 4\] is yours: Send the customer list to support, by Thursday\./)
    assert.doesNotMatch(shown, /\d{15}/, "a made-up value reached the person")
    // Tickets and the card together, then the record that names the tickets, then the messages one by one.
    assert.deepEqual(set.effects.map((effect) => effect.stage), [0, 0, 0, 0, 1, 0, 2, 3, 4])
    assert.equal(digest(await rehearse()), digest(set), "the same job in the same world is the same change")
  }))

it("today's planner cannot put a new ticket's key into a message", () => {
  const create = Connectors.workflows.find((entry) => entry.name === "connectors.jira-software.createIssue")!
  const send = Connectors.workflows.find((entry) => entry.name === "connectors.telegram.sendMessage")!
  const flow = Flow.make("ticket-then-message", {
    payload: {},
    body: () =>
      Node.bindPlanned(create.action.call({ connection: "j", input: { projectKey: "WEB", issueType: "Task", summary: "x" } }), (made) =>
        send.action.call({ connection: "t", input: { chatId: 1, text: `Opened ${(made as any).key}` } })) as never
  })
  assert.throws(() => Graph.build(flow, {} as never), (error: any) => error.code === "planned_value_computed")
})

it("every program ends up the same as a live run, or is refused before anyone is asked", async () => {
  const rows = await runPrograms()
  for (const row of rows) {
    assert.equal(row.one, row.expected, `${row.name}: ${row.why}`)
    if (row.one) assert.equal(row.same, true, `${row.name}\n${row.why}`)
    else assert.match(row.why, /depends on a value only the service can choose/)
  }
  assert.equal(rows.filter((row) => row.one).length, 10)
})

it("refuses a write it knows nothing about, and a lookup of something that does not exist yet", () =>
  stage({}, async ({ rehearse, world }) => {
    const other = cell(`const t = ${ticket("Read me")}
await call("zoom.getMeetingTranscript", { meetingId: t.key })`)
    await assert.rejects(rehearse(other), /looks up something in zoom that does not exist until a change is made/)
    await assert.rejects(rehearse(cell(`await call("trello.moveCard", { cardId: "no-such-card", listId: "x" })`)), /the program stopped/)
    assert.deepEqual(world.ledger, [])
    assert.equal(services.has("asana"), false)
  }))

it("lets through only the approved requests, letter for letter", () =>
  stage({}, async ({ host, rehearse }) => {
    const set = await rehearse()
    const door = host.place.reports
    const allowed = (service: string, request: any) => Effect.runSync(inApproved(set, door)(service, request))
    const mail = set.effects[7]!
    const real = fill(mail.request, set.stands, (stand) => stand.slot === "key" ? `WEB-${stand.effect + 1}` : undefined)
    const tagged: any = services.get("sendgrid")!.tag(real, mail.key, door)
    assert.equal(allowed("sendgrid", tagged), true)
    const change = (edit: (body: any) => void) => {
      const copy = structuredClone(tagged)
      edit(copy.body)
      return allowed("sendgrid", copy)
    }
    assert.equal(change((body) => (body.personalizations[0].to[0].email = "someone@else.example")), false)
    assert.equal(change((body) => (body.subject += "!")), false)
    assert.equal(change((body) => (body.bcc = [{ email: "someone@else.example" }])), false)
    assert.equal(change((body) => delete body.custom_args), false)
    assert.equal(allowed("telegram", tagged), false)
  }))

it("a stand-in means one thing everywhere", () => {
  const stands = [{ text: "WEB-111111111111111", effect: 0, slot: "key" }]
  const planned = { a: "WEB-111111111111111 opened", b: ["WEB-111111111111111"] }
  assert.equal(matches(planned, { a: "WEB-7 opened", b: ["WEB-7"] }, stands), true)
  assert.equal(matches(planned, { a: "WEB-7 opened", b: ["WEB-8"] }, stands), false)
  assert.equal(matches({ a: 1 }, { a: 1, b: 2 }, stands), false)
  assert.equal(matches({ a: [1] }, { a: { 0: 1 } }, stands), false)
  assert.equal(canonical({ b: 1, a: undefined, c: [{ y: 1, x: 2 }] }), '{"b":1,"c":[{"x":2,"y":1}]}')
})
