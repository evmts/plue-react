/** Report a CI issue only after a person reviews the exact public destination and draft. */
import { Action, Flow, HumanTask } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"

const implementationVersion = "report-ci-bug/v1"
const endpoint = "https://bugs.smithers.sh/api/bugs"

// A closed vocabulary keeps file names, logs and user data out of the agent's
// durable task. For free-text reports, the reader can use the form directly.
const summaries = {
  mismatch: "Smithers CI replay returned a different verdict for the same checks.",
  missing: "Smithers CI inventory omitted a check present in the workflow.",
  crash: "Smithers CI replay stopped unexpectedly before producing a report.",
  partial: "Smithers CI showed a speedup despite incomplete coverage."
}
export const Input = Schema.Struct({
  problem: Schema.Literals(["mismatch", "missing", "crash", "partial"])
})
const draft = ({ problem }: typeof Input.Type) => ({
  source: "smithers-ci-docs",
  reporter: "agent",
  page: "/docs/getting-started/quickstart",
  summary: summaries[problem]
})

const Result = Schema.Union([
  Schema.Struct({ status: Schema.Literal("accepted"), id: Schema.String }),
  Schema.Struct({ status: Schema.Literals(["declined", "unconfirmed"]) })
])
const Send = Action.make("report-ci-bug/send", {
  implementationVersion,
  payload: Input,
  success: Result,
  nondeterministic: true,
  capabilities: ["net:post:https://bugs.smithers.sh/api/bugs"],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" }
})

const Receipt = Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,100}$/)) })
const unconfirmed = { status: "unconfirmed" } as const

// No retry on an ambiguous response. A lost receipt could mean intake already saved the report.
export const layer = Send.toLayer((input) =>
  Effect.gen(function*() {
    const request = HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(endpoint), draft(input))
    const response = yield* HttpClient.execute(request)
    if (response.status !== 201) return unconfirmed
    const { id } = yield* Schema.decodeUnknownEffect(Receipt)(yield* response.json)
    return { status: "accepted" as const, id }
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.timeout("10 seconds"),
    Effect.catch(() => Effect.succeed(unconfirmed))
  ), { implementationVersion })

export default Flow.make("report-ci-bug", {
  description: "Show a redacted Smithers CI report to a person and request permission before sending it.",
  capabilities: ["net:post:https://bugs.smithers.sh/api/bugs"],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  modelInvocable: false,
  payload: Input,
  success: Result,
  error: HumanTask.HumanTaskFailed,
  body: Node.capture({ implementationVersion }, (input) =>
    Node.branch(
      HumanTask.action.call({
        name: "send-ci-bug",
        kind: "confirm",
        prompt: `Send this report to ${endpoint}?\n${JSON.stringify(draft(input))}`,
        maxAttempts: 1
      }),
      {
        if: Node.capture({}, (answer) => answer === true),
        then: Node.capture({ implementationVersion, input }, () => Send.call(input)),
        else: Node.capture({}, () => Node.succeed({ status: "declined" as const }))
      }
    ))
})
