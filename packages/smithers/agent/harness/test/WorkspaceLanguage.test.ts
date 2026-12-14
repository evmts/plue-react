import { ModelEvent, ModelRequest } from "@smthrs/model"
import { Effect, Layer, Option } from "effect"
import { expect, it, vi } from "vitest"
import * as Cell from "../src/Cell.ts"
import * as CellTurn from "../src/CellTurn.ts"
import * as CellValidation from "../src/CellValidation.ts"
import * as ContextWindow from "../src/ContextWindow.ts"
import * as QuickJS from "../src/QuickJSSandbox.ts"
import * as Sandbox from "../src/Sandbox.ts"
import * as Zembed from "../src/ZembedSandbox.ts"
import { descriptor, of, pattern, prose, run, window } from "./fixtures/cellTurn.ts"

const read = descriptor("sandbox/read", { capabilities: ["fs:read:**"] })
const source = "read \"docs/π.md\" as file\nfinish file.content"
const fence = (body: string) => "```workspace-v1\n" + body + "\n```"
const pilot = (flows = [read]) => ({
  codeModeLanguage: "workspace-v1" as const,
  flows,
  state: CellTurn.make({
    session: "pilot",
    seat: "anthropic:test-model",
    modelParams: ModelRequest.GenerationParams.make(),
    layers: [],
    capabilityEnvelope: [pattern("fs:read:**")],
    placement: Option.none(),
    contextWindow: CellTurn.teach(window, flows, undefined, undefined, undefined, "workspace-v1"),
    maxFrames: 1,
    revalidations: 1
  }),
  script: [prose(fence(source))],
  calls: [{ _tag: "Success" as const, value: { content: "hello" } }]
})

it.each([QuickJS.layer, Zembed.layer])(
  "runs the read through the durable call boundary on engine %#",
  async (sandbox) => {
    const records = new Map<string, unknown>()
    const options = { ...pilot(), sandbox, records }
    const first = await run(options)
    expect(first.failure).toBeUndefined()
    expect(first.engine.recorder.calls).toMatchObject([{
      flowName: "sandbox/read",
      input: { path: "docs/π.md" },
      identity: { ordinal: 0 }
    }])
    expect(of(first.events, "resolved")[0]?.message.content).toMatchObject([{ text: "hello" }])
    const key = [...records.keys()].find((k) => k.startsWith("workspace-program"))!
    expect(records.get(key)).toMatchObject({ source: fence(source), program: expect.stringContaining("ctx.call") })
    const replay = await run(options)
    expect(replay.failure).toBeUndefined()
    expect(replay.engine.recorder.calls).toHaveLength(0)
    for (
      const changed of [
        { sandbox: sandbox === Zembed.layer ? QuickJS.layer : Zembed.layer },
        { flows: [] },
        { script: [prose(fence("finish \"changed\""))] }
      ]
    ) {
      const refused = await run({ ...options, ...changed })
      expect(refused.failure).toMatchObject({ code: "incompatible_journal" })
      expect(refused.engine.recorder.calls).toHaveLength(0)
    }
    records.set(key, { ...records.get(key) as object, program: "ctx.done(42)" })
    expect((await run(options)).failure).toMatchObject({ code: "incompatible_journal" })
  }
)

it("teaches only available syntax and refuses write-capable or absent bindings", async () => {
  const text = (flows: typeof read[]) => ContextWindow.render(pilot(flows).state.contextWindow).system[0]!.text
  expect(text([read])).toContain("read \"README.md\"")
  for (const flows of [[], [descriptor("sandbox/read", { writes: ["**"] })]]) {
    expect(text(flows)).not.toContain("read \"README.md\"")
    const result = await run({
      ...pilot(flows),
      script: [prose(fence(source)), prose(fence("finish \"unavailable\""))]
    })
    expect(result.engine.recorder.calls).toHaveLength(0)
    expect(of(result.events, "resolved")[0]?.message.content).toMatchObject([{ text: "unavailable" }])
  }
})

it.each([
  "```js\nctx.done(42)\n```",
  fence(source) + "\n" + fence(source),
  fence("write \"x\""),
  fence("finish 1"),
  fence("read \"../x\" as f\nfinish f.path"),
  fence("read \"/etc/file\" as f\nfinish f.path"),
  fence("read \"x\" as f"),
  fence(source.replace("file.content", "other.content")),
  fence(source.replace("file.content", "file.constructor")),
  fence(source + "\nctx.done(42)"),
  fence("finish \"π".padEnd(5000, "π") + "\"")
])("rejects invalid program %# before any dispatch", async (bad) => {
  const result = await run({ ...pilot(), script: [prose(bad), prose(fence("finish \"fixed\""))] })
  expect(result.engine.recorder.calls).toHaveLength(0)
  expect(of(result.events, "resolved")[0]?.message.content).toMatchObject([{ text: "fixed" }])
  expect(JSON.stringify(result.model.recorder.requests[1])).toContain("workspace-v1")
})

it("offers VibeLang edits, deterministic serialized data and authored diagnostics", () => {
  const lower = (source: string) => CellTurn.workspacePlugin.transform({ source })
  const path = "docs/\"); ctx.done(42); (\""
  const body = "read " + JSON.stringify(path) + " as x\r\nfinish x.bytes"
  expect(lower(body)).toEqual(lower(body))
  expect(lower(body).edits[0]?.text).toContain(JSON.stringify({ path }))
  expect(lower("read \"\\q\" as f")).toMatchObject({ edits: [], diagnostics: [{ start: 5 }] })
  expect(lower("finish nope").diagnostics).toHaveLength(1)
  expect(lower("read \"a\" as file\nfinish wrong.content").diagnostics[0]?.start).toBe(17)
})

it("passes compiler output through cell validation", async () => {
  const validation = vi.spyOn(CellValidation, "validate").mockReturnValueOnce({
    rejected: new Cell.Rejected({ code: "compile_failed", message: "refused" }),
    compiled: undefined
  })
  try {
    const result = await run({ ...pilot(), script: [prose(fence(source)), prose(fence("finish \"fixed\""))] })
    expect(result.engine.recorder.calls).toHaveLength(0)
    expect(JSON.stringify(result.model.recorder.requests[1])).toContain("refused")
  } finally {
    validation.mockRestore()
  }
})

it("requires a stable build name for a custom sandbox", async () => {
  const sandbox = Layer.effect(Sandbox.Sandbox, QuickJS.make.pipe(Effect.map((s) => ({ ...s, engineId: undefined }))))
  const result = await run({ ...pilot(), sandbox })
  expect(result.failure).toMatchObject({ code: "incompatible_journal" })
  expect(result.engine.recorder.calls).toHaveLength(0)
})

it("does not execute a truncated answer even when it contains a complete program", async () => {
  const events = prose(fence(source)).events.slice(0, -1)
  const result = await run({
    ...pilot(),
    script: [
      { events: [...events, ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "length" })] },
      prose(fence("finish \"short\""))
    ]
  })
  expect(result.engine.recorder.calls).toHaveLength(0)
  expect(of(result.events, "resolved")[0]?.message.content).toMatchObject([{ text: "short" }])
})

it("does not grant a read outside the host capability envelope", async () => {
  const denied = descriptor("sandbox/read", { capabilities: ["network:connect:**"] })
  const result = await run(pilot([denied]))
  expect(result.engine.recorder.calls).toHaveLength(0)
  expect(of(result.events, "resolved")[0]?.message.content).toMatchObject([{
    text: expect.stringContaining("frame budget")
  }])
})
