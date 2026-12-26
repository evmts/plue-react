/**
 * Arm B2. What a developer can already write by hand for one known job: a flow
 * with one approval in front, tickets in parallel, a step that writes the
 * messages once the keys exist, and arm B's writes underneath.
 *
 * It also checks that nothing moved since the yes. It is the strongest form of
 * the current design for this job. It exists for this job only, it does not
 * take anything back, and the person approves a summary: the words of each
 * message are put together after the yes.
 */
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Node } from "@smthrs/plan"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { connect, outside, transport } from "../src/Accounts.ts"
import type { Host } from "../src/Change.ts"
import { boot } from "../src/Engine.ts"
import { Trouble } from "../src/Once.ts"
import type { LiveReport } from "./Agent.ts"
import { improvedWrites } from "./Improved.ts"

const Data = Schema.Record(Schema.String, Schema.Json)
const promises = [
  { who: "Ben", what: "Finish the pricing page copy", due: "Tuesday", assignee: "acct-ben" },
  { who: "Chidi", what: "Fix the redirect map", due: "Wednesday", assignee: "acct-chidi" },
  { who: "Ana", what: "Book the launch review", due: "Friday", assignee: "acct-ana" },
  { who: "Dee", what: "Send the customer list to support", due: "Thursday", assignee: "acct-dee" }
]
const topic = "Website relaunch weekly"

const Compose = Action.make("authored/compose", {
  payload: Schema.Struct({ tickets: Schema.Record(Schema.String, Data) }),
  success: Schema.Struct({ airtable: Data, telegram: Data, sendgrid: Data, twilio: Data }),
  implementationVersion: "1"
})
const compose = Compose.toLayer(({ tickets }) =>
  Effect.sync(() => {
    const keys = promises.map((_, index) => String(tickets[`t${index}`]!.key))
    const lines = promises.map((promise, index) => `${keys[index]}  ${promise.who}: ${promise.what}, by ${promise.due}`)
    return {
      airtable: { baseId: "app1", tableId: "tblMeetings", recordId: "rec1", fields: { Status: "Tracked", Tickets: keys.join(", ") } },
      telegram: { chatId: -1001234, text: `${topic}\n${lines.join("\n")}` },
      sendgrid: { from: "agent@example.com", to: ["team@example.com"], subject: `${topic}: ${keys.length} follow-ups`, text: lines.join("\n") },
      twilio: { accountSid: `AC${"0".repeat(32)}`, from: "+15550100001", to: "+15550100002", body: `Dee, ${keys[3]} is yours: ${promises[3]!.what}, by ${promises[3]!.due}.` }
    }
  }), { implementationVersion: "1" })

/** What the person was looking at when they said yes. */
export interface Seen {
  readonly status: string
  readonly list: string
}

export const look = async (host: Host): Promise<Seen> => {
  const { ask } = outside(host.place)
  const row = await ask("airtable", { method: "GET", path: "/v0/app1/tblMeetings/rec1" })
  const card = await ask("trello", { method: "GET", path: "/1/cards/card-relaunch" })
  return { status: row.body.fields.Status, list: card.body.idList }
}

const Same = Action.make("authored/still-the-same", {
  payload: { status: Schema.String, list: Schema.String },
  success: Schema.Void,
  error: Trouble,
  implementationVersion: "1",
  nondeterministic: true
})
const same = (host: Host) =>
  Same.toLayer((seen) =>
    Effect.gen(function*() {
      const now = yield* Effect.promise(() => look(host))
      if (now.status !== seen.status || now.list !== seen.list) {
        return yield* Effect.fail(Trouble.members[1].make({ because: "changed", message: "Someone changed this after it was approved." }))
      }
    }), { implementationVersion: "1" })

const act = (service: string, input: any): Node.Node<typeof Data.Type, any, any> =>
  improvedWrites.find((entry) => entry.operation.service === service)!.action.call({ connection: `${service}-team`, input }) as never

const FollowUp = Flow.make("authored/follow-up", {
  payload: { job: Schema.String, status: Schema.String, list: Schema.String },
  success: Data,
  error: Trouble,
  body: ({ list, status }) => {
    const tickets = Node.all(Object.fromEntries(promises.map((promise, index) => [
      `t${index}`,
      act("jira-software", {
        projectKey: "WEB",
        issueType: "Task",
        summary: promise.what,
        description: `${promise.who} promised this in ${topic}. Due ${promise.due}.`,
        assigneeId: promise.assignee,
        labels: ["meeting"]
      })
    ])))
    // One after the other: a planned step that uses nothing from the tickets would otherwise start before them.
    const records = (text: any) => Node.andThen(act("airtable", text.airtable), act("trello", { cardId: "card-relaunch", listId: "list-follow-up" }))
    const messages = (text: any) => act("telegram", text.telegram).pipe(Node.andThen(act("sendgrid", text.sendgrid)), Node.andThen(act("twilio", text.twilio)))
    return Same.call({ list, status }).pipe(
      Node.andThen(tickets),
      Node.bindPlanned((made) => Compose.call({ tickets: made as never })),
      Node.bindPlanned((text) => Node.andThen(records(text), messages(text)))
    ) as never
  }
})

export const authored = (host: Host, job: string, directory: string, seen: Seen) => {
  // The one yes covers the job, so the package's per-write question can only be answered "yes" from then on.
  const connected = connect(host.place, host.connections, () => Effect.succeed(true))
  const [first, ...others] = improvedWrites.map((entry) => entry.layer(host.place, host.waits))
  const runtime = boot(
    directory,
    Interpreter.layer(FollowUp).pipe(
      Layer.provideMerge(Layer.mergeAll(compose, same(host), first!, ...others)),
      Layer.provideMerge(Connectors.layer.pipe(Layer.provideMerge(transport(connected))))
    )
  )
  const run = async (): Promise<LiveReport> => {
    const exit = await runtime.runPromiseExit(FlowRuntime.FlowRuntime.pipe(
      Effect.flatMap((engine) => engine.execute(FollowUp, { executionId: `authored-${job}`, payload: { job, ...seen } }))
    ) as never)
    if (Exit.isSuccess(exit)) return { finished: true, calls: [] }
    const error = Cause.squash(exit.cause) as { readonly because?: string; readonly message?: string }
    return { finished: false, calls: [{ name: "authored", result: error.because === "unproven" ? "unknown" : "failed", message: String(error.message) }] }
  }
  return { run, stop: () => runtime.dispose() }
}
