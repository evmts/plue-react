import { Agent } from "@smthrs/agent"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RunEvent, RunRequest } from "../../src/contract.ts"
import { examples } from "../../src/demo/examples.ts"
import { files } from "../../src/demo/files.ts"
import { run } from "../../src/demo/loop.ts"
import { DEMO_LIMITS } from "../../src/limits.ts"

const [typedAnswer, toolCall, failedCall] = examples

const requestOf = ({ id, prompt }: (typeof examples)[number]): RunRequest => ({ id: "run", example: id, prompt })

const play = (request: RunRequest, steps = DEMO_LIMITS.steps): Promise<ReadonlyArray<RunEvent>> =>
  Effect.runPromise(run({ request, steps }).pipe(Stream.provide(Agent.layerDefaults), Stream.runCollect))

const ofType = <T extends RunEvent["type"]>(events: ReadonlyArray<RunEvent>, type: T) =>
  events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type)

const answer = (events: ReadonlyArray<RunEvent>): unknown => {
  const last = events.at(-1)
  return last?.type === "done" ? JSON.parse(last.output) : last
}

afterEach(() => vi.unstubAllGlobals())

describe("the agent loop behind the demo", { timeout: 60_000 }, () => {
  it("answers with a typed value", async () => {
    const events = await play(requestOf(typedAnswer))
    expect(answer(events)).toEqual({
      customer: "Ana",
      items: [{ name: "flat white", quantity: 2 }, { name: "croissant", quantity: 1 }]
    })
    expect(ofType(events, "call")).toEqual([])
  })

  it("answers from what the tool returned", async () => {
    const path = "notes/launch.md"
    const before = files[path]!
    expect(answer(await play(requestOf(toolCall)))).toEqual({ answer: "Thursday", file: path })
    try {
      Object.assign(files, { [path]: before.replace("Thursday", "Monday") })
      const events = await play(requestOf(toolCall))
      expect(events.map(({ type }) => type)).toEqual(["text", "text", "call", "result", "text", "text", "done"])
      expect(ofType(events, "result")).toMatchObject([{ call: "call-1", ok: true }])
      expect(answer(events)).toEqual({ answer: "Monday", file: path })
    } finally {
      Object.assign(files, { [path]: before })
    }
  })

  it("goes on after a tool call fails", async () => {
    const events = await play(requestOf(failedCall))
    expect(ofType(events, "call").map(({ call, input, name }) => [call, name, JSON.parse(input)])).toEqual([
      ["call-1", "read", { path: "config/server.json" }],
      ["call-2", "read", { path: "config/server.jsonc" }]
    ])
    expect(ofType(events, "result")).toMatchObject([
      { call: "call-1", ok: false, output: expect.stringContaining("File not found: config/server.json.") },
      { call: "call-2", ok: true }
    ])
    expect(answer(events)).toEqual({ answer: "8443", file: "config/server.jsonc" })
  })

  it.each(examples)("$id: repeats exactly, with no request", async (example) => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    const first = await play(requestOf(example))
    expect(await play(requestOf(example))).toEqual(first)
    expect(first.filter(({ type }) => type === "done" || type === "failed")).toHaveLength(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it("stops a run that wants another turn than it may take", async () => {
    expect((await play(requestOf(failedCall), 3)).at(-1)).toMatchObject({ type: "done" })
    const events = await play(requestOf(failedCall), 2)
    expect(events.at(-1)).toEqual({ type: "failed", id: "run", code: "limit_steps", retryable: false })
    expect(ofType(events, "call")).toHaveLength(2)
    expect(await play(requestOf(typedAnswer), 0)).toEqual([
      { type: "failed", id: "run", code: "limit_steps", retryable: false }
    ])
  })

  it.each([
    { id: "run", prompt: typedAnswer.prompt },
    { id: "run", prompt: typedAnswer.prompt, example: "unknown" },
    { id: "run", prompt: "What is the capital of France?", example: typedAnswer.id }
  ])("answers nothing but an example's own prompt: %o", async (request) => {
    expect(await play(request)).toEqual([{ type: "failed", id: "run", code: "unavailable", retryable: false }])
  })
})
