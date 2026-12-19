import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Agent } from "@smthrs/agent"
import { FlowRuntime } from "@smthrs/flow"
import { build } from "../test/flowHost.ts"
import { serverUrl } from "../../db/TestDatabase.ts"
import { readDatabase } from "../ExecutionHost.vibe"
import { Engine } from "@smthrs/flows"
import { Steering } from "@smthrs/harness"
import { Model, ModelEvent } from "@smthrs/model"
import { Context, Effect, Layer, Option, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { execution, owner, registration, Respond } from "./AgentSession.vibe"

import { HttpEffect } from "effect/http"
import { SqlClient } from "effect/sql"
import { Sessions, type Actor } from "../Actor.vibe"
import { resolveCookieWith } from "../RunCredentials.vibe"
import { FlowStarter } from "../Flows.vibe"
import { PersonalModels } from "./Models.vibe"
import * as Api from "./AgentApi.vibe"

const id = "be1edbd0-a35a-4a9c-9b48-0eeca3f7b0fc"
const answer = "Agent: Review changes\nApproval: Ask reviewer\nOutput: Write release notes"
const task = { task: "Plan a release", instructions: "Write for the editor", style: "concise", mode: "workflow" } as const

function scripted(prompts: string[]) {
  const model = Model.make({ stream: request => {
    prompts.push(JSON.stringify({system: request.system, messages: request.messages}))
    const cell = 'ctx.done(' + JSON.stringify(JSON.stringify({ answer })) + ')'
    return Stream.fromIterable([
      ModelEvent.ModelEvent.TextStart({ type: "text-start", id: "cell" }),
      ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id: "cell", text: "```cell\n" + cell + "\n```" }),
      ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: "cell" }),
      ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" }),
    ])
  } })
  return registration({ model, route: { prepare: () => Effect.succeed({
    routeId: "test", protocolId: "test", method: "POST" as const, url: "https://example.invalid", publicHeaders: {},
    body: new TextEncoder().encode("{}"), bodyText: "{}",
  }) } }).pipe(
    Layer.provideMerge(Layer.merge(Agent.layerSandbox, Steering.layerNoop())),
  )
}

describe("personal cloud agents", () => {
  it("binds the run to the cookie owner and excludes every shared seat", async () => {
    const key = execution("a:b", id)
    expect(key).not.toBe(execution("a", id))
    expect(await Effect.runPromise(owner(key))).toEqual(Option.some({ personId: "a:b", deploymentPays: false }))
    for (const other of ["", "todo:" + id, execution("", id), execution("person", "short")]) {
      expect(await Effect.runPromise(owner(other))).toEqual(Option.none())
    }
  })

  it("applies the profile inside the real flow and completes with no machine or network tools", async () => {
    const prompts: string[] = []
    const layer = scripted(prompts).pipe(
      Layer.provideMerge(Engine.FlowEngine.layerMemory),
      Layer.provideMerge(NodeCrypto.layer),
    )
    const result = await Effect.runPromise(Respond.execute(task, { executionId: execution("person", id) }).pipe(Effect.provide(layer)))
    expect(result).toEqual({ answer })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain(task.instructions)
    expect(prompts[0]).toContain(task.task)
    expect(prompts[0]).toContain(task.style)
    expect(prompts[0]).toContain("Approval:")
  })
})

const person: Actor = { subject: { kind: "person", id: "one" }, role: "guest" }
const start = { op: "start", user: "gh:one", id, input: task }
function client(actor?: Actor, connected = true, database: Layer.Layer<SqlClient.SqlClient> = Layer.effect(SqlClient.SqlClient, Effect.die("unexpected database access"))) {
  const starts: unknown[] = []
  const app = HttpEffect.toWebHandler(Api.make(database).pipe(
    Effect.provideService(Sessions, { resolve: Effect.die("cookie only"), resolveCookie: resolveCookieWith(Effect.succeed(Option.fromNullishOr(actor))) }),
    Effect.provideService(FlowStarter, { start: (flow, options) => Effect.sync(() => { starts.push([flow._tag, options]) }) }),
    Effect.provideService(PersonalModels, {
      openConnection: () => Effect.die("no provider selection by id"),
      open: (id, tier) => {
        expect([id, tier]).toEqual(["one", "fast"])
        return Effect.succeed(!connected ? Option.none() : Option.some({
          modelId: "private", connectionId: "private", host: "private", protocol: "openai-chat" as const, tier,
          model: Model.make({ stream: () => Stream.die("no call in admission") }), credentialNonce: "private",
        }))
      },
    }),
  ))
  return {
    starts,
    post: (body: unknown, type = "application/json", device = actor?.subject.id) => app(new Request("https://example.test" + Api.path, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": type, cookie: "session=fixture", ...(device ? { "x-smithers-device-person": device } : {}) },
    })),
  }
}

describe("session admission", () => {
  it("refuses signed-out, delegated and changed identities and an absent provider", async () => {
    expect((await client().post(start)).status).toBe(401)
    expect((await client({ ...person, act: { kind: "agent", id: "run" } }).post(start)).status).toBe(403)
    const wrong = client(person)
    expect((await wrong.post(start, "application/json", "")).status).toBe(401)
    expect((await wrong.post(start, "application/json", "two")).status).toBe(401)
    for (const op of ["read", "start", "status"]) expect((await wrong.post({ ...start, op, user: "gh:other" })).status).toBe(403)
    expect(wrong.starts).toEqual([])
    const disconnected = client(person, false)
    expect((await disconnected.post(start)).status).toBe(409)
    expect(disconnected.starts).toEqual([])
  })

  it("rejects invalid ids, long requests and instruction overflows before starting a flow", async () => {
    const api = client(person)
    expect((await api.post(start, "text/plain")).status).toBe(415)
    for (const body of [
      { ...start, id: "../../other" }, { ...start, input: { ...task, task: " " } },
      { ...start, input: { ...task, instructions: "x".repeat(1001) } }, { ...start, data: "x".repeat(20000) },
    ]) expect((await api.post(body)).status).toBe(400)
    expect(api.starts).toEqual([])
  })

  it("only journals allowed settings and returns no connection information", async () => {
    const api = client(person)
    const response = await api.post({ ...start, input: { ...task, key: "ignored", model: "ignored" } })
    expect(response.status).toBe(202)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ state: "starting" })
    expect(api.starts).toEqual([["personal/Session", { executionId: execution("one", id), payload: task }]])
  })
})

it("reads the durable answer from Postgres only for its owner, even with the same request id", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const prompts: string[] = []
    const { context, engine } = yield* build(scripted(prompts))
    const database = readDatabase((yield* serverUrl).toString(), engine.schema)
    const flows = Context.get(context, FlowRuntime.FlowRuntime)
    const executionId = execution(person.subject.id, id)
    yield* flows.execute(Respond, { executionId, payload: task }).pipe(Effect.provide(context))
    expect(yield* engine.status(executionId)).toBe("completed")
    expect(prompts).toHaveLength(1)
    const read = { op: "read", user: start.user, id }
    yield* Effect.promise(async () => {
      const response = await client(person, false, database).post(read)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ state: "completed", answer })
      const other: Actor = { ...person, subject: { kind: "person", id: "two" } }
      const outsider = await client(other, true, database).post({ ...read, user: "gh:two" })
      expect(outsider.status).toBe(202)
      expect(await outsider.json()).toEqual({ state: "starting" })
    })
  }))), 30000)
